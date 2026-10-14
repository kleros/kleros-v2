// Parsing and safety checks for public/devnet.json, the file scripts/devnet.sh writes after deploying.
import { isAddress } from "viem";
import type { Address } from "./types";

export interface DevnetChainEnv {
  chainId: number;
  rpcUrl: string;
  name: string;
}

// Same shape as `DevnetEnv` in index.ts (re-declared here so env.ts has no import cycle).
export interface ParsedDevnetEnv {
  mode: "devnet";
  foreign: DevnetChainEnv;
  home: DevnetChainEnv;
  addresses: { foreign: Record<string, Address>; home: Record<string, Address> };
  testWallet: boolean;
}

/** Contracts the app cannot work without. */
export const REQUIRED_ADDRESSES = {
  foreign: ["ForeignGateway", "GatewayLightbulb", "USDC", "Yaho", "Yaru"],
  home: ["HomeGateway", "KlerosCoreRuler", "Yaho", "Yaru"],
} as const;

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

/** The devnet only ever runs on this machine: anything else could be a public chain ([O1]). */
export function isLocalRpcUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (parsed.protocol === "http:" || parsed.protocol === "ws:") && LOCAL_HOSTS.has(parsed.hostname);
}

function fail(reason: string): never {
  throw new Error(`devnet.json is not usable: ${reason}. Restart the devnet with \`yarn devnet\`.`);
}

function parseChain(value: unknown, key: "foreign" | "home"): DevnetChainEnv {
  if (typeof value !== "object" || value === null) fail(`"${key}" is missing`);
  const { chainId, rpcUrl, name } = value as Record<string, unknown>;
  if (typeof chainId !== "number" || !Number.isSafeInteger(chainId) || chainId <= 0)
    fail(`"${key}.chainId" is invalid`);
  if (typeof rpcUrl !== "string") fail(`"${key}.rpcUrl" is missing`);
  if (!isLocalRpcUrl(rpcUrl)) {
    fail(`"${key}.rpcUrl" (${rpcUrl}) is not a local URL; only 127.0.0.1 or localhost are allowed`);
  }
  if (typeof name !== "string" || name === "") fail(`"${key}.name" is missing`);
  return { chainId, rpcUrl, name };
}

function parseAddresses(value: unknown, key: "foreign" | "home"): Record<string, Address> {
  if (typeof value !== "object" || value === null) fail(`"addresses.${key}" is missing`);
  const out: Record<string, Address> = {};
  for (const [name, address] of Object.entries(value as Record<string, unknown>)) {
    if (typeof address !== "string" || !isAddress(address)) fail(`"addresses.${key}.${name}" is not an address`);
    out[name] = address as Address;
  }
  for (const name of REQUIRED_ADDRESSES[key]) {
    if (!out[name]) fail(`"addresses.${key}.${name}" is missing`);
  }
  return out;
}

/** Validates the JSON written by scripts/devnet.sh; throws a plain-language error otherwise. */
export function parseDevnetEnv(json: unknown): ParsedDevnetEnv {
  if (typeof json !== "object" || json === null) fail("it is not a JSON object");
  const raw = json as Record<string, unknown>;
  const foreign = parseChain(raw.foreign, "foreign");
  const home = parseChain(raw.home, "home");
  if (foreign.chainId === home.chainId) fail("both chains have the same chain id");
  const addresses = raw.addresses as Record<string, unknown> | undefined;
  if (typeof addresses !== "object" || addresses === null) fail(`"addresses" is missing`);
  return {
    mode: "devnet",
    foreign,
    home,
    addresses: { foreign: parseAddresses(addresses.foreign, "foreign"), home: parseAddresses(addresses.home, "home") },
    testWallet: raw.testWallet === true,
  };
}

// --- mainnet: public/mainnet.json, written by scripts/mainnet-config.ts from the operator's deployment ---------------

/** The mainnet app talks to these two chains over these two public RPCs and nothing else (roles tied to chains). */
export const MAINNET_CHAINS = {
  foreign: { chainId: 8453, name: "Base", rpcUrl: "https://mainnet.base.org" },
  home: { chainId: 42161, name: "Arbitrum One", rpcUrl: "https://arb1.arbitrum.io/rpc" },
} as const;

/**
 * Base's public RPC refuses `eth_getLogs` (HTTP 429 "request limit reached", since its lower limits of 2026-10-08), so
 * the Base log queries alone go to Tenderly's public gateway, which serves logs from any block in ranges of at most
 * 1,000 blocks. Every other Base read (calls, receipts, blocks, the quote) stays on `MAINNET_CHAINS.foreign.rpcUrl`.
 */
export const MAINNET_BASE_LOGS = { rpcUrl: "https://base.gateway.tenderly.co", chunk: 1_000n } as const;

/** The Base USDC the mainnet configuration must carry (circle's native USDC on Base). */
export const BASE_USDC: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** Deployment blocks each chain's log scans start from, per deployment name of deploymentNames.json. */
export const MAINNET_DEPLOY_CONTRACTS = {
  foreign: ["ForeignGateway", "GatewayLightbulb"],
  home: ["HomeGateway", "KlerosCoreRuler"],
} as const;

