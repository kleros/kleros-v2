// Support for e2e/mainnet.spec.ts: the mainnet build is served from 127.0.0.1 and every other host is answered here
// (the two public RPCs with hand-built JSON-RPC responses) or aborted. Nothing is ever allowed to leave the page.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page } from "@playwright/test";
import { parseMainnetEnv, type ParsedMainnetEnv } from "../src/data/env";
import { createMainnetWorld, type MainnetWorld } from "../src/data/fakeMainnet";
import { FORBIDDEN } from "./helpers";

const here = dirname(fileURLToPath(import.meta.url));

/** The default-view patterns of the devnet specs, minus the public chain name, plus the local demo's words. */
export const LOCAL_WORDS =
  /\blocal\b|devnet|\bdemo\b|test wallet|anvil|yarn|no explorer|sent to a public network|falls back to a public network/i;
export const FORBIDDEN_MAINNET: RegExp[] = [...FORBIDDEN.filter((re) => re.source !== "Arbitrum One"), LOCAL_WORDS];

export const fixtureJson = (name: string): unknown => JSON.parse(readFileSync(join(here, "fixtures", name), "utf8"));
export const mainnetEnv = (): ParsedMainnetEnv => parseMainnetEnv(fixtureJson("mainnet.json"));

/** The visible text, with "Technical details" closed, must match none of the mainnet-forbidden patterns. */
export async function expectMainnetText(page: Page, label: string) {
  const text = await page.evaluate(() => document.body.innerText);
  for (const re of FORBIDDEN_MAINNET) expect(text, `${label} shows ${re}`).not.toMatch(re);
}

/** The operator-facing configuration error names a contract field (addresses.home.KlerosCoreRuler): only the local-demo words are barred. */
export async function expectNoLocalWords(page: Page, label: string) {
  const text = await page.evaluate(() => document.body.innerText);
  expect(text, `${label} shows ${LOCAL_WORDS}`).not.toMatch(LOCAL_WORDS);
}

// Base's log queries go to Tenderly (MAINNET_BASE_LOGS): mainnet.base.org refuses eth_getLogs with HTTP 429, as it does live.
const BASE_LOGS_HOST = "base.gateway.tenderly.co";
const BASE_LOGS_METHODS = new Set(["eth_getLogs", "eth_blockNumber", "eth_chainId"]);
const RPC_HOSTS = new Set(["mainnet.base.org", "arb1.arbitrum.io", BASE_LOGS_HOST]);

export interface Mainnet {
  world: MainnetWorld;
  /** Requests that tried to reach a host that is neither this machine nor one of the two answered RPCs. */
  escaped: string[];
  /** Every request URL the page made to a non-local host (all answered from the hand-built chains). */
  external: string[];
  /** Requests for the other build's config file. */
  devnetJson: string[];
  /** The JSON-RPC methods the page called, per chain, and on Base's log RPC. */
  rpc: { foreign: string[]; home: string[]; baseLogs: string[] };
}

/**
 * Serves `/mainnet.json` from the given fixture (or a 404 for `null`) and answers the RPC hosts from the world built
 * from the valid fixture; every other non-127.0.0.1 request is aborted and recorded.
 */
export async function serveMainnet(page: Page, config: unknown | null): Promise<Mainnet> {
  const env = mainnetEnv();
  // heads a few chunks past each chain's deployment, so a log scan from the deploy block is a handful of ranges
  const world = createMainnetWorld(env, {
    foreign: env.deployBlock.foreign + 25_000n,
    home: env.deployBlock.home + 25_000n,
  });
  const state: Mainnet = {
    world,
    escaped: [],
    external: [],
    devnetJson: [],
    rpc: { foreign: [], home: [], baseLogs: [] },
  };
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "127.0.0.1") {
      if (url.pathname === "/mainnet.json") {
        if (config === null) return route.fulfill({ status: 404, body: "not found" });
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(config) });
      }
      if (url.pathname === "/devnet.json") state.devnetJson.push(url.href);
      return route.fallback();
    }
    state.external.push(url.href);
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "POST, OPTIONS",
    };
    if (RPC_HOSTS.has(url.hostname)) {
      if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      const logs = url.hostname === BASE_LOGS_HOST;
      const chain = url.hostname === "arb1.arbitrum.io" ? "home" : "foreign";
      const body = route.request().postDataJSON();
      const calls: { method: string }[] = Array.isArray(body) ? body : [body];
      for (const call of calls) state.rpc[logs ? "baseLogs" : chain].push(call.method);
      const refused = logs
        ? calls.some((c) => !BASE_LOGS_METHODS.has(c.method))
        : chain === "foreign" && calls.some((c) => c.method === "eth_getLogs");
      if (refused) {
        return route.fulfill({
          status: 429,
          contentType: "application/json",
          headers: cors,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32011, message: "request limit reached" } }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: cors,
        body: JSON.stringify(world[chain].reply(body)),
      });
    }
    state.escaped.push(url.href);
    return route.abort();
  });
  return state;
}

/** No request left the page: nothing reached an unanswered host, the devnet's file was never read. */
export function expectNothingLeft(m: Mainnet, label: string) {
  expect(m.escaped, `${label}: requests that tried to leave the page`).toEqual([]);
  expect(m.devnetJson, `${label}: the mainnet build never reads devnet.json`).toEqual([]);
  for (const url of m.external) expect(RPC_HOSTS.has(new URL(url).hostname), `${label}: ${url}`).toBe(true);
}
