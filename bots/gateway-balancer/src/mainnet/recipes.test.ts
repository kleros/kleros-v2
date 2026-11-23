import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEther } from "viem";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../config/schema";
import type { Asset } from "../domain";
import { planFunding, routeContext } from "../reporter/planner";
import { FakeForeignGatewayTreasury, FakeReporterFunding, FakeRouteProvider, makeFakePorts } from "../testing";
import { generateMainnetConfig, validateMainnetConfig } from "./generate";
import { ORACLE_BRIDGING_COST_WEI, PAIR_ID, USDC_BASE } from "./parameters";

/**
 * RUNBOOK 10.13's force-top-up recipe on the generated configuration (decisions [O12], [L5], [O14]): the planner, the
 * fakes of `src/testing`, the recorded reporter balances, no network.
 */

const here = dirname(fileURLToPath(import.meta.url));
const LIVE = JSON.parse(readFileSync(join(here, "fixtures", "live-quotes-2026-10-13.json"), "utf8")) as {
  legs: Record<string, { balances: Record<string, number> }>;
};
const ROUTE = "arbitrum->base:ccip";
const BASE_ETH: Asset = { chainId: 8453, address: "native", symbol: "ETH", decimals: 18 };
const BASE_USDC: Asset = { chainId: 8453, address: USDC_BASE.address, symbol: "USDC", decimals: USDC_BASE.decimals };

/** Three ETH-paid disputes with the default oracles credit 3 x 0.00057 = 0.00171 ETH; the recipe needs 0.0017. */
const POOL = parseEther("0.0017");

function recordedBalance(routeId: string): bigint {
  const leg = routeId.startsWith("base->") ? "8453->42161" : "42161->8453";
  return BigInt(LIVE.legs[leg].balances[routeId.split(":")[1]]);
}

type RawRoutes = { reporter: { routes: Record<string, { lowWaterMessages: number; targetMessages: number }> } };

/** The generated configuration with RUNBOOK 10.13's recipe applied to `ROUTE` (or only its low water raised). */
function configWith(recipe: "none" | "force-top-up" | "low-water-only"): AppConfig {
  const raw = structuredClone(generateMainnetConfig({ deploymentsDir: join(here, "fixtures", "deployments") }).raw);
  const route = (raw as RawRoutes).reporter.routes[ROUTE];
  const cost = parseEther("0.00007");
  // lowWaterMessages above balance / costPerMessage (14.59 messages): 15; targetMessages = 15 + minTopUpMessages 18.
  const lowWater = Number(recordedBalance(ROUTE) / cost) + 1;
  if (recipe !== "none") route.lowWaterMessages = lowWater;
  if (recipe === "force-top-up") route.targetMessages = lowWater + 18;
  return validateMainnetConfig(raw);
}

function harness(config: AppConfig, balances: Map<string, bigint>, pool = POOL) {
  const ports = makeFakePorts(config);
  const funding = new FakeReporterFunding();
  for (const [id, balance] of balances) funding.balances.set(id, balance);
  const pair = config.topology.pairs.find((p) => p.id === PAIR_ID)!;
  const treasury = new FakeForeignGatewayTreasury(PAIR_ID, pair.foreignChainId, pair.foreignGateway);
  treasury.setBalance(BASE_ETH, 0n, pool);
  treasury.setBalance(BASE_USDC, 0n, 0n);
  const deps = {
    config,
    journal: ports.journal,
    funding,
    treasury,
    routeProvider: new FakeRouteProvider(),
    signer: ports.signer,
  };
  const route = config.topology.routes.find((r) => r.id === ROUTE)!;
  return { deps, ctx: routeContext(config, route) };
}

function recordedBalances(config: AppConfig): Map<string, bigint> {
  return new Map(config.topology.routes.map((r) => [r.id, recordedBalance(r.id)]));
}

describe(`force a top-up of ${ROUTE} (RUNBOOK 10.13)`, () => {
  it("leaves every route idle at its recorded balance under the generated thresholds", async () => {
    const config = configWith("none");
    for (const route of config.topology.routes) {
      const ctx = routeContext(config, route);
      expect(recordedBalance(route.id) >= ctx.thresholds!.lowWater, route.id).toBe(true);
    }
    const { deps, ctx } = harness(config, recordedBalances(config));
    expect((await planFunding(deps, ctx)).kind).toBe("idle");
  });

  it("funds the route from a 0.0017 ETH pool when low water exceeds its balance, target low water + 18", async () => {
    const config = configWith("force-top-up");
    // No sibling of the pair competes for the pool: each is at or above its low water at its recorded balance.
    for (const route of config.topology.routes.filter((r) => r.id !== ROUTE)) {
      expect(recordedBalance(route.id) >= routeContext(config, route).thresholds!.lowWater, route.id).toBe(true);
    }
    const { deps, ctx } = harness(config, recordedBalances(config));
    expect([ctx.thresholds!.lowWaterMessages, ctx.thresholds!.targetMessages]).toEqual([15, 33]);
    const plan = await planFunding(deps, ctx);
    expect(plan.kind).toBe("fund");
    if (plan.kind !== "fund") return;
    // need = 33 x 0.00007 - balance = 0.0012888 ETH, all from the ETH bridging pool, above the 0.00126 minimum top-up.
    expect(plan.need).toBe(parseEther("0.00231") - recordedBalance(ROUTE));
    expect(plan.expectedTotal).toBe(plan.need);
    expect(plan.expectedTotal >= ctx.thresholds!.minTopUp).toBe(true);
    expect(ctx.thresholds!.minTopUp).toBe(parseEther("0.00126"));
    expect(plan.legs).toHaveLength(1);
    expect(plan.legs[0]).toMatchObject({ asset: BASE_ETH, transfer: true, claimAmount: plan.need });
    expect(plan.shareE18).toBe(10n ** 18n);
  });

  it("is reached by three ETH-paid disputes with the default oracles", () => {
    const perDispute = Object.values(ORACLE_BRIDGING_COST_WEI).reduce((sum, cost) => sum + cost, 0n);
    expect(perDispute).toBe(parseEther("0.00057"));
    expect(3n * perDispute >= POOL).toBe(true);
    expect(2n * perDispute < parseEther("0.00126")).toBe(true);
  });

  it("defers when only lowWaterMessages is raised: the gap to the target is under the minimum top-up", async () => {
    const config = configWith("low-water-only");
    const { deps, ctx } = harness(config, recordedBalances(config));
    expect([ctx.thresholds!.lowWaterMessages, ctx.thresholds!.targetMessages]).toEqual([15, 24]);
    const plan = await planFunding(deps, ctx);
    expect(plan.kind).toBe("deferred");
    if (plan.kind === "deferred") expect(plan.reason).toMatch(/under the economic minimum 1260000000000000/);
  });

  it("defers when a sibling route is below its low water: the routes share the pool", async () => {
    const config = configWith("force-top-up");
    const balances = recordedBalances(config);
    balances.delete("base->arbitrum:lz"); // reads as 0: fully short, it takes most of the pool
    const { deps, ctx } = harness(config, balances);
    expect((await planFunding(deps, ctx)).kind).toBe("deferred");
  });
});
