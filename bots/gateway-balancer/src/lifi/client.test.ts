import { decodeFunctionData, erc20Abi } from "viem";
import { describe, expect, it } from "vitest";
import type { Address } from "../domain";
import type { RouteRequest } from "../ports";
import { FakePriceOracle } from "../testing";
import { ALLOWED_SELECTORS, ALLOWED_SWAP_SELECTORS, diamondToken } from "./calldata";
import { DECODABLE_BRIDGES, DECODABLE_EXCHANGES, EXCHANGE_SWAP_CALLS, LifiClient } from "./client";
import type { LifiConfig } from "./config";
import { evaluateQuote } from "./policy";
import { normalizeFees } from "./slippage";
import {
  ARC_NATIVE_USDC,
  ASSETS,
  BASE_USDC,
  FEE_COLLECTOR_BASE,
  GASZIP,
  LAYERSWAP_DEPOSITORY_ETH,
  LIFI_DIAMOND,
  LIFI_FEE_WALLET,
  OKX_APPROVE_BASE,
  OKX_ROUTER_BASE,
  QUOTE_ROUTES,
  SIGNER,
  approvingLifiConfig,
  fixture,
  fixtureFetch,
  fixtureText,
  mainnetConfig,
} from "./testSupport";

function client(routes = QUOTE_ROUTES) {
  const config = mainnetConfig();
  const fetch = fixtureFetch(routes);
  return { client: new LifiClient({ fetch, config: approvingLifiConfig(), chains: config.topology.chains }), fetch };
}

