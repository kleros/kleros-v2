import type { Address, Hex, OperationId, PairId } from "./types";

/**
 * The journal's per-dispute servicing state (SPEC R1, step S5): one row per foreign dispute ID of a pair, which the
 * foreign-ID probe indexes (`ForeignGateway.disputeIDtoHash`, IDs from 1 with no gaps). The dispute lane owns every
 * transition; the journal only stores the row and keeps the few rules below.
 */

/** The three gateway calls the bot services (D-C): `createReceivedDispute`, `executeRuling`, `sendCreationFailure`. */
export type DisputeAction = "create" | "execute" | "failure";

export const DISPUTE_ACTIONS: readonly DisputeAction[] = ["create", "execute", "failure"];

/**
 * Where a dispute stands for the lane (plan §3.5). Stored as plain text, so adding a stage here needs no migration.
 * - `not-relayed`: the foreign dispute is not relayed to the home chain yet (F0).
 * - `awaiting-delivery`: relayed, not received by the HomeGateway yet; the external relayer's job (H0).
 * - `received`: received, neither created nor failed: the create is due (H1).
 * - `waiting-funds`: the create reverts `InsufficientFunds`; never failed for funding (D-B).
 * - `failure-due`: received, not created, past `receivedAt + creationTimeout` (R7).
 * - `created`: created on the arbitrator, waiting for its ruling (H2).
 * - `creation-failed`: the creation failure was sent home and is in flight to the foreign chain (H3).
 * - `ruled`: the foreign chain has the ruling or the failure and it is not executed: `executeRuling` is due.
 * - `refund-owed`: executed after a creation failure; the refund is not claimed yet (`pendingRefunds(id) != 0`).
 * - `done`: nothing left to service.
 * - `parked`: the lane stopped servicing it; `parkedReason` says why.
 */
export const DISPUTE_STAGES = [
  "not-relayed",
  "awaiting-delivery",
  "received",
  "waiting-funds",
  "failure-due",
  "created",
  "creation-failed",
  "ruled",
  "refund-owed",
  "done",
  "parked",
] as const;

export type DisputeStage = (typeof DISPUTE_STAGES)[number];

/**
 * The delivered message: `abi.encode(DisputeMessage)` exactly as the HomeGateway's `DisputeReceived` log carried it,
 * and where that log is, so it can be fetched again (R1). The bytes are stored as given and never pass through the
 * redactor: a redacted `https://` `templateUri` would hash differently and the create would revert `UnexpectedMessage`.
 */
export interface DisputeMessageRecord {
  data: Hex;
  blockNumber: bigint;
  transactionHash: Hex;
  logIndex: number;
}

/** The gas one action's receipts cost: the sum of `gasUsed`, and of `gasUsed × effectiveGasPrice` in wei (R11). */
export interface DisputeGas {
  gasUsed: bigint;
  spentWei: bigint;
}

/** What the probe reads for a new foreign dispute ID: its hash and `disputeHashtoDisputeData(hash)`. */
export interface NewDisputeRecord {
  pairId: PairId;
  /** The ForeignGateway's dispute ID (1, 2, ...). */
  foreignId: bigint;
  /** `ForeignGateway.disputeIDtoHash(foreignId)`, the dispute hash both gateways use. */
  hash: Hex;
  arbitrable: Address;
  feeToken: Address;
  feesForJurors: bigint;
  relayed: boolean;
  stage: DisputeStage;
}

