import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeFunctionData, getAddress, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import type { AppConfig } from "../config/schema";
import type { Address, Asset } from "../domain";
import type { RouteRequest } from "../ports";
import { ALLOWED_SELECTORS, LIFI_CALLDATA_ABI, SWAP_CALL_ABI } from "../lifi/calldata";
import { LifiClient, type ParsedQuote } from "../lifi/client";
import type { LifiConfig } from "../lifi/config";
import { evaluateQuote } from "../lifi/policy";
import { fixtureFetch } from "../lifi/testSupport";
import { generateMainnetConfig } from "./generate";
import { LIFI_ALLOWLISTS, USDC_BASE } from "./parameters";

/**
 * The generated `lifi` allowlists against the steered LI.FI quotes recorded on 2026-10-13 (decisions [O7], [O13],
 * [L9], [L14]): every entry has evidence in a steered quote and is needed by one, every steered LayerSwap and GasZip
 * quote passes the bot's own policy, the okx one is a permanent rejection, the unsteered ones are rejected. `okx` is
 * not allowlisted (decisions [L15], which supersedes [O13]'s tool list and [L1]'s single-violation pin).
 */

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, "fixtures");

interface RecordedQuote {
  request: {
    fromChain: number;
    toChain: number;
    fromToken: string;
    toToken: string;
    fromAmount: string;
    fromAddress: string;
    toAddress: string;
    allowBridges?: string;
    allowExchanges?: string;
  };
  status: number;
  response: QuoteBody & Record<string, unknown>;
}
interface QuoteBody {
  tool?: string;
  transactionRequest?: { to: string; data: Hex };
  estimate?: { approvalAddress?: string };
  includedSteps?: { tool: string; estimate?: { approvalAddress?: string } }[];
}

const COMBINED = JSON.parse(readFileSync(join(FIXTURES, "lifi-quotes-2026-10-13.json"), "utf8")) as {
  quotes: Record<string, RecordedQuote>;
};
const STEERED = Object.keys(COMBINED.quotes).filter((name) => name.startsWith("steered-"));
const UNSTEERED = { nordstern: "base-usdc-5-to-base-eth", relaydepository: "base-usdc-5-to-arbitrum-eth" } as const;
const OKX_PIN = "steered-base-usdc-25-to-base-eth";
/** Every URL the client requested through `parse`, in order. */
const REQUESTED: URL[] = [];

/** The body file a recorded entry was extracted to, relative to `src/lifi/fixtures` (where `fixtureFetch` reads). */
function bodyFile(name: string): string {
  const file = name.startsWith("steered-") ? name : `unsteered-${name}`;
  return `${COMBINED.quotes[name].status === 404 ? `${file}.404` : file}.json`;
}
const servedFrom = (name: string) => `../../mainnet/fixtures/${bodyFile(name)}`;

function generated(): AppConfig {
  return generateMainnetConfig({ deploymentsDir: join(FIXTURES, "deployments") }).config;
}

const lower = (value: string) => value.toLowerCase();
const NATIVE_TOKEN = "0x0000000000000000000000000000000000000000";

function asset(chainId: number, token: string): Asset {
  if (lower(token) === NATIVE_TOKEN) return { chainId, address: "native", symbol: "ETH", decimals: 18 };
  expect(lower(token)).toBe(lower(USDC_BASE.address));
  return { chainId, address: USDC_BASE.address, symbol: USDC_BASE.symbol, decimals: USDC_BASE.decimals };
}

function routeRequest(recorded: RecordedQuote): RouteRequest {
  const { request } = recorded;
  return {
    fromChainId: request.fromChain,
    fromAsset: asset(request.fromChain, request.fromToken),
    toChainId: request.toChain,
    toAsset: asset(request.toChain, request.toToken),
    amount: BigInt(request.fromAmount),
    sender: getAddress(request.fromAddress) as Address,
    recipient: getAddress(request.toAddress) as Address,
    purpose: "refill",
  };
}

/**
 * Parses one recorded entry with `LifiClient`. The fake fetch answers by route class (chains, tokens, amount), never
 * by the whole query string: the steering parameters the client sends (`allowBridges`, `allowExchanges`) may differ
 * from the recorded ones.
 */
