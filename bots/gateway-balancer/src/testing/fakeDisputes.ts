import { encodeFunctionData, keccak256, toHex } from "viem";
import { foreignGatewayAbi, homeGatewayAbi } from "../contracts/abi";
import type { Address, ChainId, DisputeMessageRecord, Hex, PairId, TxRequest } from "../domain";
import {
  assertDisputeHash,
  assertForeignDisputeId,
  checkCreateMessage,
  computeDisputeHash,
  encodeDisputeMessage,
} from "../gateway/disputeMessage";
import { checkLogRange } from "../platform/chains/logs";
import type {
  DisputeMessage,
  DisputeReceivedLog,
  ForeignDisputeData,
  ForeignDisputeGateway,
  ForeignDisputeState,
  ForeignReceivedRuling,
  HomeDisputeGateway,
  HomeReceivedDispute,
  MessageCheck,
} from "../ports";

const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
const ZERO_HASH: Hex = `0x${"0".repeat(64)}`;

/** The fakes' default arbitrator `extraData`: `abi.encode(uint256 1, uint256 3)`, court 1 with 3 jurors. */
export const FAKE_EXTRA_DATA: Hex = `0x${1n.toString(16).padStart(64, "0")}${3n.toString(16).padStart(64, "0")}`;

/** One dispute of the fake ForeignGateway, with the message its `relayDispute` sent. */
export interface FakeForeignDispute {
  foreignId: bigint;
  hash: Hex;
  data: ForeignDisputeData;
  ruling: ForeignReceivedRuling;
  refundPending: boolean;
  message: DisputeMessage;
}

export interface FakeDisputeInput {
  arbitrable?: Address;
  choices?: bigint;
  extraData?: Hex;
  oracleIDs?: readonly bigint[];
  threshold?: bigint;
  externalDisputeID?: bigint;
  templateId?: bigint;
  templateUri?: string;
  feeToken?: Address;
  feesForJurors?: bigint;
  feesForBridging?: bigint;
  /** Default true: created and relayed in one call, as GatewayLightbulb does. */
  relayed?: boolean;
}

/**
 * In-memory `ForeignDisputeGateway`. `createDispute` numbers disputes from 1 and hashes them as the contract does
 * (`computeDisputeHash` with this fake's chain ID and address). Set `failReads` to make every read throw. It refuses
 * what `ForeignDisputeGatewayAdapter` refuses (ID 0, a hash that is no bytes32, dispute data that does not point back
 * at its ID); `describeDisputeGatewayContract` runs the same cases on both.
 */
export class FakeForeignDisputeGateway implements ForeignDisputeGateway {
  /** `version()`: the ForeignGateway of `contracts/` answers 0.9.0. */
  versionValue: string | null = "0.9.0";
  failReads: Error | null = null;
  readonly disputes = new Map<bigint, FakeForeignDispute>();
  /** Every read, in order, with the block it asked for (undefined: the latest). */
  readonly reads: Array<{ method: string; blockNumber: bigint | undefined }> = [];
  blockNumber = 1000n;
  private nextId = 1n;

  constructor(
    readonly pairId: PairId,
    readonly chainId: ChainId,
    readonly address: Address
  ) {}

  /**
   * A dispute created and, by default, relayed. The message defaults: arbitrable
   * `0x00000000000000000000000000000000000a5b1E`, two choices, `FAKE_EXTRA_DATA`, external ID = the foreign ID,
   * template 0 with an empty URI, oracles 0 and 1, threshold 2.
   */
  createDispute(input: FakeDisputeInput = {}): FakeForeignDispute {
    const foreignId = this.nextId++;
    const message: DisputeMessage = {
      foreignArbitrable: input.arbitrable ?? "0x00000000000000000000000000000000000a5b1E",
      foreignDisputeID: foreignId,
      choices: input.choices ?? 2n,
      extraData: input.extraData ?? FAKE_EXTRA_DATA,
      externalDisputeID: input.externalDisputeID ?? foreignId,
      templateId: input.templateId ?? 0n,
      templateUri: input.templateUri ?? "",
      oracleIDs: [...(input.oracleIDs ?? [0n, 1n])],
      threshold: input.threshold ?? 2n,
    };
    const hash = computeDisputeHash(message, this.chainId, this.address);
    const dispute: FakeForeignDispute = {
      foreignId,
      hash,
      data: {
        id: foreignId,
        ruled: false,
        arbitrable: message.foreignArbitrable,
        relayed: input.relayed ?? true,
        feeToken: input.feeToken ?? ZERO_ADDRESS,
        feesForJurors: input.feesForJurors ?? 3n * 10n ** 16n,
        feesForBridging: input.feesForBridging ?? 0n,
      },
      ruling: { ruling: 0n, creationFailed: false, executed: false },
      refundPending: false,
      message,
    };
    this.disputes.set(foreignId, dispute);
    return dispute;
  }