export interface DisputeRecord extends NewDisputeRecord {
  /** `HomeGateway.getReceivedDispute(hash)`: when Yaru delivered it, in home-chain seconds; 0 until then. */
  receivedAt: bigint;
  homeCreated: boolean;
  /** `sendCreationFailure` ran on the home chain. */
  homeCreationFailed: boolean;
  message: DisputeMessageRecord | null;
  /** The foreign `DisputeData.ruled`: the ruling, or the creation failure, is received from the home chain. */
  ruled: boolean;
  /** The foreign `ReceivedRuling.creationFailed`. */
  foreignCreationFailed: boolean;
  /** The foreign `ReceivedRuling.executed`. */
  executed: boolean;
  /** `ForeignGateway.pendingRefunds(foreignId) != 0`. */
  refundPending: boolean;
  /**
   * The bot clock time it first saw this dispute's refund owed (R9, D-E). Set once: no update changes it. Only
   * `resetDispute`, when the foreign ID now holds another dispute, starts the row over without it.
   */
  owedSince: Date | null;
  /** Failed attempts per action, for backoff and give-up (R8); refusals before signing need not count. */
  attempts: Record<DisputeAction, number>;
  /** The lane leaves the row alone until then; null means at once. */
  nextCheckAt: Date | null;
  /** The classifier's label for the last outcome (redacted, like every free text). */
  lastClass: string | null;
  /** Redacted. */
  lastError: string | null;
  /** The operation of the action in flight, if any (R6: never a create and a failure at once). */
  openOperationId: OperationId | null;
  /** Redacted. Set with stage `parked`. */
  parkedReason: string | null;
  /** Per action, so home gas (create, failure) and foreign gas (execute) stay apart. */
  gas: Record<DisputeAction, DisputeGas>;
  createdAt: Date;
  updatedAt: Date;
}

/** Fields left out stay as they are; `null` clears a nullable field. */
export interface DisputeUpdate {
  relayed?: boolean;
  receivedAt?: bigint;
  homeCreated?: boolean;
  homeCreationFailed?: boolean;
  message?: DisputeMessageRecord | null;
  ruled?: boolean;
  foreignCreationFailed?: boolean;
  executed?: boolean;
  refundPending?: boolean;
  /**
   * Set once: ignored when the row already has one, so no update restarts a refund's age (D-E). Only `resetDispute`,
   * when the foreign ID now holds another dispute, starts the row over, `owedSince` included.
   */
  owedSince?: Date;
  stage?: DisputeStage;
  nextCheckAt?: Date | null;
  lastClass?: string | null;
  lastError?: string | null;
  openOperationId?: OperationId | null;
  parkedReason?: string | null;
  /** Sets these counters (e.g. back to 0); applied before `incrementAttempts`. */
  attempts?: Partial<Record<DisputeAction, number>>;
  /** Adds one to this action's counter inside the journal's write. */
  incrementAttempts?: DisputeAction;
  /** Adds one receipt to this action's gas record. Not idempotent: add each receipt once. */
  addGas?: { action: DisputeAction; gasUsed: bigint; effectiveGasPrice: bigint };
}

/** Rows in order of pair, then foreign ID (numeric). */
export interface DisputeFilter {
  pairId?: PairId;
  stage?: DisputeStage | DisputeStage[];
  /**
   * Matched ignoring case. Within one ForeignGateway the hash commits to the foreign dispute ID
   * (`_computeDisputeHash`), so a pair holds at most one row per hash; the same hash can only appear on another pair
   * that shares the gateway.
   */
  hash?: Hex;
  /** Only rows whose `nextCheckAt` is null or at or before this time. */
  dueBy?: Date;
  /** Only rows whose foreign ID is above this one (to page through a pair). */
  afterForeignId?: bigint;
  limit?: number;
}

/**
 * Per-pair cursors the dispute lane keeps in the journal:
 * - `probe`: the next foreign dispute ID the probe reads;
 * - `home-log`: the first home block the next `DisputeReceived` scan reads.
 * Absent until first set; the lane then starts at 1 and at `homeStartBlock`.
 */
export type DisputeCursorName = "probe" | "home-log";

const MAX_FOREIGN_ID = 2n ** 63n - 1n;
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
/** `disputeIDtoHash` of an ID the ForeignGateway does not have: no dispute, so never a row's hash. */
const ZERO_HASH = /^0x0{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function invalid(what: string, value: unknown): never {
  throw new Error(`invalid dispute record: ${what} ${typeof value === "bigint" ? value.toString() : String(value)}`);
}

function checkCount(what: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) invalid(what, value);
}

