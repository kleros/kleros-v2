/**
 * Liveness: whether the running instance still does its job. A part that sees itself stopped (a loop whose ticks keep
 * failing, a chain head that no longer moves, a scan that keeps failing) reports a problem here while it holds and
 * clears it once it is gone. `/healthz` lists every problem held, shows `status: "attention"` and answers 503 while
 * any holds, so the container healthcheck marks the bot unhealthy.
 *
 * Report only what may pass on its own or with a restart (an RPC, a node, a disk). A state that waits for the operator
 * and that a restart cannot fix (an operation in attention, a suspended loop) is not a liveness problem: it is
 * journaled and notified, and health keeps answering 200 for it.
 *
 * The problems live in the running instance's memory, so `status` (another process) cannot see them. Reporting here
 * notifies nobody: the reporter sends its own notification.
 */
export interface LivenessProblem {
  /**
   * Stable and unique per problem, prefixed by what reports it: `loop:<loop id>` (the scheduler), `head:<chainId>`
   * (the gas monitor), `dispute:<pair>:scan` and `dispute:<pair>:probe` (the dispute lane's home log scan and foreign
   * probe). Reporting the same key again replaces the problem held under it.
   */
  key: string;
  /** One line for the operator: what has stopped, and the last error when there is one. */
  summary: string;
  /** When the problem began: the first failure of a streak, the last time a head moved. */
  since: Date;
}

export interface Liveness {
  /** Holds `problem` under its key until `clear`, replacing an earlier problem under the same key. */
  report(problem: LivenessProblem): void;
  /** Drops the problem held under `key`, if any. */
  clear(key: string): void;
  /** Every problem held, ordered by key. */
  problems(): LivenessProblem[];
}
