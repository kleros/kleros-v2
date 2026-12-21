import type { Abi, AbiEvent } from "viem";
import type { Address, ChainId, Hex, TxRequest } from "../domain";

export interface TransactionReceiptView {
  hash: Hex;
  blockNumber: bigint;
  status: "success" | "reverted";
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  from: Address;
  to: Address | null;
}

export interface TransactionView {
  hash: Hex;
  nonce: number;
  from: Address;
  /** null while pending. */
  blockNumber: bigint | null;
}

/** A contract read; `blockNumber` reads the state at that block instead of the latest one. */
export interface ReadContractCall {
  address: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
  blockNumber?: bigint;
}

/**
 * One event log, decoded against the event the caller asked for. `data` and `topics` are the raw log exactly as the
 * node returned it (for an event whose only non-indexed parameter is a struct, `data` is its `abi.encode`). Nothing
 * here goes through the redactor: only error messages do.
 */
export interface ChainLog<TArgs = Record<string, unknown>> {
  eventName: string;
  args: TArgs;
  data: Hex;
  topics: readonly Hex[];
  blockNumber: bigint;
  logIndex: number;
  transactionHash: Hex;
}

/** Read-only access to one chain. One instance per configured chain; never signs. */
export interface ChainClient {
  readonly chainId: ChainId;
  getBlockNumber(): Promise<bigint>;
  /**
   * The timestamp of block `blockNumber`, in seconds (what `block.timestamp` reads in that block). Null when the node
   * does not know that block (past its own head: a load-balanced provider's backend may lag the one that answered
   * `getBlockNumber`); never a guess. Block timestamps never decrease with the block number, but several blocks may
   * share one (Arbitrum makes several blocks a second).
   */
  getBlockTimestamp(blockNumber: bigint): Promise<bigint | null>;
  getNativeBalance(address: Address): Promise<bigint>;
  getErc20Balance(token: Address, holder: Address): Promise<bigint>;
  /** "0x" when the address has no code. */
  getCode(address: Address): Promise<Hex>;
  readContract<T = unknown>(call: ReadContractCall): Promise<T>;
  /**
   * The `event` logs that `address` emitted in blocks `fromBlock` to `toBlock`, both inclusive, in chain order (block,
   * then log index). One `eth_getLogs` per call, never split: the caller chunks long ranges, since providers cap the
   * range or the result size. Throws on `fromBlock > toBlock` (before any request), on a range the node refuses, and
   * on a log with `event`'s selector as topic0 that does not decode strictly as `event` (a wrong topic count, short or
   * malformed data): such a log is never dropped or returned half-decoded. A log with another topic0, which a node
   * returns only against the filter, is not a log of `event` and is left out (viem discards it before decoding).
   *
   * A range past the node's head is not a reliable error: anvil 1.8.5 refuses it, but another node, or a
   * load-balanced provider whose backend lags the one that answered `getBlockNumber`, may return the logs up to its own
   * head with no error. A caller that moves a cursor caps `toBlock` itself (head minus confirmations) and never takes
   * a result without an error as proof that every block of the range was served.
   */
  getLogs<TArgs = Record<string, unknown>>(
    address: Address,
    event: AbiEvent,
    fromBlock: bigint,
    toBlock: bigint
  ): Promise<ChainLog<TArgs>[]>;
  /** Estimates gas as a simulation from `from`; throws with the revert reason when the call would revert. */
  estimateGas(request: TxRequest, from: Address): Promise<bigint>;
  getTransactionReceipt(hash: Hex): Promise<TransactionReceiptView | null>;
  getTransaction(hash: Hex): Promise<TransactionView | null>;
  getTransactionCount(address: Address, block: "latest" | "pending"): Promise<number>;
}

export type ChainClients = ReadonlyMap<ChainId, ChainClient>;