function checkAction(what: string, value: DisputeAction): void {
  if (!DISPUTE_ACTIONS.includes(value)) invalid(what, value);
}

function checkAmount(what: string, value: bigint): void {
  if (typeof value !== "bigint" || value < 0n) invalid(what, value);
}

/**
 * The chain values stored without the redactor (the hash, the addresses, the message bytes and locator, the amounts
 * and counts) and the stage are checked to be what they claim, so they can never carry free text. `pairId` (from
 * the configuration) and `openOperationId` (the journal's own id) are stored as given, as an operation's are. The
 * hash is never zero: that is the ForeignGateway's answer for an ID it does not have, not a dispute.
 */
function checkRecord(record: DisputeRecord): void {
  // IDs start at 1; the SQLite journal keeps them in a 64-bit integer column (ordered numerically).
  if (typeof record.foreignId !== "bigint" || record.foreignId < 1n || record.foreignId > MAX_FOREIGN_ID) {
    invalid("foreignId", record.foreignId);
  }
  if (!(DISPUTE_STAGES as readonly string[]).includes(record.stage)) invalid("stage", record.stage);
  if (!BYTES32.test(record.hash) || ZERO_HASH.test(record.hash)) invalid("hash", record.hash);
  if (!ADDRESS.test(record.arbitrable)) invalid("arbitrable", record.arbitrable);
  if (!ADDRESS.test(record.feeToken)) invalid("feeToken", record.feeToken);
  checkAmount("feesForJurors", record.feesForJurors);
  checkAmount("receivedAt", record.receivedAt);
  if (record.message) {
    if (!HEX_BYTES.test(record.message.data)) invalid("message.data", record.message.data);
    checkAmount("message.blockNumber", record.message.blockNumber);
    if (!BYTES32.test(record.message.transactionHash)) {
      invalid("message.transactionHash", record.message.transactionHash);
    }
    checkCount("message.logIndex", record.message.logIndex);
  }
  for (const action of DISPUTE_ACTIONS) {
    checkCount(`attempts.${action}`, record.attempts[action]);
    checkAmount(`gas.${action}.gasUsed`, record.gas[action].gasUsed);
    checkAmount(`gas.${action}.spentWei`, record.gas[action].spentWei);
  }
  if (record.openOperationId !== null && typeof record.openOperationId !== "string") {
    invalid("openOperationId", record.openOperationId);
  }
}

function zeroAttempts(): Record<DisputeAction, number> {
  return { create: 0, execute: 0, failure: 0 };
}

function zeroGas(): Record<DisputeAction, DisputeGas> {
  return {
    create: { gasUsed: 0n, spentWei: 0n },
    execute: { gasUsed: 0n, spentWei: 0n },
    failure: { gasUsed: 0n, spentWei: 0n },
  };
}

const copyDate = (date: Date | null): Date | null => (date === null ? null : new Date(date.getTime()));

/** A deep copy: the journal never shares a mutable object with a caller. */
export function copyDisputeRecord(record: DisputeRecord): DisputeRecord {
  return {
    ...record,
    message: record.message && { ...record.message },
    owedSince: copyDate(record.owedSince),
    attempts: { ...record.attempts },
    nextCheckAt: copyDate(record.nextCheckAt),
    gas: {
      create: { ...record.gas.create },
      execute: { ...record.gas.execute },
      failure: { ...record.gas.failure },
    },
    createdAt: new Date(record.createdAt.getTime()),
    updatedAt: new Date(record.updatedAt.getTime()),
  };
}