/** A client answering every request with `body` and `status` (a rewritten fixture). */
function answering(body: unknown, status = 200) {
  const config = mainnetConfig();
  const fetch = (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof globalThis.fetch;
  return new LifiClient({ fetch, config: approvingLifiConfig(), chains: config.topology.chains });
}

function request(overrides: Partial<RouteRequest>): RouteRequest {
  return {
    fromChainId: 8453,
    fromAsset: ASSETS.baseEth,
    toChainId: 42161,
    toAsset: ASSETS.arbEth,
    amount: 5n * 10n ** 16n,
    sender: SIGNER,
    recipient: SIGNER,
    purpose: "refill",
    ...overrides,
  };
}

describe("LI.FI client: quotes", () => {
  it("compares LI.FI's token addresses and decimals with the configured assets before scaling", async () => {
    const { client: lifi } = client();
    for (const req of [
      request({}),
      request({ fromAsset: ASSETS.baseUsdc, amount: 100_000_000n }),
      request({ fromAsset: ASSETS.baseUsdc, toChainId: 8453, toAsset: ASSETS.baseEth, amount: 100_000_000n }),
      request({ fromChainId: 5042, fromAsset: ASSETS.arcUsdc, amount: 100n * 10n ** 18n }),
    ]) {
      const result = await lifi.quote(req);
      if (result.kind !== "quote") throw new Error(result.reason);
      expect(result.parsed.details.tokenViolations).toEqual([]);
    }
    const body = JSON.parse(fixtureText("quote-base-eth-to-arbitrum-eth.json")) as {
      action: { toToken: { decimals: number } };
    };
    body.action.toToken.decimals = 6;
    const misreported = new LifiClient({
      fetch: (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch,
      config: approvingLifiConfig(),
      chains: mainnetConfig().topology.chains,
    });
    const result = await misreported.quote(request({}));
    if (result.kind !== "quote") throw new Error(result.reason);
    expect(result.parsed.details.tokenViolations).toEqual([
      "asset: LI.FI toToken decimals 6 differ from the configured 18 of ETH@42161",
    ]);
  });

  it("asks for a one-step quote to the signer without chain switching", async () => {
    const { client: lifi, fetch } = client();
    await lifi.quote(request({}));
    const url = fetch.urls[0]!;
    expect(url.origin + url.pathname).toBe("https://li.quest/v1/quote");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      fromChain: "8453",
      toChain: "42161",
      fromToken: "0x0000000000000000000000000000000000000000",
      toToken: "0x0000000000000000000000000000000000000000",
      fromAmount: "50000000000000000",
      fromAddress: SIGNER,
      toAddress: SIGNER,
      allowSwitchChain: "false",
      allowBridges: "layerswap,gasZipBridge",
      allowExchanges: "okx",
    });
  });

  it("parses the recorded Base ETH -> Arbitrum ETH quote", async () => {
    const { client: lifi } = client();
    const result = await lifi.quote(request({}));
    if (result.kind !== "quote") throw new Error(result.reason);
    const { quote, details, fees } = result.parsed;
    expect(quote).toMatchObject({
      tool: "layerswap",
      fromChainId: 8453,
      toChainId: 42161,
      inputAmount: 50_000_000_000_000_000n,
      estimatedOutput: 49_872_310_000_000_000n,
      minimumOutput: 49_622_940_000_000_000n,
      deliversWrapped: false,
    });
    expect(quote.fromAsset.address).toBe("native");
    expect(quote.toAsset.address).toBe("native");
    expect(quote.steps).toHaveLength(1);
    expect(quote.steps[0]).toMatchObject({ kind: "cross", tool: "layerswap", target: LIFI_DIAMOND });
    expect(quote.steps[0]!.tx).toMatchObject({ chainId: 8453, to: LIFI_DIAMOND, value: 50_000_000_000_000_000n });
    expect(quote.steps[0]!.spender).toBeUndefined();
    expect(details).toMatchObject({ recipient: SIGNER, sender: SIGNER, txFrom: SIGNER, extraNativeValue: 0n });
    expect(details.includedTools).toEqual(["feeCollection", "layerswap"]);
    expect(fees.map((f) => f.amount)).toEqual([125_000_000_000_000n, 2_690_000_000_000n]);
    expect(quote.gasCostsNative).toBe(1_071_366_000_000n);
    // ETH fees into an ETH output need no price.
    const normalized = await normalizeFees(new FakePriceOracle(), {}, fees, ASSETS.arbEth);
    expect(normalized).toEqual({
      kind: "fees",
      amount: 127_690_000_000_000n,
      included: 127_690_000_000_000n,
      onTop: 0n,
    });
  });

  it("parses an ERC20 quote with a bounded approval to the quoted spender and fees normalized into ETH", async () => {
    const { client: lifi } = client();
    const result = await lifi.quote(request({ fromAsset: ASSETS.baseUsdc, amount: 100_000_000n }));
    if (result.kind !== "quote") throw new Error(result.reason);
    const { quote, fees } = result.parsed;
    expect(quote.steps.map((s) => s.kind)).toEqual(["approve", "cross"]);
    const [approve, cross] = quote.steps;
    expect(approve).toMatchObject({ target: BASE_USDC, spender: LIFI_DIAMOND, approvalAmount: 100_000_000n });
    expect(approve!.tx).toMatchObject({ chainId: 8453, to: BASE_USDC, value: 0n });
    expect(decodeFunctionData({ abi: erc20Abi, data: approve!.tx.data! }).args).toEqual([LIFI_DIAMOND, 100_000_000n]);
    expect(cross).toMatchObject({ tool: "layerswap", target: LIFI_DIAMOND, spender: LIFI_DIAMOND });
    expect(cross!.tx.value).toBe(0n);
    expect(quote.minimumOutput).toBe(36_718_190_000_000_000n);
    const oracle = new FakePriceOracle().set("ETH", 2700n * 10n ** 18n).set("USDC", 10n ** 18n);
    const normalized = await normalizeFees(oracle, {}, fees, ASSETS.arbEth);
    // 0.25 USDC and 0.021095 USDC at 1 USD into ETH at 2700 USD, each floored.
    const toEth = (usdcUnits: bigint) => (usdcUnits * 10n ** 12n) / 2700n;
    expect(normalized).toMatchObject({ kind: "fees", amount: toEth(250_000n) + toEth(21_095n), onTop: 0n });
  });

  it("parses Arc's native USDC through LI.FI's 6-decimal token into the chain's 18-decimal native unit", async () => {
    const { client: lifi, fetch } = client();
    const result = await lifi.quote(
      request({ fromChainId: 5042, fromAsset: ASSETS.arcUsdc, amount: 100n * 10n ** 18n + 123n })
    );
    expect(fetch.urls[0]!.searchParams.get("fromToken")).toBe(ARC_NATIVE_USDC);
    expect(fetch.urls[0]!.searchParams.get("fromAmount")).toBe("100000000");
    if (result.kind !== "quote") throw new Error(result.reason);
    const { quote, details } = result.parsed;
    expect(quote.fromAsset).toMatchObject({ chainId: 5042, address: "native", decimals: 18 });
    expect(quote.inputAmount).toBe(100n * 10n ** 18n);
    expect(quote.steps).toHaveLength(1);
    expect(quote.steps[0]).toMatchObject({ kind: "cross", tool: "gasZipBridge", target: GASZIP });
    expect(quote.steps[0]!.tx.value).toBe(100n * 10n ** 18n);
    expect(details.dustAllowance).toBe(10n ** 12n - 1n);
  });

  it("parses the local Base USDC -> Base ETH swap", async () => {
    const { client: lifi } = client();
    const result = await lifi.quote(
      request({ toChainId: 8453, toAsset: ASSETS.baseEth, fromAsset: ASSETS.baseUsdc, amount: 100_000_000n })
    );
    if (result.kind !== "quote") throw new Error(result.reason);
    expect(result.parsed.quote.steps.map((s) => s.kind)).toEqual(["approve", "swap"]);
    expect(result.parsed.quote.tool).toBe("okx");
  });

  it("maps the recorded 404 / code 1002 answer to no-route", async () => {
    const { client: lifi } = client();
    const result = await lifi.quote(
      request({ fromChainId: 5042002, fromAsset: ASSETS.arcTestnetUsdc, amount: 10n ** 20n })
    );
    expect(result.kind).toBe("no-route");
    if (result.kind === "no-route") expect(result.reason).toMatch(/code 1002: No available quotes/);
  });

  it("treats only the quote endpoint's 404 with code 1002 as no-route (decisions [L49])", async () => {
    const noQuotes = { message: "No available quotes for the requested transfer", code: 1002 };
    expect((await answering(noQuotes, 404).quote(request({}))).kind).toBe("no-route");
    // A 404 without the code (a wrong endpoint path) and code 1002 under another status are failures.
    await expect(answering({ message: "Not Found" }, 404).quote(request({}))).rejects.toThrow(/HTTP 404/);
    await expect(answering({}, 404).quote(request({}))).rejects.toThrow(/HTTP 404/);
    await expect(answering(noQuotes, 400).quote(request({}))).rejects.toThrow(/HTTP 400 code 1002/);
  });

  it("treats a fee without the included flag as paid on top, never deducted (decisions [L49])", async () => {
    const body = JSON.parse(fixtureText("quote-base-eth-to-arbitrum-eth.json"));
    for (const fee of body.estimate.feeCosts) delete fee.included;
    const result = await answering(body).quote(request({}));
    if (result.kind !== "quote") throw new Error(result.reason);
    const { fees, details } = result.parsed;
    expect(fees.map((f) => f.included)).toEqual([false, false]);
    // Native on the source chain: expected on top of the input in the transaction's value.
    expect(details.extraNativeValue).toBe(127_690_000_000_000n);
    const normalized = await normalizeFees(new FakePriceOracle(), {}, fees, ASSETS.arbEth);
    expect(normalized).toEqual({
      kind: "fees",
      amount: -127_690_000_000_000n,
      included: 0n,
      onTop: 127_690_000_000_000n,
    });
  });

  it("throws on an unexpected HTTP error instead of inventing a route", async () => {
    const { client: lifi } = client([{ match: () => true, file: "status-not-found.404.json", status: 500 }]);
    await expect(lifi.quote(request({}))).rejects.toThrow(/HTTP 500/);
  });

  it("lists the recorded tools", async () => {
    const { client: lifi } = client();
    const tools = await lifi.tools();
    expect(tools.bridges).toContain("across");
    expect(tools.exchanges.length).toBeGreaterThan(0);
  });
});

