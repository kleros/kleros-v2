// The mainnet configuration script: reads the recorded deploy fixture and the SDK, writes under os.tmpdir() only.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getYaho, getYaru } from "@kleros/veashi-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { parseMainnetEnv } from "../src/data/env";
import { buildMainnetConfig, DEPLOYMENT_NAMES, writeMainnetConfig } from "./lib/mainnetConfig";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, "fixtures", "deployments");
const root = join(here, "..");
const temps: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "veashi-mainnet-config-"));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

// Addresses of the recorded fixture: the two gateways are the bot fixture's (bots/gateway-balancer/src/mainnet/fixtures).
const EXPECTED = {
  foreign: { chainId: 8453, rpcUrl: "https://mainnet.base.org" },
  home: { chainId: 42161, rpcUrl: "https://arb1.arbitrum.io/rpc" },
  addresses: {
    foreign: {
      ForeignGateway: "0x237FeF06261e45F39192f81B84F86e7Fb9d7Fedd",
      GatewayLightbulb: "0x4c1B7E8A09d2f35E6b8A1c7D93E0F4a25B6C8D1e",
      USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      Yaho: "0x88fAa01842E32beA05b167C679443009c3891183",
      Yaru: "0x8eF6a2C992fCAA06C9E4e08399fad407CAB2eDBF",
    },
    home: {
      HomeGateway: "0x6bb14492fABDfEF7ccD5B11CaEB0222b33a5f66b",
      KlerosCoreRuler: "0x9d3f6a1e2B7c4850D1e6F93A7B2c04E58f1a6d3B",
      Yaho: "0xD0375320591ff87797CEb03CBeE80C82fD61BC77",
      Yaru: "0x7Be1C881942D196D5A5Fd258F6957E1E138aaF46",
    },
  },
  deployBlocks: {
    foreign: { ForeignGateway: 40123456, GatewayLightbulb: 40123470 },
    home: { HomeGateway: 400555100, KlerosCoreRuler: 400555090 },
  },
  testWallet: false,
};

describe("mainnet configuration script", () => {
  it("writes exactly the expected mainnet.json to a temporary path", () => {
    const out = join(temp(), "nested", "mainnet.json");
    writeMainnetConfig(fixture, out);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(EXPECTED);
    expect(readFileSync(out, "utf8").endsWith("\n")).toBe(true);
  });

  it("runs as the workspace's mainnet:config script (vite-node is vitest's, not a direct dependency)", () => {
    const out = join(temp(), "mainnet.json");
    execFileSync("yarn", ["mainnet:config", "--deployments", fixture, "--out", out], { cwd: root, stdio: "pipe" });
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual(EXPECTED);
  }, 60_000);

  it("takes Yaho and Yaru per chain from the SDK: Base 8453 <-> Arbitrum One 42161", () => {
    const config = buildMainnetConfig(fixture);
    expect(config.addresses.foreign.Yaho).toBe(getYaho(8453, 42161));
    expect(config.addresses.foreign.Yaru).toBe(getYaru(42161, 8453));
    expect(config.addresses.home.Yaho).toBe(getYaho(42161, 8453));
    expect(config.addresses.home.Yaru).toBe(getYaru(8453, 42161));
    // the two directions are different contracts
    expect(config.addresses.foreign.Yaho).not.toBe(config.addresses.home.Yaho);
  });

  it("writes a file the app's mainnet parser accepts, starting log scans at the earliest deployment of each chain", () => {
    const out = join(temp(), "mainnet.json");
    writeMainnetConfig(fixture, out);
    const env = parseMainnetEnv(JSON.parse(readFileSync(out, "utf8")));
    expect(env.deployBlock).toEqual({ foreign: 40123456n, home: 400555090n });
    expect(env.testWallet).toBe(false);
  });

  it("reads the deployment names the frozen deploymentNames.json lists", () => {
    const names = JSON.parse(
      readFileSync(join(root, "..", "contracts", "deploy", "utils", "veashi", "deploymentNames.json"), "utf8")
    );
    expect(DEPLOYMENT_NAMES).toEqual({
      foreignGateway: names.foreignGateway,
      lightbulb: names.lightbulb,
      homeGateway: names.homeGateway,
      ruler: names.ruler,
    });
  });

  it.each([
    ["base", "VeashiForeignGateway"],
    ["base", "VeashiGatewayLightbulb"],
    ["arbitrum", "VeashiHomeGateway"],
    ["arbitrum", "VeashiKlerosCoreRuler"],
  ])("refuses a missing %s/%s.json, naming it, and writes nothing", (chain, name) => {
    const dir = temp();
    cpSync(fixture, dir, { recursive: true });
    rmSync(join(dir, chain, `${name}.json`));
    const out = join(temp(), "mainnet.json");
    expect(() => writeMainnetConfig(dir, out)).toThrow(new RegExp(`${name}.*${chain}/${name}\\.json`));
    expect(existsSync(out)).toBe(false);
  });

  it("refuses a deployment without a receipt block", () => {
    const dir = temp();
    cpSync(fixture, dir, { recursive: true });
    const file = join(dir, "base", "VeashiGatewayLightbulb.json");
    const json = JSON.parse(readFileSync(file, "utf8"));
    delete json.receipt;
    writeFileSync(file, JSON.stringify(json));
    expect(() => buildMainnetConfig(dir)).toThrow(/VeashiGatewayLightbulb.*receipt\.blockNumber/);
  });

  it("refuses a deployments directory of the wrong chain", () => {
    const dir = temp();
    cpSync(fixture, dir, { recursive: true });
    writeFileSync(join(dir, "base", ".chainId"), "84532");
    expect(() => buildMainnetConfig(dir)).toThrow(/\.chainId says chain 84532/);
  });

  it("the e2e fixture e2e/fixtures/mainnet.json is exactly what the script writes for the recorded deploy fixture", () => {
    expect(JSON.parse(readFileSync(join(root, "e2e", "fixtures", "mainnet.json"), "utf8"))).toEqual(
      buildMainnetConfig(fixture)
    );
  });

  it("the invalid e2e fixtures are refused by the parser, naming the field", () => {
    const parse = (name: string) =>
      parseMainnetEnv(JSON.parse(readFileSync(join(root, "e2e", "fixtures", name), "utf8")));
    expect(() => parse("mainnet.invalid-rpc.json")).toThrow(/mainnet\.json.*"foreign\.rpcUrl"/);
    expect(() => parse("mainnet.missing-address.json")).toThrow(
      /mainnet\.json.*"addresses\.home\.KlerosCoreRuler" is missing/
    );
  });
});
