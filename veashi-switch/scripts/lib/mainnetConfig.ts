// Builds public/mainnet.json from the operator's deployment of the Veashi gateways: the addresses and the deployment
// blocks of contracts/deployments/{base,arbitrum}/Veashi*.json, the SDK's Yaho and Yaru for Base <-> Arbitrum One, and
// the fixed chains, public RPCs and Base USDC the mainnet app is allowed to use. Node only: the SDK loads TypeChain and
// ethers, so it never enters the browser bundle. Nothing here touches a network.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getYaho, getYaru } from "@kleros/veashi-sdk";
import { BASE_USDC, MAINNET_CHAINS, parseMainnetEnv } from "../../src/data/env";

/** The deployment names of contracts/deploy/utils/veashi/deploymentNames.json (frozen): the ones the app needs. */
export const DEPLOYMENT_NAMES = {
  foreignGateway: "VeashiForeignGateway",
  lightbulb: "VeashiGatewayLightbulb",
  homeGateway: "VeashiHomeGateway",
  ruler: "VeashiKlerosCoreRuler",
} as const;

export interface MainnetConfigFile {
  foreign: { chainId: number; rpcUrl: string };
  home: { chainId: number; rpcUrl: string };
  addresses: { foreign: Record<string, string>; home: Record<string, string> };
  deployBlocks: { foreign: Record<string, number>; home: Record<string, number> };
  testWallet: false;
}

/** One hardhat-deploy deployment JSON; refuses a missing file, naming it, and a missing address or block. */
function readDeployment(
  dir: string,
  chain: "base" | "arbitrum",
  name: string
): { address: string; blockNumber: number } {
  const file = join(dir, chain, `${name}.json`);
  if (!existsSync(file)) {
    throw new Error(
      `The deployment ${name} is missing: ${file} does not exist. Deploy it first (or point --deployments at the right directory).`
    );
  }
  let json: { address?: unknown; receipt?: { blockNumber?: unknown } };
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`The deployment ${name} is not valid JSON: ${file}.`);
  }
  if (typeof json.address !== "string") throw new Error(`The deployment ${name} has no "address": ${file}.`);
  const block = json.receipt?.blockNumber;
  if (typeof block !== "number" || !Number.isSafeInteger(block) || block <= 0) {
    throw new Error(`The deployment ${name} has no "receipt.blockNumber": ${file}.`);
  }
  return { address: json.address, blockNumber: block };
}

function chainIdOf(dir: string, chain: "base" | "arbitrum", expected: number) {
  const file = join(dir, chain, ".chainId");
  if (!existsSync(file)) return;
  const actual = readFileSync(file, "utf8").trim();
  if (actual !== String(expected)) throw new Error(`${file} says chain ${actual}, but ${chain} is chain ${expected}.`);
}

function sdkAddress(label: string, address: string | undefined): string {
  if (!address) throw new Error(`The Veashi SDK has no ${label}.`);
  return address;
}

/** The mainnet.json for a deployments directory (contracts/deployments); throws on anything the app would refuse. */
export function buildMainnetConfig(deploymentsDir: string): MainnetConfigFile {
  chainIdOf(deploymentsDir, "base", MAINNET_CHAINS.foreign.chainId);
  chainIdOf(deploymentsDir, "arbitrum", MAINNET_CHAINS.home.chainId);
  const foreignGateway = readDeployment(deploymentsDir, "base", DEPLOYMENT_NAMES.foreignGateway);
  const lightbulb = readDeployment(deploymentsDir, "base", DEPLOYMENT_NAMES.lightbulb);
  const homeGateway = readDeployment(deploymentsDir, "arbitrum", DEPLOYMENT_NAMES.homeGateway);
  const ruler = readDeployment(deploymentsDir, "arbitrum", DEPLOYMENT_NAMES.ruler);
  const base = MAINNET_CHAINS.foreign.chainId;
  const arbitrum = MAINNET_CHAINS.home.chainId;
  const config: MainnetConfigFile = {
    foreign: { chainId: base, rpcUrl: MAINNET_CHAINS.foreign.rpcUrl },
    home: { chainId: arbitrum, rpcUrl: MAINNET_CHAINS.home.rpcUrl },
    addresses: {
      foreign: {
        ForeignGateway: foreignGateway.address,
        GatewayLightbulb: lightbulb.address,
        USDC: BASE_USDC,
        Yaho: sdkAddress("Yaho for Base to Arbitrum One", getYaho(base, arbitrum)),
        Yaru: sdkAddress("Yaru for Arbitrum One to Base", getYaru(arbitrum, base)),
      },
      home: {
        HomeGateway: homeGateway.address,
        KlerosCoreRuler: ruler.address,
        Yaho: sdkAddress("Yaho for Arbitrum One to Base", getYaho(arbitrum, base)),
        Yaru: sdkAddress("Yaru for Base to Arbitrum One", getYaru(base, arbitrum)),
      },
    },
    deployBlocks: {
      foreign: { ForeignGateway: foreignGateway.blockNumber, GatewayLightbulb: lightbulb.blockNumber },
      home: { HomeGateway: homeGateway.blockNumber, KlerosCoreRuler: ruler.blockNumber },
    },
    testWallet: false,
  };
  parseMainnetEnv(config); // what the app will accept, checked before anything is written
  return config;
}

/** Writes the file atomically (a temporary file next to it, then a rename). */
export function writeMainnetConfig(deploymentsDir: string, out: string): MainnetConfigFile {
  const config = buildMainnetConfig(deploymentsDir);
  mkdirSync(dirname(out), { recursive: true });
  const tmp = `${out}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`);
  renameSync(tmp, out);
  return config;
}
