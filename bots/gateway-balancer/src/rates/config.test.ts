import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ChainClient } from "../ports";
import { exampleConfig, FakeChainClient, FakeClock, FakeLogger, FakePriceOracle, makeFakePorts } from "../testing";
import { feedAddress, ratesConfigSchema, RESERVED_ENV_NAMES } from "./config";
import { createRatesLoops } from "./index";
import { AggregatedPriceOracle, buildProviders } from "./oracle";

const NOW_S = 1767225600n; // FakeClock's default time

function example() {
  return ratesConfigSchema.parse(
    JSON.parse(readFileSync(new URL("./example-config.json", import.meta.url), "utf8")) as unknown
  );
}

/** The example section over fake Chainlink chains (every feed answered `ageSeconds` ago) and a CoinGecko stub. */
function exampleOracle(ageSeconds: bigint, config = example()) {
  const updatedAt = NOW_S - ageSeconds;
  const chains = new Map<number, ChainClient>();
  for (const chainId of [42161, 8453]) {
    chains.set(
      chainId,
      new FakeChainClient(chainId)
        .onRead((c) => c.functionName === "decimals", 8)
        .onRead(
          (c) => c.functionName === "latestRoundData",
          (c: { address: string }) => {
            const usdc = Object.values(config.providers).some(
              (p) => p.id === "chainlink" && p.feeds.USDC && feedAddress(p.feeds.USDC) === c.address
            );
            return [1n, usdc ? 100_000_000n : 300_000_000_000n, updatedAt, updatedAt, 1n];
          }
        )
    );
  }
  // Answers every requested id, as CoinGecko does for `ids=ethereum,usd-coin`.
  const fetch: typeof globalThis.fetch = async (input) => {
    const ids = (new URL(String(input)).searchParams.get("ids") ?? "").split(",");
    const entry = (id: string) => ({ usd: id === "usd-coin" ? 1 : 3000, last_updated_at: Number(NOW_S) - 60 });
    return new Response(JSON.stringify(Object.fromEntries(ids.map((id) => [id, entry(id)]))));
  };
  const ports = { chains, clock: new FakeClock(), fetch, logger: new FakeLogger() };
  return (minSources: number) =>
    new AggregatedPriceOracle(buildProviders(config, ports as never, {}), { ...config, minSources });
}

