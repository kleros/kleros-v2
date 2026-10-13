import { afterEach, describe, expect, it, vi } from "vitest";
import { arbitrum, base } from "viem/chains";
import { CONFIG_FILE } from "../mode";
import { parseDevnetEnv, parseMainnetEnv } from "./env";
import { createWagmiConfig, loadEnv } from "./index";
import { sampleEnv } from "./testing";
import { mainnetEnv, mainnetJson } from "./testingMainnet";

type Json = ReturnType<typeof mainnetJson>;
const refused = (change: (json: Json) => void) => {
  const json = mainnetJson();
  change(json);
  return () => parseMainnetEnv(json);
};

describe("the mainnet parser", () => {
  it("accepts a mainnet.json generated from the recorded deploy fixture", () => {
    const env = parseMainnetEnv(mainnetJson());
    expect(env.mode).toBe("mainnet");
    expect([env.foreign.chainId, env.foreign.name, env.foreign.rpcUrl]).toEqual([
      8453,
      "Base",
      "https://mainnet.base.org",
    ]);
    expect([env.home.chainId, env.home.name, env.home.rpcUrl]).toEqual([
      42161,
      "Arbitrum One",
      "https://arb1.arbitrum.io/rpc",
    ]);
    expect(env.addresses.foreign.USDC).toBe("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
    expect(env.deployBlock).toEqual({ foreign: 40123456n, home: 400555090n });
    expect(env.testWallet).toBe(false);
  });

  it("refuses a missing config, naming the file", () => {
    expect(() => parseMainnetEnv(null)).toThrow(/mainnet\.json is not usable/);
    expect(() => parseMainnetEnv("nope")).toThrow(/mainnet\.json is not usable/);
    expect(refused((j) => delete (j as Partial<Json>).foreign)).toThrow(/mainnet\.json.*"foreign" is missing/);
    expect(refused((j) => delete (j as Partial<Json>).home)).toThrow(/mainnet\.json.*"home" is missing/);
    expect(refused((j) => delete (j as Partial<Json>).addresses)).toThrow(/mainnet\.json.*"addresses" is missing/);
    expect(refused((j) => delete (j as Partial<Json>).deployBlocks)).toThrow(
      /mainnet\.json.*"deployBlocks" is missing/
    );
  });

  it.each([
    ["foreign", "ForeignGateway"],
    ["foreign", "GatewayLightbulb"],
    ["foreign", "USDC"],
    ["foreign", "Yaho"],
    ["foreign", "Yaru"],
    ["home", "HomeGateway"],
    ["home", "KlerosCoreRuler"],
    ["home", "Yaho"],
    ["home", "Yaru"],
  ] as const)("refuses a missing address %s.%s, naming the field", (side, name) => {
    expect(refused((j) => delete j.addresses[side][name])).toThrow(
      new RegExp(`mainnet\\.json.*"addresses\\.${side}\\.${name}" is missing`)
    );
  });

  it("refuses a malformed or zero address, naming the field", () => {
    expect(refused((j) => (j.addresses.home.HomeGateway = "0x1234"))).toThrow(
      /"addresses\.home\.HomeGateway" is not an address/
    );
    expect(refused((j) => (j.addresses.foreign.Yaho = `0x${"0".repeat(40)}`))).toThrow(
      /"addresses\.foreign\.Yaho" is not an address/
    );
  });

  it("refuses a USDC that is not Base's USDC", () => {
    expect(refused((j) => (j.addresses.foreign.USDC = "0xA1A1a1a1A1A1A1A1A1a1a1a1a1a1A1A1a1A1a1a1"))).toThrow(
      /"addresses\.foreign\.USDC".*not the Base USDC/
    );
  });

  it.each([
    ["foreign", "ForeignGateway"],
    ["foreign", "GatewayLightbulb"],
    ["home", "HomeGateway"],
    ["home", "KlerosCoreRuler"],
  ] as const)("refuses a missing or invalid deploy block %s.%s, naming the field", (side, name) => {
    const field = new RegExp(`mainnet\\.json.*"deployBlocks\\.${side}\\.${name}"`);
    expect(refused((j) => delete (j.deployBlocks[side] as Record<string, number>)[name])).toThrow(field);
    expect(refused((j) => ((j.deployBlocks[side] as Record<string, unknown>)[name] = 0))).toThrow(field);
    expect(refused((j) => ((j.deployBlocks[side] as Record<string, unknown>)[name] = "40123456"))).toThrow(field);
  });

  it("refuses a wrong chain id, and a file with the roles swapped", () => {
    expect(refused((j) => (j.foreign.chainId = 84530001))).toThrow(
      /mainnet\.json.*"foreign\.chainId" is 84530001 where 8453 \(Base\) is required/
    );
    expect(refused((j) => (j.home.chainId = 10))).toThrow(/"home\.chainId" is 10 where 42161 \(Arbitrum One\)/);
    expect(
      refused((j) => {
        [j.foreign, j.home] = [j.home, j.foreign];
      })
    ).toThrow(/"foreign\.chainId" is 42161 where 8453/);
  });

  it("refuses an off-allowlist, a non-HTTPS or a local RPC URL, naming the field", () => {
    for (const url of [
      "https://rpc.ankr.com/base",
      "https://mainnet.base.org.evil.io",
      "https://user@mainnet.base.org",
      "https://mainnet.base.org/v1/key",
    ]) {
      expect(refused((j) => (j.foreign.rpcUrl = url))).toThrow(
        /mainnet\.json.*"foreign\.rpcUrl".*not on the allowlist/
      );
    }
    expect(refused((j) => (j.foreign.rpcUrl = "http://mainnet.base.org"))).toThrow(
      /"foreign\.rpcUrl".*not an HTTPS URL/
    );
    expect(refused((j) => (j.home.rpcUrl = "http://127.0.0.1:8546"))).toThrow(/"home\.rpcUrl".*not an HTTPS URL/);
    expect(refused((j) => ((j.home as { rpcUrl?: string }).rpcUrl = undefined))).toThrow(/"home\.rpcUrl" is missing/);
  });

  it("refuses a cross-wired RPC URL (the right chain id on the other chain's RPC)", () => {
    expect(refused((j) => (j.foreign.rpcUrl = "https://arb1.arbitrum.io/rpc"))).toThrow(
      /"foreign\.rpcUrl".*belongs to Arbitrum One, not to Base/
    );
    expect(refused((j) => (j.home.rpcUrl = "https://mainnet.base.org"))).toThrow(
      /"home\.rpcUrl".*belongs to Base, not to Arbitrum One/
    );
  });

  it("refuses testWallet: true, and accepts it absent or false", () => {
    expect(refused((j) => ((j as { testWallet: boolean }).testWallet = true))).toThrow(
      /mainnet\.json.*"testWallet" is true/
    );
    expect(parseMainnetEnv({ ...mainnetJson(), testWallet: undefined }).testWallet).toBe(false);
    expect(parseMainnetEnv({ ...mainnetJson(), testWallet: false }).testWallet).toBe(false);
  });

  it("the error never tells the operator to use yarn or a devnet", () => {
    const text = (() => {
      try {
        refused((j) => (j.foreign.rpcUrl = "https://rpc.ankr.com/base"))();
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    })();
    expect(text).not.toMatch(/\bdevnet\b|yarn|\blocal\b/i);
  });
});

describe("the devnet parser", () => {
  it("still refuses a non-local RPC, and the mainnet files and chains are not devnet ones", () => {
    const env = sampleEnv();
    env.foreign.rpcUrl = "https://mainnet.base.org";
    expect(() => parseDevnetEnv(env)).toThrow(/not a local URL/);
    expect(() => parseDevnetEnv(mainnetJson())).toThrow();
  });
});

describe("loadEnv reads only its own mode's file", () => {
  afterEach(() => vi.unstubAllGlobals());
  const stub = (body: unknown, ok = true) => {
    const fetchMock = vi.fn(async (_url: string, _init?: unknown) => ({ ok, json: async () => body }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };

  it("the mainnet loader fetches /mainnet.json and never /devnet.json", async () => {
    const fetchMock = stub(mainnetJson());
    await expect(loadEnv("mainnet")).resolves.toMatchObject({ mode: "mainnet" });
    expect(fetchMock.mock.calls).toEqual([["/mainnet.json", { cache: "no-store" }]]);
  });

  it("the mainnet loader does not fall back to devnet.json when mainnet.json is missing or unusable", async () => {
    let fetchMock = stub({}, false);
    await expect(loadEnv("mainnet")).rejects.toThrow(/mainnet\.json is missing/);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["/mainnet.json"]);
    fetchMock = stub(sampleEnv()); // a devnet file served at the mainnet path is refused, not accepted
    await expect(loadEnv("mainnet")).rejects.toThrow(/mainnet\.json is not usable/);
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["/mainnet.json"]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Promise.reject(new TypeError("fetch failed")))
    );
    await expect(loadEnv("mainnet")).rejects.toThrow(/mainnet\.json is missing/);
  });

  it("the devnet loader fetches /devnet.json and never /mainnet.json", async () => {
    const fetchMock = stub(sampleEnv());
    await expect(loadEnv("devnet")).resolves.toMatchObject({ testWallet: true });
    await expect(loadEnv()).resolves.toMatchObject({ testWallet: true }); // the test build's own mode is the devnet
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(["/devnet.json", "/devnet.json"]);
    stub({}, false);
    await expect(loadEnv("devnet")).rejects.toThrow(/devnet is not running/);
    expect(CONFIG_FILE).toEqual({ devnet: "devnet.json", mainnet: "mainnet.json" });
  });

  it("the mainnet loader's errors never mention the local demo", async () => {
    const texts: string[] = [];
    for (const [ok, body] of [
      [false, {}],
      [true, "not an object"],
    ] as const) {
      stub(body, ok);
      texts.push(
        await loadEnv("mainnet").then(
          () => "",
          (e: Error) => e.message
        )
      );
    }
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => Promise.reject(new SyntaxError("bad")) }))
    );
    texts.push(
      await loadEnv("mainnet").then(
        () => "",
        (e: Error) => e.message
      )
    );
    expect(texts.every((t) => t.length > 0)).toBe(true);
    for (const t of texts) expect(t).not.toMatch(/\blocal\b|devnet|\bdemo\b|test wallet|anvil|yarn/i);
  });
});

describe("the wagmi configuration in mainnet mode", () => {
  it("has only the injected connector and the viem base and arbitrum chains", () => {
    const config = createWagmiConfig(mainnetEnv());
    expect(config.connectors.map((c) => c.type)).toEqual(["injected"]);
    expect(config.chains).toEqual([base, arbitrum]);
    expect(config.chains.map((c) => c.id)).toEqual([8453, 42161]);
  });
  it("uses the allowlisted RPCs, and never offers a mock connector", () => {
    const config = createWagmiConfig(mainnetEnv());
    expect(config.connectors.some((c) => c.type === "mock" || c.id === "mock")).toBe(false);
    expect(config.chains.map((c) => c.rpcUrls.default.http[0])).toEqual([
      "https://mainnet.base.org",
      "https://arb1.arbitrum.io/rpc",
    ]);
  });
});
