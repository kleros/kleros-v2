import type { PairConfig } from "../config/schema";
import {
  DISPUTE_STAGES,
  type DisputeAction,
  type DisputeRecord,
  type DisputeUpdate,
  type Hex,
  type JsonValue,
  type Loop,
  type Notification,
  type Operation,
  type OperationKind,
  type TickContext,
  type TickResult,
  type TxRequest,
} from "../domain";
import { checkGatewayVersions } from "../gateway/versionGate";
import {
  DuplicateDispute,
  type ChainClient,
  type CorePorts,
  type ForeignDisputeGateway,
  type ForeignDisputeState,
  type GatewayVersionGate,
  type HomeDisputeGateway,
  type HomeReceivedDispute,
  type SubmitOutcome,
} from "../ports";
import {
  classify,
  type CallOutcome,
  type ClassAction,
  type Classification,
  type DisputeClass,
  type ForeignStateView,
  type HomeStateView,
} from "./classify";
import type { PairDisputeConfig } from "./config";
import {
  factStage,
  FOREIGN_STAGES,
  HOME_STAGES,
  legOf,
  nextStage,
  parkedAction,
  parkedReason,
  type DisputeFacts,
  type StageConclusion,
} from "./stage";

/**
 * The dispute lane of one pair (SPEC S7: R1-R6, R8, R10-R12). Two loops share it:
 *
 * - `dispute:<pair>:foreign`, on the foreign chain: the foreign-ID probe (`disputeIDtoHash` from 1, no gaps, read at
 *   a confirmed block) records a row per dispute; it follows `relayed`, the ruling, `executed` and the refund, resets a
 *   row whose ID now holds another dispute (a reorg), and services `executeRuling`;
 * - `dispute:<pair>:home`, on the home chain: the `DisputeReceived` scan stores each dispute's delivered message
 *   (exact bytes and log locator, never redacted); it follows `receivedAt`, `created` and `creationFailed`, services
 *   `createReceivedDispute`, and marks a dispute `failure-due` once its creation timeout passed on chain time.
 *
 * `sendCreationFailure` is never sent in this run: a read-only simulation of it only tells the chain's time.
 *
 * Every call is read, then pre-simulated from the bot's EOA (`ChainClient.estimateGas`, which records nothing), then
 * checked against the soft gas cap, and only then submitted, as one operation per attempt whose key carries the
 * attempt number, with the same cap as the executor's `maxGas`. Whether someone else did it is decided by a state read
 * (R6), never by a revert selector. The lane marks an operation `attention` only on a `replaced` or `unknown` outcome
 * (R4); everything else is backoff, the `dispute:<pair>` observation and notifications that fire once.
 */

const OPERATION_KINDS: Readonly<Record<DisputeAction, OperationKind>> = {
  create: "dispute-creation",
  execute: "ruling-execution",
  failure: "creation-failure",
};

const FUNCTION_NAMES = {
  create: "createReceivedDispute",
  execute: "executeRuling",
  failure: "sendCreationFailure",
} as const satisfies Record<DisputeAction, string>;

/** Rechecks (the state and an outcome disagree) of one call before the lane backs off and warns instead. */
export const MAX_RECHECKS = 5;
/** The waiting-for-funds critical past the deadline is raised again after this long while it lasts (R7, D-B). */
export const WAITING_FUNDS_REMINDER_MS = 86_400_000;
/** Capped lists in the observations. */
const LIST_CAP = 20;
const UNKNOWN_CAP = 50;
/** The row's `lastClass` while another account's effect is seen at the head and not yet at the confirmed block. */
export const UNCONFIRMED = "unconfirmed";
/** The classes of a call not sent for its gas cap: the soft cap (the lane's estimate) or the hard one (`gas-cap:`). */
const OVER_CAP_CLASSES: readonly string[] = ["over-soft-cap", "gas-cap"];
/**
 * Create classes that show funds no longer block it: a pre-simulation passed (ready, a cap skip after it, the
 * executor's `gas-cap:` after its own), or the court reverted with a decoded reason. A revert with no data, or data
 * that does not decode, proves nothing (a node that strips revert data hides `InsufficientFunds` that way).
 */
const FUNDS_SHOWN: readonly DisputeClass[] = [
  "ready",
  "over-soft-cap",
  "gas-cap",
  "court-reverted",
  "court-reverted-unnamed",
];

/** `estimate * (100 + percent) / 100` rounded up: the executor's own gas-limit buffer (executor.ts `withBuffer`). */
export function bufferedGas(estimate: bigint, percent: number): bigint {
  return (estimate * BigInt(100 + percent) + 99n) / 100n;
}

/** The key of an attempt: a key that produced a `failed` outcome is never reused, since each attempt is new (R3). */
export function submitKey(operationId: string, action: DisputeAction, attempt: number): string {
  return `op:${operationId}:step:${action}:a${attempt}`;
}

/** What the operation of one attempt carries. */
interface DisputeOperationPayload {
  foreignId: bigint;
  hash: Hex;
  action: DisputeAction;
}

/** The operation's step payload. */
interface DisputeStep {
  key: string;
  attempt: number;
  hash: Hex | null;
}

interface WaitingEntry {
  requiredWei: bigint;
  since: string;
  pastDeadline: boolean;
}

/** The home loop's memory, kept in its `dispute:<pair>:home` observation across ticks and restarts. */
interface HomeMemory {
  /** Rows the create left waiting for funds (D-B), by foreign ID: the demand the refill reads (R9). */
  waiting: Record<string, WaitingEntry>;
  waitingWarned: boolean;
  overdueAlertAt: string | null;
  /**
   * R10: deliveries for no relayed foreign dispute, each notified once (`count`: criticals raised). Their bytes are
   * withheld; an entry whose dispute later shows relayed is read again from its block and leaves the list.
   */
  unknown: { count: number; recent: Array<{ hash: Hex; blockNumber: bigint }> };
  lastScan: { fromBlock: bigint; toBlock: bigint } | null;
}

/** What a settle needs besides the outcome: the home loop's memory and whether the create is past its deadline. */
interface SettleContext {
  memory?: HomeMemory;
  pastDeadline: boolean;
}

export interface DisputeLaneDeps {
  pair: PairConfig;
  config: PairDisputeConfig;
  supportedVersions: readonly string[];
  home: HomeDisputeGateway;
  foreign: ForeignDisputeGateway;
  homeChain: ChainClient;
  foreignChain: ChainClient;
  /** Depth of the scan and the probe (the head counts as one): `config.confirmations`, else each chain's own. */
  homeConfirmations: number;
  foreignConfirmations: number;
  /** The executor's `gasLimitBufferPercent`, so the soft cap and the executor's `maxGas` check agree. */
  gasLimitBufferPercent: number;
}

export type DisputeLanePorts = Pick<CorePorts, "journal" | "executor" | "notifier" | "logger" | "clock">;

/** One tick's tally. */
class Work {
  submits = 0;
  acted = 0;
  deferred = 0;
  readonly errors: string[] = [];
  readonly notes: string[] = [];
  rows = 0;
  failedRows = 0;

