import type { ChainId, Hex, OperationId, PairId, RouteId } from "./types";

export type Severity = "info" | "warning" | "critical";

export interface Notification {
  severity: Severity;
  title: string;
  body: string;
  /** Same key within the configured window: delivered once. */
  dedupKey: string;
  pairId?: PairId;
  routeId?: RouteId;
  chainId?: ChainId;
  operationId?: OperationId;
  txHashes?: Hex[];
  /** What the operator should do, when anything. */
  action?: string;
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
