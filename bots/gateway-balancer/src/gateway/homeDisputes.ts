import { encodeFunctionData } from "viem";
import { homeGatewayAbi } from "../contracts/abi";
import type { Address, DisputeMessageRecord, Hex, PairId, TxRequest } from "../domain";
import type { ChainClient, DisputeReceivedLog, HomeDisputeGateway, HomeReceivedDispute, MessageCheck } from "../ports";
import { assertDisputeHash, checkCreateMessage, DISPUTE_RECEIVED_EVENT } from "./disputeMessage";
import { readGatewayVersion } from "./versionGate";

type ReceivedDisputeView = {
  created: boolean;
  threshold: bigint;
  oracleIDs: readonly bigint[];
  creationFailed: boolean;
  receivedAt: bigint;
  messageHash: Hex;
};

/** The HomeGateway reads, logs and calls of the dispute lane (SPEC S6), over the compiled HomeGateway ABI. */
export class HomeDisputeGatewayAdapter implements HomeDisputeGateway {
  readonly chainId: number;

  constructor(
    readonly pairId: PairId,
    private readonly chain: ChainClient,
    readonly address: Address
  ) {
    this.chainId = chain.chainId;
  }

  private read<T>(functionName: string, args: readonly unknown[] = [], blockNumber?: bigint): Promise<T> {
    return this.chain.readContract<T>({ address: this.address, abi: homeGatewayAbi, functionName, args, blockNumber });
  }

  version(): Promise<string | null> {
    return readGatewayVersion(this.chain, this.address, homeGatewayAbi);
  }

  async receivedDispute(hash: Hex, blockNumber?: bigint): Promise<HomeReceivedDispute> {
    assertDisputeHash(hash);
    const view = await this.read<ReceivedDisputeView>("getReceivedDispute", [hash], blockNumber);
    return {
      created: view.created,
      threshold: view.threshold,
      oracleIDs: [...view.oracleIDs],
      creationFailed: view.creationFailed,
      receivedAt: BigInt(view.receivedAt),
      messageHash: view.messageHash,
    };
  }

  creationTimeout(blockNumber?: bigint): Promise<bigint> {
    return this.read<bigint>("creationTimeout", [], blockNumber);
  }

  async outboundReporter(oracleId: bigint, blockNumber?: bigint): Promise<Address> {
    const [outboundReporter] = await this.read<readonly [Address, Address, Address]>(
      "oracles",
      [oracleId],
      blockNumber
    );
    return outboundReporter;
  }

  async disputeReceivedLogs(fromBlock: bigint, toBlock: bigint): Promise<DisputeReceivedLog[]> {
    const logs = await this.chain.getLogs<{ _disputeHash: Hex }>(
      this.address,
      DISPUTE_RECEIVED_EVENT,
      fromBlock,
      toBlock
    );
    return logs.map((log) => ({
      hash: log.args._disputeHash,
      message: {
        data: log.data,
        blockNumber: log.blockNumber,
        transactionHash: log.transactionHash,
        logIndex: log.logIndex,
      },
    }));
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

  /**
   * Reads `getReceivedDispute(hash)` and the HomeGateway's own `foreignChainID()` and `foreignGateway()` (what
   * `createReceivedDispute` hashes with, never the configuration) and runs the R1 checks on the exact calldata.
   */
  async createTx(hash: Hex, messageData: Hex): Promise<MessageCheck> {
    assertDisputeHash(hash);
    const received = await this.receivedDispute(hash);
    const foreignChainId = await this.read<bigint>("foreignChainID");
    const foreignGateway = await this.read<Address>("foreignGateway");
    return checkCreateMessage({
      chainId: this.chainId,
      homeGateway: this.address,
      hash,
      messageData,
      received,
      foreignChainId,
      foreignGateway,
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