/**
 * The tool steering every quote request carries (decisions [L14]): both parameters, never omitted, never empty,
 * each a comma-separated list of tool keys or LI.FI's literal `none`. A request that omits either parameter or sends
 * an empty one fails here, as does a missing request (a local refusal sends nothing).
 */
function steering(url: URL): { allowBridges: string; allowExchanges: string } {
  const read = (key: string) => {
    expect(url.searchParams.getAll(key), `${key} is sent exactly once`).toHaveLength(1);
    const value = url.searchParams.get(key)!;
    expect(value, `${key} is LI.FI's "none" or a list of tool keys, never empty`).toMatch(/^(none|\w+(,\w+)*)$/);
    return value;
  };
  return { allowBridges: read("allowBridges"), allowExchanges: read("allowExchanges") };
}

/** Quotes `requests` under `allowedTools` and returns the steering of each request sent (one per quote). */
async function steeredRequests(allowedTools: string[], requests: RouteRequest[]) {
  const fetch = fixtureFetch(QUOTE_ROUTES);
  const lifi = new LifiClient({
    fetch,
    config: approvingLifiConfig({ allowedTools }),
    chains: mainnetConfig().topology.chains,
  });
  for (const req of requests) await lifi.quote(req);
  expect(fetch.urls, "every quote is requested from LI.FI, none refused locally").toHaveLength(requests.length);
  return fetch.urls.map(steering);
}

