import { encodeAbiParameters, encodeEventTopics, keccak256, toEventSelector, toHex, type AbiEvent } from "viem";
import type { Address, ChainId, Hex, TxRequest } from "../domain";
import { byChainOrder, checkLogRange, decodeChainLog, type RawLog } from "../platform/chains/logs";
import type { ChainClient, ChainLog, ReadContractCall, TransactionReceiptView, TransactionView } from "../ports";

/** A scripted read sees the whole call, `blockNumber` included (undefined for a read at the latest block). */
export type ReadCall = ReadContractCall;

type ReadScript = { match: (call: ReadCall) => boolean; result: unknown | ((call: ReadCall) => unknown) };

/** One `getLogs` call as the fake received it. */
export interface LogQuery {
  address: Address;
  eventName: string;
  fromBlock: bigint;
  toBlock: bigint;
}

/** A stored log: the raw fields a node returns, from one emitter. */
export type FakeLog = RawLog & { address: Address; blockNumber: bigint; logIndex: number; transactionHash: Hex };

export class FakeChainClient implements ChainClient {
  blockNumber = 1000n;
  readonly native = new Map<string, bigint>();
  readonly erc20 = new Map<string, bigint>();
  readonly code = new Map<string, Hex>();
  readonly receipts = new Map<Hex, TransactionReceiptView>();
  readonly transactions = new Map<Hex, TransactionView>();
  readonly nonces = new Map<string, number>();
  readonly reads: ReadScript[] = [];
  /** The logs `getLogs` serves; `emitLog` encodes one, `addRawLog` stores one as given (for example malformed). */
  readonly logs: FakeLog[] = [];
  /** Every `getLogs` call, in order, so a test can check how a caller chunks its ranges. */
  readonly logQueries: LogQuery[] = [];
  /** Runs after a range is recorded and before it is served; throw here to script a node error (a range cap). */
  beforeGetLogs: (query: LogQuery) => void = () => {};
  /**
   * What `getLogs` does with a `toBlock` past the head it serves: `refuse` throws, as anvil 1.8.5 does; `truncate`
   * returns the logs up to that head with no error, as another node or a lagging provider backend may.
   */
  pastHead: "refuse" | "truncate" = "refuse";
  /**
   * The head of the backend that answers `getLogs`, when it lags the one that answers `getBlockNumber` (a
   * load-balanced provider); undefined serves logs up to `blockNumber`.
   */
  logsHead: bigint | undefined = undefined;
  /**
   * The timestamp `getBlockTimestamp` serves for a block, in seconds; null is a block the node does not know. Unset,
   * the fake knows no block's timestamp, and a block past `blockNumber` is never known.
   */
  timestampOf: (blockNumber: bigint) => bigint | null = () => null;
  /** Every `getBlockTimestamp` call, in order. */
  readonly timestampQueries: bigint[] = [];
  estimate: (request: TxRequest, from: Address) => bigint = () => 21_000n;

  constructor(readonly chainId: ChainId) {}

  setNativeBalance(address: Address, amount: bigint): void {
    this.native.set(address.toLowerCase(), amount);
  }

  setErc20Balance(token: Address, holder: Address, amount: bigint): void {
    this.erc20.set(`${token.toLowerCase()}:${holder.toLowerCase()}`, amount);
  }

  setCode(address: Address, code: Hex = "0x6001"): void {
    this.code.set(address.toLowerCase(), code);
  }

  onRead(match: (call: ReadCall) => boolean, result: ReadScript["result"]): this {
    this.reads.push({ match, result });
    return this;
  }

  /**
   * Stores the log a node would return for `event` with `args` (by parameter name): topics and data are ABI-encoded
   * here and decoded again on read, as a real node and client do. Defaults: the current head, the next log index in
   * that block, and a transaction hash derived from both.
   */
  emitLog(
    address: Address,
    event: AbiEvent,
    args: Record<string, unknown>,
    at: { blockNumber?: bigint; logIndex?: number; transactionHash?: Hex } = {}
  ): FakeLog {
    const missing = event.inputs.filter((input) => !input.name || !(input.name in args));
    if (missing.length > 0) {
      const names = missing.map((input) => input.name || "(unnamed)").join(", ");
      throw new Error(`FakeChainClient.emitLog: ${event.name} needs every parameter by name; missing ${names}`);
    }
    const nonIndexed = event.inputs.filter((input) => !input.indexed);
    const topics = encodeEventTopics({ abi: [event], eventName: event.name, args } as never) as Hex[];
    const data = encodeAbiParameters(
      nonIndexed,
      nonIndexed.map((input) => args[input.name ?? ""])
    );
    return this.addRawLog(address, { data, topics, ...at });
  }

