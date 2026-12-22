import { describe, expect, it } from "vitest";
import type { DisputeRecord } from "../domain";
import { factStage, legOf, nextStage, parkedAction, parkedReason, type DisputeFacts } from "./stage";

const RECEIVED: DisputeFacts = {
  relayed: true,
  receivedAt: 1_700_000_000n,
  homeCreated: false,
  homeCreationFailed: false,
  ruled: false,
  foreignCreationFailed: false,
  executed: false,
  refundPending: false,
};
type Row = DisputeFacts & Pick<DisputeRecord, "stage" | "parkedReason">;
const row = (
  facts: Partial<DisputeFacts>,
  stage: DisputeRecord["stage"] = "received",
  reason: string | null = null
): Row => ({
  ...RECEIVED,
  ...facts,
  stage,
  parkedReason: reason,
});

describe("dispute stages", () => {
  it("derives the stage from the chain facts", () => {
    expect(factStage({ ...RECEIVED, relayed: false, receivedAt: 0n })).toBe("not-relayed");
    expect(factStage({ ...RECEIVED, receivedAt: 0n })).toBe("awaiting-delivery");
    expect(factStage(RECEIVED)).toBe("received");
    expect(factStage({ ...RECEIVED, homeCreated: true })).toBe("created");
    expect(factStage({ ...RECEIVED, homeCreationFailed: true })).toBe("creation-failed");
    expect(factStage({ ...RECEIVED, homeCreated: true, ruled: true })).toBe("ruled");
    expect(factStage({ ...RECEIVED, homeCreated: true, ruled: true, executed: true })).toBe("done");
    const failed = { ...RECEIVED, homeCreationFailed: true, ruled: true, foreignCreationFailed: true, executed: true };
    expect(factStage({ ...failed, refundPending: true })).toBe("refund-owed");
    expect(factStage(failed)).toBe("done");
    // The foreign facts win over stale home facts (the home loop has not read them yet).
    expect(factStage({ ...RECEIVED, receivedAt: 0n, ruled: true })).toBe("ruled");
  });

  it("applies the lane's conclusions only inside received, and keeps them until the facts move", () => {
    expect(nextStage(row({}), "waiting-funds")).toBe("waiting-funds");
    expect(nextStage(row({}), "failure-due")).toBe("failure-due");
    expect(nextStage(row({}, "waiting-funds"))).toBe("waiting-funds");
    expect(nextStage(row({}, "failure-due"))).toBe("failure-due");
    expect(nextStage(row({}, "waiting-funds"), "received")).toBe("received");
    expect(nextStage(row({ homeCreated: true }, "waiting-funds"))).toBe("created");
    expect(nextStage(row({ homeCreated: true }), "failure-due")).toBe("created");
  });

  it("keeps a park while the facts stay at its call, and ends it when they move", () => {
    const create = parkedReason("create", "bot bug");
    const execute = parkedReason("execute", "the arbitrable reverts");
    expect(parkedAction({ parkedReason: create })).toBe("create");
    expect(parkedAction({ parkedReason: execute })).toBe("execute");
    expect(parkedAction({ parkedReason: null })).toBe("create");
    expect(nextStage(row({}), "parked")).toBe("parked");
    expect(nextStage(row({}, "parked", create))).toBe("parked");
    expect(nextStage(row({ homeCreated: true }, "parked", create))).toBe("created");
    expect(nextStage(row({ homeCreated: true, ruled: true }, "parked", execute))).toBe("parked");
    expect(nextStage(row({ homeCreated: true, ruled: true, executed: true }, "parked", execute))).toBe("done");
  });

  it("assigns each row to the loop of its next step", () => {
    expect(legOf({ stage: "awaiting-delivery", parkedReason: null })).toBe("home");
    expect(legOf({ stage: "waiting-funds", parkedReason: null })).toBe("home");
    expect(legOf({ stage: "failure-due", parkedReason: null })).toBe("home");
    expect(legOf({ stage: "not-relayed", parkedReason: null })).toBe("foreign");
    expect(legOf({ stage: "created", parkedReason: null })).toBe("foreign");
    expect(legOf({ stage: "ruled", parkedReason: null })).toBe("foreign");
    expect(legOf({ stage: "parked", parkedReason: parkedReason("execute", "x") })).toBe("foreign");
    expect(legOf({ stage: "parked", parkedReason: parkedReason("create", "x") })).toBe("home");
    expect(legOf({ stage: "done", parkedReason: null })).toBeNull();
  });
});