/** Every tool the guard decodes, plus LI.FI's fee step; the shipped mainnet allowlist leaves out okx ([L15]). */
const DECODABLE_TOOLS = ["feeCollection", "layerswap", "gasZipBridge", "okx"];
const baseUsdcToArbEth = request({ fromAsset: ASSETS.baseUsdc, amount: 5_000_000n });
const baseEthToArbEth = request({ amount: 2n * 10n ** 15n });
const baseUsdcToBaseEth = request({
  fromAsset: ASSETS.baseUsdc,
  toChainId: 8453,
  toAsset: ASSETS.baseEth,
  amount: 25_000_000n,
});

/** The recorded live quotes of the mainnet route classes (read-only `/v1/quote`, 2026-10-13). */
interface RecordedQuote {
  request: { fromChain: number; toChain: number; fromToken: string; toToken: string; fromAmount: string };
  status: number;
  response: unknown;
}
const RECORDED = fixture<{ quotes: Record<string, RecordedQuote> }>(
  "../../mainnet/fixtures/lifi-quotes-2026-10-13.json"
).quotes;
/** The bot EOA the recorded quotes were requested for. */
const MAINNET_SIGNER: Address = "0xe72BE6e4587F1e6B9387a60BF7f00DDF4B2a857a";

function recordedRequest(entry: RecordedQuote, signer = SIGNER): RouteRequest {
  const asset = (chainId: number, token: string) => {
    const found = Object.values(ASSETS).find(
      (a) => a.chainId === chainId && diamondToken(a.address).toLowerCase() === token.toLowerCase()
    );
    if (!found) throw new Error(`no test asset for ${token} on ${chainId}`);
    return found;
  };
  return request({
    fromChainId: entry.request.fromChain,
    fromAsset: asset(entry.request.fromChain, entry.request.fromToken),
    toChainId: entry.request.toChain,
    toAsset: asset(entry.request.toChain, entry.request.toToken),
    amount: BigInt(entry.request.fromAmount),
    sender: signer,
    recipient: signer,
  });
}

