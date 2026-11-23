import type { DisputeAction, DisputeRecord, DisputeStage } from "../domain";

/**
 * Where a dispute stands (plan §3.5), as one pure function of the row's chain facts, plus the three conclusions the
 * lane draws from its own simulations, which no fact holds: `waiting-funds` (the create reverts `InsufficientFunds`),
 * `failure-due` (the creation timeout passed on chain time) and `parked` (the lane stopped servicing the call).
 */

/** The chain facts of a row: what the probe and the state reads stored. */
export type DisputeFacts = Pick<
  DisputeRecord,
  | "relayed"
  | "receivedAt"
  | "homeCreated"
  | "homeCreationFailed"
  | "ruled"
  | "foreignCreationFailed"
  | "executed"
  | "refundPending"
>;

/** The stage the facts alone give; `received` covers `waiting-funds` and `failure-due`, which only the lane knows. */
export function factStage(facts: DisputeFacts): DisputeStage {
  if (facts.executed) return facts.foreignCreationFailed && facts.refundPending ? "refund-owed" : "done";
  if (facts.ruled) return "ruled";
  if (!facts.relayed) return "not-relayed";
  if (facts.homeCreationFailed) return "creation-failed";
  if (facts.homeCreated) return "created";
  if (facts.receivedAt === 0n) return "awaiting-delivery";
  return "received";
}

/** The stages whose next step is on the home chain: the home loop services them (create, and in run 2 the failure). */
export const HOME_STAGES: readonly DisputeStage[] = ["awaiting-delivery", "received", "waiting-funds", "failure-due"];

/** The stages the foreign loop follows: relay, the ruling, its execution and the refund. */
export const FOREIGN_STAGES: readonly DisputeStage[] = [
  "not-relayed",
  "created",
  "creation-failed",
  "ruled",
  "refund-owed",
];

/** The prefix of `parkedReason` names the call the lane stopped servicing. */
export function parkedReason(action: DisputeAction, reason: string): string {
  return `${action}: ${reason}`;
}

/** The call a parked row was parked on (`create` for a row parked before `parkedReason` named it). */
export function parkedAction(row: Pick<DisputeRecord, "parkedReason">): DisputeAction {
  const prefix = row.parkedReason?.split(":")[0];
  return prefix === "execute" || prefix === "failure" ? prefix : "create";
}

/** The fact stage a parked call belongs to: the park holds only while the facts stay there. */
function parkedFactStage(row: Pick<DisputeRecord, "parkedReason">): DisputeStage {
  return parkedAction(row) === "execute" ? "ruled" : "received";
}

/** Which loop services a row: the leg of its next step. */
export function legOf(row: Pick<DisputeRecord, "stage" | "parkedReason">): "home" | "foreign" | null {
  if (row.stage === "parked") return parkedAction(row) === "execute" ? "foreign" : "home";
  if (HOME_STAGES.includes(row.stage)) return "home";
  if (FOREIGN_STAGES.includes(row.stage)) return "foreign";
  return null;
}

export type StageConclusion = "received" | "waiting-funds" | "failure-due" | "parked";

/**
 * The stage after new facts and, optionally, the lane's conclusion about the call it just tried:
 * - facts that leave the parked call's stage (someone else created or executed it) end the park;
 * - outside `received`, the facts decide;
 * - inside `received`, the conclusion decides, else the row keeps `waiting-funds` or `failure-due`.
 */
export function nextStage(
  row: DisputeFacts & Pick<DisputeRecord, "stage" | "parkedReason">,
  conclusion?: StageConclusion
): DisputeStage {
  const base = factStage(row);
  if (conclusion === "parked") return "parked";
  if (row.stage === "parked" && conclusion === undefined && base === parkedFactStage(row)) return "parked";
  if (base !== "received") return base;
  if (conclusion) return conclusion;
  return row.stage === "waiting-funds" || row.stage === "failure-due" ? row.stage : "received";
}
