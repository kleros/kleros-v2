import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createGatewayAdapters } from "../gateway";
import type { Asset, Hex, Notification, TickContext } from "../domain";
import type { OwedRefund, TransferOutcome } from "../ports";
import {
  EXAMPLE_ADDRESSES,
  EXAMPLE_CHAINS,
  FakeForeignGatewayTreasury,
  FakeHomeGatewayFunding,
  FakePriceOracle,
  FakeRefundReserve,
  FakeTransfers,
  exampleConfig,
  fakeHash,
  makeFakePorts,
  type FakePorts,
} from "../testing";
import { RefillLoop } from "./loop";
import { arbitrationClaimKey, capacityOf, planRefill, shouldTrigger, type PlanInput } from "./planner";
import { DAY_MS, REFUND_ERROR_WARN_AFTER_MS, REFUND_INDEX_WARN_AFTER_MS } from "./refunds";
import { appConfigSchema } from "../config/schema";
import { pairRefillSettings, refillConfigSchema, refundConfigSchema } from "./config";

const ETH = 10n ** 18n;
const PAIR = "eth-home";
const ctx: TickContext = { now: new Date(0), signal: new AbortController().signal };
const baseEth: Asset = { chainId: EXAMPLE_CHAINS.foreignEth, address: "native", symbol: "ETH", decimals: 18 };
const baseUsdc: Asset = {
  chainId: EXAMPLE_CHAINS.foreignEth,
  address: EXAMPLE_ADDRESSES.usdcOnForeignEth,
  symbol: "USDC",
  decimals: 6,
};
const ETH_KEY = arbitrationClaimKey(PAIR, baseEth);
const hashOf = (id: number): Hex => fakeHash(`dispute-${id}`);
const refund = (id: number, amount: bigint, set: OwedRefund["set"] = "executed"): OwedRefund => ({
  foreignId: BigInt(id),
  hash: hashOf(id),
  set,
  amount,
});

interface Options {
  config?: object;
  ports?: FakePorts;
  transfers?: FakeTransfers;
  reserve?: FakeRefundReserve;
  usdc?: boolean;
}

/** The ETH pair below its trigger (10 of 20 cases), 0.5 ETH of arbitration fees on the ForeignGateway. */
function setup(options: Options = {}) {
  const ports =
    options.ports ??
    makeFakePorts(exampleConfig({ refill: { referenceCaseCostEth: "0.01" }, ...(options.config ?? {}) }));
  const pair = ports.config.topology.pairs.find((p) => p.id === PAIR)!;
  const treasury = new FakeForeignGatewayTreasury(PAIR, EXAMPLE_CHAINS.foreignEth, EXAMPLE_ADDRESSES.foreignGatewayEth);
  treasury.setBalance(baseEth, ETH / 2n, ETH / 10n, 990n);
  if (options.usdc) treasury.setBalance(baseUsdc, 600_000_000n, 0n, 990n);
  const home = new FakeHomeGatewayFunding(PAIR, EXAMPLE_CHAINS.home, EXAMPLE_ADDRESSES.homeGatewayEth);
  home.available = ETH / 10n;
  const transfers = options.transfers ?? new FakeTransfers(ports.journal);
  const oracle = new FakePriceOracle().set("ETH", 3000n * ETH).set("USDC", ETH);
  const reserve = options.reserve ?? new FakeRefundReserve();
  const make = () =>
    new RefillLoop({ ports, pair, treasury, home, transfers, priceOracle: oracle, refundReserve: reserve });
  return { ports, pair, treasury, home, transfers, reserve, loop: make(), make };
}

/** A dispute row for `id`, as the dispute lane's probe records it. */
async function row(ports: FakePorts, id: number, hash: Hex = hashOf(id)) {
  await ports.journal.recordDispute({
    pairId: PAIR,
    foreignId: BigInt(id),
    hash,
    arbitrable: "0x00000000000000000000000000000000000a5b1E",
    feeToken: "0x0000000000000000000000000000000000000000",
    feesForJurors: 1n,
    relayed: true,
    stage: "refund-owed",
  });
}

async function observation(ports: FakePorts, key: string) {
  return (await ports.journal.observations(key)).find((o) => o.key === key)?.value as Record<string, unknown>;
}

const titled = (ports: FakePorts, text: string): Notification[] =>
  ports.notifier.sent.filter((n) => n.title.includes(text));

function settings(raw: object = {}) {
  return pairRefillSettings(refillConfigSchema.parse({ referenceCaseCostEth: "0.01", ...raw }), PAIR);
}

function input(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    pairId: PAIR,
    settings: settings(),
    availableNative: ETH / 10n,
    balances: [{ asset: baseEth, arbitration: ETH / 2n, bridging: 0n, total: ETH / 2n, atBlock: 990n }],
    openClaims: new Map(),
    ethValue: (_, amount) => amount,
    ...overrides,
  };
}