/**
 * A fake LI.FI answering with `entry`'s recorded response and status, only for its own route and amount, and only
 * when every tool the client steers to is one the recorded request allowed (a steered recording answers a request
 * at most as wide as its own); it records every URL.
 */
function recordedFetch(entry: RecordedQuote & { request: { allowBridges?: string; allowExchanges?: string } }) {
  const urls: URL[] = [];
  const fetchStub = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    urls.push(url);
    for (const key of ["fromChain", "toChain", "fromToken", "toToken", "fromAmount"] as const) {
      if (url.searchParams.get(key)?.toLowerCase() !== String(entry.request[key]).toLowerCase()) {
        throw new Error(`the recorded quote answers ${key}=${entry.request[key]}, not ${url.searchParams.get(key)}`);
      }
    }
    for (const key of ["allowBridges", "allowExchanges"] as const) {
      const recorded = entry.request[key]?.split(",");
      const sent = steering(url)[key];
      if (recorded && sent !== "none" && !sent.split(",").every((tool) => recorded.includes(tool))) {
        throw new Error(`the recorded quote was steered to ${key}=${recorded.join(",")}, the request sends ${sent}`);
      }
    }
    return new Response(JSON.stringify(entry.response), { status: entry.status });
  }) as typeof globalThis.fetch & { urls: URL[] };
  fetchStub.urls = urls;
  return fetchStub;
}

/**
 * What the `steered-*` quotes' own calldata pays, calls and approves on Base (each found in at least one of them,
 * asserted below): LI.FI's fee wallet, the LayerSwap ETH depository, LI.FI's fee collector and the OKX router with
 * its approval proxy.
 */
const STEERED_ADDRESSES = {
  feeRecipients: [LIFI_FEE_WALLET],
  layerSwapDepositories: [LAYERSWAP_DEPOSITORY_ETH],
  allowedSwapContracts: [FEE_COLLECTOR_BASE, OKX_ROUTER_BASE, OKX_APPROVE_BASE],
};

/** `approvingLifiConfig` with its Base fee recipients, depositories and swap contracts the steered quotes' own. */
function steeredConfig(overrides: Partial<LifiConfig> = {}): LifiConfig {
  const base = approvingLifiConfig();
  const replaceOnBase = (list: { chainId: number; address: Address }[], addresses: Address[]) => [
    ...list.filter((entry) => entry.chainId !== 8453),
    ...addresses.map((address) => ({ chainId: 8453, address })),
  ];
  return approvingLifiConfig({
    feeRecipients: replaceOnBase(base.feeRecipients, STEERED_ADDRESSES.feeRecipients),
    layerSwapDepositories: replaceOnBase(base.layerSwapDepositories, STEERED_ADDRESSES.layerSwapDepositories),
    allowedSwapContracts: replaceOnBase(base.allowedSwapContracts, STEERED_ADDRESSES.allowedSwapContracts),
    ...overrides,
  });
}

/** Requests `name`'s recorded route through the client, serves its recording and runs the policy on the answer. */
async function judgeRecorded(name: string, config: LifiConfig) {
  const entry = RECORDED[name];
  if (!entry) throw new Error(`no recorded quote ${name}`);
  const req = recordedRequest(entry, MAINNET_SIGNER);
  const fetch = recordedFetch(entry);
  const lifi = new LifiClient({ fetch, config, chains: mainnetConfig().topology.chains });
  const result = await lifi.quote(req);
  expect(fetch.urls).toHaveLength(1);
  if (result.kind !== "quote") return { result, violations: null, url: fetch.urls[0]! };
  const { quote, fees, details } = result.parsed;
  const oracle = new FakePriceOracle().set("ETH", 2500n * 10n ** 18n).set("USDC", 10n ** 18n);
  const normalized = await normalizeFees(oracle, config.priceSymbols, fees, req.toAsset);
  if (normalized.kind !== "fees") throw new Error(normalized.reason);
  quote.feeCostsInOutput = normalized.amount;
  const violations = evaluateQuote(config, {
    request: req,
    quote,
    details,
    spentLast24h: 0n,
    signer: MAINNET_SIGNER,
    feesPaidInOutput: normalized.included + normalized.onTop,
  });
  return { result, violations, url: fetch.urls[0]! };
}

