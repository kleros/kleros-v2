import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEther, parseUnits } from "viem";
import { describe, expect, it } from "vitest";
import { pairRefillSettings } from "../refill/config";
import { routeThresholds } from "../reporter/config";
import { generateMainnetConfig, MainnetConfigError, validateMainnetConfig } from "./generate";
import {
  CHAINLINK_FEEDS,
  COST_MARGIN,
  COST_PER_MESSAGE_WEI,
  COST_ROUNDING_WEI,
  ORACLE_BRIDGING_COST_WEI,
  PAIR_ID,
  REFERENCE_CASE_COST_ETH,
  REFILL,
} from "./parameters";

const here = dirname(fileURLToPath(import.meta.url));

/** The deployed reporters' per-message quotes and balances, recorded read-only on 2026-10-13 ([G1]). */
interface LiveQuotes {
  legs: Record<
    "8453->42161" | "42161->8453",
    Record<"ccip" | "lz" | "axelar", { wei: number }> & { balances: Record<"ccip" | "lz" | "axelar", number> }
  >;
}
const LIVE = JSON.parse(readFileSync(join(here, "fixtures", "live-quotes-2026-10-13.json"), "utf8")) as LiveQuotes;

const BRIDGES = ["ccip", "lz", "axelar"] as const;
const LEGS = { foreignToHome: "8453->42161", homeToForeign: "42161->8453" } as const;
const ETH_MINIMUM = parseEther(REFILL.economicMinimums.ETH);