describe("planner: the refund hold-back and the HomeGateway demand (R9)", () => {
  it("sweeps the arbitration balance less the held refunds and the open claims", () => {
    const plan = planRefill(
      input({
        refundsHeld: new Map([[ETH_KEY, ETH / 5n]]),
        openClaims: new Map([[ETH_KEY, ETH / 10n]]),
      })
    );
    expect(plan).toMatchObject({
      kind: "sweep",
      sweep: [{ asset: baseEth, amount: ETH / 5n }],
      heldBack: [{ asset: baseEth, amount: ETH / 5n }],
    });
  });

  it("sweeps nothing when the held refunds reach the balance, and says what is held back", () => {
    const plan = planRefill(input({ refundsHeld: new Map([[ETH_KEY, ETH]]) }));
    expect(plan).toMatchObject({ kind: "nothing-to-sweep", heldBack: [{ amount: ETH }], deferred: [] });
  });

  it("is sweep-blocked below the trigger when the reserve could not be read, and above-trigger above it", () => {
    expect(planRefill(input({ sweepBlocked: "refund index behind: x" }))).toMatchObject({
      kind: "sweep-blocked",
      reason: "refund index behind: x",
    });
    expect(planRefill(input({ availableNative: ETH, sweepBlocked: "refund index behind: x" })).kind).toBe(
      "above-trigger"
    );
  });

  it("triggers below max(lowWater, demandWei): on when the demand is above low water, off at or under it", () => {
    const s = settings();
    const lowWater = 20n * parseUnits("0.01");
    const target = 100n * parseUnits("0.01");
    const above = lowWater + 1n; // available, just above low water
    expect(shouldTrigger(capacityOf(above, s)!)).toBe(false);
    expect(shouldTrigger(capacityOf(above, s, lowWater)!)).toBe(false);
    const demand = 3n * ETH;
    const raised = capacityOf(above, s, demand)!;
    expect(raised).toMatchObject({
      lowWater,
      demandWei: demand,
      trigger: demand,
      target: demand + (target - lowWater),
    });
    expect(shouldTrigger(raised)).toBe(true);
    expect(shouldTrigger(capacityOf(demand, s, demand)!)).toBe(false); // strictly below
    expect(capacityOf(above, s, lowWater / 2n)).toMatchObject({ trigger: lowWater, target });
    expect(planRefill(input({ availableNative: above, demandWei: demand })).kind).toBe("sweep");
    expect(planRefill(input({ availableNative: above })).kind).toBe("above-trigger");
  });

  it("never sweeps above the juror fees the reserve read at its block, nor above arbitration", () => {
    const held = new Map([[ETH_KEY, ETH / 5n]]);
    const lower = planRefill(input({ refundsHeld: held, reserveJurorFees: new Map([[ETH_KEY, (2n * ETH) / 5n]]) }));
    expect(lower).toMatchObject({ kind: "sweep", sweep: [{ amount: (2n * ETH) / 5n - ETH / 5n }] });
    const higher = planRefill(input({ refundsHeld: held, reserveJurorFees: new Map([[ETH_KEY, ETH]]) }));
    expect(higher).toMatchObject({ kind: "sweep", sweep: [{ amount: ETH / 2n - ETH / 5n }] });
  });

  it("never overrides the launch gate or the hold-back with demand", () => {
    const unconfigured = pairRefillSettings(refillConfigSchema.parse({}), PAIR);
    expect(planRefill(input({ settings: unconfigured, demandWei: 10n * ETH })).kind).toBe("not-configured");
    const plan = planRefill(
      input({ availableNative: ETH, demandWei: 10n * ETH, refundsHeld: new Map([[ETH_KEY, ETH / 2n]]) })
    );
    expect(plan).toMatchObject({ kind: "nothing-to-sweep", heldBack: [{ amount: ETH / 2n }] });
  });
});

function parseUnits(eth: string): bigint {
  const [whole, fraction = ""] = eth.split(".");
  return BigInt(whole!) * ETH + BigInt((fraction + "0".repeat(18)).slice(0, 18));
}

describe("refill: the sweep leaves the hold-back (R9)", () => {
  it("withdraws the arbitration balance less the owed refunds, read at the balances' block", async () => {
    const env = setup();
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n), refund(2, ETH / 10n, "failure-sent")]);
    await row(env.ports, 1);
    await row(env.ports, 2);
    expect((await env.loop.tick(ctx)).status).toBe("acted");
    expect(env.reserve.calls).toEqual([{ pairId: PAIR, symbol: "ETH", atBlock: 990n }]);
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 5n]);
    expect(env.home.deposits).toEqual([ETH / 5n]);
    const claims = [...env.ports.journal.ledger.claims.values()];
    expect(claims.map((c) => c.amount)).toEqual([ETH / 5n]);
  });

  it("claims against the balance less the held refunds, so an operation planned earlier cannot take them", async () => {
    const env = setup();
    const op = await openAtClaim(env.ports);
    env.reserve.owe(PAIR, "ETH", [refund(1, (2n * ETH) / 5n)]);
    await row(env.ports, 1);
    await env.loop.tick(ctx);
    expect(env.treasury.withdrawals).toEqual([]);
    const after = await env.ports.journal.getOperation(op.id);
    expect((after!.stepPayload as { skipped: string[] }).skipped).toEqual([expect.stringMatching(/^ETH: /)]);
  });

  it("reads each asset at its own balance block; one asset that cannot be read holds the whole pair", async () => {
    const env = setup({ usdc: true });
    env.treasury.setBalance(baseUsdc, 600_000_000n, 0n, 991n);
    env.reserve.set(PAIR, "USDC", { status: "index-behind", atBlock: 991n, nextId: 4n, detail: "behind" });
    expect((await env.loop.tick(ctx)).status).toBe("deferred");
    expect(env.reserve.calls.map((c) => [c.symbol, c.atBlock])).toEqual([
      ["ETH", 990n],
      ["USDC", 991n],
    ]);
    expect(env.treasury.withdrawals).toEqual([]);
    expect(await observation(env.ports, `withdrawable:${PAIR}:ETH`)).toMatchObject({ refundsOwed: 0n });
    expect(await observation(env.ports, `withdrawable:${PAIR}:USDC`)).toMatchObject({ refundsOwed: null });
  });

  it("names the refunds held back when nothing is left to sweep", async () => {
    const env = setup();
    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 2n)]);
    expect((await env.loop.tick(ctx)).status).toBe("deferred");
    const [warning] = titled(env.ports, "nothing to sweep");
    expect(warning!.body).toContain(`refunds it owes are held back (${ETH / 2n} ETH`);
    expect(env.treasury.withdrawals).toEqual([]);
  });

  it("sweeps no more than the juror fees the reserve read at its block, less the hold-back", async () => {
    // balances() read 0.5 ETH at `latest` from a node behind the reserve's block, where 0.4 ETH is left.
    const env = setup();
    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n)], (2n * ETH) / 5n);
    expect((await env.loop.tick(ctx)).status).toBe("acted");
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 5n]);
    expect(await observation(env.ports, `withdrawable:${PAIR}:ETH`)).toMatchObject({ arbitration: ETH / 2n });
  });

  it("claims no more than those juror fees either, for an operation planned earlier", async () => {
    const env = setup();
    const op = await openAtClaim(env.ports);
    env.reserve.owe(PAIR, "ETH", [], (2n * ETH) / 5n); // nothing owed, but only 0.4 ETH at the reserve's block
    await env.loop.tick(ctx);
    expect(env.treasury.withdrawals).toEqual([]);
    const after = await env.ports.journal.getOperation(op.id);
    expect((after!.stepPayload as { skipped: string[] }).skipped).toEqual([expect.stringMatching(/^ETH: /)]);
  });
});

