import type { Loop, Notification, TickStatus } from "../../domain";
import type { Clock, Liveness, Logger, Notifier } from "../../ports";
import { formatDuration } from "../health/liveness";

export interface BackoffPolicy {
  initialMs: number;
  factor: number;
  maxMs: number;
}

export interface SchedulerOptions {
  clock: Clock;
  logger: Logger;
  /** The platform's shutdown signal; every tick receives it. */
  signal: AbortSignal;
  intervalFor(loopId: string): number;
  suspendedIntervalMs: number;
  backoff: BackoffPolicy;
  /** Receives the critical of a loop that keeps failing and the info once it recovers. */
  notifier: Notifier;
  /** Holds `loop:<id>` while a loop keeps failing, so `/healthz` answers 503. */
  liveness: Liveness;
  /** How long a loop's ticks must keep failing or throwing, from the streak's first failure, to count as stopped. */
  failingAfterMs: number;
}

export interface TickRecord {
  loopId: string;
  startedAt: Date;
  endedAt: Date;
  /** `threw` when the tick rejected instead of returning a result. */
  status: TickStatus | "threw";
  summary: string;
  nextDueAt: Date;
}

interface LoopState {
  loop: Loop;
  order: number;
  dueAt: number;
  /** Failed or thrown ticks in a row. */
  failures: number;
  /** When the first tick of the current failing streak ended; null while the loop is not failing. */
  failingSince: number | null;
  /** Whether the streak reached `failingAfterMs` (its critical was sent and `loop:<id>` is held). */
  alerted: boolean;
}

/** The interval of a loop: its id in `intervalsMs`, else its kind (the id's prefix before `:`), else the default. */
export function intervalResolver(
  intervalsMs: Readonly<Record<string, number>>,
  defaultIntervalMs: number
): (loopId: string) => number {
  return (loopId) => intervalsMs[loopId] ?? intervalsMs[loopId.split(":")[0] ?? loopId] ?? defaultIntervalMs;
}

/**
 * Runs at most one tick at a time across the whole process. Each loop keeps its own interval, backoff and
 * suspended interval; the earliest due loop runs next (ties in registration order), so a long tick delays every
 * other loop instead of overlapping it. A loop is never stopped: a suspended loop is only ticked less often.
 *
 * A loop whose ticks keep failing or throwing for `failingAfterMs` (from the end of the streak's first failed tick) has
 * stopped doing its job: the scheduler sends a critical, again on every failed tick (the notifier lets it through once
 * per dedup window, the key being per loop and streak), and holds the liveness problem `loop:<id>`. The next tick that
 * does not fail ends the streak, clears the problem and, when the critical went out, sends one info.
 *
 * `step()` and `runUntil()` drive it deterministically under a fake clock; `run()` is the production loop.
 */
export class Scheduler {
  private readonly states: LoopState[];
  private busy = false;
  readonly history: TickRecord[] = [];

  constructor(
    loops: Loop[],
    private readonly options: SchedulerOptions
  ) {
    const ids = new Set<string>();
    for (const loop of loops) {
      if (ids.has(loop.id)) throw new Error(`duplicate loop id ${loop.id}`);
      ids.add(loop.id);
    }
    const start = options.clock.now().getTime();
    this.states = loops.map((loop, order) => ({
      loop,
      order,
      dueAt: start,
      failures: 0,
      failingSince: null,
      alerted: false,
    }));
  }

  /** The loop that runs next and when. */
  peek(): { loopId: string; dueAt: Date } | undefined {
    const next = this.next();
    return next ? { loopId: next.loop.id, dueAt: new Date(next.dueAt) } : undefined;
  }

  /** Runs the earliest due loop if it is due now; never sleeps. */
  async step(): Promise<TickRecord | undefined> {
    const next = this.next();
    if (!next || next.dueAt > this.options.clock.now().getTime()) return undefined;
    return this.tick(next);
  }

  /** Steps through every tick due up to `time`, sleeping on the clock between them (a fake clock just advances). */
  async runUntil(time: Date): Promise<TickRecord[]> {
    const records: TickRecord[] = [];
    const { clock } = this.options;
    for (;;) {
      const next = this.next();
      if (!next || next.dueAt > time.getTime() || this.options.signal.aborted) break;
      const wait = next.dueAt - clock.now().getTime();
      if (wait > 0) await clock.sleep(wait);
      records.push(await this.tick(next));
    }
    const rest = time.getTime() - clock.now().getTime();
    if (rest > 0 && !this.options.signal.aborted) await clock.sleep(rest);
    return records;
  }