describe("ratesConfigSchema", () => {
  it("parses an empty section to defaults with no provider", () => {
    expect(ratesConfigSchema.parse({})).toMatchObject({
      providers: [],
      minSources: 3,
      updateTriggerBps: 500,
      settleBps: 50,
      pairs: {},
    });
    expect(ratesConfigSchema.parse(undefined).providers).toEqual([]);
  });

  it("parses the documented example section", () => {
    const example = JSON.parse(readFileSync(new URL("./example-config.json", import.meta.url), "utf8")) as unknown;
    const config = ratesConfigSchema.parse(example);
    expect(config.providers.map((p) => p.id)).toEqual(["chainlink", "chainlink", "coingecko"]);
    expect(config.pairs).toMatchObject({
      "arc-arbitrum": { targets: ["homeNative"] },
      "base-arbitrum": { targets: [{ token: "USDC" }] },
    });
  });

  it("takes pair targets and a settleBps beside updateTriggerBps; the bot keeps no cooldown of its own", () => {
    const config = ratesConfigSchema.parse({
      settleBps: 25,
      pairs: { p: { targets: ["homeNative", { token: "USDC" }] } },
    });
    expect(config).toMatchObject({ updateTriggerBps: 500, settleBps: 25 });
    expect(config.pairs.p!.targets).toEqual(["homeNative", { token: "USDC" }]);
    expect(ratesConfigSchema.safeParse({ cooldownSeconds: 3600 }).success).toBe(false);
    expect(ratesConfigSchema.safeParse({ pairs: { p: {} } }).success).toBe(false);
    expect(ratesConfigSchema.safeParse({ pairs: { p: { targets: ["token"] } } }).success).toBe(false);
  });

  it("gives every example Chainlink feed its own freshness, USDC/USD at least its 24 h heartbeat plus margin", () => {
    for (const provider of example().providers) {
      if (provider.id !== "chainlink") continue;
      for (const [symbol, feed] of Object.entries(provider.feeds)) {
        expect(typeof feed === "object" && feed.freshnessSeconds, `${provider.source} ${symbol}`).toBeTypeOf("number");
        if (symbol === "USDC" && typeof feed === "object") expect(feed.freshnessSeconds).toBeGreaterThan(86_400);
      }
    }
  });

  it("keeps the example USDC/USD feeds fresh 23 h after an update while ETH/USD that old is stale", async () => {
    const oracle = exampleOracle(23n * 3600n)(2);
    expect(await oracle.price("USDC")).toMatchObject({ kind: "price", priceE18: 10n ** 18n });
    expect(await oracle.price("ETH")).toMatchObject({ kind: "unavailable", reason: "stale" });
  });

  it("counts the two example Chainlink entries as one family, short of minSources 3", async () => {
    const oracle = exampleOracle(60n);
    const refused = await oracle(3).price("ETH");
    expect(refused).toMatchObject({ kind: "unavailable", reason: "insufficient-sources" });
    expect(refused.kind === "unavailable" && refused.detail).toContain("2 fresh source families of 3 required");
    expect(example().minSources).toBe(3);
    expect(await oracle(2).price("ETH")).toMatchObject({ kind: "price", priceE18: 3000n * 10n ** 18n });
  });

  it.each(["BALANCER_PRIVATE_KEY", "GATEWAY_BALANCER_CONFIG"])(
    "rejects an apiKeyEnv naming the reserved %s with its JSON path",
    (name) => {
      expect(RESERVED_ENV_NAMES).toContain(name);
      const providers = [{ id: "chainlink", chainId: 42161, feeds: { ETH: "0x" + "1".repeat(40) } }];
      const result = ratesConfigSchema.safeParse({ providers: [...providers, { id: "coingecko", apiKeyEnv: name }] });
      expect(result.success).toBe(false);
      const issue = result.error!.issues.find((i) => i.path.join(".") === "providers.1.apiKeyEnv");
      expect(issue?.message).toContain("reserved variable");
      // Composed under `rates`, the issue path the platform loader prints is rates.providers[1].apiKeyEnv.
      const composed = z
        .object({ rates: ratesConfigSchema })
        .safeParse({ rates: { providers: [{ id: "coingecko", apiKeyEnv: name }] } });
      expect(composed.error!.issues.map((i) => i.path.join("."))).toEqual(["rates.providers.0.apiKeyEnv"]);
    }
  );

  describe("homeNative targets over the documented Base / Arbitrum / Arc topology ([L2])", () => {
    const { topology } = JSON.parse(readFileSync(new URL("../../config/example.json", import.meta.url), "utf8")) as {
      topology: never;
    };
    const loops = (pairs: unknown) =>
      createRatesLoops(makeFakePorts(exampleConfig({ topology, rates: { ...example(), pairs } } as never)), {
        priceOracle: new FakePriceOracle(),
      }).map((loop) => loop.id);

    it("builds the example section's loops: Arc's homeNative and Base's USDC token", () => {
      expect(loops(example().pairs)).toEqual(["rate:arc-arbitrum:homeNative", "rate:base-arbitrum:USDC"]);
    });

    it("refuses homeNative on Base, ETH-native like Arbitrum, though its rateCurrency is USD", () => {
      const base = (topology as { pairs: Array<{ id: string; rateCurrency?: string }> }).pairs.find(
        (pair) => pair.id === "base-arbitrum"
      );
      expect(base?.rateCurrency).toBe("USD");
      expect(() => loops({ "base-arbitrum": { targets: ["homeNative", { token: "USDC" }] } })).toThrow(
        /^rates\.pairs\.base-arbitrum\.targets: homeNative is fixed at 1e18 /
      );
    });
  });

  it("accepts an ordinary apiKeyEnv", () => {
    const config = ratesConfigSchema.parse({ providers: [{ id: "coingecko", apiKeyEnv: "COINGECKO_API_KEY" }] });
    expect(config.providers[0]).toMatchObject({ apiKeyEnv: "COINGECKO_API_KEY" });
  });
});