const toForeignGateway = (ports: FakePorts) =>
  ports.executor.submissions.filter((s) => s.request.to === EXAMPLE_ADDRESSES.foreignGatewayEth);

describe("refill: the withdrawal of a claim made on an earlier tick (R9)", () => {
  it("checks a withdrawal not yet submitted against its tick's hold-back: a refund owed since stays", async () => {
    const env = setup();
    let aborts = 1;
    env.ports.executor.script((r) => r.to === EXAMPLE_ADDRESSES.foreignGatewayEth && aborts-- > 0, {
      status: "failed",
      error: "aborted: shutdown",
    });
    expect((await env.loop.tick(ctx)).status).toBe("deferred");
    const [op] = await env.ports.journal.listOperations({ kind: "refill", status: "open" });
    expect(op!.step).toBe("withdraw");
    expect([...env.ports.journal.ledger.claims.values()].map((c) => [c.amount, c.state])).toEqual([[ETH / 2n, "open"]]);

    // While the retry waits, a creation failure is sent for an indexed dispute: 0.2 ETH is owed.
    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n, "failure-sent")]);
    await env.loop.tick(ctx);
    expect(toForeignGateway(env.ports)).toHaveLength(1); // only the aborted attempt: the retry is not sent
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 2n]);
    const after = await env.ports.journal.getOperation(op!.id);
    expect(after!.status).toBe("failed");
    expect((after!.stepPayload as { skipped: string[] }).skipped).toEqual([
      `ETH: ${ETH / 2n} exceeds by ${ETH / 5n} what the refunds held back now leave; claim released`,
    ]);
    expect([...env.ports.journal.ledger.claims.values()].map((c) => c.state)).toEqual(["released"]);

    // The next operation sweeps what the hold-back leaves.
    expect((await env.loop.tick(ctx)).status).toBe("acted");
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 2n, ETH / 2n - ETH / 5n]);
  });

  it("never second-guesses a withdrawal already submitted under its key", async () => {
    const env = setup();
    env.ports.executor.script((r) => r.to === EXAMPLE_ADDRESSES.foreignGatewayEth, {
      status: "pending",
      hash: fakeHash("w"),
    });
    expect((await env.loop.tick(ctx)).status).toBe("deferred");
    const [op] = await env.ports.journal.listOperations({ kind: "refill", status: "open" });
    expect(op!.step).toBe("withdraw");

    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n)]);
    env.ports.executor.settle(`op:${op!.id}:step:withdraw-0`, {
      status: "confirmed",
      hash: fakeHash("w"),
      blockNumber: 1n,
      gasUsed: 1n,
    });
    expect((await env.loop.tick(ctx)).status).toBe("acted");
    expect(toForeignGateway(env.ports)).toHaveLength(1);
    const after = await env.ports.journal.getOperation(op!.id);
    expect(after).toMatchObject({ status: "completed" });
    expect((after!.stepPayload as { skipped: string[] }).skipped).toEqual([]);
    expect([...env.ports.journal.ledger.claims.values()].map((c) => [c.state, c.actualAmount])).toEqual([
      ["settled", ETH / 2n],
    ]);
  });

  it("holds a withdrawal not yet submitted while the reserve is blocked, then sends it once it fits", async () => {
    const blocked = [
      new Error("rpc down"),
      { status: "index-behind" as const, atBlock: 990n, nextId: 1n, detail: "behind" },
    ];
    for (const reading of blocked) {
      const env = setup();
      let aborts = 1;
      env.ports.executor.script((r) => r.to === EXAMPLE_ADDRESSES.foreignGatewayEth && aborts-- > 0, {
        status: "failed",
        error: "aborted: shutdown",
      });
      await env.loop.tick(ctx);
      const [op] = await env.ports.journal.listOperations({ kind: "refill", status: "open" });
      expect(op!.step).toBe("withdraw");

      // Blocked: nothing is signed under the new attempt key; the claim and the step stay.
      env.reserve.set(PAIR, "ETH", reading);
      const waiting = await env.loop.tick(ctx);
      expect(waiting).toMatchObject({
        status: "deferred",
        summary: expect.stringContaining("withdrawal of ETH waits"),
      });
      expect(toForeignGateway(env.ports).map((s) => s.options.idempotencyKey)).toEqual([
        `op:${op!.id}:step:withdraw-0`,
      ]);
      expect(await env.ports.journal.getOperation(op!.id)).toMatchObject({ status: "open", step: "withdraw" });
      expect([...env.ports.journal.ledger.claims.values()].map((c) => [c.amount, c.state])).toEqual([
        [ETH / 2n, "open"],
      ]);
      expect(env.treasury.withdrawals).toHaveLength(1); // the aborted attempt's transaction only

      // A usable reading with nothing owed: the withdrawal fits and goes on.
      env.reserve.clear(PAIR, "ETH");
      await env.loop.tick(ctx);
      expect(toForeignGateway(env.ports).map((s) => s.options.idempotencyKey)).toEqual([
        `op:${op!.id}:step:withdraw-0`,
        `op:${op!.id}:step:withdraw-0:1`,
      ]);
      const after = await env.ports.journal.getOperation(op!.id);
      expect(after).toMatchObject({ status: "completed" }); // withdrawn, transferred and deposited
      expect([...env.ports.journal.ledger.claims.values()].map((c) => c.state)).toEqual(["settled"]);
      expect(env.home.deposits).toEqual([ETH / 2n]);
    }
  });

  it("never sweeps a refund owed since an aborted withdrawal while the reserve reads blocked (D-E)", async () => {
    // Tick N claims 0.5 ETH with nothing owed; the withdrawal is aborted before signing.
    const env = setup();
    let aborts = 1;
    env.ports.executor.script((r) => r.to === EXAMPLE_ADDRESSES.foreignGatewayEth && aborts-- > 0, {
      status: "failed",
      error: "aborted: shutdown",
    });
    await env.loop.tick(ctx);
    const [op] = await env.ports.journal.listOperations({ kind: "refill", status: "open" });
    expect(op!.step).toBe("withdraw");

    // Meanwhile dispute 1's creation failure is received (0.2 ETH owed) and a new dispute is not indexed yet.
    await row(env.ports, 1);
    env.reserve.set(PAIR, "ETH", { status: "index-behind", atBlock: 990n, nextId: 2n, detail: "behind" });
    await env.loop.tick(ctx);
    expect(toForeignGateway(env.ports)).toHaveLength(1); // only the aborted attempt
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 2n]);

    // The next usable reading shows the refund: the claim made before it is released, never withdrawn.
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n, "failure-received")]);
    await env.loop.tick(ctx);
    expect(toForeignGateway(env.ports)).toHaveLength(1);
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 2n]);
    const after = await env.ports.journal.getOperation(op!.id);
    expect((after!.stepPayload as { skipped: string[] }).skipped).toEqual([
      `ETH: ${ETH / 2n} exceeds by ${ETH / 5n} what the refunds held back now leave; claim released`,
    ]);
    expect([...env.ports.journal.ledger.claims.values()].map((c) => c.state)).toEqual(["released"]);

    // The next operation sweeps what the hold-back leaves.
    expect((await env.loop.tick(ctx)).status).toBe("acted");
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 2n, ETH / 2n - ETH / 5n]);
    expect(toForeignGateway(env.ports)).toHaveLength(2);
  });

  it("resolves a withdrawal already submitted under its key while the reserve is blocked", async () => {
    const env = setup();
    env.ports.executor.script((r) => r.to === EXAMPLE_ADDRESSES.foreignGatewayEth, {
      status: "pending",
      hash: fakeHash("w"),
    });
    expect((await env.loop.tick(ctx)).status).toBe("deferred");
    const [op] = await env.ports.journal.listOperations({ kind: "refill", status: "open" });
    expect(op!.step).toBe("withdraw");

    env.reserve.set(PAIR, "ETH", { status: "index-behind", atBlock: 990n, nextId: 1n, detail: "behind" });
    env.ports.executor.settle(`op:${op!.id}:step:withdraw-0`, {
      status: "confirmed",
      hash: fakeHash("w"),
      blockNumber: 1n,
      gasUsed: 1n,
    });
    await env.loop.tick(ctx);
    expect(toForeignGateway(env.ports)).toHaveLength(1);
    expect(await env.ports.journal.getOperation(op!.id)).toMatchObject({ status: "completed" });
    expect([...env.ports.journal.ledger.claims.values()].map((c) => [c.state, c.actualAmount])).toEqual([
      ["settled", ETH / 2n],
    ]);
    expect(env.home.deposits).toEqual([ETH / 2n]);
  });
});