  /** Ticks until the signal aborts; resolves after the in-flight tick finishes. */
  async run(): Promise<void> {
    const { clock, signal } = this.options;
    while (!signal.aborted) {
      const next = this.next();
      if (!next) {
        await clock.sleep(60_000, signal).catch(() => undefined);
        continue;
      }
      const wait = next.dueAt - clock.now().getTime();
      if (wait > 0) {
        try {
          await clock.sleep(wait, signal);
        } catch {
          break;
        }
      }
      if (signal.aborted) break;
      await this.tick(next);
    }
  }

  private next(): LoopState | undefined {
    let best: LoopState | undefined;
    for (const state of this.states) {
      if (!best || state.dueAt < best.dueAt || (state.dueAt === best.dueAt && state.order < best.order)) best = state;
    }
    return best;
  }

  private async tick(state: LoopState): Promise<TickRecord> {
    if (this.busy) throw new Error("scheduler: a tick is already running");
    this.busy = true;
    const { clock, logger, signal, backoff } = this.options;
    const started = clock.now();
    let status: TickRecord["status"];
    let summary: string;
    try {
      const result = await state.loop.tick({ now: started, signal });
      status = result.status;
      summary = result.summary;
    } catch (error) {
      status = "threw";
      summary = error instanceof Error ? error.message : String(error);
    } finally {
      this.busy = false;
    }
    const ended = clock.now();
    const interval = this.options.intervalFor(state.loop.id);
    let dueAt: number;
    if (status === "failed" || status === "threw") {
      state.failures += 1;
      state.failingSince ??= ended.getTime();
      const delay = Math.min(backoff.initialMs * backoff.factor ** (state.failures - 1), backoff.maxMs);
      dueAt = ended.getTime() + Math.max(interval, delay);
      logger.warn("loop tick failed; backing off", { loopId: state.loop.id, failures: state.failures, summary });
      await this.watchFailing(state, ended, summary);
    } else {
      await this.endFailing(state, ended, status);
      const period = status === "suspended" ? Math.max(interval, this.options.suspendedIntervalMs) : interval;
      dueAt = Math.max(started.getTime() + period, ended.getTime());
      logger.debug("loop tick", { loopId: state.loop.id, status, summary });
    }
    state.dueAt = dueAt;
    const record: TickRecord = {
      loopId: state.loop.id,
      startedAt: started,
      endedAt: ended,
      status,
      summary,
      nextDueAt: new Date(dueAt),
    };
    this.history.push(record);
    if (this.history.length > 1000) this.history.splice(0, this.history.length - 1000);
    return record;
  }

  /** After a failed tick: once the streak has lasted `failingAfterMs`, holds `loop:<id>` and sends the critical. */
  private async watchFailing(state: LoopState, ended: Date, summary: string): Promise<void> {
    const since = state.failingSince ?? ended.getTime();
    const failingMs = ended.getTime() - since;
    if (failingMs < this.options.failingAfterMs) return;
    const id = state.loop.id;
    const sinceIso = new Date(since).toISOString();
    state.alerted = true;
    this.options.liveness.report({
      key: `loop:${id}`,
      summary: `loop ${id}: ${state.failures} failed ticks in a row since ${sinceIso}; last: ${summary}`,
      since: new Date(since),
    });
    await this.notify({
      severity: "critical",
      title: `Loop ${id} keeps failing`,
      body:
        `Every tick of ${id} has failed for ${formatDuration(failingMs)} (since ${sinceIso}): ` +
        `${state.failures} failed ticks in a row. The loop does none of its work meanwhile. Last: ${summary}`,
      dedupKey: `loop-failing:${id}:${since}`,
      action:
        "Read the loop's `loop tick failed; backing off` log lines and fix the cause: most often its chain's RPC " +
        "(URL, key, rate limit, the node itself), else a journal that cannot be written. The loop keeps retrying " +
        "with backoff; an info follows when a tick succeeds again.",
    });
  }

  /** After a tick that did not fail: ends a failing streak, and when its critical went out, clears it with an info. */
  private async endFailing(state: LoopState, ended: Date, status: TickStatus): Promise<void> {
    const { failingSince, alerted, failures } = state;
    state.failures = 0;
    state.failingSince = null;
    state.alerted = false;
    if (failingSince === null) return;
    const id = state.loop.id;
    this.options.liveness.clear(`loop:${id}`);
    if (!alerted) return;
    await this.notify({
      severity: "info",
      title: `Loop ${id} recovered`,
      body:
        `A tick of ${id} ended ${status} after ${failures} failed ticks over ` +
        `${formatDuration(ended.getTime() - failingSince)} (since ${new Date(failingSince).toISOString()}).`,
      dedupKey: `loop-recovered:${id}:${failingSince}`,
    });
  }

  /** The notifier must never stop the scheduler: a rejection is logged, not thrown. */
  private async notify(notification: Notification): Promise<void> {
    try {
      await this.options.notifier.notify(notification);
    } catch (error) {
      this.options.logger.error("could not send a loop notification", { error, dedupKey: notification.dedupKey });
    }
  }
}