async function parse(name: string, lifi: LifiConfig, chains: AppConfig["topology"]["chains"]) {
  const recorded = COMBINED.quotes[name];
  const { request } = recorded;
  const fetch = fixtureFetch([
    {
      match: (url) =>
        url.pathname.endsWith("/quote") &&
        url.searchParams.get("fromChain") === String(request.fromChain) &&
        url.searchParams.get("toChain") === String(request.toChain) &&
        lower(url.searchParams.get("fromToken") ?? "") === lower(request.fromToken) &&
        lower(url.searchParams.get("toToken") ?? "") === lower(request.toToken) &&
        url.searchParams.get("fromAmount") === request.fromAmount,
      file: servedFrom(name),
      status: recorded.status,
    },
  ]);
  const client = new LifiClient({ fetch, config: lifi, chains });
  const result = await client.quote(routeRequest(recorded));
  expect(fetch.urls).toHaveLength(1);
  REQUESTED.push(fetch.urls[0]);
  return result;
}

function evaluate(lifi: LifiConfig, name: string, parsed: ParsedQuote): string[] {
  const recorded = COMBINED.quotes[name];
  return evaluateQuote(lifi, {
    request: routeRequest(recorded),
    quote: parsed.quote,
    details: parsed.details,
    spentLast24h: 0n,
    signer: getAddress(recorded.request.fromAddress) as Address,
  });
}

/** Every 20-byte address in a decoded value (tuples, arrays, nested), checksummed. */
function addressesIn(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value)) into.add(getAddress(value));
  else if (Array.isArray(value)) value.forEach((item) => addressesIn(item, into));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => addressesIn(item, into));
  return into;
}

interface Evidence {
  tools: Set<string>;
  /** `transactionRequest.to` and every approval address the quote reports. */
  callTargets: Set<string>;
  /** `SwapData.callTo` and `approveTo` of the decoded calldata. */
  swapContracts: Set<string>;
  /** Payees of the fee forwarder (`forwardNativeFees`, `forwardERC20Fees`) inside the decoded calldata. */
  feeRecipients: Set<string>;
  /** `LayerSwapData.depositoryReceiver` of the decoded calldata. */
  depositories: Set<string>;
  /** Every address anywhere in the decoded calldata. */
  decoded: Set<string>;
}

function evidenceOf(body: QuoteBody): Evidence {
  const evidence: Evidence = {
    tools: new Set([body.tool!, ...(body.includedSteps ?? []).map((s) => s.tool)]),
    callTargets: new Set(
      [
        body.transactionRequest!.to,
        body.estimate?.approvalAddress,
        ...(body.includedSteps ?? []).map((s) => s.estimate?.approvalAddress),
      ]
        .filter((a): a is string => !!a)
        .map((a) => getAddress(a))
    ),
    swapContracts: new Set(),
    feeRecipients: new Set(),
    depositories: new Set(),
    decoded: new Set(),
  };
  const outer = decodeFunctionData({ abi: LIFI_CALLDATA_ABI, data: body.transactionRequest!.data });
  addressesIn(outer.args, evidence.decoded);
  for (const arg of outer.args ?? []) {
    if (arg && typeof arg === "object" && "depositoryReceiver" in arg) {
      evidence.depositories.add(getAddress((arg as { depositoryReceiver: string }).depositoryReceiver));
    }
    if (!Array.isArray(arg)) continue;
    for (const swap of arg as { callTo: string; approveTo: string; callData: Hex }[]) {
      evidence.swapContracts.add(getAddress(swap.callTo)).add(getAddress(swap.approveTo));
      const inner = decodeFunctionData({ abi: SWAP_CALL_ABI, data: swap.callData });
      addressesIn(inner.args, evidence.decoded);
      if (inner.functionName === "forwardNativeFees" || inner.functionName === "forwardERC20Fees") {
        const payments = (inner.functionName === "forwardNativeFees" ? inner.args[0] : inner.args[1]) as readonly {
          recipient: string;
        }[];
        payments.forEach((p) => evidence.feeRecipients.add(getAddress(p.recipient)));
      }
    }
  }
  return evidence;
}

const PASSING = STEERED.filter((name) => COMBINED.quotes[name].status === 200);

describe("recorded steered LI.FI quotes ([L9])", () => {
  it("are the six steered entries, requested with the steering parameters for the bot's EOA", () => {
    expect(STEERED.sort()).toEqual([
      "steered-base-eth-to-arbitrum-eth-0.001",
      "steered-base-eth-to-arbitrum-eth-0.002",
      "steered-base-usdc-10-to-base-eth",
      "steered-base-usdc-25-to-base-eth",
      "steered-base-usdc-5-to-arbitrum-eth",
      "steered-base-usdc-5-to-base-eth",
    ]);
    for (const name of STEERED) {
      const { request } = COMBINED.quotes[name];
      expect([request.allowBridges, request.allowExchanges], name).toEqual([
        "layerswap,gasZipBridge,relaydepository",
        "okx",
      ]);
      expect(request.fromChain, name).toBe(8453);
    }
  });

  it("each extracted body deep-equals its entry's response in the combined fixture", () => {
    for (const name of [...STEERED, ...Object.values(UNSTEERED)]) {
      const extracted = JSON.parse(readFileSync(join(FIXTURES, bodyFile(name)), "utf8"));
      expect(extracted, name).toEqual(COMBINED.quotes[name].response);
    }
  });

  it("the two 404 entries parse as no-route, not as quotes", async () => {
    const config = generated();
    const notFound = STEERED.filter((name) => COMBINED.quotes[name].status === 404).sort();
    expect(notFound).toEqual(["steered-base-usdc-10-to-base-eth", "steered-base-usdc-5-to-base-eth"]);
    for (const name of notFound) {
      const result = await parse(name, config.lifi, config.topology.chains);
      expect(result.kind, name).toBe("no-route");
    }
  });
});