/** A refill operation planned by an earlier tick (0.5 ETH), not yet at its claim. */
async function openAtClaim(ports: FakePorts) {
  return ports.journal.createOperation({
    kind: "refill",
    description: "refill eth-home: sweep 0.5 ETH",
    scopes: [{ kind: "arbitration", pairId: PAIR }],
    pairId: PAIR,
    payload: {
      pairId: PAIR,
      availableNative: ETH / 10n,
      lowWater: ETH / 5n,
      target: ETH,
      expectedEth: ETH / 2n,
      partial: false,
      items: [{ asset: { ...baseEth }, amount: ETH / 2n, claimKey: ETH_KEY }],
    },
  });
}

describe("refill: the probe gate and fail-closed points (R9)", () => {
  it("skips the sweep while the refund index is behind, failing nothing", async () => {
    const env = setup({ config: { dispute: { pairs: { [PAIR]: { enabled: true, homeStartBlock: 0 } } } } });
    env.reserve.set(PAIR, "ETH", {
      status: "index-behind",
      atBlock: 990n,
      nextId: 3n,
      detail: "disputeIDtoHash(3) is 0xab",
    });
    const result = await env.loop.tick(ctx);
    expect(result).toMatchObject({ status: "deferred", summary: expect.stringContaining("refund index behind") });
    expect(await env.ports.journal.listOperations({ kind: "refill" })).toEqual([]);
    expect(env.treasury.withdrawals).toEqual([]);
    expect(env.ports.notifier.sent).toEqual([]); // the lane is on: no warning before an hour behind
    expect(await observation(env.ports, `withdrawable:${PAIR}:ETH`)).toMatchObject({
      arbitration: ETH / 2n,
      refundsOwed: null,
      refundsReleased: null,
    });
  });

  it("fails the planning tick, sweeping nothing, when the reserve read throws", async () => {
    const env = setup();
    env.reserve.set(PAIR, "ETH", new Error("rpc down"));
    const result = await env.loop.tick(ctx);
    expect(result).toMatchObject({ status: "failed", summary: expect.stringContaining("rpc down") });
    expect(await env.ports.journal.listOperations({ kind: "refill" })).toEqual([]);
    expect(env.treasury.withdrawals).toEqual([]);
  });

  it("makes an open operation's claim step wait while the reserve is blocked, then claim once it reads", async () => {
    const env = setup();
    const op = await openAtClaim(env.ports);
    env.reserve.set(PAIR, "ETH", { status: "index-behind", atBlock: 990n, nextId: 1n, detail: "behind" });
    const waiting = await env.loop.tick(ctx);
    expect(waiting).toMatchObject({ status: "deferred", summary: expect.stringContaining("claim of ETH waits") });
    expect(env.treasury.withdrawals).toEqual([]);
    expect(await env.ports.journal.ledger.openClaims(ETH_KEY)).toEqual([]);
    expect((await env.ports.journal.getOperation(op.id))!.step).toBe("created");

    env.reserve.set(PAIR, "ETH", new Error("rpc down"));
    expect((await env.loop.tick(ctx)).summary).toContain("claim of ETH waits");
    expect(env.treasury.withdrawals).toEqual([]);

    env.reserve.clear(PAIR, "ETH");
    await env.loop.tick(ctx);
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 2n]);
  });

  it("lets an open operation's transfer and deposit steps go on while the reserve throws", async () => {
    const ports = makeFakePorts(exampleConfig({ refill: { referenceCaseCostEth: "0.01" } }));
    const transfers = new FakeTransfers(ports.journal);
    let next: TransferOutcome = { status: "in-progress", operationId: "t", step: "bridging" };
    transfers.onRun(
      () => true,
      () => next
    );
    const env = setup({ ports, transfers });
    expect((await env.loop.tick(ctx)).status).toBe("deferred");
    const [op] = await env.ports.journal.listOperations({ kind: "refill", status: "open" });
    expect(op!.step).toBe("transfer");

    env.reserve.set(PAIR, "ETH", new Error("rpc down"));
    transfers.outcomes.delete(`${op!.id}:withdraw-0`); // the fake answers a transfer once; let it complete now
    next = {
      status: "completed",
      operationId: "t",
      received: ETH / 2n,
      receivedByScope: [{ scope: { kind: "arbitration", pairId: PAIR }, amount: ETH / 2n }],
      realizedLossBps: 0,
      txHashes: [],
    };
    env.ports.executor.script((r) => r.to === EXAMPLE_ADDRESSES.homeGatewayEth, {
      status: "pending",
      hash: fakeHash("d"),
    });
    expect((await env.loop.tick(ctx)).status).toBe("deferred");
    expect((await env.ports.journal.getOperation(op!.id))!.step).toBe("deposit:submit");
    expect(env.home.deposits).toEqual([ETH / 2n]); // the deposit is built and sent, pending

    // At the deposit step, still throwing: the deposit confirms and the operation completes.
    env.ports.executor.settle(`op:${op!.id}:step:deposit-0`, {
      status: "confirmed",
      hash: fakeHash("d"),
      blockNumber: 1n,
      gasUsed: 1n,
    });
    const done = await env.loop.tick(ctx);
    expect(done.status).toBe("acted");
    expect((await env.ports.journal.getOperation(op!.id))!.status).toBe("completed");
  });
});