export interface ParsedMainnetEnv {
  mode: "mainnet";
  foreign: DevnetChainEnv;
  home: DevnetChainEnv;
  addresses: { foreign: Record<string, Address>; home: Record<string, Address> };
  /** The first block any log query of a chain starts at: the earliest of its deployments. */
  deployBlock: { foreign: bigint; home: bigint };
  testWallet: false;
}

export type ParsedEnv = ParsedDevnetEnv | ParsedMainnetEnv;

const sameUrl = (a: string, b: string) => {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
};

function mainnetFail(reason: string): never {
  throw new Error(
    `mainnet.json is not usable: ${reason}. Generate it again with the mainnet configuration script (see the README).`
  );
}

function parseMainnetChain(value: unknown, key: "foreign" | "home"): DevnetChainEnv {
  const want = MAINNET_CHAINS[key];
  if (typeof value !== "object" || value === null) mainnetFail(`"${key}" is missing`);
  const { chainId, rpcUrl } = value as Record<string, unknown>;
  if (chainId !== want.chainId) {
    mainnetFail(`"${key}.chainId" is ${String(chainId)} where ${want.chainId} (${want.name}) is required`);
  }
  if (typeof rpcUrl !== "string") mainnetFail(`"${key}.rpcUrl" is missing`);
  let parsed: URL | null = null;
  try {
    parsed = new URL(rpcUrl);
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== "https:") mainnetFail(`"${key}.rpcUrl" (${rpcUrl}) is not an HTTPS URL`);
  if (!sameUrl(rpcUrl, want.rpcUrl)) {
    const other = (Object.keys(MAINNET_CHAINS) as ("foreign" | "home")[]).find((k) =>
      sameUrl(rpcUrl, MAINNET_CHAINS[k].rpcUrl)
    );
    mainnetFail(
      other
        ? `"${key}.rpcUrl" (${rpcUrl}) belongs to ${MAINNET_CHAINS[other].name}, not to ${want.name}`
        : `"${key}.rpcUrl" (${rpcUrl}) is not on the allowlist; only ${want.rpcUrl} is allowed for ${want.name}`
    );
  }
  return { chainId: want.chainId, rpcUrl: want.rpcUrl, name: want.name };
}

function parseMainnetAddresses(value: unknown, key: "foreign" | "home"): Record<string, Address> {
  if (typeof value !== "object" || value === null) mainnetFail(`"addresses.${key}" is missing`);
  const out: Record<string, Address> = {};
  for (const [name, address] of Object.entries(value as Record<string, unknown>)) {
    if (typeof address !== "string" || !isAddress(address) || /^0x0+$/.test(address)) {
      mainnetFail(`"addresses.${key}.${name}" is not an address`);
    }
    out[name] = address as Address;
  }
  for (const name of REQUIRED_ADDRESSES[key]) {
    if (!out[name]) mainnetFail(`"addresses.${key}.${name}" is missing`);
  }
  return out;
}

function parseDeployBlock(value: unknown, key: "foreign" | "home"): bigint {
  if (typeof value !== "object" || value === null) mainnetFail(`"deployBlocks.${key}" is missing`);
  const blocks = value as Record<string, unknown>;
  let first: bigint | null = null;
  for (const name of MAINNET_DEPLOY_CONTRACTS[key]) {
    const block = blocks[name];
    if (typeof block !== "number" || !Number.isSafeInteger(block) || block <= 0) {
      mainnetFail(`"deployBlocks.${key}.${name}" is missing or not a block number`);
    }
    first = first === null || BigInt(block) < first ? BigInt(block) : first;
  }
  return first!;
}

/** Validates the JSON written by scripts/mainnet-config.ts; throws a plain-language error naming the file and field. */
export function parseMainnetEnv(json: unknown): ParsedMainnetEnv {
  if (typeof json !== "object" || json === null) mainnetFail("it is not a JSON object");
  const raw = json as Record<string, unknown>;
  if (raw.testWallet === true) mainnetFail(`"testWallet" is true: the mainnet app never offers a test wallet`);
  const foreign = parseMainnetChain(raw.foreign, "foreign");
  const home = parseMainnetChain(raw.home, "home");
  const addresses = raw.addresses as Record<string, unknown> | undefined;
  if (typeof addresses !== "object" || addresses === null) mainnetFail(`"addresses" is missing`);
  const blocks = raw.deployBlocks as Record<string, unknown> | undefined;
  if (typeof blocks !== "object" || blocks === null) mainnetFail(`"deployBlocks" is missing`);
  const parsed = {
    foreign: parseMainnetAddresses(addresses.foreign, "foreign"),
    home: parseMainnetAddresses(addresses.home, "home"),
  };
  if (parsed.foreign.USDC.toLowerCase() !== BASE_USDC.toLowerCase()) {
    mainnetFail(`"addresses.foreign.USDC" (${parsed.foreign.USDC}) is not the Base USDC ${BASE_USDC}`);
  }
  return {
    mode: "mainnet",
    foreign,
    home,
    addresses: parsed,
    deployBlock: { foreign: parseDeployBlock(blocks.foreign, "foreign"), home: parseDeployBlock(blocks.home, "home") },
    testWallet: false,
  };
}