describe("generated LI.FI allowlists ([O7], [O13], [L15])", () => {
  it("are exactly the reviewed lists, all on Base", () => {
    const { lifi } = generated();
    expect(lifi.allowedTools).toEqual(["feeCollection", "layerswap", "gasZipBridge"]);
    for (const key of [
      "allowedTargets",
      "allowedSpenders",
      "allowedSwapContracts",
      "feeRecipients",
      "layerSwapDepositories",
    ] as const) {
      expect(lifi[key], key).toEqual(LIFI_ALLOWLISTS[key]);
      for (const entry of lifi[key]) expect(entry.chainId, `${key} ${entry.address}`).toBe(8453);
    }
    expect(lifi.allowedTargets.map((e) => e.address)).toEqual(["0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"]);
    expect(lifi.allowedSpenders.map((e) => e.address)).toEqual(["0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"]);
    expect(lifi.feeRecipients.map((e) => e.address)).toEqual(["0xC06ebbefD94032B85424D51906e2A335EFAe264B"]);
    expect(lifi.allowedSwapContracts.map((e) => e.address)).toEqual(["0xCE40449B773a3E6E5e769ADb4e567179d4828cbd"]);
    for (const tool of ["okx", "nordstern", "relaydepository"]) expect(lifi.allowedTools).not.toContain(tool);
  });

  it("justifies every entry by a steered quote: a tool, a call target or approval, or a calldata address", () => {
    const { lifi } = generated();
    const evidence = PASSING.map((name) => evidenceOf(COMBINED.quotes[name].response));
    const any = (pick: (e: Evidence) => Set<string>, value: string) => evidence.some((e) => pick(e).has(value));
    for (const tool of lifi.allowedTools)
      expect(
        any((e) => e.tools, tool),
        `tool ${tool}`
      ).toBe(true);
    for (const { address } of [...lifi.allowedTargets, ...lifi.allowedSpenders]) {
      expect(
        any((e) => e.callTargets, getAddress(address)),
        `target/spender ${address}`
      ).toBe(true);
    }
    for (const { address } of lifi.allowedSwapContracts) {
      expect(
        any((e) => e.swapContracts, getAddress(address)),
        `swap contract ${address}`
      ).toBe(true);
    }
    for (const { address } of lifi.feeRecipients) {
      expect(
        any((e) => e.feeRecipients, getAddress(address)),
        `fee recipient ${address}`
      ).toBe(true);
    }
    for (const { address } of lifi.layerSwapDepositories) {
      expect(
        any((e) => e.depositories, getAddress(address)),
        `depository ${address}`
      ).toBe(true);
    }
    // The fee wallet is the fee-forward payee of every steered quote, not just one.
    for (const e of evidence) expect([...e.feeRecipients]).toEqual(["0xC06ebbefD94032B85424D51906e2A335EFAe264B"]);
  });

  it("lists nothing no steered quote needs: removing any entry makes the policy reject a passing quote", async () => {
    const config = generated();
    const parsed = new Map<string, ParsedQuote>();
    const passing = PASSING.filter((name) => name !== OKX_PIN);
    for (const name of passing) {
      const result = await parse(name, config.lifi, config.topology.chains);
      if (result.kind !== "quote") throw new Error(`${name}: ${result.kind}`);
      expect(evaluate(config.lifi, name, result.parsed), name).toEqual([]);
      parsed.set(name, result.parsed);
    }
    const keys = [
      "allowedTools",
      "allowedTargets",
      "allowedSpenders",
      "allowedSwapContracts",
      "feeRecipients",
      "layerSwapDepositories",
    ] as const;
    for (const key of keys) {
      const list = config.lifi[key] as readonly unknown[];
      list.forEach((entry, index) => {
        const narrowed = { ...config.lifi, [key]: list.filter((_, i) => i !== index) } as LifiConfig;
        const needed = passing.some((name) => evaluate(narrowed, name, parsed.get(name)!).length > 0);
        expect(needed, `${key} ${JSON.stringify(entry)}`).toBe(true);
      });
    }
  });
});

