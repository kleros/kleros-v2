import type { PairConfig, ReporterRoute } from "../config/schema";
import {
  DISPUTE_STAGES,
  formatDuration,
  type Address,
  type DisputeAction,
  type DisputeRecord,
  type DisputeStage,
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
import { checkGatewayVersions, ONE_STEP_GATEWAY_VERSION } from "../gateway/versionGate";
import {
  DuplicateDispute,
  type AcceptedGatewayVersions,
  type ChainClient,
  type CorePorts,
  type ForeignDisputeGateway,
  type ForeignDisputeState,
  type GatewayVersionGate,
  type HomeDisputeGateway,
  type HomeReceivedDispute,
  type SubmitOutcome,
} from "../ports";
import { firstBlockAtOrAfter } from "./blockSearch";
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
 * The dispute lane of one pair. Two loops share it:
 *
 * - `dispute:<pair>:foreign`, on the foreign chain: the foreign-ID probe (`disputeIDtoHash` from 1, no gaps, read at
 *   a confirmed block) records a row per dispute; it follows `relayed`, the ruling, `executed` and the refund, resets a
 *   row whose ID now holds another dispute (a reorg), and services `executeRuling` (a ruling, or a creation failure);
 * - `dispute:<pair>:home`, on the home chain: the `DisputeReceived` scan stores each dispute's delivered message
 *   (exact bytes and log locator, never redacted) and goes back for a delivery it passed without reading it
 *   (`recoverMissed`); it follows `receivedAt`, `created` and `creationFailed`, services `createReceivedDispute`,
 *   marks a dispute `failure-due` once its creation timeout passed on chain time, and sends `sendCreationFailure` by
 *   the creation-failure rule only (`tryFailure`): a final create attempt past the deadline whose revert qualifies,
 *   then guards a-d, the version gate read again, and the pre-simulation.
 *
 * Every call is read, then pre-simulated from the bot's EOA (`ChainClient.estimateGas`, which records nothing), then
 * checked against the soft gas cap, and only then submitted, as one operation per attempt whose key carries the
 * attempt number, with the same cap as the executor's `maxGas`. Whether someone else did it is decided by a state read,
 * never by a revert selector. The lane marks an operation `attention` only on a `replaced` or `unknown` outcome;
 * everything else is backoff, the `dispute:<pair>` observation and notifications that fire once.
 *
 * Two alerts do not depend on how a tick ends, which a row serviced or skipped can hide: the home log scan or the
 * foreign probe failing for the platform's failing-loop threshold (`watchRead`: a critical and a liveness problem),
 * and disputes the lane has not moved for `stallAlertMs`, whatever the cause (`stalledDisputes`: one warning per pair).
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
/**
 * The waiting-for-funds critical past the deadline, the critical for creation failures a guard holds, and the warning
 * for disputes that stopped moving are raised again after this long while they last.
 */
export const WAITING_FUNDS_REMINDER_MS = 86_400_000;
/** The row's `lastClass` while creation-failure guard `a`-`d` holds its creation failure back. */
export const failureGuardClass = (guard: FailureGuard) => `failure-guard-${guard}`;
/** The creation-failure guards (a: no create in flight; b: oracles; c: reporter routes; d: relayed). */
export type FailureGuard = "a" | "b" | "c" | "d";
/** The row's `lastClass` when a create is not submitted because a creation failure operation is in flight. */
export const FAILURE_IN_FLIGHT = "failure-in-flight";
/** Refusals before signing that back off `backoff.initialMs` and warn once per dispute and call. */
const REFUSAL_CLASSES: readonly string[] = ["aborted", "gas-reserve"];
/**
 * What the lane does with a create outcome that never qualifies for the failure: retry in some form. Past the
 * deadline, on a dispute not waiting for funds, each raises one critical per dispute.
 */
const NEVER_QUALIFY_ACTIONS: readonly string[] = [
  "skip",
  "wait",
  "retry",
  "refused",
  "recheck",
  "refetch",
  "backoff",
  "delay",
];
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
/** What the operator can do about each guard that holds a creation failure back. */
const GUARD_ACTIONS: Readonly<Record<FailureGuard, string>> = {
  a:
    "Check the dispute's createReceivedDispute operation (close-operation once its transaction is settled); the " +
    "failure is sent only while no create is in flight.",
  b:
    "Give the muted oracles a home reporter (setOracleReporter), or list a light-client oracle in " +
    "dispute.pairs.<pair>.creationFailure.lightClientOracles; anyone can still create the dispute.",
  c:
    "Fix the reporter routes' funding (the reporter lane's notifications say why); the failure goes once they " +
    "are ready.",
  d: "Compare the foreign RPC with an explorer: the ForeignGateway must show the dispute relayed.",
};
/**
 * How far before the `home-log` cursor the missed-delivery check steps back, in doubling steps, for a block the home
 * RPC knows when it does not know the block before the cursor.
 */
const MISSED_STEP_BACK_BLOCKS = 1024n;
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

/** The key of an attempt: a key that produced a `failed` outcome is never reused, since each attempt is new. */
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

/**
 * A dispute past its creation timeout, outside `waiting-funds`, whose creation failure the bot does not send now:
 * a guard holds it (`guard`), or its last final create attempt never qualifies (`guard` null).
 */
interface HeldEntry {
  since: string;
  guard: FailureGuard | null;
  reason: string;
  /** What was notified for it, once each: `guard-<a..d>`, `never-qualifies`. */
  notified: string[];
}

/**
 * A delivery the log scan missed: a row the HomeGateway shows delivered, with no stored message, after the scan
 * passed the time of its delivery.
 */
interface MissedEntry {
  foreignId: bigint;
  /**
   * Not searched for again before this time (bot clock, ISO): `backoff.initialMs` after a search, `backoff.maxMs`
   * after one that moved the scan back or found no block of its time.
   */
  nextSearchAt: string;
  /** Its warning was sent (once while its message is missing). */
  warned: boolean;
}

/** The home loop's memory, kept in its `dispute:<pair>:home` observation across ticks and restarts. */
interface HomeMemory {
  /** Rows the create left waiting for funds, by foreign ID: the demand the refill reads. */
  waiting: Record<string, WaitingEntry>;
  waitingWarned: boolean;
  overdueAlertAt: string | null;
  /**
   * Unknown deliveries: those for no relayed foreign dispute, each notified once (`count`: criticals raised). Their
   * bytes are withheld; an entry whose dispute later shows relayed is read again from its block and leaves the list.
   */
  unknown: { count: number; recent: Array<{ hash: Hex; blockNumber: bigint }> };
  lastScan: { fromBlock: bigint; toBlock: bigint } | null;
  /** Disputes past their deadline whose creation failure is held, by foreign ID. */
  held: Record<string, HeldEntry>;
  /** When the critical for creation failures a guard holds was last raised (daily while one lasts). */
  heldAlertAt: string | null;
  /** Deliveries the log scan missed, by dispute hash (lowercase), while their message is missing. */
  missed: Record<string, MissedEntry>;
}

/** The reads a pair's lane cannot work without: the home `DisputeReceived` scan and the foreign ID probe. */
type WatchedRead = "scan" | "probe";

/** A watched read that keeps failing: when its first failure was (bot clock), how many in a row, the critical sent. */
interface ReadStreak {
  since: number;
  failures: number;
  alerted: boolean;
}

/** A dispute the lane has not moved for `stallAlertMs`, as the warning and the `dispute:<pair>` observation list it. */
interface StalledDispute {
  foreignId: bigint;
  stage: DisputeStage;
  /** The row's `lastClass`; `pending` or `attention` while an operation of it is linked to the row. */
  lastClass: string | null;
  /** The row's `lastError` (redacted), or what the linked operation is waiting for. */
  lastError: string | null;
  /** When it was delivered (`receivedAt`), or when the lane first saw it ruled. */
  since: string;
}

/** What a settle needs besides the outcome: the home loop's memory and whether the create is past its deadline. */
interface SettleContext {
  memory?: HomeMemory;
  pastDeadline: boolean;
}

export interface DisputeLaneDeps {
  pair: PairConfig;
  config: PairDisputeConfig;
  /** What the version gate accepts from each gateway (`acceptedGatewayVersions`). */
  supportedVersions: AcceptedGatewayVersions;
  /** How long a supported version answer holds before the gate is read again (`dispute.versionRecheckMs`). */
  versionRecheckMs: number;
  /**
   * The topology's reporter routes of this pair on its home chain: creation-failure guard c reads their
   * observations.
   */
  homeRoutes: readonly ReporterRoute[];
  home: HomeDisputeGateway;
  foreign: ForeignDisputeGateway;
  homeChain: ChainClient;
  foreignChain: ChainClient;
  /** Depth of the scan and the probe (the head counts as one): `config.confirmations`, else each chain's own. */
  homeConfirmations: number;
  foreignConfirmations: number;
  /** The executor's `gasLimitBufferPercent`, so the soft cap and the executor's `maxGas` check agree. */
  gasLimitBufferPercent: number;
  /**
   * The platform's failing-loop threshold (`platform.schedule.failingAfterMs`): how long the home log scan, or the
   * foreign probe, may keep failing before the lane raises its critical and its liveness problem.
   */
  failingAfterMs: number;
}

export type DisputeLanePorts = Pick<CorePorts, "journal" | "executor" | "notifier" | "logger" | "clock" | "liveness">;

/** One tick's tally. */
class Work {
  submits = 0;
  acted = 0;
  deferred = 0;
  readonly errors: string[] = [];
  readonly notes: string[] = [];
  rows = 0;
  failedRows = 0;
  /** Set when the version gate, read again before a failure submit, says to do nothing more for the pair this tick. */
  halted = false;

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
/**
 * Whether the row's last outcome was one of `classes` for this same call: `lastClass` is one field for the row's three
 * calls, and `lastError` (the classifier's detail) starts with the call's name. A warning "once per transition" (a
 * refusal or an over-cap skip) is per dispute and call this way, so one call's state never silences another's.
 */
const lastOutcomeOf = (row: DisputeRecord, action: DisputeAction, classes: readonly string[]) =>
  classes.includes(row.lastClass ?? "") && (row.lastError ?? "").startsWith(`${FUNCTION_NAMES[action]}: `);
/**
 * A row parked by creation-failure guard b: its creation failure could not verify. The lane re-reads it every
 * `recheckMs`.
 */
const failureParked = (row: Pick<DisputeRecord, "stage" | "parkedReason">) =>
  row.stage === "parked" && parkedAction(row) === "failure";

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
  /** The bot clock time of the last read of the gate that gave `gateResult`. */
  private gateReadAt: number | null = null;
  /** Consecutive rechecks per call and dispute (`<action>:<foreignId>`); in memory, so a restart starts them over. */
  private readonly rechecks = new Map<string, number>();
  /** Where each loop's round-robin over its due rows resumes. */
  private readonly pages: Record<"home" | "foreign", bigint | undefined> = { home: undefined, foreign: undefined };
  private creationTimeout: bigint | null = null;
  /** The home log scan's and the foreign probe's failing streaks; in memory, so a restart starts them over. */
  private readonly streaks: Record<WatchedRead, ReadStreak | null> = { scan: null, probe: null };
  /** When the lane first saw each ruled dispute (`<foreignId>:<hash>`, bot clock); in memory. */
  private readonly ruledSince = new Map<string, number>();
  /**
   * The last warning for disputes that stopped moving: when it went out (bot clock) and which of the disputes it listed
   * are still listed. In memory, so a restart sends it again.
   */
  private stalledAlert: { at: number; foreignIds: Set<bigint> } | null = null;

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
    if (gate.status === "unsupported") return this.off(gate.detail);
    const work = new Work();
    const memory = await this.homeMemory();
    this.creationTimeout = null;
    await this.sweepOperations("create", work);
    await this.sweepOperations("failure", work);
    let scanFailure: string | null = null;
    try {
      await this.recoverUnknown(memory, work);
      await this.scanLogs(memory, work);
    } catch (error) {
      scanFailure = message(error);
      work.errors.push(`log scan: ${scanFailure}`);
      this.ports.logger.warn("dispute log scan failed", { pairId: this.pairId, error });
    }
    await this.watchRead("scan", scanFailure);
    try {
      await this.recoverMissed(memory, work);
    } catch (error) {
      work.errors.push(`missed delivery check: ${message(error)}`);
      this.ports.logger.warn("dispute missed delivery check failed", { pairId: this.pairId, error });
    }
    for (const row of await this.dueRows("home")) {
      if (ctx?.signal.aborted || work.halted) break;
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
    await this.pruneHeld(memory);
    await this.notifyHeld(memory);
    await this.ports.journal.recordObservation(this.homeKey, toJson(memory), this.now());
    await this.publishSummary(memory);
    // The gate read again before a creation failure may have turned the lane off this tick.
    const after = this.gateResult as GatewayVersionGate | null;
    if (after?.status === "unsupported") return this.off(after.detail);
    return work.result("home");
  }

  private async tickForeign(ctx?: TickContext): Promise<TickResult> {
    const gate = await this.gate();
    if (gate.status === "unreadable") return { status: "failed", summary: gate.detail };
    if (gate.status === "unsupported") return this.off(gate.detail);
    const work = new Work();
    await this.sweepOperations("execute", work);
    let probeFailure: string | null = null;
    try {
      await this.probe(work);
    } catch (error) {
      probeFailure = message(error);
      work.errors.push(`probe: ${probeFailure}`);
      this.ports.logger.warn("dispute probe failed", { pairId: this.pairId, error });
    }
    await this.watchRead("probe", probeFailure);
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

  /** The lane is off (an unsupported gateway version): it reads nothing more, so none of its reads is failing. */
  private off(detail: string): TickResult {
    for (const read of ["scan", "probe"] as const) {
      this.streaks[read] = null;
      this.ports.liveness.clear(`${this.summaryKey}:${read}`);
    }
    return { status: "suspended", summary: `dispute lane off: ${detail}` };
  }

  /**
   * After each home log scan (`scan`, with the unknown deliveries' re-read) or foreign probe (`probe`): `failure` is
   * its error, null when it succeeded. Without them nothing new is serviced (no message is stored, or no new dispute
   * is found), while the tick can still end `acted` or `deferred` on the rows it serviced, so the scheduler's alert
   * may never see it. A read that has kept failing for `failingAfterMs` from the streak's first failure holds the
   * liveness problem `dispute:<pair>:<scan|probe>` and sends a critical, again at every failed read (the notifier lets
   * it through once per dedup window; the key is per pair, read and streak). The first read that succeeds clears it
   * and, once the critical went out, sends one info.
   */
  private async watchRead(read: WatchedRead, failure: string | null): Promise<void> {
    const key = `${this.summaryKey}:${read}`;
    const what = read === "scan" ? "DisputeReceived log scan" : "dispute probe";
    const nowMs = this.now().getTime();
    const streak = this.streaks[read];
    if (failure === null) {
      if (!streak) return;
      this.streaks[read] = null;
      this.ports.liveness.clear(key);
      if (!streak.alerted) return;
      await this.notify({
        severity: "info",
        title: `The ${what} of ${this.pairId} works again`,
        body:
          `It succeeded after ${streak.failures} failures in a row over ${formatDuration(nowMs - streak.since)} ` +
          `(since ${new Date(streak.since).toISOString()}).`,
        dedupKey: `dispute:${this.pairId}:${read}-recovered:${streak.since}`,
      });
      return;
    }
    const current = streak ?? { since: nowMs, failures: 0, alerted: false };
    current.failures += 1;
    this.streaks[read] = current;
    const failingMs = nowMs - current.since;
    if (failingMs < this.deps.failingAfterMs) return;
    current.alerted = true;
    const since = new Date(current.since).toISOString();
    this.ports.liveness.report({
      key,
      summary: `${what} of ${this.pairId}: ${current.failures} failures in a row since ${since}; last: ${failure}`,
      since: new Date(current.since),
    });
    const scan = read === "scan";
    await this.notify({
      severity: "critical",
      title: `The ${what} of ${this.pairId} keeps failing`,
      body:
        (scan
          ? `Every DisputeReceived scan of the ${this.pairId} HomeGateway has failed for `
          : `Every read of new dispute IDs on the ${this.pairId} ForeignGateway has failed for `) +
        `${formatDuration(failingMs)} (since ${since}): ${current.failures} in a row, the last: ${failure}. ` +
        (scan
          ? "No delivered message is stored meanwhile, so no new dispute of the pair is created"
          : "No new dispute is recorded meanwhile, so none is followed, created or executed") +
        ", while the loop's ticks may still end acted or deferred on the disputes it already has.",
      dedupKey: `dispute:${this.pairId}:${read}-failing:${current.since}`,
      action: scan
        ? "Check the home chain's RPC. A provider that caps eth_getLogs below " +
          `dispute.pairs.${this.pairId}.logChunkBlocks (${this.config.logChunkBlocks} blocks) refuses every chunk, ` +
          "and its error may not say so: lower logChunkBlocks to the provider's cap. Else the RPC itself (URL, key, " +
          "rate limit, a node that no longer serves the logs). The scan retries every tick from its cursor; an " +
          "info follows when it succeeds again."
        : "Check the foreign chain's RPC (URL, key, rate limit, the node itself). The probe retries every tick from " +
          "its cursor; an info follows when it succeeds again.",
    });
  }

  /**
   * Each gateway's `version()` accepted from it (`acceptedGatewayVersions`). A supported answer holds for
   * `versionRecheckMs` (bot clock), then both are read again; `fresh` reads them now (before every
   * `sendCreationFailure` submit). An unreadable answer changes nothing and is read again next time: the caller does
   * nothing more for the pair this tick. An unsupported one turns the pair's lane off for the rest of the process, with
   * one critical.
   */
  private async gate(fresh = false): Promise<GatewayVersionGate> {
    const cached = this.gateResult;
    if (cached?.status === "unsupported") return cached;
    const nowMs = this.now().getTime();
    const recent = this.gateReadAt !== null && nowMs - this.gateReadAt < this.deps.versionRecheckMs;
    if (cached && recent && !fresh) return cached;
    const result = await checkGatewayVersions(this.deps.home, this.deps.foreign, this.deps.supportedVersions);
    if (result.status === "unreadable") return result;
    this.gateResult = result;
    this.gateReadAt = nowMs;
    if (result.status === "unsupported") {
      const prior = (await this.observation(this.summaryKey)) as {
        versionGate?: { status?: unknown; detail?: unknown };
      };
      if (prior?.versionGate?.status !== "unsupported" || prior.versionGate.detail !== result.detail) {
        // The refund reserve reads nothing owed only for the one-step pair; any other answer holds the sweep, and
        // the reserve does not read `enabled`, so disabling the lane does not release it.
        const oneStep = result.home === ONE_STEP_GATEWAY_VERSION && result.foreign === ONE_STEP_GATEWAY_VERSION;
        await this.notify({
          severity: "critical",
          title: `The dispute lane of ${this.pairId} is off: unsupported gateway version`,
          body:
            `${result.detail}. No dispute of this pair is serviced (no createReceivedDispute, executeRuling or ` +
            "sendCreationFailure). " +
            (oneStep
              ? `Both gateways are the one-step ${ONE_STEP_GATEWAY_VERSION} ones, which owe no refunds: the refill, ` +
                "the reporter funding and the rate updates go on as before."
              : "The reporter funding and the rate updates go on, but the refill holds the pair's sweep: only the " +
                `one-step ${ONE_STEP_GATEWAY_VERSION} pair reads no refunds owed.`),
          dedupKey: `dispute:${this.pairId}:version`,
          action: oneStep
            ? "None on the one-step pair: nothing else stops. A hand-written configuration may disable dispute " +
              "servicing for it instead; the gate is read again at the next start."
            : "Point the pair at gateways of a supported version (fresh proxies), or back at the one-step " +
              `${ONE_STEP_GATEWAY_VERSION} pair; disabling dispute servicing does not release the refill's sweep. ` +
              "The gate is read again at the next start.",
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
      // The chain shows it done, so the row closes; the operation stays in attention for the operator.
      if (attention && base !== "ruled") update.openOperationId = null;
      await this.ports.journal.updateDispute(this.pairId, row.foreignId, update);
      return;
    }
    if (!this.allowlisted(row.arbitrable)) {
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

  /** Whether `executeRuling.arbitrables` lets the bot execute this arbitrable's rulings. */
  private allowlisted(arbitrable: Address): boolean {
    const allowed = this.config.executeRuling.arbitrables;
    return allowed === "any" || allowed.some((address) => address.toLowerCase() === arbitrable.toLowerCase());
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

  /** The ID no longer holds the row's dispute. Another one: the row starts over. None: warn and read again. */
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
      // Only an operation in attention gets here (continueOperation settles any other first), and the journal refuses
      // the reset while it is linked: the row starts over once the operator closes it, who must know its dispute moved.
      if (row.lastClass !== "reorged") {
        await this.notify({
          severity: "warning",
          title: `Dispute #${row.foreignId} of ${this.pairId} changed while its operation needs attention`,
          body:
            `disputeIDtoHash(${row.foreignId}) moved from ${row.hash} to ${state.hash} (a reorg) while operation ` +
            `${row.openOperationId} is in attention. The row is reset to the new dispute only once that operation is ` +
            "closed.",
          dedupKey: `dispute:${this.pairId}:${row.foreignId}:moved:${state.hash}`,
          operationId: row.openOperationId,
          action:
            `Close operation ${row.openOperationId} (close-operation) as its transaction shows, knowing the dispute ` +
            "it served is no longer at this ID; the row then starts over, with the 'changed' warning.",
        });
      }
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
   * come from it. A log with no row: relayed on the foreign chain means the probe is behind, so the scan
   * stops before it and reads it again later (moving on would lose the message), unless the row of its foreign ID
   * holds another hash (a reorg: that row starts over); not relayed is an unknown delivery. A chunk answered without
   * an error is taken as read: one a lagging `getLogs` backend answered short is found afterwards by `recoverMissed`.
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
          // Its ID holds a row with another hash: a foreign reorg before the delivery. The row starts over.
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
   * An unknown delivery: one critical per hash. Its bytes are not stored, so nothing is created from it while the
   * ForeignGateway shows the dispute not relayed; `recoverUnknown` reads it again once it does.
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
   * An unknown delivery whose dispute now has a row that shows it relayed: the foreign read that judged it
   * may have lagged (a false alarm), or the delivery came before the relay. It is no longer an unknown delivery, so
   * the scan reads its block again and the dispute is serviced from that delivered message, with one warning naming
   * both cases.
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

  /**
   * A delivery the scan passed without reading it: a received row (`receivedAt` set, neither created nor failed) with
   * no stored message, while the block before the `home-log` cursor is later than `receivedAt`, the time of the
   * delivery's block. A load-balanced home RPC whose `getLogs` backend lags the one that answered the head returns a
   * range short with no error (`ChainClient.getLogs`), and the scan moved past it. The scan is moved back to the first
   * block of that time, found by a binary search over block timestamps from `homeStartBlock`, and reads the log again
   * (it skips the logs it has stored), with one warning per dispute. A delivery before `homeStartBlock` stays where it
   * is: no block from there has its time.
   *
   * Only strictly later counts: several blocks may share one timestamp, and a block of the delivery's own second may
   * still be ahead of the cursor. One timestamp read per tick while a row is due a search; one search per tick, for
   * the earliest delivery. A dispute is searched again only `backoff.initialMs` after a search, and `backoff.maxMs`
   * after one that moved the scan back or found no block of its time, so a backend that keeps lagging cannot keep
   * the scan reading the same blocks. When the node does not know the block before the cursor (its block reads lag
   * the head too), the check steps back from it in doubling steps, up to `MISSED_STEP_BACK_BLOCKS`, to the nearest
   * block it knows and compares that block's time instead. A block the search meets that the node does not know
   * (null), or a read that fails, moves nothing.
   */
  private async recoverMissed(memory: HomeMemory, work: Work): Promise<void> {
    const { journal } = this.ports;
    const rows = (
      await journal.listDisputes({ pairId: this.pairId, stage: ["received", "waiting-funds", "failure-due"] })
    ).filter((row) => row.message === null && row.receivedAt !== 0n && !row.homeCreated && !row.homeCreationFailed);
    for (const key of Object.keys(memory.missed)) {
      if (!rows.some((row) => row.hash.toLowerCase() === key)) delete memory.missed[key];
    }
    const nowMs = this.now().getTime();
    const due = rows.filter((row) => {
      const next = Date.parse(memory.missed[row.hash.toLowerCase()]?.nextSearchAt ?? "");
      return !(next > nowMs); // a time that does not parse is due
    });
    if (due.length === 0) return;
    const start = BigInt(this.config.homeStartBlock ?? 0);
    const cursor = await journal.getDisputeCursor(this.pairId, "home-log");
    if (cursor === undefined || cursor - 1n < start) return;
    // The last block scanned, else the nearest one before it the node knows: block reads can reach a backend that
    // lags the head as the getLogs one does. An earlier block's time is never later, so it never shows a miss that
    // did not happen.
    const tip = cursor - 1n;
    let last = tip;
    let scannedTo = await this.deps.homeChain.getBlockTimestamp(last);
    for (let back = 1n; scannedTo === null && back <= MISSED_STEP_BACK_BLOCKS && tip - back >= start; back *= 2n) {
      last = tip - back;
      scannedTo = await this.deps.homeChain.getBlockTimestamp(last);
    }
    if (scannedTo === null) return;
    const missed = due
      .filter((row) => row.receivedAt < scannedTo)
      .sort((a, b) => (a.receivedAt < b.receivedAt ? -1 : a.receivedAt > b.receivedAt ? 1 : 0));
    if (missed.length === 0) return;
    const { initialMs, maxMs } = this.config.backoff;
    const mark = (row: DisputeRecord, waitMs: number): MissedEntry => {
      const key = row.hash.toLowerCase();
      const entry = memory.missed[key] ?? { foreignId: row.foreignId, nextSearchAt: "", warned: false };
      entry.nextSearchAt = new Date(nowMs + waitMs).toISOString();
      memory.missed[key] = entry;
      return entry;
    };
    const first = missed[0]!;
    // Marked before the search, so a read that throws still waits the backoff.
    mark(first, initialMs);
    const found = await firstBlockAtOrAfter(this.deps.homeChain, first.receivedAt, start, last);
    if (found.status === "unknown") {
      work.notes.push(`missed delivery check: block ${found.block} unknown to the home RPC`);
      return;
    }
    if (found.status === "none") return;
    if (found.timestamp !== first.receivedAt) {
      // No block from `homeStartBlock` has the delivery's time: delivered before it (or the node's answers disagree).
      mark(first, maxMs);
      this.ports.logger.info("dispute delivered before the scanned blocks", {
        pairId: this.pairId,
        foreignId: first.foreignId,
        receivedAt: first.receivedAt,
        homeStartBlock: start,
      });
      return;
    }
    const current = await journal.getDisputeCursor(this.pairId, "home-log");
    if (current === undefined || current > found.block) {
      await journal.setDisputeCursor(this.pairId, "home-log", found.block);
    }
    work.acted += 1;
    work.notes.push(`scan moved back to block ${found.block} for a missed delivery`);
    // Every missed delivery is at or after that block: each is read again, and waits `maxMs` before another move.
    for (const row of missed) {
      const entry = mark(row, maxMs);
      if (entry.warned) continue;
      entry.warned = true;
      await this.notify({
        severity: "warning",
        title: `Dispute #${row.foreignId} of ${this.pairId}: the log scan missed its delivery`,
        body:
          `The HomeGateway shows dispute #${row.foreignId} (${row.hash}) delivered at ` +
          `${new Date(Number(row.receivedAt) * 1000).toISOString()} (receivedAt ${row.receivedAt}), but the ` +
          "DisputeReceived scan passed later blocks without reading its log: the home RPC answered " +
          "getLogs short of the range with no error (a load-balanced provider whose getLogs backend lags the one " +
          `that answered the head). The bot moves the scan back to home block ${found.block} and reads it again, ` +
          `at most once per dispute every ${maxMs} ms.`,
        dedupKey: `dispute:${this.pairId}:missed:${row.hash}`,
        action:
          "Check the home RPC: use a provider, or one pinned backend, whose eth_getLogs fails rather than answering " +
          "short of the range.",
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
      // While the operator decides: a dispute that left this foreign ID is reported now (`reorged`, one warning);
      // the row starts over once the operation is closed.
      const foreignHash = await this.deps.foreign.disputeHash(row.foreignId);
      if (!sameHash(foreignHash, row.hash)) {
        const state = await this.deps.foreign.readDispute(row.foreignId);
        await this.reorged(row, state && sameHash(state.hash, foreignHash) ? state : null, work);
        return;
      }
      const current = await journal.updateDispute(this.pairId, row.foreignId, { ...facts, stage: nextStage(merged) });
      const operation = await journal.getOperation(row.openOperationId!);
      if (operation?.kind === OPERATION_KINDS.create) await this.holdForAttention(current, received, operation, memory);
      return;
    }
    // A create parked (a bot bug) stays parked. A failure parked by guard b is serviced as `failure-due` at each slow
    // re-check: the final create attempt again, then the guards (b read again), and it stays parked while b fails.
    if (row.stage === "parked" && !failureParked(row)) {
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
    // The foreign ID must still hold this dispute, or the create would pay for a dispute no ForeignGateway has.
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
    const known =
      current.stage === "failure-due" ||
      failureParked(current) ||
      memory.waiting[String(row.foreignId)]?.pastDeadline === true;
    const pastDeadline = deadline === "passed" || (deadline === "unknown" && known);
    await this.tryCreate(current, received, pastDeadline, memory, work);
  }

  /**
   * What the chain says of `receivedAt + creationTimeout`: after a bot-clock pre-filter (`marginSeconds` early), a
   * read-only simulation of `sendCreationFailure`, which reverts `CreationTimeoutNotPassed` before it. This simulation
   * only tells the time: the failure is sent by `tryFailure` alone. `creationTimeout` is read live once per tick.
   * `unknown` when the simulation proves nothing (an RPC error, a revert the state contradicts).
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

  /**
   * Creation-failure guard a: the row's own create operation is in attention, so nothing is sent for the dispute (no
   * create, no failure), but its state is still read. Past the deadline on chain time the row is `failure-due` with a
   * guard-a held entry: one warning, and the pair's daily held critical while it lasts. Its class (`attention`) and its
   * next check are left as they are, so it still counts as attention and closes by state at the next tick.
   */
  private async holdForAttention(
    row: DisputeRecord,
    received: HomeReceivedDispute,
    operation: Operation,
    memory: HomeMemory
  ): Promise<void> {
    // A create operation is sent from `received` or `failure-due` only (tryCreate moves the row there first).
    if (row.stage !== "received" && row.stage !== "failure-due") return;
    const deadline = await this.deadline(row, received);
    // Chain time only moves forward: when this read proves nothing, what an earlier read proved still holds.
    if (deadline !== "passed" && !(deadline === "unknown" && row.stage === "failure-due")) return;
    await this.warnHeld(row, memory, "a", `create operation ${operation.id} is ${operation.status}`, null);
    if (row.stage !== "failure-due") {
      await this.ports.journal.updateDispute(this.pairId, row.foreignId, { stage: nextStage(row, "failure-due") });
    }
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
      // A message check failed: fetch the log again by its locator once, then check again.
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
    const key = String(row.foreignId);
    if (verdict.action === "submit" && check.ok) {
      // Never a create while a creation failure operation of this dispute is open or in attention.
      const failure = await this.operationOf(row, "failure");
      if (failure) {
        await this.ports.journal.updateDispute(this.pairId, row.foreignId, {
          lastClass: FAILURE_IN_FLIGHT,
          lastError: `createReceivedDispute: creation failure operation ${failure.id} is ${failure.status}`,
          nextCheckAt: null,
        });
        work.deferred += 1;
        return;
      }
      // The pre-simulation passed, so funds no longer block it: the row leaves waiting-funds and its demand goes,
      // whatever the submit brings (a refusal before signing proves nothing about funds and keeps that). A failure
      // parked by guard b leaves the park too: the create is tried as usual. No guard holds it any more; what was
      // notified for it stays until the row moves on.
      delete memory.waiting[key];
      if (memory.held[key]) memory.held[key].guard = null;
      if (row.stage === "waiting-funds" || failureParked(row)) {
        row = await this.ports.journal.updateDispute(this.pairId, row.foreignId, {
          stage: pastDeadline ? "failure-due" : "received",
        });
      }
      await this.submitNew(row, "create", check.request, work, { memory, pastDeadline });
      return;
    }
    // The creation-failure rule, the only path to sendCreationFailure: past the deadline, this tick's final create
    // pre-simulation reverted with a reason that qualifies, on a message that passed the message checks on this exact
    // calldata.
    if (pastDeadline && check.ok && outcome!.kind === "simulation-error" && verdict.qualifiesForFailure) {
      await this.tryFailure(row, received, verdict, memory, work);
      return;
    }
    await this.conclude(row, "create", verdict, after, { work, memory, pastDeadline });
  }

  // ---- home: the creation failure ------------------------------------------------------------------------------

  /**
   * After a final create attempt that qualifies: the guards in order, each of which defers the failure (b parks
   * it); then the version gate read again; then the pre-simulation and the soft cap; then
   * `sendCreationFailure(hash)` as one operation per attempt (`creation-failure`, key with the attempt number). The
   * create is still tried at every later visit first, so a create that lands first wins.
   */
  private async tryFailure(
    row: DisputeRecord,
    received: HomeReceivedDispute,
    created: Classification,
    memory: HomeMemory,
    work: Work
  ): Promise<void> {
    const { journal } = this.ports;
    // The court reverted the create with a decoded reason: funds no longer block it.
    delete memory.waiting[String(row.foreignId)];
    // a. No create operation of this dispute open or in attention.
    const create = await this.operationOf(row, "create");
    if (create) {
      return this.holdFailure(row, memory, work, "a", `create operation ${create.id} is ${create.status}`, created);
    }
    // b. Enough oracles can carry the failure back: a home reporter, or a light client by configuration.
    const oracles = await this.failureOracles(received);
    if (oracles.counted < received.threshold) return this.parkFailure(row, memory, work, oracles.detail, created);
    // c. The reporter routes serving those oracles are neither suspended nor short (the reporter lane's observations).
    const routes = await this.blockedRoutes(oracles.reporters);
    if (routes) return this.holdFailure(row, memory, work, "c", routes, created);
    // d. Relayed on the foreign chain: the fresh read that decides an unknown delivery.
    const data = await this.deps.foreign.disputeData(row.hash);
    if (!data.relayed || data.id !== row.foreignId) {
      const detail =
        data.id === row.foreignId
          ? `the ForeignGateway shows dispute #${row.foreignId} not relayed`
          : `the ForeignGateway has no dispute ${row.hash} under #${row.foreignId} (it shows ID ${data.id})`;
      return this.holdFailure(row, memory, work, "d", detail, created);
    }
    // Guards a-d pass: none holds the failure now, so the held critical and `failureHeld` no longer name one, whatever
    // the gate and the pre-simulation below say. What was notified stays, so a guard that holds again later
    // does not warn twice.
    const held = memory.held[String(row.foreignId)];
    if (held) {
      held.guard = null;
      held.reason = "no guard holds it";
    }
    // The version gate, read again before any sendCreationFailure.
    const gate = await this.gate(true);
    if (gate.status !== "supported") {
      work.halted = true;
      work.deferred += 1;
      work.notes.push(
        gate.status === "unreadable"
          ? `version gate unreadable before the creation failure of #${row.foreignId}: nothing more this tick`
          : `dispute lane off before the creation failure of #${row.foreignId}: ${gate.detail}`
      );
      return;
    }
    if (row.stage !== "failure-due") {
      row = await journal.updateDispute(this.pairId, row.foreignId, { stage: "failure-due" });
    }
    const request = this.deps.home.sendCreationFailureTx(row.hash);
    const outcome = await this.simulate(this.deps.homeChain, request, "failure");
    const after: StateRead | null =
      outcome.kind === "simulated"
        ? { action: "failure", view: homeView(received), facts: homeFacts(received) }
        : await this.readState(row, "failure");
    const verdict = classify("failure", outcome, { home: after ? (after.view as HomeStateView) : null });
    if (verdict.action === "submit") {
      this.ports.logger.info("dispute creation failure due", {
        pairId: this.pairId,
        foreignId: row.foreignId,
        create: created.detail,
      });
      await this.submitNew(row, "failure", request, work, { memory, pastDeadline: true });
      return;
    }
    await this.conclude(row, "failure", verdict, after, { work, memory, pastDeadline: true });
  }

  /** An operation of `action` for this dispute (its foreign ID and hash) that is open or in attention. */
  private async operationOf(row: DisputeRecord, action: DisputeAction): Promise<Operation | undefined> {
    const operations = await this.ports.journal.listOperations({
      kind: OPERATION_KINDS[action],
      pairId: this.pairId,
      status: ["open", "attention"],
    });
    return operations.find((operation) => {
      const payload = operation.payload as unknown as DisputeOperationPayload;
      return BigInt(payload.foreignId) === row.foreignId && sameHash(payload.hash, row.hash);
    });
  }

  /**
   * Creation-failure guard b: of the dispute's `oracleIDs`, those with a non-zero home `oracles(id).outboundReporter`
   * (their reporters, for guard c), plus those listed in `creationFailure.lightClientOracles`. Yaho skips a muted
   * reporter, so a failure sent with fewer than the threshold could never verify on the foreign chain.
   */
  private async failureOracles(
    received: HomeReceivedDispute
  ): Promise<{ counted: bigint; reporters: Address[]; detail: string }> {
    const light = new Set(this.config.creationFailure.lightClientOracles.map((id) => BigInt(id)));
    const reporters: Address[] = [];
    const muted: bigint[] = [];
    let counted = 0n;
    for (const id of received.oracleIDs) {
      const reporter = await this.deps.home.outboundReporter(id);
      if (reporter.toLowerCase() !== ZERO_ADDRESS) {
        counted += 1n;
        if (!reporters.some((known) => known.toLowerCase() === reporter.toLowerCase())) reporters.push(reporter);
      } else if (light.has(id)) {
        counted += 1n;
      } else {
        muted.push(id);
      }
    }
    const detail =
      `${counted} of the dispute's ${received.oracleIDs.length} oracles can carry the failure (a home reporter, or ` +
      `listed in creationFailure.lightClientOracles), below its threshold ${received.threshold}; muted: ` +
      `${muted.map((id) => `#${id}`).join(", ") || "none"}`;
    return { counted, reporters, detail };
  }

  /**
   * Creation-failure guard c: the reporter lane's observation (`reporter:<routeId>`) of every home route of the pair
   * whose reporter is one of `reporters`. A route is blocked when it has no observation yet, is suspended, its balance
   * is unknown, or it is short: its balance below its low-water mark. A reporter no route serves is outside the
   * reporter lane, so its observations say nothing of it; the pre-simulation still stops a failure whose dispatch would
   * revert (a reporter that cannot pay reverts the whole call). Null when no route blocks it; else why.
   */
  private async blockedRoutes(reporters: readonly Address[]): Promise<string | null> {
    const blocked: string[] = [];
    for (const route of this.deps.homeRoutes) {
      if (!reporters.some((reporter) => reporter.toLowerCase() === route.reporter.toLowerCase())) continue;
      const key = `reporter:${route.id}`;
      const value = (await this.observation(key)) as
        | { balance?: unknown; lowWater?: unknown; suspended?: unknown; reason?: unknown }
        | undefined;
      if (!value) blocked.push(`${route.id}: no reporter observation yet`);
      else if (value.suspended === true) blocked.push(`${route.id}: suspended (${String(value.reason ?? "unknown")})`);
      else if (typeof value.balance !== "bigint") blocked.push(`${route.id}: balance unknown`);
      else if (typeof value.lowWater === "bigint" && value.balance < value.lowWater) {
        blocked.push(`${route.id}: short (balance ${value.balance} below low-water ${value.lowWater})`);
      }
    }
    return blocked.length > 0 ? `reporter routes not ready: ${blocked.join("; ")}` : null;
  }

  /** The held entry of a dispute, created when it is new; its guard and reason are this visit's. */
  private holdEntry(memory: HomeMemory, row: DisputeRecord, guard: FailureGuard | null, reason: string): HeldEntry {
    const key = String(row.foreignId);
    const entry = memory.held[key] ?? { since: this.now().toISOString(), guard, reason, notified: [] };
    entry.guard = guard;
    entry.reason = reason;
    memory.held[key] = entry;
    return entry;
  }

  /**
   * The held entry of guard a, c or d for this visit, and its warning, once per dispute and guard. `created`:
   * the final create attempt that qualified; null when none was made (the row's own create is in attention).
   */
  private async warnHeld(
    row: DisputeRecord,
    memory: HomeMemory,
    guard: "a" | "c" | "d",
    detail: string,
    created: Classification | null
  ): Promise<void> {
    const entry = this.holdEntry(memory, row, guard, detail);
    if (entry.notified.includes(`guard-${guard}`)) return;
    entry.notified.push(`guard-${guard}`);
    await this.notify({
      severity: "warning",
      title: `The creation failure of dispute #${row.foreignId} of ${this.pairId} is held (guard ${guard})`,
      body: created
        ? `It is past its creation timeout and its last createReceivedDispute attempt reverts (${created.detail}), ` +
          `but ${detail}. The bot does not send sendCreationFailure until this clears; it keeps trying the create ` +
          "first, and checks again after the backoff."
        : `It is past its creation timeout, neither created nor failed, but ${detail}. The bot sends nothing for ` +
          "it (no create, no sendCreationFailure) until the operation is closed; it keeps reading the dispute's state.",
      dedupKey: `dispute:${this.pairId}:${row.foreignId}:failure-guard-${guard}`,
      action: GUARD_ACTIONS[guard],
    });
  }

  /**
   * Creation-failure guards a, c and d: defer, one warning per dispute and guard, and retry after
   * `backoff.initialMs`.
   */
  private async holdFailure(
    row: DisputeRecord,
    memory: HomeMemory,
    work: Work,
    guard: "a" | "c" | "d",
    detail: string,
    created: Classification
  ): Promise<void> {
    await this.warnHeld(row, memory, guard, detail, created);
    work.deferred += 1;
    await this.ports.journal.updateDispute(this.pairId, row.foreignId, {
      // Guard a comes before b: it leaves a failure parked by b where it is.
      stage: guard === "a" && failureParked(row) ? "parked" : "failure-due",
      lastClass: failureGuardClass(guard),
      lastError: `sendCreationFailure held by guard ${guard}: ${detail}`,
      nextCheckAt: this.later(this.config.backoff.initialMs),
    });
  }

  /**
   * Creation-failure guard b: too few oracles can carry the failure, so it could never verify on the foreign chain.
   * The dispute is parked with one critical, and visited again every `recheckMs`: the create is tried first, then the
   * guards.
   */
  private async parkFailure(
    row: DisputeRecord,
    memory: HomeMemory,
    work: Work,
    detail: string,
    created: Classification
  ): Promise<void> {
    const entry = this.holdEntry(memory, row, "b", detail);
    if (!failureParked(row) && !entry.notified.includes("guard-b")) {
      await this.notify({
        severity: "critical",
        title: `Dispute #${row.foreignId} of ${this.pairId} parked: its creation failure could never verify`,
        body:
          `It is past its creation timeout and its last createReceivedDispute attempt reverts (${created.detail}), ` +
          `but ${detail}. The bot does not send sendCreationFailure; every ` +
          `${this.config.executeRuling.recheckMs} ms it tries the create again, then reads the oracles again.`,
        dedupKey: `dispute:${this.pairId}:${row.foreignId}:failure:parked`,
        action: GUARD_ACTIONS.b,
      });
    }
    if (!entry.notified.includes("guard-b")) entry.notified.push("guard-b");
    work.deferred += 1;
    await this.ports.journal.updateDispute(this.pairId, row.foreignId, {
      stage: "parked",
      parkedReason: parkedReason("failure", `guard b: ${detail}`),
      lastClass: failureGuardClass("b"),
      lastError: `sendCreationFailure held by guard b: ${detail}`,
      nextCheckAt: this.later(this.config.executeRuling.recheckMs),
    });
  }

  // ---- calls ---------------------------------------------------------------------------------------------------

  /** The pre-simulation from the bot's EOA, then the soft cap: `estimate + buffer` above the cap is not sent. */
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

  /** One operation per attempt: recorded, linked to the row, then submitted with the hard cap (`maxGas`). */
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
    // A failure operation exists only past the deadline.
    const pastDeadline =
      action === "failure" ||
      row.stage === "failure-due" ||
      failureParked(row) ||
      memory?.waiting[String(row.foreignId)]?.pastDeadline === true;
    const settled = await this.settle(row, operation, action, step!, outcome, work, { memory, pastDeadline });
    // The settle concluded this row's turn (its backoff, its next check): nothing more for it this tick.
    return { row: settled, busy: true };
  }

  /**
   * A submit's outcome. Pending: resumed next tick. Replaced or unknown: the operation goes to attention, the
   * row keeps reading the state. Otherwise the state read decides, the operation closes, and then one row write
   * books the receipt's gas, clears the operation and applies the verdict, so a crash in between books the gas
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
      mined: outcome.status === "reverted",
      extra: { openOperationId: null, ...(gas ? { addGas: { action, ...gas } } : {}) },
    });
  }

  /** The state a verdict is read against: the classifier's view of what `readState` returned. */
  private classifyState(action: DisputeAction, state: StateRead | null, pastDeadline: boolean) {
    if (action === "execute") return { foreign: state ? (state.view as ForeignStateView) : null };
    const home = state ? (state.view as HomeStateView) : null;
    // A submitted create came from `createTx`, so its message passed the message checks.
    return action === "create" ? { home, messageVerified: true, pastDeadline } : { home };
  }

  /**
   * Whether another account's effect seen at the head (created or creation failed at home, executed on the foreign
   * chain) holds at the block the scan and the probe treat as final (`head - confirmations + 1`). The lane believes
   * such an effect, which moves the row out of its leg for good, only then. The head itself is final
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
   * fire on a transition (once). The never-qualify cases all end here as retry, backoff or wait; none sends anything.
   */
  private async conclude(
    row: DisputeRecord,
    action: DisputeAction,
    verdict: Classification,
    state: StateRead | null,
    context: { work: Work; memory?: HomeMemory; pastDeadline?: boolean; mined?: boolean; extra?: DisputeUpdate }
  ): Promise<DisputeRecord> {
    const { work, memory } = context;
    const pastDeadline = context.pastDeadline ?? false;
    // A state showing the call done by someone else closes the row only once it is as deep as the scan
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
    let todo: ClassAction | "delay" | "refused" = unconfirmed ? "wait" : verdict.action;
    let rechecks = 0;
    if (todo === "recheck" || todo === "refetch" || todo === "submit") {
      rechecks = (this.rechecks.get(recheckKey) ?? 0) + 1;
      this.rechecks.set(recheckKey, rechecks);
      if (rechecks > MAX_RECHECKS) {
        // A selector the state keeps contradicting is, as far as anyone can tell, the call's own revert (an
        // arbitrable may revert with any selector): count it, so the `executeRuling` give-up stays reachable. Anything
        // else (no state read, a state that lags an outcome) proves no revert: wait longer, count nothing.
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
    // A refusal over the hard cap (the executor's estimate above `maxGas`) is a cap skip like the soft one: one
    // warning, the backoff, no attempt. The executor leaves its report to the loop that set `maxGas`.
    if (todo === "retry" && verdict.class === "gas-cap") todo = "skip";
    // The other refusals before signing: the backoff and one warning, no attempt, so a short EOA or a stopping
    // process leaves one failed operation per backoff, not per tick.
    if (todo === "retry" && REFUSAL_CLASSES.includes(verdict.class)) todo = "refused";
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
      case "refused":
        update.nextCheckAt = this.later(this.config.backoff.initialMs);
        work.deferred += 1;
        if (!lastOutcomeOf(row, action, REFUSAL_CLASSES)) {
          await this.notify({
            severity: "warning",
            title: `${FUNCTION_NAMES[action]} for dispute #${row.foreignId} of ${this.pairId} refused before signing`,
            body:
              `${verdict.detail}. Nothing was sent and no attempt is counted; the bot tries again after ` +
              `${this.config.backoff.initialMs} ms, under a new operation and key.`,
            dedupKey: `dispute:${this.pairId}:${row.foreignId}:${action}:refused`,
            action:
              verdict.class === "gas-reserve"
                ? "Fund the bot's EOA on this chain (the executor's gas reserve notification says how much)."
                : "None if the process was stopping; otherwise check the executor's RPC and the wait budget.",
          });
        }
        break;
      case "skip":
        update.nextCheckAt = this.later(this.config.backoff.initialMs);
        work.deferred += 1;
        if (!lastOutcomeOf(row, action, OVER_CAP_CLASSES)) {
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
        if (action !== "execute" && attempts === this.config.backoff.warnAfterAttempts) {
          await this.notify({
            severity: "warning",
            title: `${FUNCTION_NAMES[action]} for dispute #${row.foreignId} of ${this.pairId} keeps reverting`,
            body: `${attempts} attempts, the last: ${verdict.detail}. The bot keeps trying with backoff.`,
            dedupKey: `dispute:${this.pairId}:${row.foreignId}:${action}:reverting`,
            action:
              action === "create"
                ? "Check the arbitrator (court, ruling mode) and the dispute's extra data."
                : "Check the HomeGateway's Yaho and the home reporters of the dispute's oracles (funding, dispatcher).",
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
      // What the outcome proves about funds. They no longer block the create once a pre-simulation passed (a
      // submit, a cap skip) or the court reverted it with a decoded reason, or once the row moves on (done, parked).
      // Anything else (a retry, a recheck, a wait, a revert with no data) proves nothing: the row keeps waiting-funds
      // and its demand, and its alert state stays.
      const fundsShown = todo === "done" || conclusion === "parked" || FUNDS_SHOWN.includes(verdict.class);
      const waiting = memory?.waiting[key];
      if (todo !== "wait-funds" && fundsShown && memory) delete memory.waiting[key];
      else if (todo !== "wait-funds" && waiting && pastDeadline) waiting.pastDeadline = true;
      if (conclusion === undefined && todo !== "done") {
        if (!fundsShown && row.stage === "waiting-funds") conclusion = "waiting-funds";
        else if (failureParked(row) && todo !== "wait-funds") {
          // Parked by guard b: an outcome that proves nothing keeps the park and its slow re-check.
          conclusion = "parked";
          update.nextCheckAt = this.later(this.config.executeRuling.recheckMs);
        } else conclusion = pastDeadline ? "failure-due" : "received";
      }
    }
    if (action === "failure" && verdict.deadline === "not-passed" && conclusion === undefined) {
      // The chain says the timeout has not passed after all (a lagging or reorged backend): not failure-due.
      conclusion = "received";
    }
    update.stage = nextStage({ ...row, ...facts }, conclusion);
    const concluded = await this.ports.journal.updateDispute(this.pairId, row.foreignId, update);
    // A create of the bot's that reverted on chain carries no revert data (a receipt has none): it is not the
    // creation-failure rule's final attempt, the next visit's pre-simulation is.
    const final = !context.mined && !unconfirmed;
    if (action === "create" && memory && pastDeadline && final && !verdict.qualifiesForFailure) {
      await this.neverQualifies(concluded, todo, verdict, memory);
    }
    return concluded;
  }

  /**
   * Past the deadline, a final create attempt whose outcome never qualifies for the failure (no revert data, an
   * RPC error, a refusal, a cap skip, no message, a message check failing, a state that does not agree) is retried, and
   * raises one critical per dispute. A dispute waiting for funds has its own daily critical, and a parked one
   * its own.
   */
  private async neverQualifies(
    row: DisputeRecord,
    todo: string,
    verdict: Classification,
    memory: HomeMemory
  ): Promise<void> {
    if (!NEVER_QUALIFY_ACTIONS.includes(todo) || row.stage !== "failure-due") return;
    const entry = this.holdEntry(memory, row, null, verdict.detail);
    if (entry.notified.includes("never-qualifies")) return;
    entry.notified.push("never-qualifies");
    await this.notify({
      severity: "critical",
      title: `Dispute #${row.foreignId} of ${this.pairId} is past its creation timeout and cannot be failed yet`,
      body:
        `Its final createReceivedDispute attempt proves no court-side revert: ${verdict.detail} (${verdict.class}). ` +
        "The bot never sends sendCreationFailure on such an outcome: it retries, and sends the failure only after a " +
        "final attempt reverts for a court-side reason.",
      dedupKey: `dispute:${this.pairId}:${row.foreignId}:failure-undecided`,
      action:
        "Check the home RPC (it must return revert data), the bot's EOA and gas caps, and the dispute's stored " +
        "message; anyone can still create the dispute or send the failure by hand.",
    });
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
    const held: Record<string, HeldEntry> = {};
    if (value.held && typeof value.held === "object") {
      for (const [key, entry] of Object.entries(value.held)) {
        held[key] = { ...entry, notified: Array.isArray(entry.notified) ? [...entry.notified] : [] };
      }
    }
    const missed: Record<string, MissedEntry> = {};
    if (value.missed && typeof value.missed === "object") {
      for (const [key, entry] of Object.entries(value.missed)) {
        if (!entry || typeof entry !== "object") continue;
        missed[key] = {
          foreignId: entry.foreignId,
          nextSearchAt: typeof entry.nextSearchAt === "string" ? entry.nextSearchAt : "",
          warned: entry.warned === true,
        };
      }
    }
    return {
      waiting: value.waiting && typeof value.waiting === "object" ? { ...value.waiting } : {},
      waitingWarned: value.waitingWarned === true,
      overdueAlertAt: typeof value.overdueAlertAt === "string" ? value.overdueAlertAt : null,
      unknown: {
        count: typeof unknown.count === "number" ? unknown.count : 0,
        recent: Array.isArray(unknown.recent) ? [...unknown.recent] : [],
      },
      lastScan: value.lastScan ?? null,
      held,
      heldAlertAt: typeof value.heldAlertAt === "string" ? value.heldAlertAt : null,
      missed,
    };
  }

  /** Drops waiting entries whose row has moved on outside the rows this tick read. */
  private async pruneWaiting(memory: HomeMemory): Promise<void> {
    for (const key of Object.keys(memory.waiting)) {
      const row = await this.ports.journal.getDispute(this.pairId, BigInt(key));
      if (!row || row.stage !== "waiting-funds") delete memory.waiting[key];
    }
  }

  /** Drops held entries whose row is no longer `failure-due` or parked by guard b (created, failed, or waiting). */
  private async pruneHeld(memory: HomeMemory): Promise<void> {
    for (const key of Object.keys(memory.held)) {
      const row = await this.ports.journal.getDispute(this.pairId, BigInt(key));
      if (!row || (row.stage !== "failure-due" && !failureParked(row))) delete memory.held[key];
    }
  }

  /**
   * Pair-level: while a guard holds the creation failure of a dispute past its deadline, a critical, raised
   * again every day while it lasts (each dispute also gets one warning per guard, or its park critical).
   */
  private async notifyHeld(memory: HomeMemory): Promise<void> {
    // The daily state lasts while any dispute past its deadline is neither created nor failed: a visit that ends on
    // an outcome proving nothing (an RPC error) between two holds does not raise the critical again.
    if (Object.keys(memory.held).length === 0) memory.heldAlertAt = null;
    const guarded = Object.entries(memory.held).filter(([, entry]) => entry.guard !== null);
    if (guarded.length === 0) return;
    const last = memory.heldAlertAt ? Date.parse(memory.heldAlertAt) : null;
    if (last !== null && this.now().getTime() - last < WAITING_FUNDS_REMINDER_MS) return;
    memory.heldAlertAt = this.now().toISOString();
    const listed = guarded
      .slice(0, LIST_CAP)
      .map(([id, entry]) => `#${id} (guard ${entry.guard}: ${entry.reason})`)
      .join("; ");
    await this.notify({
      severity: "critical",
      title: `Disputes of ${this.pairId} are past their creation timeout, their creation failure held`,
      body:
        `${guarded.length} dispute(s) past receivedAt + creationTimeout, neither created nor failed, whose ` +
        `sendCreationFailure a guard holds back (a: a create in flight or in attention; b: too few oracles; c: ` +
        `reporter routes not ready; d: not relayed): ${listed}. Their juror fees stay locked until the dispute is ` +
        "created or failed.",
      dedupKey: `dispute:${this.pairId}:failure-held`,
      action: "Clear the guard named for each dispute (its warning says how); this is raised again daily.",
    });
  }

  /**
   * Pair-level: one warning when disputes start waiting for funds; past a deadline, a critical raised again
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
        // sendCreationFailure is permissionless: only the bot waits without limit.
        action:
          "Fund the HomeGateway before their creation timeout: past it anyone can send their creation failure. The " +
          "refill tops it up only when the pair's referenceCaseCostEth is set and the ForeignGateway has fees to " +
          "sweep; otherwise send a plain transfer to it now.",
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
          "The bot keeps waiting with no time limit and never sends the creation failure for funding.",
        dedupKey: `dispute:${this.pairId}:waiting-funds-overdue`,
        action:
          "Fund the HomeGateway now (a plain transfer to it): anyone can already send these disputes' creation " +
          "failure. This is raised again daily while it lasts.",
      });
    } else if (overdue.length === 0) {
      memory.overdueAlertAt = null;
    }
  }

  /**
   * The disputes of the pair the lane has not moved for `stallAlertMs`, whatever holds them (an RPC whose
   * `eth_estimateGas` keeps failing, a transaction that stays pending, a scan that stores no message, funds, a guard):
   * - delivered on the home chain (`receivedAt` set) and neither created nor failed, `stallAlertMs` after `receivedAt`;
   * - ruled on the foreign chain and not executed, `stallAlertMs` after the lane first saw it ruled. That time is kept
   *   in memory, so after a restart it counts from the first tick that sees the row ruled.
   *
   * Left out, as the bot does not service them on purpose: a parked row (a create whose message fails the checks, a
   * creation failure that could never verify, an execution given up; each raised its own notification and is listed
   * under `parked`), a ruled row of an arbitrable off `executeRuling.arbitrables`, and every row while the lane is off.
   * A row with a linked operation shows `pending` (its transaction is not final) or `attention`: its `lastClass` is
   * that of the outcome before the submit.
   */
  private async stalledDisputes(rows: readonly DisputeRecord[]): Promise<StalledDispute[]> {
    const nowMs = this.now().getTime();
    const off = this.gateResult?.status === "unsupported";
    const ruled = new Set<string>();
    const stalled: StalledDispute[] = [];
    for (const row of rows) {
      let since: number | null = null;
      if (HOME_STAGES.includes(row.stage) && row.receivedAt !== 0n && !row.homeCreated && !row.homeCreationFailed) {
        since = Number(row.receivedAt) * 1000;
      } else if (row.stage === "ruled" && !row.executed && this.allowlisted(row.arbitrable)) {
        const key = `${row.foreignId}:${row.hash.toLowerCase()}`;
        ruled.add(key);
        since = this.ruledSince.get(key) ?? nowMs;
        this.ruledSince.set(key, since);
      }
      if (off || since === null || nowMs - since < this.config.stallAlertMs) continue;
      let { lastClass, lastError } = row;
      if (row.openOperationId !== null) {
        const operation = await this.ports.journal.getOperation(row.openOperationId);
        if (operation?.status === "open") {
          lastClass = "pending";
          lastError = `operation ${operation.id} is open: its transaction is not final`;
        } else if (operation?.status === "attention") {
          lastClass = "attention";
          lastError = `operation ${operation.id} is in attention: close it (close-operation)`;
        }
      }
      stalled.push({
        foreignId: row.foreignId,
        stage: row.stage,
        lastClass,
        lastError,
        since: new Date(since).toISOString(),
      });
    }
    for (const key of [...this.ruledSince.keys()]) if (!ruled.has(key)) this.ruledSince.delete(key);
    return stalled;
  }

  /**
   * Pair-level: one warning listing the disputes the lane has not moved for `stallAlertMs` (`stalledDisputes`), sent
   * when a dispute the last one did not list joins the list (one that left it and comes back counts again), and
   * otherwise daily while any remain, like the criticals beside it. Each has its own key, so the notifier's dedup
   * window never holds back the one for a dispute that just joined.
   */
  private async notifyStalled(stalled: readonly StalledDispute[]): Promise<void> {
    const ids = new Set(stalled.map((entry) => entry.foreignId));
    const last = this.stalledAlert;
    if (ids.size === 0) {
      this.stalledAlert = null;
      return;
    }
    const nowMs = this.now().getTime();
    if (last) {
      last.foreignIds = new Set([...last.foreignIds].filter((id) => ids.has(id)));
      const joined = [...ids].some((id) => !last.foreignIds.has(id));
      if (!joined && nowMs - last.at < WAITING_FUNDS_REMINDER_MS) return;
    }
    this.stalledAlert = { at: nowMs, foreignIds: ids };
    const after = formatDuration(this.config.stallAlertMs);
    const listed = stalled
      .slice(0, LIST_CAP)
      .map(
        (entry) => `#${entry.foreignId} (${entry.stage}, ${entry.lastClass ?? "no outcome yet"}, since ${entry.since})`
      )
      .join("; ");
    const more = stalled.length > LIST_CAP ? `; and ${stalled.length - LIST_CAP} more` : "";
    await this.notify({
      severity: "warning",
      title: `Disputes of ${this.pairId} have stopped moving`,
      body:
        `${stalled.length} dispute(s) delivered on the home chain and neither created nor failed ${after} after ` +
        `their delivery, or ruled on the foreign chain and not executed ${after} after the bot first saw the ruling: ` +
        `${listed}${more}. The bot keeps servicing them; this lists what it has not moved on, whatever the cause. ` +
        "It is sent again when another dispute joins the list, else daily.",
      dedupKey: `dispute:${this.pairId}:stalled:${nowMs}`,
      action:
        "The class after each stage says what holds it: rpc-error (the chain's RPC fails eth_estimateGas), pending " +
        "(its transaction is not final: see the stuck transaction procedure), attention (close its operation), " +
        "no-message (the home log scan stores no message), insufficient-funds (fund the HomeGateway). `status` " +
        `shows each one's lastError under dispute:${this.pairId} (stalled, the first ${LIST_CAP}). Anyone can still ` +
        "create or execute a dispute by hand.",
    });
  }

  /**
   * `dispute:<pair>`: the pair's summary, recomputed from the rows (health groups it under `dispute`). The warning for
   * disputes that stopped moving, when it is due, goes out first, so a journal that refuses writes cannot hide it.
   */
  private async publishSummary(memory: HomeMemory): Promise<void> {
    const { journal } = this.ports;
    const rows = await journal.listDisputes({ pairId: this.pairId });
    const stalled = await this.stalledDisputes(rows);
    await this.notifyStalled(stalled);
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
        failureHeld: Object.entries(memory.held)
          .slice(0, LIST_CAP)
          .map(([foreignId, entry]) => ({ foreignId: BigInt(foreignId), guard: entry.guard, since: entry.since })),
        noMessage: rows.filter((row) => open(row) && row.lastClass === "no-message").length,
        overCap: rows.filter((row) => open(row) && OVER_CAP_CLASSES.includes(row.lastClass ?? "")).length,
        attention: rows.filter((row) => open(row) && row.lastClass === "attention").length,
        inFlight: rows.filter((row) => row.openOperationId !== null).length,
        parked: rows
          .filter((row) => row.stage === "parked")
          .slice(0, LIST_CAP)
          .map((row) => ({ foreignId: row.foreignId, reason: row.parkedReason })),
        unknownDeliveries: memory.unknown.count,
        stalled: { count: stalled.length, disputes: stalled.slice(0, LIST_CAP) },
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