  result(leg: "home" | "foreign"): TickResult {
    const tail = [...this.notes, ...this.errors].join("; ");
    const summary = `${leg}: ${this.rows} rows, ${this.submits} submitted${tail ? `; ${tail}` : ""}`;
    if (this.errors.length > 0 && this.acted === 0 && (this.rows === 0 || this.failedRows === this.rows)) {
      return { status: "failed", summary };
    }
    if (this.acted > 0) return { status: "acted", summary };
    if (this.deferred > 0 || this.errors.length > 0) return { status: "deferred", summary };
    return { status: "idle", summary };
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sameHash = (a: Hex, b: Hex) => a.toLowerCase() === b.toLowerCase();
const toJson = (value: unknown) => value as JsonValue;

function homeFacts(
  received: HomeReceivedDispute
): Pick<DisputeFacts, "receivedAt" | "homeCreated" | "homeCreationFailed"> {
  return {
    receivedAt: received.receivedAt,
    homeCreated: received.created,
    homeCreationFailed: received.creationFailed,
  };
}

function foreignFacts(
  state: ForeignDisputeState
): Pick<DisputeFacts, "relayed" | "ruled" | "foreignCreationFailed" | "executed" | "refundPending"> {
  return {
    relayed: state.data.relayed,
    ruled: state.data.ruled,
    foreignCreationFailed: state.ruling.creationFailed,
    executed: state.ruling.executed,
    refundPending: state.refundPending,
  };
}

const homeView = (received: HomeReceivedDispute): HomeStateView => ({
  receivedAt: received.receivedAt,
  created: received.created,
  creationFailed: received.creationFailed,
});

const foreignView = (state: ForeignDisputeState): ForeignStateView => ({
  ruled: state.data.ruled,
  executed: state.ruling.executed,
});

/** The state read after an outcome, with the facts it gives the row; null when the read failed. */
type StateRead =
  | { action: "create" | "failure"; view: HomeStateView; facts: Partial<DisputeFacts> }
  | { action: "execute"; view: ForeignStateView; facts: Partial<DisputeFacts> };

export class DisputeLane {
  readonly pairId: string;
  readonly homeLoop: Loop;
  readonly foreignLoop: Loop;
  private gateResult: GatewayVersionGate | null = null;
  /** Consecutive rechecks per call and dispute (`<action>:<foreignId>`); in memory, so a restart starts them over. */
  private readonly rechecks = new Map<string, number>();
  /** Where each loop's round-robin over its due rows resumes. */
  private readonly pages: Record<"home" | "foreign", bigint | undefined> = { home: undefined, foreign: undefined };
  private creationTimeout: bigint | null = null;

  constructor(
    private readonly ports: DisputeLanePorts,
    private readonly deps: DisputeLaneDeps
  ) {
    this.pairId = deps.pair.id;
    this.homeLoop = { id: `dispute:${this.pairId}:home`, tick: (ctx) => this.tickHome(ctx) };
    this.foreignLoop = { id: `dispute:${this.pairId}:foreign`, tick: (ctx) => this.tickForeign(ctx) };
  }

  private get config(): PairDisputeConfig {
    return this.deps.config;
  }

  private get summaryKey(): string {
    return `dispute:${this.pairId}`;
  }

  private get homeKey(): string {
    return `dispute:${this.pairId}:home`;
  }

  private now(): Date {
    return this.ports.clock.now();
  }

  private later(ms: number): Date {
    return new Date(this.now().getTime() + ms);
  }

  // ---- ticks ---------------------------------------------------------------------------------------------------

  private async tickHome(ctx?: TickContext): Promise<TickResult> {
    const gate = await this.gate();
    if (gate.status === "unreadable") return { status: "failed", summary: gate.detail };
    if (gate.status === "unsupported") return { status: "suspended", summary: `dispute lane off: ${gate.detail}` };
    const work = new Work();
    const memory = await this.homeMemory();
    this.creationTimeout = null;
    await this.sweepOperations("create", work);
    try {
      await this.recoverUnknown(memory, work);
      await this.scanLogs(memory, work);
    } catch (error) {
      work.errors.push(`log scan: ${message(error)}`);
      this.ports.logger.warn("dispute log scan failed", { pairId: this.pairId, error });
    }
    for (const row of await this.dueRows("home")) {
      if (ctx?.signal.aborted) break;
      work.rows += 1;
      try {
        await this.serviceHome(row, memory, work);
      } catch (error) {
        work.failedRows += 1;
        work.errors.push(`#${row.foreignId}: ${message(error)}`);
        this.ports.logger.warn("dispute home step failed", { pairId: this.pairId, foreignId: row.foreignId, error });
      }
    }
    await this.pruneWaiting(memory);
    await this.notifyWaiting(memory);
    await this.ports.journal.recordObservation(this.homeKey, toJson(memory), this.now());
    await this.publishSummary(memory);
    return work.result("home");
  }

  private async tickForeign(ctx?: TickContext): Promise<TickResult> {
    const gate = await this.gate();
    if (gate.status === "unreadable") return { status: "failed", summary: gate.detail };
    if (gate.status === "unsupported") return { status: "suspended", summary: `dispute lane off: ${gate.detail}` };
    const work = new Work();
    await this.sweepOperations("execute", work);
    try {
      await this.probe(work);
    } catch (error) {
      work.errors.push(`probe: ${message(error)}`);
      this.ports.logger.warn("dispute probe failed", { pairId: this.pairId, error });
    }
    for (const row of await this.dueRows("foreign")) {
      if (ctx?.signal.aborted) break;
      work.rows += 1;
      try {
        await this.serviceForeign(row, work);
      } catch (error) {
        work.failedRows += 1;
        work.errors.push(`#${row.foreignId}: ${message(error)}`);
        this.ports.logger.warn("dispute foreign step failed", { pairId: this.pairId, foreignId: row.foreignId, error });
      }
    }
    await this.publishSummary(await this.homeMemory());
    return work.result("foreign");
  }

  /**
   * R2: both gateways' `version()` in `supportedGatewayVersions`, read once per process. An unreadable answer is read
   * again next tick and changes nothing; an unsupported one turns the pair's lane off, with one critical.
   */
  private async gate(): Promise<GatewayVersionGate> {
    if (this.gateResult) return this.gateResult;
    const result = await checkGatewayVersions(this.deps.home, this.deps.foreign, this.deps.supportedVersions);
    if (result.status === "unreadable") return result;
    this.gateResult = result;
    if (result.status === "unsupported") {
      const prior = (await this.observation(this.summaryKey)) as {
        versionGate?: { status?: unknown; detail?: unknown };
      };
      if (prior?.versionGate?.status !== "unsupported" || prior.versionGate.detail !== result.detail) {
        await this.notify({
          severity: "critical",
          title: `The dispute lane of ${this.pairId} is off: unsupported gateway version`,
          body:
            `${result.detail}. No dispute of this pair is serviced (no createReceivedDispute, no executeRuling); ` +
            "the refill and the reporter funding go on as before.",
          dedupKey: `dispute:${this.pairId}:version`,
          action:
            "Point the pair at gateways of a supported version (fresh proxies), or disable dispute servicing for it; " +
            "the gate is read again at the next start.",
        });
      }
      await this.publishSummary(await this.homeMemory());
    }
    return result;
  }

  // ---- foreign: probe, follow, execute -------------------------------------------------------------------------

  /** New foreign dispute IDs, from the cursor, at a confirmed block; stops at the first ID with no dispute. */
  private async probe(work: Work): Promise<void> {
    const { journal } = this.ports;
    const head = await this.deps.foreignChain.getBlockNumber();
    const at = head - BigInt(this.deps.foreignConfirmations) + 1n;
    if (at < 0n) return;
    let next = (await journal.getDisputeCursor(this.pairId, "probe")) ?? 1n;
    for (let i = 0; i < this.config.maxProbePerTick; i++) {
      const state = await this.deps.foreign.readDispute(next, at);
      if (!state) break;
      if (await this.recordProbed(state)) work.acted += 1;
      next += 1n;
      await journal.setDisputeCursor(this.pairId, "probe", next);
    }
  }

  private async recordProbed(state: ForeignDisputeState): Promise<boolean> {
    const facts = foreignFacts(state);
    const stage = factStage({ ...facts, receivedAt: 0n, homeCreated: false, homeCreationFailed: false });
    try {
      await this.ports.journal.recordDispute({
        pairId: this.pairId,
        foreignId: state.foreignId,
        hash: state.hash,
        arbitrable: state.data.arbitrable,
        feeToken: state.data.feeToken,
        feesForJurors: state.data.feesForJurors,
        relayed: state.data.relayed,
        stage,
      });
    } catch (error) {
      // Recorded before a crash that left the cursor behind: the row's own refresh checks its hash.
      if (error instanceof DuplicateDispute) return false;
      throw error;
    }
    if (facts.ruled || facts.executed || facts.refundPending) {
      await this.ports.journal.updateDispute(this.pairId, state.foreignId, facts);
    }
    this.ports.logger.info("dispute found", { pairId: this.pairId, foreignId: state.foreignId, stage });
    return true;
  }

  private async serviceForeign(row: DisputeRecord, work: Work): Promise<void> {
    if (row.openOperationId) {
      const continued = await this.continueOperation(row, work);
      if (continued.busy) return;
      row = continued.row;
    }
    const state = await this.deps.foreign.readDispute(row.foreignId);
    if (!state || !sameHash(state.hash, row.hash)) return this.reorged(row, state, work);
    const facts = foreignFacts(state);
    if (facts.executed && !row.executed && !(await this.isFinal(row, "execute"))) {
      // Executed at the head by someone else: the row closes once that is as deep as the probe reads, and nothing is
      // sent meanwhile (the head says it is done).
      await this.holdUnconfirmed(row, "execute", work);
      return;
    }
    const merged = { ...row, ...facts };
    const base = factStage(merged);
    const attention = row.openOperationId !== null;
    const parked = row.stage === "parked" && parkedAction(row) === "execute";
    if (base !== "ruled" || attention || parked) {
      const stage = nextStage(merged);
      const update: DisputeUpdate = { ...facts, stage, nextCheckAt: this.followUp(stage) };
      // R4: the chain shows it done, so the row closes; the operation stays in attention for the operator.
      if (attention && base !== "ruled") update.openOperationId = null;
      await this.ports.journal.updateDispute(this.pairId, row.foreignId, update);
      return;
    }
    const allowed = this.config.executeRuling.arbitrables;
    if (allowed !== "any" && !allowed.some((address) => address.toLowerCase() === row.arbitrable.toLowerCase())) {
      await this.ports.journal.updateDispute(this.pairId, row.foreignId, {
        ...facts,
        stage: "ruled",
        lastClass: "not-allowlisted",
        lastError: `executeRuling: the arbitrable ${row.arbitrable} is not in dispute.executeRuling.arbitrables`,
        nextCheckAt: this.later(this.config.executeRuling.recheckMs),
      });
      return;
    }
    if (work.submits >= this.config.maxSubmitsPerTick) {
      await this.ports.journal.updateDispute(this.pairId, row.foreignId, { ...facts, stage: "ruled" });
      work.deferred += 1;
      return;
    }
    const current = await this.ports.journal.updateDispute(this.pairId, row.foreignId, { ...facts, stage: "ruled" });
    const request = this.deps.foreign.executeRulingTx(row.foreignId);
    const outcome = await this.simulate(this.deps.foreignChain, request, "execute");
    const after: StateRead | null =
      outcome.kind === "simulated"
        ? { action: "execute", view: foreignView(state), facts }
        : await this.readState(current, "execute");
    const verdict = classify("execute", outcome, { foreign: after ? (after.view as ForeignStateView) : null });
    if (verdict.action === "submit") {
      await this.submitNew(current, "execute", request, work);
      return;
    }
    await this.conclude(current, "execute", verdict, after, { work });
  }

  /**
   * How soon a followed row is read again: a given-up execution and an owed refund slowly; a dispute its arbitrable
   * has not relayed yet hourly at most (the scan wakes it when its message arrives); the rest every tick.
   */
  private followUp(stage: DisputeRecord["stage"]): Date | null {
    if (stage === "parked" || stage === "refund-owed") return this.later(this.config.executeRuling.recheckMs);
    if (stage === "not-relayed") return this.later(this.config.backoff.maxMs);
    return null;
  }

  /** R1: the ID no longer holds the row's dispute. Another one: the row starts over. None: warn and read again. */
  private async reorged(row: DisputeRecord, state: ForeignDisputeState | null, work: Work): Promise<void> {
    const { journal } = this.ports;
    work.deferred += 1;
    if (!state) {
      if (row.lastClass !== "hash-missing") {
        await this.notify({
          severity: "warning",
          title: `Dispute #${row.foreignId} of ${this.pairId} is missing from the ForeignGateway`,
          body:
            `disputeIDtoHash(${row.foreignId}) is zero at the head, while the row holds ${row.hash}: a reorg deeper ` +
            "than the configured confirmations, or an RPC answering from another chain. The row is kept as it is.",
          dedupKey: `dispute:${this.pairId}:${row.foreignId}:hash-missing`,
          action: "Check the foreign RPC and the ForeignGateway address; the row is read again after the backoff.",
        });
      }
      await journal.updateDispute(this.pairId, row.foreignId, {
        lastClass: "hash-missing",
        lastError: `disputeIDtoHash(${row.foreignId}) is zero`,
        nextCheckAt: this.later(this.config.backoff.initialMs),
      });
      return;
    }
    if (row.openOperationId) {
      await journal.updateDispute(this.pairId, row.foreignId, {
        lastClass: "reorged",
        lastError: `disputeIDtoHash(${row.foreignId}) is now ${state.hash}; operation ${row.openOperationId} is open`,
        nextCheckAt: this.later(this.config.backoff.initialMs),
      });
      return;
    }
    const facts = foreignFacts(state);
    const stage = factStage({ ...facts, receivedAt: 0n, homeCreated: false, homeCreationFailed: false });
    await journal.resetDispute({
      pairId: this.pairId,
      foreignId: row.foreignId,
      hash: state.hash,
      arbitrable: state.data.arbitrable,
      feeToken: state.data.feeToken,
      feesForJurors: state.data.feesForJurors,
      relayed: state.data.relayed,
      stage,
    });
    await journal.updateDispute(this.pairId, row.foreignId, facts);
    await this.notify({
      severity: "warning",
      title: `Dispute #${row.foreignId} of ${this.pairId} changed: the row starts over`,
      body: `disputeIDtoHash(${row.foreignId}) moved from ${row.hash} to ${state.hash} (a reorg); the row was reset.`,
      dedupKey: `dispute:${this.pairId}:${row.foreignId}:reset:${state.hash}`,
    });
  }

  // ---- home: scan, follow, create ------------------------------------------------------------------------------

  /**
   * The `DisputeReceived` scan, chunked, up to a confirmed block. A log is stored on its row as delivered (bytes and
   * locator), once the ForeignGateway shows the dispute relayed: a delivery for a dispute it has not relayed did not
   * come from it (R10, below). A log with no row: relayed on the foreign chain means the probe is behind, so the scan
   * stops before it and reads it again later (moving on would lose the message), unless the row of its foreign ID
   * holds another hash (a reorg: that row starts over); not relayed is an unknown delivery (R10).
   */
  private async scanLogs(memory: HomeMemory, work: Work): Promise<void> {
    const { journal } = this.ports;
    const head = await this.deps.homeChain.getBlockNumber();
    const toBlock = head - BigInt(this.deps.homeConfirmations) + 1n;
    let cursor = (await journal.getDisputeCursor(this.pairId, "home-log")) ?? BigInt(this.config.homeStartBlock ?? 0);
    const chunk = BigInt(this.config.logChunkBlocks);
    for (let reads = 0; reads < this.config.maxReadsPerTick && cursor <= toBlock; reads++) {
      const end = cursor + chunk - 1n < toBlock ? cursor + chunk - 1n : toBlock;
      const logs = await this.deps.home.disputeReceivedLogs(cursor, end);
      memory.lastScan = { fromBlock: cursor, toBlock: end };
      for (const log of logs) {
        const [row] = await journal.listDisputes({ pairId: this.pairId, hash: log.hash, limit: 1 });
        if (row) {
          const stored = row.message;
          const same =
            stored !== null &&
            stored.data.toLowerCase() === log.message.data.toLowerCase() &&
            stored.blockNumber === log.message.blockNumber &&
            stored.logIndex === log.message.logIndex &&
            sameHash(stored.transactionHash, log.message.transactionHash);
          if (same) continue;
          // The row's flag can lag (a not-relayed row is read hourly), so a fresh read decides whether it is relayed.
          if (!row.relayed && !(await this.deps.foreign.disputeData(log.hash)).relayed) {
            await this.unknownDelivery(log.hash, log.message.blockNumber, memory, row.foreignId);
            continue;
          }
          await journal.updateDispute(this.pairId, row.foreignId, { message: log.message, nextCheckAt: null });
          work.acted += 1;
          continue;
        }
        const data = await this.deps.foreign.disputeData(log.hash);
        if (data.relayed) {
          // Its ID holds a row with another hash: a foreign reorg before the delivery (R1). The row starts over.
          const stale = await journal.getDispute(this.pairId, data.id);
          if (stale && !sameHash(stale.hash, log.hash) && stale.openOperationId === null) {
            const state = await this.deps.foreign.readDispute(data.id);
            if (state && sameHash(state.hash, log.hash)) {
              await this.reorged(stale, state, work);
              await journal.updateDispute(this.pairId, data.id, { message: log.message, nextCheckAt: null });
              continue;
            }
          }
          // The probe has not reached this dispute yet: scan this block again once it has.
          await journal.setDisputeCursor(this.pairId, "home-log", log.message.blockNumber);
          work.notes.push(`scan waits at block ${log.message.blockNumber} for the probe`);
          return;
        }
        await this.unknownDelivery(log.hash, log.message.blockNumber, memory);
      }
      cursor = end + 1n;
      await journal.setDisputeCursor(this.pairId, "home-log", cursor);
    }
  }

  /**
   * R10: one critical per hash. Its bytes are not stored, so nothing is created from it while the ForeignGateway shows
   * the dispute not relayed; `recoverUnknown` reads it again once it does.
   */
  private async unknownDelivery(hash: Hex, blockNumber: bigint, memory: HomeMemory, foreignId?: bigint): Promise<void> {
    if (memory.unknown.recent.some((entry) => sameHash(entry.hash, hash))) return;
    memory.unknown.count += 1;
    memory.unknown.recent = [{ hash, blockNumber }, ...memory.unknown.recent].slice(0, UNKNOWN_CAP);
    const which =
      foreignId === undefined
        ? "has no dispute on the ForeignGateway (not relayed)"
        : `is for dispute #${foreignId}, which the ForeignGateway has not relayed`;
    await this.notify({
      severity: "critical",
      title: `Unknown dispute delivered to the ${this.pairId} HomeGateway`,
      body:
        `DisputeReceived ${hash} at home block ${blockNumber} ${which}: a message passed the oracle threshold ` +
        "without coming from the ForeignGateway. The bot does not service it while the ForeignGateway shows it not " +
        "relayed; anyone can still create it and spend HomeGateway funds.",
      dedupKey: `dispute:${this.pairId}:unknown:${hash}`,
      action: "Investigate the oracles (adapters and reporters) of the dispute leg; mute or replace the faulty ones.",
    });
  }

  /**
   * An unknown delivery (R10) whose dispute now has a row that shows it relayed: the foreign read that judged it
   * may have lagged (a false alarm), or the delivery came before the relay. R10 no longer holds, so the scan reads
   * its block again and the dispute is serviced from that delivered message, with one warning naming both cases.
   */
  private async recoverUnknown(memory: HomeMemory, work: Work): Promise<void> {
    const { journal } = this.ports;
    for (const entry of [...memory.unknown.recent]) {
      const [row] = await journal.listDisputes({ pairId: this.pairId, hash: entry.hash, limit: 1 });
      if (!row?.relayed) continue;
      memory.unknown.recent = memory.unknown.recent.filter((other) => !sameHash(other.hash, entry.hash));
      const cursor = await journal.getDisputeCursor(this.pairId, "home-log");
      if (cursor === undefined || cursor > entry.blockNumber) {
        await journal.setDisputeCursor(this.pairId, "home-log", entry.blockNumber);
      }
      work.acted += 1;
      await this.notify({
        severity: "warning",
        title: `Dispute #${row.foreignId} of ${this.pairId}: its unknown delivery is now relayed`,
        body:
          `The DisputeReceived ${entry.hash} at home block ${entry.blockNumber}, reported as an unknown delivery, is ` +
          `dispute #${row.foreignId}, which the ForeignGateway now shows relayed. Either the foreign RPC lagged when ` +
          "the delivery was scanned (a false alarm), or the delivery came before the relay. The bot reads that block " +
          "again and services the dispute from the delivered message.",
        dedupKey: `dispute:${this.pairId}:unknown-relayed:${entry.hash}`,
        action:
          "If the oracles were not investigated yet, compare the delivered message (templateUri, externalDisputeID) " +
          "with the arbitrable's relayDispute call on the foreign chain.",
      });
    }
  }

  private async serviceHome(row: DisputeRecord, memory: HomeMemory, work: Work): Promise<void> {
    const { journal } = this.ports;
    if (row.openOperationId) {
      const continued = await this.continueOperation(row, work, memory);
      if (continued.busy) return;
      row = continued.row;
    }
    const received = await this.deps.home.receivedDispute(row.hash);
    if ((received.created || received.creationFailed) && !(await this.isFinal(row, "create"))) {
      // Created (or failed) at the head by someone else: the row moves on once that is as deep as the scan reads, and
      // nothing is sent meanwhile (the head says it is done).
      await this.holdUnconfirmed(row, "create", work);
      return;
    }
    const facts = homeFacts(received);
    const merged = { ...row, ...facts };
    const base = factStage(merged);
    const attention = row.openOperationId !== null;
    if (base !== "received") {
      // Delivered nowhere yet, or the create is no longer due (created, or the failure was sent).
      const update: DisputeUpdate = { ...facts, stage: nextStage(merged), nextCheckAt: null };
      if (attention && base !== "awaiting-delivery") update.openOperationId = null;
      if (base !== "awaiting-delivery") delete memory.waiting[String(row.foreignId)];
      await journal.updateDispute(this.pairId, row.foreignId, update);
      return;
    }
    if (attention) {
      await journal.updateDispute(this.pairId, row.foreignId, { ...facts, stage: nextStage(merged) });
      return;
    }
    if (row.stage === "parked") {
      await journal.updateDispute(this.pairId, row.foreignId, {
        ...facts,
        nextCheckAt: this.later(this.config.executeRuling.recheckMs),
      });
      return;
    }
    // Received: the stage the row keeps until this attempt concludes (a crash leaves it there).
    const update = { ...facts, stage: nextStage(merged) };
    if (work.submits >= this.config.maxSubmitsPerTick) {
      await journal.updateDispute(this.pairId, row.foreignId, update);
      work.deferred += 1;
      return;
    }
    // R1: the foreign ID must still hold this dispute, or the create would pay for a dispute no ForeignGateway has.
    const foreignHash = await this.deps.foreign.disputeHash(row.foreignId);
    if (!sameHash(foreignHash, row.hash)) {
      const state = await this.deps.foreign.readDispute(row.foreignId);
      const replaced = state && sameHash(state.hash, foreignHash) ? state : null;
      await this.reorged({ ...row, ...update }, replaced, work);
      // Reset to another dispute: its demand goes. A missing hash keeps the row (and its demand) as it is.
      if (replaced) delete memory.waiting[String(row.foreignId)];
      return;
    }
    const current = await journal.updateDispute(this.pairId, row.foreignId, update);
    const deadline = await this.deadline(current, received);
    // Chain time only moves forward: when this read proves nothing, what an earlier read proved still holds.
    const known = current.stage === "failure-due" || memory.waiting[String(row.foreignId)]?.pastDeadline === true;
    const pastDeadline = deadline === "passed" || (deadline === "unknown" && known);
    await this.tryCreate(current, received, pastDeadline, memory, work);
  }

  /**
   * What the chain says of `receivedAt + creationTimeout`: after a bot-clock pre-filter (`marginSeconds` early), a
   * read-only simulation of `sendCreationFailure`, which reverts `CreationTimeoutNotPassed` before it. It is never
   * submitted (the failure step is run 2's), and `creationTimeout` is read live once per tick. `unknown` when the
   * simulation proves nothing (an RPC error, a revert the state contradicts).
   */
  private async deadline(
    row: DisputeRecord,
    received: HomeReceivedDispute
  ): Promise<"passed" | "not-passed" | "unknown"> {
    this.creationTimeout ??= await this.deps.home.creationTimeout();
    const deadlineMs = Number(received.receivedAt + this.creationTimeout) * 1000;
    const nowMs = this.now().getTime();
    if (nowMs < deadlineMs - this.config.creationFailure.marginSeconds * 1000) return "not-passed";
    let outcome: CallOutcome;
    try {
      const request = this.deps.home.sendCreationFailureTx(row.hash);
      outcome = { kind: "simulated", gas: await this.deps.homeChain.estimateGas(request, this.ports.executor.signer) };
    } catch (error) {
      outcome = { kind: "simulation-error", error };
    }
    const verdict = classify("failure", outcome, { home: homeView(received) });
    if (verdict.deadline) return verdict.deadline;
    // Every revert of sendCreationFailure before its timeout check carries data (`_pendingDispute`'s errors, the
    // check's own, a Panic): one without data, or whose data does not decode, comes from the dispatch after it (a
    // bridge reporter short of its fee, for instance). A node that strips revert data would fool that inference, so it
    // also needs the bot clock past the deadline.
    const bare = verdict.class === "empty-revert" || verdict.class === "malformed-revert";
    return bare && nowMs >= deadlineMs ? "passed" : "unknown";
  }

  private async tryCreate(
    row: DisputeRecord,
    received: HomeReceivedDispute,
    pastDeadline: boolean,
    memory: HomeMemory,
    work: Work
  ): Promise<void> {
    const createState = (home: HomeStateView | null, messageVerified: boolean) => ({
      home,
      messageVerified,
      pastDeadline,
    });
    if (!row.message) {
      const verdict = classify("create", { kind: "no-message" }, createState(homeView(received), false));
      await this.conclude(row, "create", verdict, null, { work, memory, pastDeadline });
      return;
    }
    let check = await this.deps.home.createTx(row.hash, row.message.data);
    let outcome: CallOutcome | null = null;
    if (!check.ok && check.reason === "not-received") {
      outcome = { kind: "message-check-failed", reason: check.reason, detail: check.detail, refetched: false };
    } else if (!check.ok) {
      // R1: fetch the log again by its locator once, then check again.
      const { blockNumber, transactionHash, logIndex } = row.message;
      const log = await this.deps.home.disputeReceivedLogAt(row.hash, { blockNumber, transactionHash, logIndex });
      if (!log) {
        // The log left its block (a reorg): forget the message and scan from that block again.
        const cursor = await this.ports.journal.getDisputeCursor(this.pairId, "home-log");
        if (cursor === undefined || cursor > blockNumber) {
          await this.ports.journal.setDisputeCursor(this.pairId, "home-log", blockNumber);
        }
        await this.ports.journal.updateDispute(this.pairId, row.foreignId, {
          message: null,
          lastClass: "no-message",
          lastError: `the stored DisputeReceived log is gone from block ${blockNumber}; scanning again from there`,
          nextCheckAt: null,
        });
        work.deferred += 1;
        return;
      }
      row = await this.ports.journal.updateDispute(this.pairId, row.foreignId, { message: log.message });
      check = await this.deps.home.createTx(row.hash, log.message.data);
      if (!check.ok) {
        outcome = { kind: "message-check-failed", reason: check.reason, detail: check.detail, refetched: true };
      }
    }
    if (check.ok) outcome = await this.simulate(this.deps.homeChain, check.request, "create");
    const after: StateRead | null =
      outcome!.kind === "simulated"
        ? { action: "create", view: homeView(received), facts: homeFacts(received) }
        : await this.readState(row, "create");
    const verdict = classify("create", outcome!, createState(after ? (after.view as HomeStateView) : null, check.ok));
    if (verdict.action === "submit" && check.ok) {
      // The pre-simulation passed, so funds no longer block it (D-B): the row leaves waiting-funds and its demand goes,
      // whatever the submit brings (a refusal before signing proves nothing about funds and keeps that).
      delete memory.waiting[String(row.foreignId)];
      if (row.stage === "waiting-funds") {
        row = await this.ports.journal.updateDispute(this.pairId, row.foreignId, {
          stage: pastDeadline ? "failure-due" : "received",
        });
      }
      await this.submitNew(row, "create", check.request, work, { memory, pastDeadline });
      return;
    }
    await this.conclude(row, "create", verdict, after, { work, memory, pastDeadline });
  }

  // ---- calls ---------------------------------------------------------------------------------------------------

  /** The pre-simulation from the bot's EOA, then the soft cap (R5): `estimate + buffer` above the cap is not sent. */
  private async simulate(chain: ChainClient, request: TxRequest, action: DisputeAction): Promise<CallOutcome> {
    let gas: bigint;
    try {
      gas = await chain.estimateGas(request, this.ports.executor.signer);
    } catch (error) {
      return { kind: "simulation-error", error };
    }
    const cap = this.gasCap(action);
    if (bufferedGas(gas, this.deps.gasLimitBufferPercent) > cap) return { kind: "over-soft-cap", gas, cap };
    return { kind: "simulated", gas };
  }

  private gasCap(action: DisputeAction): bigint {
    return this.config.gasCaps[FUNCTION_NAMES[action]];
  }

  private chainOf(action: DisputeAction): ChainClient {
    return action === "execute" ? this.deps.foreignChain : this.deps.homeChain;
  }

  /** One operation per attempt (R3): recorded, linked to the row, then submitted with the hard cap (`maxGas`). */
  private async submitNew(
    row: DisputeRecord,
    action: DisputeAction,
    request: TxRequest,
    work: Work,
    context: SettleContext = { pastDeadline: false }
  ): Promise<void> {
    const { journal } = this.ports;
    work.submits += 1;
    const attempt = row.attempts[action] + 1;
    const operation = await journal.createOperation({
      kind: OPERATION_KINDS[action],
      description: `${FUNCTION_NAMES[action]} for dispute #${row.foreignId} of ${this.pairId} (attempt ${attempt})`,
      scopes: [{ kind: "gas", chainId: request.chainId }],
      pairId: this.pairId,
      payload: toJson({ foreignId: row.foreignId, hash: row.hash, action } satisfies DisputeOperationPayload),
    });
    const linked = await journal.updateDispute(this.pairId, row.foreignId, { openOperationId: operation.id });
    const step: DisputeStep = { key: submitKey(operation.id, action, attempt), attempt, hash: null };
    const submitting = await journal.updateOperation(operation.id, { step: "submitting", stepPayload: toJson(step) });
    const outcome = await this.ports.executor.submit(request, {
      idempotencyKey: step.key,
      operationId: operation.id,
      maxGas: this.gasCap(action),
    });
    await this.settle(linked, submitting, action, step, outcome, work, context);
  }

  /**
   * The row's operation: resumed, settled or cleared. `busy` (nothing more for the row this tick) while its
   * transaction is not final, and once it was settled here.
   */
  private async continueOperation(
    row: DisputeRecord,
    work: Work,
    memory?: HomeMemory
  ): Promise<{ row: DisputeRecord; busy: boolean }> {
    const { journal } = this.ports;
    const operation = await journal.getOperation(row.openOperationId!);
    const clear = async (reason: string) => {
      this.ports.logger.info("dispute operation cleared from its row", {
        pairId: this.pairId,
        foreignId: row.foreignId,
        operationId: row.openOperationId,
        reason,
      });
      return { row: await journal.updateDispute(this.pairId, row.foreignId, { openOperationId: null }), busy: false };
    };
    if (!operation) return clear("unknown operation");
    if (operation.status === "attention") return { row, busy: false };
    const action = (operation.payload as unknown as DisputeOperationPayload).action;
    const step = operation.stepPayload as unknown as DisputeStep | null;
    if (operation.status === "open" && (operation.step === "created" || !step?.key)) {
      await journal.updateOperation(operation.id, { status: "failed", lastError: "abandoned before the first submit" });
      return clear("abandoned before the first submit");
    }
    const outcome = step?.key ? await this.ports.executor.resolve(step.key) : undefined;
    if (!outcome) {
      if (operation.status === "open") {
        await journal.updateOperation(operation.id, {
          status: "failed",
          lastError: "abandoned before the first submit: no transaction was recorded",
        });
      }
      return clear("no transaction recorded");
    }
    if (outcome.status === "pending") {
      if (operation.step !== "pending") {
        await journal.updateOperation(operation.id, {
          step: "pending",
          stepPayload: toJson({ ...step!, hash: outcome.hash }),
        });
      }
      work.deferred += 1;
      return { row, busy: true };
    }
    const pastDeadline = row.stage === "failure-due" || memory?.waiting[String(row.foreignId)]?.pastDeadline === true;
    const settled = await this.settle(row, operation, action, step!, outcome, work, { memory, pastDeadline });
    // The settle concluded this row's turn (its backoff, its next check): nothing more for it this tick.
    return { row: settled, busy: true };
  }

  /**
   * A submit's outcome. Pending: resumed next tick. Replaced or unknown: the operation goes to attention (R4), the
   * row keeps reading the state. Otherwise the state read decides (R6), the operation closes, and then one row write
   * books the receipt's gas (R11), clears the operation and applies the verdict, so a crash in between books the gas
   * exactly once, on the tick that finds the operation closed and still linked.
   */
  private async settle(
    row: DisputeRecord,
    operation: Operation,
    action: DisputeAction,
    step: DisputeStep,
    outcome: SubmitOutcome,
    work: Work,
    context: SettleContext
  ): Promise<DisputeRecord> {
    const { journal } = this.ports;
    const { memory, pastDeadline } = context;
    const open = operation.status === "open";
    if (outcome.status === "pending") {
      await journal.updateOperation(operation.id, {
        step: "pending",
        stepPayload: toJson({ ...step, hash: outcome.hash }),
      });
      work.acted += 1;
      return row;
    }
    const state = await this.readState(row, action);
    const verdict = classify(action, { kind: "submitted", outcome }, this.classifyState(action, state, pastDeadline));
    if (outcome.status === "replaced" || outcome.status === "unknown") {
      if (!open && operation.status !== "attention") {
        // The operator closed it: nothing more to learn from it.
        return journal.updateDispute(this.pairId, row.foreignId, { openOperationId: null });
      }
      if (operation.status !== "attention") {
        await journal.updateOperation(operation.id, {
          status: "attention",
          lastError: verdict.detail,
          stepPayload: toJson({ ...step, hash: outcome.hash }),
        });
        await this.notify({
          severity: "warning",
          title: `${FUNCTION_NAMES[action]} for dispute #${row.foreignId} of ${this.pairId} needs attention`,
          body: `${operation.id}: ${verdict.detail}. The bot sends nothing more for this dispute until it is resolved.`,
          dedupKey: `dispute:${this.pairId}:${row.foreignId}:attention:${operation.id}`,
          operationId: operation.id,
          txHashes: outcome.hash ? [outcome.hash] : undefined,
          action:
            "Check the transaction on the explorer and the dispute's state, then mark the operation completed or " +
            "failed (close-operation).",
        });
      }
      work.acted += 1;
      // The row closes by state only once that state is as deep as the scan and the probe read.
      const final = verdict.done && (await this.isFinal(row, action));
      const facts = verdict.done && !final ? {} : (state?.facts ?? {});
      const update: DisputeUpdate = { ...facts, lastClass: verdict.class, lastError: verdict.detail };
      if (final) update.openOperationId = null;
      update.stage = nextStage({ ...row, ...facts });
      return journal.updateDispute(this.pairId, row.foreignId, update);
    }
    let gas: { gasUsed: bigint; effectiveGasPrice: bigint } | undefined;
    if (outcome.status === "confirmed" || outcome.status === "reverted") {
      const receipt = await this.chainOf(action).getTransactionReceipt(outcome.hash);
      // Read again next tick (the operation stays open and linked): the gas is booked from the receipt, once.
      if (!receipt) throw new Error(`no receipt yet for ${outcome.hash}`);
      gas = { gasUsed: receipt.gasUsed, effectiveGasPrice: receipt.effectiveGasPrice };
    }
    if (open) {
      const completed = verdict.done || outcome.status === "confirmed";
      await journal.updateOperation(operation.id, {
        status: completed ? "completed" : "failed",
        step: verdict.class,
        stepPayload: toJson({ ...step, hash: "hash" in outcome ? outcome.hash : null }),
        lastError: completed ? null : verdict.detail,
      });
    }
    if (outcome.status === "confirmed") {
      this.ports.logger.info("dispute call confirmed", {
        pairId: this.pairId,
        foreignId: row.foreignId,
        call: FUNCTION_NAMES[action],
        hash: outcome.hash,
        gasUsed: gas?.gasUsed,
      });
    }
    work.acted += 1;
    return this.conclude(row, action, verdict, state, {
      work,
      memory,
      pastDeadline,
      extra: { openOperationId: null, ...(gas ? { addGas: { action, ...gas } } : {}) },
    });
  }

  /** The state a verdict is read against: the classifier's view of what `readState` returned. */
  private classifyState(action: DisputeAction, state: StateRead | null, pastDeadline: boolean) {
    if (action === "execute") return { foreign: state ? (state.view as ForeignStateView) : null };
    const home = state ? (state.view as HomeStateView) : null;
    // A submitted create came from `createTx`, so its message passed the R1 checks.
    return action === "create" ? { home, messageVerified: true, pastDeadline } : { home };
  }

  /**
   * Whether another account's effect seen at the head (created or creation failed at home, executed on the foreign
   * chain) holds at the block the scan and the probe treat as final (`head - confirmations + 1`). The lane believes
   * such an effect, which moves the row out of its leg for good, only then (R6 at depth). The head itself is final
   * with one confirmation.
   */
  private async isFinal(row: DisputeRecord, action: DisputeAction): Promise<boolean> {
    if (action === "execute") {
      const at = await this.confirmedBlock(this.deps.foreignChain, this.deps.foreignConfirmations);
      if (at === null) return true;
      const deep = await this.deps.foreign.readDispute(row.foreignId, at);
      return deep !== null && sameHash(deep.hash, row.hash) && deep.ruling.executed;
    }
    const at = await this.confirmedBlock(this.deps.homeChain, this.deps.homeConfirmations);
    if (at === null) return true;
    const deep = await this.deps.home.receivedDispute(row.hash, at);
    return deep.created || deep.creationFailed;
  }

  /** `head - confirmations + 1` (the head counts as one); null when that is the head itself. */
  private async confirmedBlock(chain: ChainClient, confirmations: number): Promise<bigint | null> {
    if (confirmations <= 1) return null;
    const at = (await chain.getBlockNumber()) - BigInt(confirmations) + 1n;
    return at < 0n ? 0n : at;
  }

  /** The head shows the call done by someone else, the confirmed block not yet: send nothing, read it next tick. */
  private async holdUnconfirmed(row: DisputeRecord, action: DisputeAction, work: Work): Promise<void> {
    const confirmations = action === "execute" ? this.deps.foreignConfirmations : this.deps.homeConfirmations;
    await this.ports.journal.updateDispute(this.pairId, row.foreignId, {
      lastClass: UNCONFIRMED,
      lastError: `${FUNCTION_NAMES[action]}: done at the head, not yet ${confirmations} blocks deep`,
      nextCheckAt: null,
    });
    work.deferred += 1;
  }

  /** The state after an outcome, at the head; null when the read failed (nothing is concluded from it). */
  private async readState(row: DisputeRecord, action: DisputeAction): Promise<StateRead | null> {
    try {
      if (action === "execute") {
        const state = await this.deps.foreign.readDispute(row.foreignId);
        if (!state || !sameHash(state.hash, row.hash)) return null;
        return { action, view: foreignView(state), facts: foreignFacts(state) };
      }
      const received = await this.deps.home.receivedDispute(row.hash);
      return { action, view: homeView(received), facts: homeFacts(received) };
    } catch (error) {
      this.ports.logger.warn("dispute state read failed", { pairId: this.pairId, foreignId: row.foreignId, error });
      return null;
    }
  }

  /**
   * Applies a verdict to the row in one write: facts, stage, counters, the next check, and the notifications that
   * fire on a transition (once). R7's never-qualify cases all end here as retry, backoff or wait; none sends anything.
   */
  private async conclude(
    row: DisputeRecord,
    action: DisputeAction,
    verdict: Classification,
    state: StateRead | null,
    context: { work: Work; memory?: HomeMemory; pastDeadline?: boolean; extra?: DisputeUpdate }
  ): Promise<DisputeRecord> {
    const { work, memory } = context;
    const pastDeadline = context.pastDeadline ?? false;
    // R6 at depth: a state showing the call done by someone else closes the row only once it is as deep as the scan
    // and the probe read. The bot's own confirmed transaction is already that deep (the executor waited for it).
    const unconfirmed =
      verdict.action === "done" && verdict.class !== "confirmed" && !(await this.isFinal(row, action));
    const facts = unconfirmed ? {} : (state?.facts ?? {});
    const update: DisputeUpdate = {
      ...facts,
      ...context.extra,
      lastClass: unconfirmed ? UNCONFIRMED : verdict.class,
      lastError:
        verdict.class === "confirmed" ? null : unconfirmed ? `${verdict.detail} at the head only` : verdict.detail,
    };
    const recheckKey = `${action}:${row.foreignId}`;
    let todo: ClassAction | "delay" = unconfirmed ? "wait" : verdict.action;
    let rechecks = 0;
    if (todo === "recheck" || todo === "refetch" || todo === "submit") {
      rechecks = (this.rechecks.get(recheckKey) ?? 0) + 1;
      this.rechecks.set(recheckKey, rechecks);
      if (rechecks > MAX_RECHECKS) {
        // A selector the state keeps contradicting is, as far as anyone can tell, the call's own revert (an
        // arbitrable may revert with any selector): count it, so R8's give-up stays reachable. Anything else (no state
        // read, a state that lags an outcome) proves no revert: wait longer, count nothing.
        const counted = verdict.class === "selector-contradicts-state";
        todo = counted ? "backoff" : "delay";
        if (rechecks === MAX_RECHECKS + 1) {
          await this.notify({
            severity: "warning",
            title: `${FUNCTION_NAMES[action]} for dispute #${row.foreignId} of ${this.pairId} cannot be concluded`,
            body:
              `${MAX_RECHECKS} rechecks in a row: ${verdict.detail}. ` +
              (counted ? "The bot now backs off as for a revert." : "The bot now waits longer between reads."),
            dedupKey: `dispute:${this.pairId}:${row.foreignId}:${action}:rechecks`,
            action: "Compare the RPC's answers with an explorer; a lagging or inconsistent backend causes this.",
          });
        }
      }
    } else {
      this.rechecks.delete(recheckKey);
    }

    let conclusion: StageConclusion | undefined;
    const key = String(row.foreignId);
    // A refusal over the hard cap (the executor's estimate above `maxGas`) is a cap skip like the soft one (R5): one
    // warning, the backoff, no attempt. The executor leaves its report to the loop that set `maxGas`.
    if (todo === "retry" && verdict.class === "gas-cap") todo = "skip";
    switch (todo) {
      case "done":
        update.nextCheckAt = null;
        if (row.openOperationId && !context.extra) update.openOperationId = null;
        break;
      case "submit":
      case "recheck":
      case "refetch":
      case "retry":
      case "wait":
      case "resume":
      case "attention":
        update.nextCheckAt = null;
        work.deferred += 1;
        break;
      case "delay":
        update.nextCheckAt = this.later(this.backoffMs(rechecks - MAX_RECHECKS));
        work.deferred += 1;
        break;
      case "skip":
        update.nextCheckAt = this.later(this.config.backoff.initialMs);
        work.deferred += 1;
        if (!OVER_CAP_CLASSES.includes(row.lastClass ?? "")) {
          await this.notify({
            severity: "warning",
            title: `${FUNCTION_NAMES[action]} for dispute #${row.foreignId} of ${this.pairId} is over its gas cap`,
            body: `${verdict.detail}; it is not sent. The bot tries again after ${this.config.backoff.initialMs} ms.`,
            dedupKey: `dispute:${this.pairId}:${row.foreignId}:${action}:over-cap`,
            action: `Raise dispute.pairs.${this.pairId}.gasCaps.${FUNCTION_NAMES[action]} if the cost is expected.`,
          });
        }
        break;
      case "backoff": {
        const attempts = row.attempts[action] + 1;
        update.incrementAttempts = action;
        work.deferred += 1;
        if (action === "execute" && attempts >= this.config.executeRuling.maxAttempts) {
          conclusion = "parked";
          update.parkedReason = parkedReason("execute", `the arbitrable reverts (${verdict.detail})`);
          update.nextCheckAt = this.later(this.config.executeRuling.recheckMs);
          await this.notify({
            severity: "warning",
            title: `executeRuling for dispute #${row.foreignId} of ${this.pairId} given up`,
            body:
              `${attempts} reverting attempts, the last: ${verdict.detail}. The bot no longer tries it; it reads ` +
              `executed again every ${this.config.executeRuling.recheckMs} ms in case someone else executes it.`,
            dedupKey: `dispute:${this.pairId}:${row.foreignId}:execute:given-up`,
            action: "Anyone can call executeRuling once the arbitrable accepts the ruling; check the arbitrable.",
          });
          break;
        }
        update.nextCheckAt = this.later(this.backoffMs(attempts));
        if (action === "create" && attempts === this.config.backoff.warnAfterAttempts) {
          await this.notify({
            severity: "warning",
            title: `createReceivedDispute for dispute #${row.foreignId} of ${this.pairId} keeps reverting`,
            body: `${attempts} attempts, the last: ${verdict.detail}. The bot keeps trying with backoff.`,
            dedupKey: `dispute:${this.pairId}:${row.foreignId}:create:reverting`,
            action: "Check the arbitrator (court, ruling mode) and the dispute's extra data.",
          });
        }
        break;
      }
      case "wait-funds": {
        conclusion = "waiting-funds";
        update.nextCheckAt = null;
        work.deferred += 1;
        if (memory && verdict.funds) {
          memory.waiting[key] = {
            requiredWei: verdict.funds.required,
            since: memory.waiting[key]?.since ?? this.now().toISOString(),
            pastDeadline,
          };
        }
        break;
      }
      case "park":
        conclusion = "parked";
        update.parkedReason = parkedReason(action, verdict.detail);
        update.nextCheckAt = this.later(this.config.executeRuling.recheckMs);
        work.deferred += 1;
        await this.notify({
          severity: "critical",
          title: `Dispute #${row.foreignId} of ${this.pairId} parked: ${FUNCTION_NAMES[action]} cannot be built`,
          body:
            `${verdict.detail}. The bot stops servicing this call (a bot bug: the delivered message does not check ` +
            "out); it never sends the creation failure for it.",
          dedupKey: `dispute:${this.pairId}:${row.foreignId}:${action}:parked`,
          action: "Compare the stored message with the DisputeReceived log; anyone can still create it by hand.",
        });
        break;
    }
    if (action === "create") {
      // D-B, R7: what the outcome proves about funds. They no longer block the create once a pre-simulation passed (a
      // submit, a cap skip) or the court reverted it with a decoded reason, or once the row moves on (done, parked).
      // Anything else (a retry, a recheck, a wait, a revert with no data) proves nothing: the row keeps waiting-funds
      // and its demand, and its alert state stays.
      const fundsShown = todo === "done" || conclusion === "parked" || FUNDS_SHOWN.includes(verdict.class);
      const waiting = memory?.waiting[key];
      if (todo !== "wait-funds" && fundsShown && memory) delete memory.waiting[key];
      else if (todo !== "wait-funds" && waiting && pastDeadline) waiting.pastDeadline = true;
      if (conclusion === undefined && todo !== "done") {
        if (!fundsShown && row.stage === "waiting-funds") conclusion = "waiting-funds";
        else conclusion = pastDeadline ? "failure-due" : "received";
      }
    }
    update.stage = nextStage({ ...row, ...facts }, conclusion);
    return this.ports.journal.updateDispute(this.pairId, row.foreignId, update);
  }

  private backoffMs(attempts: number): number {
    const { initialMs, maxMs } = this.config.backoff;
    return Math.min(maxMs, initialMs * 2 ** Math.max(0, attempts - 1));
  }

  /**
   * Operations of this leg's call left behind by a crash: at step `created` nothing was submitted, so they fail; one
   * the row lost track of is linked again so its transaction is followed.
   */
  private async sweepOperations(action: DisputeAction, work: Work): Promise<void> {
    const { journal } = this.ports;
    const open = await journal.listOperations({ kind: OPERATION_KINDS[action], pairId: this.pairId, status: "open" });
    for (const operation of open) {
      const payload = operation.payload as unknown as DisputeOperationPayload;
      const row = await journal.getDispute(this.pairId, payload.foreignId);
      if (operation.step === "created") {
        await journal.updateOperation(operation.id, {
          status: "failed",
          lastError: "abandoned before the first submit",
        });
        if (row?.openOperationId === operation.id) {
          await journal.updateDispute(this.pairId, row.foreignId, { openOperationId: null });
        }
        work.notes.push(`${operation.id} abandoned before the first submit`);
        continue;
      }
      if (row && row.openOperationId === null) {
        await journal.updateDispute(this.pairId, row.foreignId, { openOperationId: operation.id, nextCheckAt: null });
      }
    }
  }

  /** This leg's due rows, round-robin from where the last tick stopped, at most `maxReadsPerTick`. */
  private async dueRows(leg: "home" | "foreign"): Promise<DisputeRecord[]> {
    const stages = [...(leg === "home" ? HOME_STAGES : FOREIGN_STAGES), "parked" as const];
    const due = (
      await this.ports.journal.listDisputes({ pairId: this.pairId, stage: stages, dueBy: this.now() })
    ).filter((row) => legOf(row) === leg);
    const after = this.pages[leg];
    const start = after === undefined ? 0 : due.findIndex((row) => row.foreignId > after);
    const rotated = start <= 0 ? due : [...due.slice(start), ...due.slice(0, start)];
    const picked = rotated.slice(0, this.config.maxReadsPerTick);
    this.pages[leg] = picked.length > 0 ? picked[picked.length - 1]!.foreignId : undefined;
    return picked;
  }

  // ---- memory, observations, notifications ---------------------------------------------------------------------

  private async observation(key: string): Promise<Record<string, unknown> | undefined> {
    const found = (await this.ports.journal.observations(key)).find((entry) => entry.key === key);
    return found?.value as Record<string, unknown> | undefined;
  }

  private async homeMemory(): Promise<HomeMemory> {
    const value = ((await this.observation(this.homeKey)) ?? {}) as Partial<HomeMemory>;
    const unknown = (value.unknown ?? {}) as Partial<HomeMemory["unknown"]>;
    return {
      waiting: value.waiting && typeof value.waiting === "object" ? { ...value.waiting } : {},
      waitingWarned: value.waitingWarned === true,
      overdueAlertAt: typeof value.overdueAlertAt === "string" ? value.overdueAlertAt : null,
      unknown: {
        count: typeof unknown.count === "number" ? unknown.count : 0,
        recent: Array.isArray(unknown.recent) ? [...unknown.recent] : [],
      },
      lastScan: value.lastScan ?? null,
    };
  }

  /** Drops waiting entries whose row has moved on outside the rows this tick read. */
  private async pruneWaiting(memory: HomeMemory): Promise<void> {
    for (const key of Object.keys(memory.waiting)) {
      const row = await this.ports.journal.getDispute(this.pairId, BigInt(key));
      if (!row || row.stage !== "waiting-funds") delete memory.waiting[key];
    }
  }

  /**
   * D-B, pair-level: one warning when disputes start waiting for funds; past a deadline, a critical raised again
   * every day while it lasts. Never a creation failure.
   */
  private async notifyWaiting(memory: HomeMemory): Promise<void> {
    const entries = Object.entries(memory.waiting);
    if (entries.length === 0) {
      memory.waitingWarned = false;
      memory.overdueAlertAt = null;
      return;
    }
    const demand = entries.reduce((sum, [, entry]) => sum + entry.requiredWei, 0n);
    if (!memory.waitingWarned) {
      memory.waitingWarned = true;
      await this.notify({
        severity: "warning",
        title: `The ${this.pairId} HomeGateway cannot pay for new disputes`,
        body:
          `${entries.length} received dispute(s) wait for funds: createReceivedDispute reverts InsufficientFunds; ` +
          `they need ${demand} wei in all. The bot retries every tick and never fails a dispute for funding.`,
        dedupKey: `dispute:${this.pairId}:waiting-funds`,
        action: "The refill tops the HomeGateway up; check the refill lane if this lasts.",
      });
    }
    const overdue = entries.filter(([, entry]) => entry.pastDeadline);
    const last = memory.overdueAlertAt ? Date.parse(memory.overdueAlertAt) : null;
    if (overdue.length > 0 && (last === null || this.now().getTime() - last >= WAITING_FUNDS_REMINDER_MS)) {
      memory.overdueAlertAt = this.now().toISOString();
      await this.notify({
        severity: "critical",
        title: `Disputes of ${this.pairId} are past their creation timeout, waiting for funds`,
        body:
          `${overdue.length} dispute(s) (${overdue.map(([id]) => `#${id}`).join(", ")}) passed receivedAt + ` +
          `creationTimeout and createReceivedDispute still reverts InsufficientFunds; ${demand} wei are needed. ` +
          "The bot keeps waiting with no time limit and never sends the creation failure for funding (D-B).",
        dedupKey: `dispute:${this.pairId}:waiting-funds-overdue`,
        action: "Fund the HomeGateway now (a plain transfer to it); this is raised again daily while it lasts.",
      });
    } else if (overdue.length === 0) {
      memory.overdueAlertAt = null;
    }
  }

  /** `dispute:<pair>`: the pair's summary, recomputed from the rows (health groups it under `dispute`). */
  private async publishSummary(memory: HomeMemory): Promise<void> {
    const { journal } = this.ports;
    const rows = await journal.listDisputes({ pairId: this.pairId });
    const stages = Object.fromEntries(DISPUTE_STAGES.map((stage) => [stage, 0])) as Record<string, number>;
    for (const row of rows) stages[row.stage] = (stages[row.stage] ?? 0) + 1;
    const open = (row: DisputeRecord) => row.stage !== "done";
    const waiting = Object.entries(memory.waiting);
    const oldest = waiting.map(([, entry]) => entry.since).sort()[0] ?? null;
    const gate = this.gateResult;
    await journal.recordObservation(
      this.summaryKey,
      toJson({
        versionGate: gate && {
          status: gate.status,
          ...(gate.status === "unreadable" ? {} : { home: gate.home, foreign: gate.foreign }),
          detail: gate.status === "supported" ? null : gate.detail,
        },
        disputes: rows.length,
        stages,
        waitingFunds: {
          count: waiting.length,
          demandWei: waiting.reduce((sum, [, entry]) => sum + entry.requiredWei, 0n),
          oldest,
          pastDeadline: waiting.filter(([, entry]) => entry.pastDeadline).length,
        },
        failureDue: stages["failure-due"] ?? 0,
        noMessage: rows.filter((row) => open(row) && row.lastClass === "no-message").length,
        overCap: rows.filter((row) => open(row) && OVER_CAP_CLASSES.includes(row.lastClass ?? "")).length,
        attention: rows.filter((row) => open(row) && row.lastClass === "attention").length,
        inFlight: rows.filter((row) => row.openOperationId !== null).length,
        parked: rows
          .filter((row) => row.stage === "parked")
          .slice(0, LIST_CAP)
          .map((row) => ({ foreignId: row.foreignId, reason: row.parkedReason })),
        unknownDeliveries: memory.unknown.count,
        cursors: {
          probe: (await journal.getDisputeCursor(this.pairId, "probe")) ?? null,
          homeLog: (await journal.getDisputeCursor(this.pairId, "home-log")) ?? null,
        },
      }),
      this.now()
    );
  }

  private async notify(notification: Omit<Notification, "pairId">): Promise<void> {
    await this.ports.notifier.notify({ ...notification, pairId: this.pairId });
  }
}