  /** Stores a log as given, with the same defaults as `emitLog`. */
  addRawLog(
    address: Address,
    log: { data: Hex; topics: readonly Hex[]; blockNumber?: bigint; logIndex?: number; transactionHash?: Hex }
  ): FakeLog {
    const blockNumber = log.blockNumber ?? this.blockNumber;
    const logIndex = log.logIndex ?? this.logs.filter((stored) => stored.blockNumber === blockNumber).length;
    const transactionHash = log.transactionHash ?? keccak256(toHex(`fake-log:${blockNumber}:${logIndex}`));
    const stored: FakeLog = {
      address,
      data: log.data,
      topics: [...log.topics],
      blockNumber,
      logIndex,
      transactionHash,
    };
    this.logs.push(stored);
    return stored;
  }

  async getBlockNumber(): Promise<bigint> {
    return this.blockNumber;
  }

  async getBlockTimestamp(blockNumber: bigint): Promise<bigint | null> {
    this.timestampQueries.push(blockNumber);
    if (blockNumber < 0n || blockNumber > this.blockNumber) return null;
    return this.timestampOf(blockNumber);
  }

  async getNativeBalance(address: Address): Promise<bigint> {
    return this.native.get(address.toLowerCase()) ?? 0n;
  }

  async getErc20Balance(token: Address, holder: Address): Promise<bigint> {
    return this.erc20.get(`${token.toLowerCase()}:${holder.toLowerCase()}`) ?? 0n;
  }

  async getCode(address: Address): Promise<Hex> {
    return this.code.get(address.toLowerCase()) ?? "0x";
  }

  async readContract<T = unknown>(call: ReadCall): Promise<T> {
    if (call.blockNumber !== undefined && call.blockNumber > this.blockNumber) {
      throw new Error(
        `FakeChainClient(${this.chainId}): block ${call.blockNumber} is beyond the head ${this.blockNumber}`
      );
    }
    const script = this.reads.find((r) => r.match(call));
    if (!script)
      throw new Error(`FakeChainClient(${this.chainId}): no read scripted for ${call.functionName} at ${call.address}`);
    return (
      typeof script.result === "function" ? (script.result as (c: ReadCall) => unknown)(call) : script.result
    ) as T;
  }

  /**
   * Mirrors a node: an inverted range throws before the request; a range past the head it serves (`logsHead`, else
   * `blockNumber`) is refused as anvil 1.8.5 does, or with `pastHead = "truncate"` served up to that head silently.
   */
  async getLogs<TArgs = Record<string, unknown>>(
    address: Address,
    event: AbiEvent,
    fromBlock: bigint,
    toBlock: bigint
  ): Promise<ChainLog<TArgs>[]> {
    checkLogRange(fromBlock, toBlock);
    const query: LogQuery = { address, eventName: event.name, fromBlock, toBlock };
    this.logQueries.push(query);
    this.beforeGetLogs(query);
    const head = this.logsHead ?? this.blockNumber;
    if (toBlock > head && this.pastHead === "refuse") {
      throw new Error(`FakeChainClient(${this.chainId}): block ${toBlock} is beyond the head ${head}`);
    }
    const lastServed = toBlock < head ? toBlock : head;
    const selector = toEventSelector(event);
    return this.logs
      .filter(
        (log) =>
          log.address.toLowerCase() === address.toLowerCase() &&
          log.topics[0] === selector &&
          log.blockNumber >= fromBlock &&
          log.blockNumber <= lastServed
      )
      .map((log) => decodeChainLog<TArgs>(event, log))
      .sort(byChainOrder);
  }

  async estimateGas(request: TxRequest, from: Address): Promise<bigint> {
    return this.estimate(request, from);
  }

  async getTransactionReceipt(hash: Hex): Promise<TransactionReceiptView | null> {
    return this.receipts.get(hash) ?? null;
  }

  async getTransaction(hash: Hex): Promise<TransactionView | null> {
    return this.transactions.get(hash) ?? null;
  }

  async getTransactionCount(address: Address, _: "latest" | "pending"): Promise<number> {
    return this.nonces.get(address.toLowerCase()) ?? 0;
  }
}