describe("steered quotes through the bot's own client and policy ([O13], [L1], [L15])", () => {
  it("passes the three steered LayerSwap and GasZip quotes with no violation", async () => {
    const config = generated();
    const passing = PASSING.filter((name) => name !== OKX_PIN).sort();
    expect(passing).toEqual([
      "steered-base-eth-to-arbitrum-eth-0.001",
      "steered-base-eth-to-arbitrum-eth-0.002",
      "steered-base-usdc-5-to-arbitrum-eth",
    ]);
    const tools: string[] = [];
    for (const name of passing) {
      const result = await parse(name, config.lifi, config.topology.chains);
      if (result.kind !== "quote") throw new Error(`${name}: ${result.kind}`);
      expect(evaluate(config.lifi, name, result.parsed), name).toEqual([]);
      tools.push(result.parsed.quote.tool);
    }
    expect(tools).toEqual(["gasZipBridge", "layerswap", "layerswap"]);
  });

  // [L15]: okx is not allowlisted, so besides [L1]'s minimum-output check the permanent rejection names the unlisted
  // tool and its two contracts.
  it.each([0.005, 0.01])(
    "rejects the okx 25-USDC quote permanently, with exactly the minimum-output and okx violations, at requestSlippage %s",
    async (requestSlippage) => {
      const config = generated();
      const lifi = { ...config.lifi, requestSlippage };
      const result = await parse(OKX_PIN, lifi, config.topology.chains);
      if (result.kind !== "quote") throw new Error(`${OKX_PIN}: ${result.kind}`);
      expect(result.parsed.quote.tool).toBe("okx");
      const violations = evaluate(lifi, OKX_PIN, result.parsed);
      expect([...violations].sort(), violations.join("\n")).toEqual(
        [
          "tool: okx is not allowlisted",
          "calldata: SwapData[1].callTo 0x67d03631FE51B741C0C00c4E16eb662AC84381df is not an allowed swap contract",
          "calldata: SwapData[1].approveTo 0x57df6092665eb6058DE53939612413ff4B09114E is not an allowed swap contract",
          "calldata: SwapData[1].callData dagSwapTo minReturnAmount 9841507243397005 is under 9841507243397006",
        ].sort()
      );
    }
  );

  it.each(Object.entries(UNSTEERED))(
    "rejects the unsteered %s quote with a calldata: violation (the guard cannot decode it)",
    async (tool, name) => {
      const config = generated();
      const result = await parse(name, config.lifi, config.topology.chains);
      if (result.kind !== "quote") throw new Error(`${name}: ${result.kind}`);
      expect(result.parsed.quote.tool).toBe(tool);
      const violations = evaluate(config.lifi, name, result.parsed);
      expect(
        violations.some((v) => v.startsWith("calldata:")),
        violations.join("\n")
      ).toBe(true);
      expect(violations).toContain(`tool: ${tool} is not allowlisted`);
    }
  );
});

describe("the lifi client's tool steering under the generated allowlists ([L14])", () => {
  /** The guard's bridge facets and the tool each belongs to: the bridges the client may name in `allowBridges`. */
  const DECODED_BRIDGES = new Set(
    Object.values(ALLOWED_SELECTORS).flatMap((entry) => (entry.family === "bridge" && entry.tool ? [entry.tool] : []))
  );

  it("derives allowBridges=layerswap,gasZipBridge and allowExchanges=none", () => {
    const { lifi } = generated();
    expect([...DECODED_BRIDGES].sort()).toEqual(["gasZipBridge", "layerswap"]);
    const bridges = lifi.allowedTools.filter((tool) => DECODED_BRIDGES.has(tool));
    // Every other allowlisted tool is LI.FI's fee step: no exchange is allowlisted, so the exchange set is empty.
    expect(lifi.allowedTools.filter((tool) => !DECODED_BRIDGES.has(tool))).toEqual(["feeCollection"]);
    expect(bridges.join(",")).toBe("layerswap,gasZipBridge");
  });

  it("the client's requests for the recorded classes carry exactly that steering", async () => {
    const config = generated();
    REQUESTED.length = 0;
    for (const name of STEERED) await parse(name, config.lifi, config.topology.chains);
    expect(REQUESTED).toHaveLength(STEERED.length);
    for (const url of REQUESTED) {
      expect(url.searchParams.getAll("allowBridges")).toEqual(["layerswap,gasZipBridge"]);
      expect(url.searchParams.getAll("allowExchanges")).toEqual(["none"]);
    }
  });
});
