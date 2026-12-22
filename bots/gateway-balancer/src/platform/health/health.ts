import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { scopeKey, type JsonValue } from "../../domain";
import type { Journal, Liveness, LivenessProblem, Logger, TxStatus } from "../../ports";

/** Observation prefixes every lane records; health groups by them. */
export const OBSERVATION_GROUPS = [
  "capacity",
  "withdrawable",
  "reporter",
  "price",
  "rate",
  "in-transit",
  "transfer-delta",
  "gas",
  "ledger",
  "suspended",
  /**
   * The dispute lane: `dispute:<pair>` (stages, waiting for funds, parked, disputes that stopped moving) and
   * `dispute:<pair>:home` (its memory).
   */
  "dispute",
  /**
   * The refill's refund hold-back: `refund:<pair>` (whether the sweep is held, and why) and
   * `refund:<pair>:<symbol>` (owed, released and held refunds, the juror fees, underfunded).
   */
  "refund",
] as const;

const NON_FINAL: TxStatus[] = ["prepared", "signed", "broadcast", "unknown"];

export interface StatusSnapshot {
  generatedAt: string;
  /**
   * `attention` when any operation needs the operator, the ledger audit found the ledger over the chain, the dispute
   * lane lists disputes that stopped moving (`dispute:<pair>` `stalled`), or a liveness problem holds.
   */
  status: "ok" | "attention";
  /**
   * What has stopped doing its job in the running instance (`Liveness`: a loop that keeps failing, a frozen chain
   * head). Only `/healthz` has it: the problems live in that process's memory, so `status` leaves the field out.
   */
  liveness?: Array<{ key: string; summary: string; since: string }>;
  observations: Record<
    (typeof OBSERVATION_GROUPS)[number] | "other",
    Array<{ key: string; value: JsonValue; at: string }>
  >;
  holdings: Array<{ scope: string; chainId: number; asset: string; location: string; amount: string }>;
  operations: {
    open: OperationSummary[];
    attention: OperationSummary[];
  };
  transactions: Array<{
    idempotencyKey: string;
    operationId: string;
    chainId: number;
    status: TxStatus;
    nonce: number | null;
    hash: string | null;
    error: string | null;
    createdAt: string;
    updatedAt: string;
  }>;
}

interface OperationSummary {
  id: string;
  kind: string;
  description: string;
  step: string;
  pairId: string | null;
  routeId: string | null;
  parentId: string | null;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Health reads only journal content and the liveness problems (never configuration or the environment), both redacted
 * on the way in, so it cannot carry a secret. `liveness` is given by `/healthz` only (see `StatusSnapshot.liveness`).
 */
export async function collectStatus(
  journal: Journal,
  now: Date,
  liveness?: readonly LivenessProblem[]
): Promise<StatusSnapshot> {
  const observations = Object.fromEntries(
    [...OBSERVATION_GROUPS, "other"].map((group) => [group, []])
  ) as unknown as StatusSnapshot["observations"];
  for (const observation of await journal.observations()) {
    const prefix = observation.key.split(":")[0] as (typeof OBSERVATION_GROUPS)[number];
    const group = OBSERVATION_GROUPS.includes(prefix) && observation.key.includes(":") ? prefix : "other";
    observations[group].push({ key: observation.key, value: observation.value, at: observation.at.toISOString() });
  }
  const summarize = (op: Awaited<ReturnType<Journal["listOperations"]>>[number]): OperationSummary => ({
    id: op.id,
    kind: op.kind,
    description: op.description,
    step: op.step,
    pairId: op.pairId ?? null,
    routeId: op.routeId ?? null,
    parentId: op.parentId ?? null,
    attempts: op.attempts,
    lastError: op.lastError,
    createdAt: op.createdAt.toISOString(),
    updatedAt: op.updatedAt.toISOString(),
  });
  const open = (await journal.listOperations({ status: "open" })).map(summarize);
  const attention = (await journal.listOperations({ status: "attention" })).map(summarize);
  const transactions = (await journal.listTransactions({ status: NON_FINAL })).map((tx) => ({
    idempotencyKey: tx.idempotencyKey,
    operationId: tx.operationId,
    chainId: tx.chainId,
    status: tx.status,
    nonce: tx.nonce,
    hash: tx.hash,
    error: tx.error,
    createdAt: tx.createdAt.toISOString(),
    updatedAt: tx.updatedAt.toISOString(),
  }));
  const holdings = (await journal.ledger.holdings()).map((h) => ({
    scope: scopeKey(h.scope),
    chainId: h.chainId,
    asset: h.asset,
    location: h.location,
    amount: h.amount.toString(),
  }));
  const problems = liveness?.map((p) => ({ key: p.key, summary: p.summary, since: p.since.toISOString() }));
  return {
    generatedAt: now.toISOString(),
    status:
      attention.length || ledgerOver(observations.ledger) || disputesStalled(observations.dispute) || problems?.length
        ? "attention"
        : "ok",
    ...(problems ? { liveness: problems } : {}),
    observations,
    holdings,
    operations: { open, attention },
    transactions,
  };
}

function ledgerOver(ledger: Array<{ value: JsonValue }>): boolean {
  return ledger.some(
    (o) => typeof o.value === "object" && o.value !== null && "state" in o.value && o.value.state === "over"
  );
}

/** Whether a pair's dispute summary lists disputes the lane has not moved for its `stallAlertMs`. */
function disputesStalled(dispute: Array<{ value: JsonValue }>): boolean {
  return dispute.some((o) => {
    const stalled = typeof o.value === "object" && o.value !== null && "stalled" in o.value ? o.value.stalled : null;
    return typeof stalled === "object" && stalled !== null && "count" in stalled && Number(stalled.count) > 0;
  });
}

/** JSON with bigints as decimal strings. */
export function statusJson(snapshot: StatusSnapshot, indent?: number): string {
  return JSON.stringify(
    snapshot,
    (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
    indent
  );
}

export interface HealthServer {
  port: number;
  close(): Promise<void>;
}

/**
 * `GET /healthz`: the status snapshot as JSON, with the liveness problems. 503 while any liveness problem holds (the
 * bot has stopped doing part of its job and a restart may help), so the container healthcheck marks it unhealthy;
 * else 200, an operation in attention and disputes that stopped moving included (they are reported in `status`, not
 * as a failing probe, since a restart would not resolve them); 500 when the journal cannot be read.
 */
export async function startHealthServer(options: {
  host: string;
  port: number;
  journal: Journal;
  liveness: Pick<Liveness, "problems">;
  now: () => Date;
  logger: Logger;
}): Promise<HealthServer> {
  const server: Server = createServer((request, response) => {
    if (request.method !== "GET" || (request.url ?? "").split("?")[0] !== "/healthz") {
      response.writeHead(404, { "content-type": "application/json" }).end('{"error":"not found"}');
      return;
    }
    collectStatus(options.journal, options.now(), options.liveness.problems()).then(
      (snapshot) => {
        const code = snapshot.liveness?.length ? 503 : 200;
        response.writeHead(code, { "content-type": "application/json" }).end(statusJson(snapshot));
      },
      (error: unknown) => {
        options.logger.error("health: cannot read the journal", { error });
        response.writeHead(500, { "content-type": "application/json" }).end('{"error":"journal unavailable"}');
      }
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