describe("refill: aging (R9, D-E)", () => {
  it("sets owedSince once on first sight, keeps it, and releases the refund at exactly holdDays", async () => {
    const env = setup({ config: { refund: { holdDays: 2 } } });
    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n)]);
    env.home.available = ETH; // above the trigger: aging runs every tick regardless
    const first = env.ports.clock.now();
    await env.loop.tick(ctx);
    expect((await env.ports.journal.getDispute(PAIR, 1n))!.owedSince).toEqual(first);
    env.ports.clock.advance(2 * DAY_MS - 1);
    await env.loop.tick(ctx);
    expect((await env.ports.journal.getDispute(PAIR, 1n))!.owedSince).toEqual(first);
    expect(await observation(env.ports, `withdrawable:${PAIR}:ETH`)).toMatchObject({
      refundsOwed: ETH / 5n,
      refundsReleased: 0n,
    });
    expect(titled(env.ports, "released")).toEqual([]);
    env.ports.clock.advance(1);
    await env.loop.tick(ctx);
    expect(await observation(env.ports, `withdrawable:${PAIR}:ETH`)).toMatchObject({
      refundsOwed: ETH / 5n,
      refundsReleased: ETH / 5n,
    });
    expect(titled(env.ports, "released")).toHaveLength(1);
    expect(titled(env.ports, "released")[0]).toMatchObject({ severity: "info", pairId: PAIR });
    expect(titled(env.ports, "released")[0]!.title).toContain("dispute #1");
  });

  it("notifies a release once, across ticks, a restart and more than the notifier's window", async () => {
    const env = setup({ config: { refund: { holdDays: 1 } } });
    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n)]);
    env.home.available = ETH;
    await env.loop.tick(ctx);
    env.ports.clock.advance(DAY_MS);
    await env.loop.tick(ctx);
    await env.loop.tick(ctx);
    env.ports.clock.advance(2 * 3_600_000);
    const restarted = env.make();
    await restarted.tick(ctx);
    env.ports.clock.advance(5 * DAY_MS);
    await restarted.tick(ctx);
    expect(titled(env.ports, "released")).toHaveLength(1);
  });

  it("notifies a release brought forward by a lower holdDays, once", async () => {
    const ports = makeFakePorts(exampleConfig({ refill: { referenceCaseCostEth: "0.01" }, refund: { holdDays: 30 } }));
    const env = setup({ ports });
    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n)]);
    env.home.available = ETH;
    await env.loop.tick(ctx);
    env.ports.clock.advance(5 * DAY_MS);
    await env.loop.tick(ctx);
    expect(titled(env.ports, "released")).toEqual([]);
    // The operator lowers holdDays to 2 and restarts: the refund, owed for 5 days, is released now.
    const lowered = makeFakePorts(exampleConfig({ refill: { referenceCaseCostEth: "0.01" }, refund: { holdDays: 2 } }));
    Object.assign(lowered, { journal: ports.journal, clock: ports.clock, notifier: ports.notifier });
    const restarted = setup({ ports: lowered, reserve: env.reserve });
    await restarted.loop.tick(ctx);
    await restarted.loop.tick(ctx);
    expect(titled(env.ports, "released")).toHaveLength(1);
  });

  it("sweeps a released refund and keeps holding the others", async () => {
    const env = setup({ config: { refund: { holdDays: 1 } } });
    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 10n)]);
    env.home.available = ETH;
    await env.loop.tick(ctx);
    env.ports.clock.advance(DAY_MS);
    await row(env.ports, 2);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 10n), refund(2, ETH / 5n)]);
    env.home.available = ETH / 10n;
    expect((await env.loop.tick(ctx)).status).toBe("acted");
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 2n - ETH / 5n]);
  });

  it("never releases a refund whose row is missing or holds another hash", async () => {
    const env = setup({ config: { refund: { holdDays: 1 } } });
    await row(env.ports, 2, fakeHash("another dispute"));
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 10n), refund(2, ETH / 10n)]);
    env.home.available = ETH;
    await env.loop.tick(ctx);
    env.ports.clock.advance(10 * DAY_MS);
    await env.loop.tick(ctx);
    expect(await observation(env.ports, `refund:${PAIR}:ETH`)).toMatchObject({
      owed: ETH / 5n,
      released: 0n,
      held: ETH / 5n,
    });
    expect((await env.ports.journal.getDispute(PAIR, 2n))!.owedSince).toBeNull();
    expect(titled(env.ports, "released")).toEqual([]);
  });
});