describe("LI.FI client: tool steering (decisions [L14])", () => {
  it("derives the steerable tools from the guard's own tables", () => {
    // Bridges: the tool each bridge facet of the guard belongs to.
    const facetTools = Object.values(ALLOWED_SELECTORS).flatMap((e) =>
      e.family === "bridge" && e.tool ? [e.tool] : []
    );
    expect(DECODABLE_BRIDGES).toEqual([...new Set(facetTools)]);
    expect(DECODABLE_BRIDGES).toEqual(["layerswap", "gasZipBridge"]);
    // Exchanges: the guard names no tool for its swap calls; every entry of the client's table names one it decodes.
    for (const [tool, call] of Object.entries(EXCHANGE_SWAP_CALLS)) {
      expect(Object.values(ALLOWED_SWAP_SELECTORS), `${tool}'s ${call}`).toContain(call);
    }
    expect(DECODABLE_EXCHANGES).toEqual(["okx"]);
    // LI.FI's fee step is neither a bridge nor an exchange to steer to.
    expect([...DECODABLE_BRIDGES, ...DECODABLE_EXCHANGES]).not.toContain("feeCollection");
  });

  it("steers every request to the allowlisted decodable bridges and exchanges, in the guard's order", async () => {
    const cases: [string[], string, string][] = [
      [DECODABLE_TOOLS, "layerswap,gasZipBridge", "okx"],
      // The configuration's order does not matter; the guard's does.
      [["okx", "gasZipBridge", "feeCollection", "layerswap"], "layerswap,gasZipBridge", "okx"],
      [["feeCollection", "gasZipBridge"], "gasZipBridge", "none"],
      [["feeCollection", "layerswap", "layerswap"], "layerswap", "none"],
      [["okx"], "none", "okx"],
      [["feeCollection"], "none", "none"],
    ];
    for (const [tools, allowBridges, allowExchanges] of cases) {
      const sent = await steeredRequests(tools, [baseEthToArbEth, baseUsdcToArbEth, baseUsdcToBaseEth]);
      expect(sent, tools.join(",")).toEqual(Array(3).fill({ allowBridges, allowExchanges }));
    }
  });

  it("sends layerswap,gasZipBridge and okx for every recorded route class when okx is allowlisted", async () => {
    const entries = Object.values(RECORDED);
    expect(entries.length).toBeGreaterThan(0);
    const sent = await steeredRequests(
      DECODABLE_TOOLS,
      entries.map((entry) => recordedRequest(entry))
    );
    for (const url of sent) expect(url).toEqual({ allowBridges: "layerswap,gasZipBridge", allowExchanges: "okx" });
  });

  it("sends Base USDC -> Arbitrum ETH with allowExchanges=none when okx is not allowlisted (as on mainnet, [L15])", async () => {
    // Recorded live on 2026-10-13: this exact selection returns HTTP 200 with tool layerswap.
    const tools = DECODABLE_TOOLS.filter((t) => t !== "okx");
    expect(await steeredRequests(tools, [baseUsdcToArbEth])).toEqual([
      { allowBridges: "layerswap,gasZipBridge", allowExchanges: "none" },
    ]);
  });

  it("sends a cross-chain request with allowBridges=none when no decodable bridge is allowlisted", async () => {
    // Recorded live on 2026-10-13: Base ETH -> Arbitrum ETH with this selection is a 404 code 1002 (no route).
    expect(await steeredRequests(["feeCollection", "okx", "relaydepository"], [baseEthToArbEth])).toEqual([
      { allowBridges: "none", allowExchanges: "okx" },
    ]);
  });

  it("sends both as none under an empty allowlist, never a wider selection", async () => {
    expect(await steeredRequests([], [baseEthToArbEth, baseUsdcToArbEth, baseUsdcToBaseEth])).toEqual(
      Array(3).fill({ allowBridges: "none", allowExchanges: "none" })
    );
  });

  it("never sends nordstern or relaydepository, even allowlisted: the guard cannot decode their calldata", async () => {
    // Unsteered, LI.FI picks them for Base USDC; their entry points are not in calldata.ts, so any quote of theirs is
    // a `calldata:` rejection and asking for them only takes the place of a route the bot can sign.
    const tools = [...DECODABLE_TOOLS, "nordstern", "relaydepository"];
    for (const sent of await steeredRequests(tools, [baseEthToArbEth, baseUsdcToArbEth, baseUsdcToBaseEth])) {
      expect(sent).toEqual({ allowBridges: "layerswap,gasZipBridge", allowExchanges: "okx" });
    }
  });

  it("fails the steering check on an omitted, empty or repeated parameter", () => {
    const at = (query: string) => new URL(`https://li.quest/v1/quote?fromChain=8453&${query}`);
    expect(steering(at("allowBridges=layerswap&allowExchanges=none"))).toEqual({
      allowBridges: "layerswap",
      allowExchanges: "none",
    });
    for (const query of [
      "allowExchanges=okx",
      "allowBridges=layerswap",
      "allowBridges=&allowExchanges=okx",
      "allowBridges=layerswap&allowExchanges=",
      "allowBridges=layerswap,&allowExchanges=okx",
      "allowBridges=layerswap&allowBridges=gasZipBridge&allowExchanges=okx",
    ]) {
      expect(() => steering(at(query)), query).toThrow();
    }
  });

  it("parses LI.FI's 404 code 1002 with its errors object as no-route", async () => {
    const body = {
      message: "No available quotes for the requested transfer",
      code: 1002,
      errors: { filteredOut: [], failed: [] },
    };
    const result = await answering(body, 404).quote(baseUsdcToBaseEth);
    expect(result).toEqual({
      kind: "no-route",
      reason: "LI.FI 404 code 1002: No available quotes for the requested transfer",
    });
  });
});