/** A fresh row for what the probe read: nothing received, no message, no attempt, no gas. */
export function newDisputeRecord(input: NewDisputeRecord, at: Date): DisputeRecord {
  const record: DisputeRecord = {
    pairId: input.pairId,
    foreignId: input.foreignId,
    hash: input.hash,
    arbitrable: input.arbitrable,
    feeToken: input.feeToken,
    feesForJurors: input.feesForJurors,
    relayed: input.relayed,
    stage: input.stage,
    receivedAt: 0n,
    homeCreated: false,
    homeCreationFailed: false,
    message: null,
    ruled: false,
    foreignCreationFailed: false,
    executed: false,
    refundPending: false,
    owedSince: null,
    attempts: zeroAttempts(),
    nextCheckAt: null,
    lastClass: null,
    lastError: null,
    openOperationId: null,
    parkedReason: null,
    gas: zeroGas(),
    createdAt: new Date(at.getTime()),
    updatedAt: new Date(at.getTime()),
  };
  checkRecord(record);
  return record;
}

/** The row after `update` at `at`; `current` is left unchanged. Throws on a value that fails the checks. */
export function applyDisputeUpdate(current: DisputeRecord, update: DisputeUpdate, at: Date): DisputeRecord {
  const next = copyDisputeRecord(current);
  if (update.relayed !== undefined) next.relayed = update.relayed;
  if (update.receivedAt !== undefined) next.receivedAt = update.receivedAt;
  if (update.homeCreated !== undefined) next.homeCreated = update.homeCreated;
  if (update.homeCreationFailed !== undefined) next.homeCreationFailed = update.homeCreationFailed;
  if (update.message !== undefined) next.message = update.message && { ...update.message };
  if (update.ruled !== undefined) next.ruled = update.ruled;
  if (update.foreignCreationFailed !== undefined) next.foreignCreationFailed = update.foreignCreationFailed;
  if (update.executed !== undefined) next.executed = update.executed;
  if (update.refundPending !== undefined) next.refundPending = update.refundPending;
  if (update.owedSince !== undefined && next.owedSince === null) next.owedSince = new Date(update.owedSince.getTime());
  if (update.stage !== undefined) next.stage = update.stage;
  if (update.nextCheckAt !== undefined) next.nextCheckAt = copyDate(update.nextCheckAt);
  if (update.lastClass !== undefined) next.lastClass = update.lastClass;
  if (update.lastError !== undefined) next.lastError = update.lastError;
  if (update.openOperationId !== undefined) next.openOperationId = update.openOperationId;
  if (update.parkedReason !== undefined) next.parkedReason = update.parkedReason;
  if (update.attempts) {
    for (const action of DISPUTE_ACTIONS) {
      const value = update.attempts[action];
      if (value !== undefined) next.attempts[action] = value;
    }
  }
  if (update.incrementAttempts !== undefined) {
    checkAction("incrementAttempts", update.incrementAttempts);
    next.attempts[update.incrementAttempts] += 1;
  }
  if (update.addGas) {
    const { action, gasUsed, effectiveGasPrice } = update.addGas;
    checkAction("addGas.action", action);
    checkAmount("addGas.gasUsed", gasUsed);
    checkAmount("addGas.effectiveGasPrice", effectiveGasPrice);
    next.gas[action] = {
      gasUsed: next.gas[action].gasUsed + gasUsed,
      spentWei: next.gas[action].spentWei + gasUsed * effectiveGasPrice,
    };
  }
  next.updatedAt = new Date(at.getTime());
  checkRecord(next);
  return next;
}

/** Throws on a `limit` that is not a whole number of at least 0. */
export function checkDisputeFilter(filter: DisputeFilter): void {
  if (filter.limit !== undefined && (!Number.isSafeInteger(filter.limit) || filter.limit < 0)) {
    throw new Error(`invalid dispute filter: limit ${filter.limit}`);
  }
}

/** Throws on a cursor value below 0. */
export function checkDisputeCursor(name: DisputeCursorName, value: bigint): void {
  if (typeof value !== "bigint" || value < 0n) throw new Error(`invalid dispute cursor ${name}: ${String(value)}`);
}