describe("refill: underfunded critical (R9)", () => {
  it("is raised when held refunds exceed the juror fees, names seedJurorFees.ts, once a day", async () => {
    const env = setup({ config: { refund: { holdDays: 1 } } });
    await row(env.ports, 1);
    await row(env.ports, 2);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n), refund(2, ETH / 5n)], ETH / 4n);
    env.home.available = ETH;
    await env.loop.tick(ctx);
    const [critical, ...rest] = titled(env.ports, "exceed");
    expect(rest).toEqual([]);
    expect(critical).toMatchObject({ severity: "critical", pairId: PAIR });
    expect(critical!.action).toContain("contracts/scripts/veashi/seedJurorFees.ts");
    env.ports.clock.advance(2 * 3_600_000);
    await env.make().tick(ctx);
    expect(titled(env.ports, "exceed")).toHaveLength(1);
    expect(await observation(env.ports, `refund:${PAIR}:ETH`)).toMatchObject({ underfunded: true });
  });

  it("is raised again a day later while it lasts, and at once after it cleared and came back", async () => {
    const env = setup({ config: { refund: { holdDays: 30 } } });
    await row(env.ports, 1);
    await row(env.ports, 2);
    const refunds = [refund(1, ETH / 5n), refund(2, ETH / 5n)];
    env.reserve.owe(PAIR, "ETH", refunds, ETH / 4n);
    env.home.available = ETH;
    await env.loop.tick(ctx);
    env.ports.clock.advance(DAY_MS - 1);
    await env.loop.tick(ctx);
    expect(titled(env.ports, "exceed")).toHaveLength(1);
    env.ports.clock.advance(1);
    await env.make().tick(ctx);
    expect(titled(env.ports, "exceed")).toHaveLength(2);

    env.reserve.owe(PAIR, "ETH", refunds, ETH); // juror fees cover the held refunds again
    await env.loop.tick(ctx);
    expect(await observation(env.ports, `refund:${PAIR}:ETH`)).toMatchObject({ underfunded: false });
    env.reserve.owe(PAIR, "ETH", refunds, ETH / 4n);
    await env.loop.tick(ctx);
    expect(titled(env.ports, "exceed")).toHaveLength(3);
  });

  it("excludes released refunds", async () => {
    const env = setup({ config: { refund: { holdDays: 1 } } });
    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n)], ETH);
    env.home.available = ETH;
    await env.loop.tick(ctx);
    env.ports.clock.advance(DAY_MS);
    await row(env.ports, 2);
    // 0.2 released + 0.1 held against 0.15 of juror fees: only the held 0.1 counts.
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n), refund(2, ETH / 10n)], (3n * ETH) / 20n);
    await env.loop.tick(ctx);
    expect(titled(env.ports, "exceed")).toEqual([]);
    expect(await observation(env.ports, `refund:${PAIR}:ETH`)).toMatchObject({ held: ETH / 10n, underfunded: false });
  });
});