/** The [G3] rule, written out here and not imported ([L10]): quote x 3 / 2, rounded up to a multiple of 1e13 wei. */
function withMargin(quote: number): bigint {
  const raised = BigInt(quote) * 3n;
  const step = 2n * 10n ** 13n;
  return ((raised + step - 1n) / step) * 10n ** 13n;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

function generated() {
  return generateMainnetConfig({ deploymentsDir: join(here, "fixtures", "deployments") });
}

describe("bridging costs from the recorded live quotes ([G3], [L10])", () => {
  it("keeps the margin at 3/2 and the rounding at 0.00001 ETH", () => {
    expect(COST_MARGIN).toEqual({ numerator: 3n, denominator: 2n });
    expect(COST_ROUNDING_WEI).toBe(parseEther("0.00001"));
  });

  it("each route's costPerMessage literal is its leg's quote x 3/2 rounded up, as recomputed from the fixture", () => {
    for (const [direction, leg] of Object.entries(LEGS) as [keyof typeof LEGS, (typeof LEGS)[keyof typeof LEGS]][]) {
      for (const bridge of BRIDGES) {
        const quote = LIVE.legs[leg][bridge].wei;
        expect(COST_PER_MESSAGE_WEI[direction][bridge], `${leg} ${bridge}`).toBe(withMargin(quote));
        expect(COST_PER_MESSAGE_WEI[direction][bridge] >= BigInt(quote)).toBe(true);
      }
    }
  });

  it("pins the route costs and the oracles' bridging costs of the decisions", () => {
    const eth = (wei: bigint) => Number(wei) / 1e18;
    expect(
      Object.fromEntries(
        BRIDGES.map((b) => [
          b,
          [eth(COST_PER_MESSAGE_WEI.foreignToHome[b]), eth(COST_PER_MESSAGE_WEI.homeToForeign[b])],
        ])
      )
    ).toEqual({ ccip: [0.0001, 0.00007], lz: [0.00018, 0.00016], axelar: [0.00003, 0.00003] });
    expect(ORACLE_BRIDGING_COST_WEI).toEqual({
      ccip: parseEther("0.00017"),
      lz: parseEther("0.00034"),
      axelar: parseEther("0.00006"),
    });
    const total = BRIDGES.reduce((sum, b) => sum + ORACLE_BRIDGING_COST_WEI[b], 0n);
    expect(total).toBe(parseEther("0.00057"));
  });

  it("each oracle's bridgingCost is the sum of its two routes' costPerMessage and covers both recorded quotes", () => {
    for (const bridge of BRIDGES) {
      const recomputed =
        withMargin(LIVE.legs["8453->42161"][bridge].wei) + withMargin(LIVE.legs["42161->8453"][bridge].wei);
      expect(ORACLE_BRIDGING_COST_WEI[bridge], bridge).toBe(recomputed);
      const quotes = BigInt(LIVE.legs["8453->42161"][bridge].wei) + BigInt(LIVE.legs["42161->8453"][bridge].wei);
      expect(ORACLE_BRIDGING_COST_WEI[bridge] >= quotes).toBe(true);
    }
  });

  it("writes each route's costPerMessage into the generated configuration", () => {
    const { config } = generated();
    for (const route of config.topology.routes) {
      const direction = route.chainId === 8453 ? "foreignToHome" : "homeToForeign";
      const bridge = route.id.split(":")[1] as (typeof BRIDGES)[number];
      const chain = config.topology.chains.find((c) => c.id === route.chainId)!;
      expect(routeThresholds(config.reporter, route, chain)!.costPerMessage, route.id).toBe(
        COST_PER_MESSAGE_WEI[direction][bridge]
      );
    }
  });
});

describe("HomeGateway float in cases ([O6])", () => {
  it("prices a case at the ruler's 3.9e11 wei and refills from 2600 to 8000 cases", () => {
    const { config } = generated();
    const settings = pairRefillSettings(config.refill, PAIR_ID);
    expect(REFERENCE_CASE_COST_ETH).toBe("0.00000039");
    expect(settings.referenceCaseCostWei).toBe(130_000_000_000n * 3n);
    expect([settings.lowWaterCases, settings.targetCases]).toEqual([2600, 8000]);
    expect(settings.economicMinimums).toEqual({ ETH: "0.001", USDC: "5" });
    const cost = settings.referenceCaseCostWei!;
    expect(cost * BigInt(settings.lowWaterCases)).toBe(parseEther("0.001014"));
    expect(cost * BigInt(settings.targetCases)).toBe(parseEther("0.00312"));
    expect(cost * BigInt(settings.lowWaterCases) >= parseEther("0.001")).toBe(true);
    expect(cost * BigInt(settings.targetCases - settings.lowWaterCases) >= parseEther("0.002")).toBe(true);
  });

  it("rejects a configuration whose refill gap or low water would fall below the ETH economic minimum", () => {
    const narrow = structuredClone(generated().raw) as {
      refill: { pairs: Record<string, { lowWaterCases: number; targetCases: number }> };
    };
    narrow.refill.pairs[PAIR_ID].targetCases = 3000; // 400 cases x 3.9e11 wei = 0.000156 ETH
    expect(() => validateMainnetConfig(narrow)).toThrow(
      /refill gap 156000000000000 wei is under the ETH economic minimum/
    );

    const low = structuredClone(generated().raw) as typeof narrow;
    low.refill.pairs[PAIR_ID].lowWaterCases = 2000; // 0.00078 ETH
    expect(() => validateMainnetConfig(low)).toThrow(/low water 780000000000000 wei is under the ETH economic minimum/);
  });
});

describe("reporter thresholds ([O12])", () => {
  it("Arbitrum routes follow the formulas, with a minimum top-up a LI.FI transfer covers", () => {
    const { config } = generated();
    const arbitrum = config.topology.routes.filter((r) => r.chainId === 42161);
    expect(arbitrum.map((r) => r.id).sort()).toEqual([
      "arbitrum->base:axelar",
      "arbitrum->base:ccip",
      "arbitrum->base:lz",
    ]);
    const counts: Record<string, number[]> = {};
    for (const route of arbitrum) {
      const chain = config.topology.chains.find((c) => c.id === route.chainId)!;
      const t = routeThresholds(config.reporter, route, chain)!;
      const minTopUpMessages = Number(t.minTopUp / t.costPerMessage);
      expect(BigInt(minTopUpMessages), route.id).toBe(ceilDiv(parseEther("0.0012"), t.costPerMessage));
      expect(t.lowWaterMessages, route.id).toBe(Math.ceil(minTopUpMessages / 3));
      expect(t.targetMessages, route.id).toBe(t.lowWaterMessages + minTopUpMessages);
      expect(t.minTopUp >= ETH_MINIMUM, route.id).toBe(true);
      counts[route.id] = [t.lowWaterMessages, t.targetMessages, minTopUpMessages];
    }
    // CCIP 18 x 0.00007 = 0.00126 ETH, LayerZero 8 x 0.00016 = 0.00128 ETH, Axelar 40 x 0.00003 = 0.0012 ETH.
    expect(counts).toEqual({
      "arbitrum->base:ccip": [6, 24, 18],
      "arbitrum->base:lz": [3, 11, 8],
      "arbitrum->base:axelar": [14, 54, 40],
    });
  });

  it("Base routes keep targetMessages at most 10", () => {
    const { config } = generated();
    const base = config.topology.routes.filter((r) => r.chainId === 8453);
    expect(base).toHaveLength(3);
    for (const route of base) {
      const chain = config.topology.chains.find((c) => c.id === route.chainId)!;
      expect(routeThresholds(config.reporter, route, chain)!.targetMessages, route.id).toBeLessThanOrEqual(10);
    }
  });

  it("rejects an Arbitrum route with a minimum top-up under the ETH economic minimum, a Base route above 10", () => {
    const raw = structuredClone(generated().raw) as {
      reporter: { routes: Record<string, { minTopUpMessages: number; targetMessages: number }> };
    };
    raw.reporter.routes["arbitrum->base:ccip"].minTopUpMessages = 14; // 14 x 0.00007 = 0.00098 ETH
    raw.reporter.routes["base->arbitrum:lz"].targetMessages = 11;
    let error: unknown;
    try {
      validateMainnetConfig(raw);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(MainnetConfigError);
    const problems = (error as MainnetConfigError).problems.join("\n");
    expect(problems).toMatch(
      /arbitrum->base:ccip: minimum top-up 980000000000000 wei is under the ETH economic minimum/
    );
    expect(problems).toMatch(/base->arbitrum:lz: targetMessages 11 exceeds 10 on a Base route/);
  });

  it("the recorded Base LayerZero reporter falls below low water at the second relayed dispute ([L11])", () => {
    const { config } = generated();
    const route = config.topology.routes.find((r) => r.id === "base->arbitrum:lz")!;
    const t = routeThresholds(config.reporter, route, config.topology.chains.find((c) => c.id === 8453)!)!;
    const quote = BigInt(LIVE.legs["8453->42161"].lz.wei);
    let balance = BigInt(LIVE.legs["8453->42161"].balances.lz);
    let disputes = 0;
    while (balance >= t.lowWater) {
      balance -= quote;
      disputes++;
    }
    expect(disputes).toBe(2);
    expect(Number((BigInt(LIVE.legs["8453->42161"].balances.lz) * 100n) / t.costPerMessage) / 100).toBe(3.75);
    // Every other route sits at or above its low water at its recorded balance (the force-top-up recipe relies on it).
    for (const other of config.topology.routes) {
      const leg = other.chainId === 8453 ? LIVE.legs["8453->42161"] : LIVE.legs["42161->8453"];
      const bridge = other.id.split(":")[1] as (typeof BRIDGES)[number];
      const thresholds = routeThresholds(
        config.reporter,
        other,
        config.topology.chains.find((c) => c.id === other.chainId)!
      )!;
      expect(BigInt(leg.balances[bridge]) >= thresholds.lowWater, other.id).toBe(true);
    }
  });
});

describe("prices", () => {
  it("reads the Chainlink feeds of the decisions, fresh for an hour (ETH/USD) or 25 hours (USDC/USD)", () => {
    expect(CHAINLINK_FEEDS).toEqual({
      8453: {
        ETH: { address: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", freshnessSeconds: 3600 },
        USDC: { address: "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B", freshnessSeconds: 90000 },
      },
      42161: {
        ETH: { address: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612", freshnessSeconds: 3600 },
        USDC: { address: "0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3", freshnessSeconds: 90000 },
      },
    });
    const { config } = generated();
    const feeds = config.rates.providers.flatMap((p) => (p.id === "chainlink" ? [[p.chainId, p.feeds] as const] : []));
    expect(Object.fromEntries(feeds)).toEqual(CHAINLINK_FEEDS);
  });

  it("keeps the USDC economic minimum at 5 USDC", () => {
    expect(parseUnits(REFILL.economicMinimums.USDC, 6)).toBe(5_000_000n);
  });
});