  /** The home chain's ruling, or its creation failure, received (`onMessage`). */
  receive(foreignId: bigint, outcome: { ruling: bigint } | { creationFailed: true }): void {
    const dispute = this.get(foreignId);
    dispute.data.ruled = true;
    if ("ruling" in outcome) dispute.ruling.ruling = outcome.ruling;
    else dispute.ruling.creationFailed = true;
  }

  /** `executeRuling` ran: a creation failure leaves a refund pending. */
  execute(foreignId: bigint): void {
    const dispute = this.get(foreignId);
    dispute.ruling.executed = true;
    if (dispute.ruling.creationFailed) dispute.refundPending = true;
  }

  private get(foreignId: bigint): FakeForeignDispute {
    const dispute = this.disputes.get(foreignId);
    if (!dispute) throw new Error(`FakeForeignDisputeGateway: no dispute ${foreignId}`);
    return dispute;
  }

  private read(method: string, blockNumber: bigint | undefined): void {
    this.reads.push({ method, blockNumber });
    if (this.failReads) throw this.failReads;
  }

  async version(): Promise<string | null> {
    this.read("version", undefined);
    return this.versionValue;
  }

  async disputeHash(foreignId: bigint, blockNumber?: bigint): Promise<Hex> {
    this.read("disputeHash", blockNumber);
    return this.disputes.get(foreignId)?.hash ?? ZERO_HASH;
  }

  async disputeData(hash: Hex, blockNumber?: bigint): Promise<ForeignDisputeData> {
    assertDisputeHash(hash);
    this.read("disputeData", blockNumber);
    const dispute = [...this.disputes.values()].find((d) => d.hash.toLowerCase() === hash.toLowerCase());
    if (!dispute) {
      return {
        id: 0n,
        ruled: false,
        arbitrable: ZERO_ADDRESS,
        relayed: false,
        feeToken: ZERO_ADDRESS,
        feesForJurors: 0n,
        feesForBridging: 0n,
      };
    }
    return { ...dispute.data };
  }

  async receivedRuling(foreignId: bigint, blockNumber?: bigint): Promise<ForeignReceivedRuling> {
    this.read("receivedRuling", blockNumber);
    const dispute = this.disputes.get(foreignId);
    return dispute ? { ...dispute.ruling } : { ruling: 0n, creationFailed: false, executed: false };
  }

  async refundPending(foreignId: bigint, blockNumber?: bigint): Promise<boolean> {
    this.read("refundPending", blockNumber);
    return this.disputes.get(foreignId)?.refundPending ?? false;
  }

  async readDispute(foreignId: bigint, blockNumber?: bigint): Promise<ForeignDisputeState | null> {
    assertForeignDisputeId(foreignId);
    const at = blockNumber ?? this.blockNumber;
    const hash = await this.disputeHash(foreignId, at);
    if (hash === ZERO_HASH) return null;
    const data = await this.disputeData(hash, at);
    if (data.id !== foreignId) {
      throw new Error(
        `FakeForeignDisputeGateway of pair ${this.pairId}: disputeIDtoHash(${foreignId}) is ${hash}, ` +
          `whose dispute data has ID ${data.id}`
      );
    }
    return {
      foreignId,
      hash,
      data,
      ruling: await this.receivedRuling(foreignId, at),
      refundPending: await this.refundPending(foreignId, at),
      blockNumber: at,
    };
  }

  executeRulingTx(foreignId: bigint): TxRequest {
    assertForeignDisputeId(foreignId);
    return {
      chainId: this.chainId,
      to: this.address,
      value: 0n,
      data: encodeFunctionData({ abi: foreignGatewayAbi, functionName: "executeRuling", args: [foreignId] }),
    };
  }
}

/**
 * In-memory `HomeDisputeGateway`. `deliver` records a dispute as `onMessage` does (hash from `foreignChainId` and
 * `foreignGateway`, the `keccak256` of the encoded message) and logs its `DisputeReceived`; `createTx` runs the same
 * message checks as the real adapter. Set `failReads` to make every read throw. Like `HomeDisputeGatewayAdapter`, it
 * refuses a hash that is no bytes32, and it records each read with the block it asked for.
 */
export class FakeHomeDisputeGateway implements HomeDisputeGateway {
  /** `version()`: the HomeGateway of `contracts/` answers 0.9.3 (a 0.9.0 one is accepted too). */
  versionValue: string | null = "0.9.3";
  failReads: Error | null = null;
  creationTimeoutValue = 7n * 24n * 3600n;
  readonly reporters = new Map<bigint, Address>();
  readonly received = new Map<string, HomeReceivedDispute>();
  readonly logs: DisputeReceivedLog[] = [];
  /** Every read but the log scans, in order, with the block it asked for (undefined: the latest). */
  readonly reads: Array<{ method: string; blockNumber: bigint | undefined }> = [];
  /** Every `disputeReceivedLogs` range, in order. */
  readonly logQueries: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
  blockNumber = 1000n;

  constructor(
    readonly pairId: PairId,
    readonly chainId: ChainId,
    readonly address: Address,
    /** The HomeGateway's own `foreignChainID()` and `foreignGateway()`. */
    public foreignChainId: bigint,
    public foreignGateway: Address
  ) {}