describe("refill: the version gate of the reserve (A9)", () => {
  it("holds nothing back for the one-step 0.8.0 pair: the sweep takes the whole balance", async () => {
    const env = setup();
    env.reserve.set(PAIR, "ETH", { status: "one-step", detail: "both 0.8.0" });
    expect((await env.loop.tick(ctx)).status).toBe("acted");
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 2n]);
    expect(await observation(env.ports, `withdrawable:${PAIR}:ETH`)).toMatchObject({
      refundsOwed: 0n,
      refundsReleased: 0n,
    });
  });

  it("sweeps nothing for any other unsupported or unreadable version, with one warning each", async () => {
    const env = setup();
    env.reserve.set(PAIR, "ETH", { status: "unsupported", detail: "home 1.0.0, foreign 1.0.0" });
    for (let i = 0; i < 3; i++) {
      expect((await env.loop.tick(ctx)).status).toBe("deferred");
      env.ports.clock.advance(2 * 3_600_000);
    }
    await env.make().tick(ctx);
    expect(env.treasury.withdrawals).toEqual([]);
    expect(titled(env.ports, "unsupported gateway version")).toHaveLength(1);
    expect(titled(env.ports, "unsupported gateway version")[0]).toMatchObject({ severity: "warning" });

    env.reserve.set(PAIR, "ETH", { status: "unreadable", detail: "version() could not be read: rpc down" });
    await env.loop.tick(ctx);
    await env.loop.tick(ctx);
    expect(titled(env.ports, "gateway version unreadable")).toHaveLength(1);
    expect(env.treasury.withdrawals).toEqual([]);

    // Supported again, then unsupported again: a new warning.
    env.reserve.clear(PAIR, "ETH");
    env.home.available = ETH;
    await env.loop.tick(ctx);
    env.reserve.set(PAIR, "ETH", { status: "unsupported", detail: "home 1.0.0, foreign 1.0.0" });
    await env.loop.tick(ctx);
    expect(titled(env.ports, "unsupported gateway version")).toHaveLength(2);
  });

  it("does not warn of a held sweep for a pair that cannot sweep, but still ages and raises the critical", async () => {
    const env = setup({ config: { refill: {} } }); // no referenceCaseCostEth: the launch gate
    env.reserve.set(PAIR, "ETH", { status: "index-behind", atBlock: 990n, nextId: 1n, detail: "behind" });
    expect((await env.loop.tick(ctx)).status).toBe("idle");
    expect(env.ports.notifier.sent).toEqual([]);
    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH)], ETH / 2n);
    await env.loop.tick(ctx);
    expect((await env.ports.journal.getDispute(PAIR, 1n))!.owedSince).not.toBeNull();
    expect(titled(env.ports, "exceed")).toHaveLength(1);
  });

  it("warns at once when the index is behind and the dispute lane is off, else after an hour behind", async () => {
    const off = setup();
    off.reserve.set(PAIR, "ETH", { status: "index-behind", atBlock: 990n, nextId: 1n, detail: "behind" });
    await off.loop.tick(ctx);
    await off.loop.tick(ctx);
    const [warning, ...more] = titled(off.ports, "refund index is behind");
    expect(more).toEqual([]);
    expect(warning!.action).toContain(`dispute.pairs.${PAIR}`);

    const on = setup({ config: { dispute: { pairs: { [PAIR]: { enabled: true, homeStartBlock: 0 } } } } });
    on.reserve.set(PAIR, "ETH", { status: "index-behind", atBlock: 990n, nextId: 1n, detail: "behind" });
    await on.loop.tick(ctx);
    on.ports.clock.advance(REFUND_INDEX_WARN_AFTER_MS - 1);
    await on.loop.tick(ctx);
    expect(titled(on.ports, "refund index is behind")).toEqual([]);
    on.ports.clock.advance(1);
    await on.loop.tick(ctx);
    await on.loop.tick(ctx);
    expect(titled(on.ports, "refund index is behind")).toHaveLength(1);
  });

  it("does not restart the index lag's hour on a read error in between", async () => {
    const env = setup({ config: { dispute: { pairs: { [PAIR]: { enabled: true, homeStartBlock: 0 } } } } });
    const behind = { status: "index-behind" as const, atBlock: 990n, nextId: 1n, detail: "behind" };
    env.reserve.set(PAIR, "ETH", behind);
    await env.loop.tick(ctx);
    env.ports.clock.advance(REFUND_INDEX_WARN_AFTER_MS / 2);
    env.reserve.set(PAIR, "ETH", new Error("rpc down"));
    await env.loop.tick(ctx);
    env.ports.clock.advance(REFUND_INDEX_WARN_AFTER_MS / 2);
    env.reserve.set(PAIR, "ETH", behind);
    await env.loop.tick(ctx);
    expect(titled(env.ports, "refund index is behind")).toHaveLength(1);
  });
});

describe("refill: a reserve that keeps throwing (R9)", () => {
  it("logs each failure, warns once every reading has thrown for an hour, again only after an ok one", async () => {
    const env = setup();
    env.reserve.set(PAIR, "ETH", new Error("rpc down"));
    expect((await env.loop.tick(ctx)).status).toBe("failed");
    expect(env.ports.logger.entries.filter((e) => e.message.startsWith("refund reserve read failed"))).toHaveLength(1);
    expect(await observation(env.ports, `refund:${PAIR}:ETH`)).toMatchObject({ status: "error", detail: "rpc down" });
    env.ports.clock.advance(REFUND_ERROR_WARN_AFTER_MS - 1);
    await env.loop.tick(ctx);
    expect(titled(env.ports, "cannot be read")).toEqual([]);

    env.ports.clock.advance(1);
    await env.loop.tick(ctx);
    await env.loop.tick(ctx);
    const [warning, ...more] = titled(env.ports, "cannot be read");
    expect(more).toEqual([]);
    expect(warning).toMatchObject({
      severity: "warning",
      pairId: PAIR,
      title: `Refill ${PAIR} holds its sweep: the refund reserve cannot be read`,
      dedupKey: `refund:${PAIR}:blocked:error`,
    });
    expect(warning!.body).toContain("rpc down");
    expect(warning!.body).toContain("claim step waits");
    expect(warning!.action).toContain("RPC");

    env.ports.clock.advance(2 * REFUND_ERROR_WARN_AFTER_MS);
    await env.make().tick(ctx); // a restart repeats nothing
    expect(titled(env.ports, "cannot be read")).toHaveLength(1);

    env.reserve.clear(PAIR, "ETH");
    env.home.available = ETH;
    await env.loop.tick(ctx);
    env.reserve.set(PAIR, "ETH", new Error("rpc down again"));
    await env.loop.tick(ctx);
    env.ports.clock.advance(REFUND_ERROR_WARN_AFTER_MS);
    await env.loop.tick(ctx);
    expect(titled(env.ports, "cannot be read")).toHaveLength(2);
  });

  it("stays silent for a pair whose refill cannot sweep", async () => {
    const env = setup({ config: { refill: {} } }); // no referenceCaseCostEth: the launch gate
    env.reserve.set(PAIR, "ETH", new Error("rpc down"));
    await env.loop.tick(ctx);
    env.ports.clock.advance(2 * REFUND_ERROR_WARN_AFTER_MS);
    await env.loop.tick(ctx);
    expect(env.ports.notifier.sent).toEqual([]);
  });
});

