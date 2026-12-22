import type { Liveness, LivenessProblem } from "../../ports";
import type { Redact } from "../redact";

/**
 * The platform's `Liveness`: problems held in memory by the running instance, so a journal that refuses writes cannot
 * hide one. A summary often quotes an RPC error, so it is redacted on the way in, as every other text `/healthz` serves.
 */
export class LivenessBoard implements Liveness {
  private readonly held = new Map<string, LivenessProblem>();

  constructor(private readonly redact: Redact) {}

  report(problem: LivenessProblem): void {
    this.held.set(problem.key, {
      key: problem.key,
      summary: this.redact(problem.summary),
      since: new Date(problem.since.getTime()),
    });
  }

  clear(key: string): void {
    this.held.delete(key);
  }

  problems(): LivenessProblem[] {
    return [...this.held.values()]
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((problem) => ({ ...problem, since: new Date(problem.since.getTime()) }));
  }
}