  /** Delivers `message` (Yaru calling `onMessage`); `data` overrides the logged bytes (a wrong or redacted copy). */
  deliver(
    message: DisputeMessage,
    at: { receivedAt?: bigint; blockNumber?: bigint; logIndex?: number; transactionHash?: Hex; data?: Hex } = {}
  ): DisputeReceivedLog {
    const hash = computeDisputeHash(message, this.foreignChainId, this.foreignGateway);
    const delivered = encodeDisputeMessage(message);
    this.received.set(hash.toLowerCase(), {
      created: false,
      threshold: message.threshold,
      oracleIDs: [...message.oracleIDs],
      creationFailed: false,
      receivedAt: at.receivedAt ?? 1_700_000_000n,
      messageHash: keccak256(delivered),
    });
    const blockNumber = at.blockNumber ?? this.blockNumber;
    const logIndex = at.logIndex ?? this.logs.filter((log) => log.message.blockNumber === blockNumber).length;
    const log: DisputeReceivedLog = {
      hash,
      message: {
        data: at.data ?? delivered,
        blockNumber,
        logIndex,
        transactionHash: at.transactionHash ?? keccak256(toHex(`fake-delivery:${blockNumber}:${logIndex}`)),
      },
    };
    this.logs.push(log);
    return log;
  }

  /** Changes a received dispute (created, creation failed, ...). */
  update(hash: Hex, patch: Partial<HomeReceivedDispute>): void {
    const current = this.received.get(hash.toLowerCase());
    if (!current) throw new Error(`FakeHomeDisputeGateway: ${hash} was not delivered`);
    this.received.set(hash.toLowerCase(), { ...current, ...patch });
  }

  private read(method: string, blockNumber: bigint | undefined): void {
    this.reads.push({ method, blockNumber });
    if (this.failReads) throw this.failReads;
  }

  async version(): Promise<string | null> {
    this.read("version", undefined);
    return this.versionValue;
  }

  async receivedDispute(hash: Hex, blockNumber?: bigint): Promise<HomeReceivedDispute> {
    assertDisputeHash(hash);
    this.read("receivedDispute", blockNumber);
    const received = this.received.get(hash.toLowerCase());
    if (!received) {
      return {
        created: false,
        threshold: 0n,
        oracleIDs: [],
        creationFailed: false,
        receivedAt: 0n,
        messageHash: ZERO_HASH,
      };
    }
    return { ...received, oracleIDs: [...received.oracleIDs] };
  }

  async creationTimeout(blockNumber?: bigint): Promise<bigint> {
    this.read("creationTimeout", blockNumber);
    return this.creationTimeoutValue;
  }

  async outboundReporter(oracleId: bigint, blockNumber?: bigint): Promise<Address> {
    this.read("outboundReporter", blockNumber);
    return this.reporters.get(oracleId) ?? ZERO_ADDRESS;
  }

  async disputeReceivedLogs(fromBlock: bigint, toBlock: bigint): Promise<DisputeReceivedLog[]> {
    checkLogRange(fromBlock, toBlock);
    this.logQueries.push({ fromBlock, toBlock });
    if (this.failReads) throw this.failReads;
    return this.logs
      .filter((log) => log.message.blockNumber >= fromBlock && log.message.blockNumber <= toBlock)
      .sort((a, b) =>
        a.message.blockNumber === b.message.blockNumber
          ? a.message.logIndex - b.message.logIndex
          : a.message.blockNumber < b.message.blockNumber
            ? -1
            : 1
      )
      .map((log) => ({ hash: log.hash, message: { ...log.message } }));
  }

  async disputeReceivedLogAt(
    hash: Hex,
    locator: Omit<DisputeMessageRecord, "data">
  ): Promise<DisputeReceivedLog | null> {
    assertDisputeHash(hash);
    const logs = await this.disputeReceivedLogs(locator.blockNumber, locator.blockNumber);
    return (
      logs.find(
        (log) =>
          log.message.logIndex === locator.logIndex &&
          log.message.transactionHash.toLowerCase() === locator.transactionHash.toLowerCase() &&
          log.hash.toLowerCase() === hash.toLowerCase()
      ) ?? null
    );
  }

  async createTx(hash: Hex, messageData: Hex): Promise<MessageCheck> {
    assertDisputeHash(hash);
    const received = await this.receivedDispute(hash);
    return checkCreateMessage({
      chainId: this.chainId,
      homeGateway: this.address,
      hash,
      messageData,
      received,
      foreignChainId: this.foreignChainId,
      foreignGateway: this.foreignGateway,
    });
  }

  sendCreationFailureTx(hash: Hex): TxRequest {
    assertDisputeHash(hash);
    return {
      chainId: this.chainId,
      to: this.address,
      value: 0n,
      data: encodeFunctionData({ abi: homeGatewayAbi, functionName: "sendCreationFailure", args: [hash] }),
    };
  }
}