describe("refill: the HomeGateway demand trigger (R9, D-B)", () => {
  const laneOn = { dispute: { pairs: { [PAIR]: { enabled: true, homeStartBlock: 0 } } } };

  async function publishDemand(ports: FakePorts, demandWei: bigint) {
    await ports.journal.recordObservation(
      `dispute:${PAIR}`,
      { waitingFunds: { count: 1, demandWei, oldest: null, pastDeadline: 0 } },
      ports.clock.now()
    );
    // The lane's memory, under a longer key, must not be read as the summary.
    await ports.journal.recordObservation(
      `dispute:${PAIR}:home`,
      { waitingFunds: { demandWei: 99n * ETH } },
      ports.clock.now()
    );
  }

  it("refills above low water when the published demand is higher; targets the demand plus the margin", async () => {
    const env = setup({ config: laneOn });
    env.home.available = ETH / 2n; // 50 cases: above the 20-case low water
    await publishDemand(env.ports, ETH);
    expect((await env.loop.tick(ctx)).status).toBe("acted");
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 2n]);
    expect(await observation(env.ports, `capacity:${PAIR}`)).toMatchObject({
      lowWater: ETH / 5n,
      demandWei: ETH,
      trigger: ETH,
      target: ETH + (ETH - ETH / 5n),
    });
  });

  it("says when the demand, not low water, set the trigger and the target", async () => {
    const env = setup({ config: laneOn });
    env.home.available = ETH / 2n;
    await publishDemand(env.ports, ETH);
    await env.loop.tick(ctx);
    const [partial] = titled(env.ports, "Partial refill");
    expect(partial!.body).toContain(
      `against a target of ${ETH + (ETH - ETH / 5n)} wei (180 cases, raised from 100 by the HomeGateway's demand ` +
        `${ETH} wei)`
    );

    const held = setup({ config: laneOn });
    held.home.available = ETH / 2n;
    await publishDemand(held.ports, ETH);
    await row(held.ports, 1);
    held.reserve.owe(PAIR, "ETH", [refund(1, ETH / 2n)]);
    await held.loop.tick(ctx);
    const [empty] = titled(held.ports, "nothing to sweep");
    expect(empty!.title).toBe(`HomeGateway ${PAIR} below its demand, nothing to sweep`);
    expect(empty!.body).toContain(`HomeGateway's demand ${ETH} (low water ${ETH / 5n})`);

    const low = setup();
    await row(low.ports, 1);
    low.reserve.owe(PAIR, "ETH", [refund(1, ETH / 2n)]);
    await low.loop.tick(ctx);
    expect(titled(low.ports, "nothing to sweep")[0]!.title).toBe(
      `HomeGateway ${PAIR} below low water, nothing to sweep`
    );
    const plain = setup();
    await plain.loop.tick(ctx);
    expect(titled(plain.ports, "Partial refill")[0]!.body).toContain(`against a target of ${ETH} wei (100 cases).`);
  });

  it("does not trigger when the demand is at or under low water, or the pair's dispute lane is off", async () => {
    const under = setup({ config: laneOn });
    under.home.available = ETH / 2n;
    await publishDemand(under.ports, ETH / 2n);
    expect((await under.loop.tick(ctx)).status).toBe("idle");

    const off = setup();
    off.home.available = ETH / 2n;
    await publishDemand(off.ports, ETH);
    expect((await off.loop.tick(ctx)).status).toBe("idle");
    expect(await observation(off.ports, `capacity:${PAIR}`)).toMatchObject({ demandWei: 0n, trigger: ETH / 5n });
  });

  it("still holds the refunds back when the demand triggers", async () => {
    const env = setup({ config: laneOn });
    env.home.available = ETH / 2n;
    await publishDemand(env.ports, ETH);
    await row(env.ports, 1);
    env.reserve.owe(PAIR, "ETH", [refund(1, ETH / 5n)]);
    await env.loop.tick(ctx);
    expect(env.treasury.withdrawals.map((w) => w.amount)).toEqual([ETH / 2n - ETH / 5n]);
  });
});

describe("the reporter lane is untouched (R9)", () => {
  it("the treasury's balances() reads availableFees only and reports arbitration raw", async () => {
    const ports = makeFakePorts(exampleConfig());
    const chain = ports.chains.get(EXAMPLE_CHAINS.foreignEth)!;
    const functions: string[] = [];
    chain.onRead(
      (call) => {
        functions.push(call.functionName);
        return call.functionName === "availableFees";
      },
      [ETH, ETH / 2n, ETH / 2n] as const
    );
    const treasury = createGatewayAdapters(ports).treasuries.get(PAIR)!;
    const balances = await treasury.balances();
    expect(new Set(functions)).toEqual(new Set(["availableFees"]));
    expect(balances[0]).toMatchObject({ arbitration: ETH / 2n, bridging: ETH / 2n });
  });
});

describe("the refund section (R9, R12)", () => {
  it("defaults holdDays to 30, absent or empty, and refuses unknown keys and non-positive or fractional days", () => {
    expect(refundConfigSchema.parse(undefined)).toEqual({ holdDays: 30 });
    expect(refundConfigSchema.parse({})).toEqual({ holdDays: 30 });
    expect(refundConfigSchema.parse({ holdDays: 7 })).toEqual({ holdDays: 7 });
    for (const bad of [{ holdDays: 0 }, { holdDays: -1 }, { holdDays: 1.5 }, { holdDays: "30" }, { holdDay: 30 }]) {
      expect(refundConfigSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    const raw = JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../config/example.json"), "utf8")
    ) as Record<string, unknown>;
    expect(raw.refund).toEqual({ holdDays: 30 });
    expect(appConfigSchema.parse(raw).refund).toEqual({ holdDays: 30 });
    delete raw.refund;
    expect(appConfigSchema.parse(raw).refund).toEqual({ holdDays: 30 });
  });
});
