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

/** A duration for a notification: `45 s`, `15 min`, `5 h 12 min`, `3 d 4 h`. */
export function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return `${Math.max(0, Math.floor(ms / 1_000))} s`;
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}
