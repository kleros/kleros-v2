import type { Address, Hex, OperationId, TxRequest } from "../domain";

// The fixed prefixes of a `failed` outcome's `error` for the executor's refusals before signing: nothing was signed
// and the contract never rejected the request, so a retry needs only a new attempt key. Each such error ends with
// `revertData=none`. They are not the only failures: a `failed` error without one of them is not therefore a contract
// revert (see `SubmitOutcome` "failed").

/** Shutdown, an expired wait budget, a crash before signing or an RPC failure that is not a revert ([L57], [L65]). */
export const ABORTED = "aborted:";
/** The operator gas reserve cannot pay for the transaction's gas (README "Gas reserve"). */
export const GAS_RESERVE = "gas-reserve:";
/** The gas limit the executor would sign exceeds the submit's `maxGas`. */
export const GAS_CAP = "gas-cap:";

export interface SubmitOptions {
  /**
   * `op:<operationId>:step:<step>`, with an attempt number when the step may be retried; a repeated submit with this
   * key resolves the existing record and never re-sends.
   */
  idempotencyKey: string;
  operationId: OperationId;
  /** Overrides the chain's configured confirmations. */
  confirmations?: number;
  /** How long to wait for confirmation before returning `pending`; the platform's default otherwise. */
  waitMs?: number;
  /**
   * A hard cap on the gas limit. After its own simulation and estimate, the executor refuses before signing (no fee,
   * reserve or nonce read; nothing signed) with a `failed` outcome whose error starts with `GAS_CAP` when the gas limit
   * it would sign (the estimate plus the configured buffer, or the request's own `gas`) is above it; equal passes.
   */
  maxGas?: bigint;
}

export type SubmitOutcome =
  | { status: "confirmed"; hash: Hex; blockNumber: bigint; gasUsed: bigint }
  | { status: "reverted"; hash: Hex; reason: string | null }
  /** Broadcast and not yet confirmed within the wait budget; call `resolve` later. */
  | { status: "pending"; hash: Hex }
  /** The nonce was consumed by another transaction. */
  | { status: "replaced"; hash: Hex; replacedByHash: Hex | null }
  /**
   * Never broadcast (refused before signing, or simulation or signing failed). Final for its key: a repeated submit
   * with the same key returns this stored failure without simulating or signing again, so a retry needs a new key
   * (a new attempt number). `error` always ends with `revertData=`:
   * - the executor's refusals start with `ABORTED`, `GAS_RESERVE` or `GAS_CAP` and end `revertData=none`;
   * - a contract revert of the request's simulation or gas estimate keeps its plain form and ends
   *   `revertData=0x<hex>`, or `revertData=none` when it reverted without data;
   * - every other failure before signing is plain text ending `revertData=none`: `chain <id> is not configured`, a
   *   signing error, or an error the executor did not expect in its reserve or nonce reads.
   * Only `revertData=0x<hex>` proves a contract revert. A prefix-less `revertData=none` may be an empty-data revert
   * or one of the other failures, so a loop confirms by a state read instead of taking the text as a rejection.
   */
  | { status: "failed"; error: string }
  /** Could not be determined (RPC errors, unknown hash with a consumed nonce); operator attention. */
  | { status: "unknown"; hash: Hex | null; detail: string };

export interface RecoveryReport {
  resolved: number;
  rebroadcast: number;
  /** Idempotency keys whose state could not be determined. */
  unknown: string[];
}

/**
 * Sends transactions for the single balancer EOA. Serializes nonce allocation per chain, records the signed
 * transaction in the journal before broadcasting, waits for the chain's confirmations and persists the result.
 */
export interface TxExecutor {
  readonly signer: Address;
  submit(request: TxRequest, options: SubmitOptions): Promise<SubmitOutcome>;
  /** Re-reads the chain for a recorded transaction; `undefined` for an unknown key. */
  resolve(idempotencyKey: string): Promise<SubmitOutcome | undefined>;
  /**
   * Startup: resolves every non-final record, rebroadcasts signed-but-unseen transactions whose nonce is still
   * free.
   */
  recover(): Promise<RecoveryReport>;
}