describe("LI.FI client: recorded steered quotes through the policy", () => {
  const passing = [
    "steered-base-eth-to-arbitrum-eth-0.002",
    "steered-base-eth-to-arbitrum-eth-0.001",
    "steered-base-usdc-5-to-arbitrum-eth",
  ];

  it("has exactly the steered recordings this suite judges", () => {
    const steered = Object.keys(RECORDED).filter((name) => name.startsWith("steered-"));
    expect(steered.sort()).toEqual(
      [
        ...passing,
        "steered-base-usdc-25-to-base-eth",
        "steered-base-usdc-5-to-base-eth",
        "steered-base-usdc-10-to-base-eth",
      ].sort()
    );
  });

  it("allowlists only addresses the steered quotes' own calldata carries", () => {
    const calldata = Object.entries(RECORDED)
      .filter(([name, entry]) => name.startsWith("steered-") && entry.status === 200)
      .map(([, entry]) => (entry.response as { transactionRequest: { data: string } }).transactionRequest.data)
      .join("")
      .toLowerCase();
    for (const address of Object.values(STEERED_ADDRESSES).flat()) {
      expect(calldata, address).toContain(address.slice(2).toLowerCase());
    }
  });

  it.each(passing)("%s parses and passes the policy under its own addresses", async (name) => {
    const { result, violations, url } = await judgeRecorded(name, steeredConfig());
    expect(steering(url)).toEqual({ allowBridges: "layerswap,gasZipBridge", allowExchanges: "okx" });
    expect(result.kind).toBe("quote");
    expect(violations).toEqual([]);
  });

  it.each([0.005, 0.01])(
    "pins the okx 25-USDC quote at requestSlippage %s: exactly one violation, the minReturn check ([L1])",
    async (requestSlippage) => {
      const { result, violations, url } = await judgeRecorded(
        "steered-base-usdc-25-to-base-eth",
        steeredConfig({ requestSlippage })
      );
      expect(url.searchParams.get("slippage")).toBe(String(requestSlippage));
      if (result.kind !== "quote") throw new Error(result.reason);
      expect(result.parsed.quote.tool).toBe("okx");
      // LI.FI's own calldata carries toAmountMin - 1 as the OKX minReturnAmount; the guard keeps no tolerance.
      expect(violations).toEqual([
        "calldata: SwapData[1].callData dagSwapTo minReturnAmount 9841507243397005 is under 9841507243397006",
      ]);
    }
  );

  it.each(["steered-base-usdc-5-to-base-eth", "steered-base-usdc-10-to-base-eth"])(
    "%s (recorded 404 code 1002) parses as no-route",
    async (name) => {
      const { result } = await judgeRecorded(name, steeredConfig());
      expect(result).toEqual({
        kind: "no-route",
        reason: "LI.FI 404 code 1002: No available quotes for the requested transfer",
      });
    }
  );

  it.each(["base-usdc-5-to-base-eth", "base-usdc-5-to-arbitrum-eth"])(
    "the unsteered %s quote (nordstern, relaydepository) still fails the guard even with its tool allowlisted",
    async (name) => {
      const config = steeredConfig({ allowedTools: [...DECODABLE_TOOLS, "nordstern", "relaydepository"] });
      const { violations } = await judgeRecorded(name, config);
      expect(violations?.some((v) => v.startsWith("calldata:"))).toBe(true);
    }
  );
});

describe("LI.FI client: status", () => {
  const ref = {
    tool: "layerswap",
    txHash: "0xeae0dba81c06502c8929e14b5957f895200c65c41a250e03b3ca2d5a9bb6dc73" as const,
    fromChainId: 8453,
    toChainId: 42161,
  };
  const statusClient = (file: string, status = 200) =>
    client([{ match: (u) => u.pathname.endsWith("/status"), file, status }]);

  it("maps PENDING to pending", async () => {
    const { client: lifi, fetch } = statusClient("status-pending.json");
    expect(await lifi.status(ref)).toEqual({ state: "pending" });
    expect(Object.fromEntries(fetch.urls[0]!.searchParams)).toMatchObject({
      txHash: ref.txHash,
      fromChain: "8453",
      toChain: "42161",
      bridge: "layerswap",
    });
  });

  it("maps DONE to done with LI.FI's received amount, asset and receiving transaction", async () => {
    const { client: lifi } = statusClient("status-done-eth.json");
    expect(await lifi.status(ref)).toEqual({
      state: "done",
      received: 996_270_000_000_000n,
      receivedAsset: { chainId: 42161, address: "native", symbol: "ETH", decimals: 18 },
      receivingTxHash: "0x29b7ec483eff9ac77d07993423b5f25ad211ec5f794c9f352274fd765a1787e7",
    });
    const usdc = await statusClient("status-done-usdc.json").client.status(ref);
    expect(usdc).toMatchObject({ state: "done", received: 3_147_936n, receivedAsset: { symbol: "USDC", decimals: 6 } });
  });

  it("maps FAILED to failed and a not-found answer to unknown", async () => {
    expect((await statusClient("status-failed.derived.json").client.status(ref)).state).toBe("failed");
    const unknown = await statusClient("status-not-found.404.json", 404).client.status(ref);
    expect(unknown.state).toBe("unknown");
    if (unknown.state === "unknown") expect(unknown.detail).toMatch(/404 code 1003/);
  });

  it("is unknown, never a throw, when the request itself fails", async () => {
    const lifi = new LifiClient({
      fetch: async () => {
        throw new Error("timeout");
      },
      config: approvingLifiConfig(),
      chains: mainnetConfig().topology.chains,
    });
    expect(await lifi.status(ref)).toEqual({ state: "unknown", detail: "status request failed: timeout" });
  });
});
