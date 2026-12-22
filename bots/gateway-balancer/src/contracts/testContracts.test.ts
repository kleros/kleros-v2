import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CONTRACT_PACKAGES,
  CONTRACT_SOURCES,
  RUNTIME_CONTRACTS,
  TEST_CONTRACTS,
  hashContractSources,
} from "../../scripts/contractSources.mjs";
import { CONTRACT_SOURCES_HASH } from "./abi";
import { TEST_CONTRACT_NAMES, readTestContractsFixture, testContract, type TestContractName } from "./testContracts";

const here = path.dirname(fileURLToPath(import.meta.url));
const contractsDir = path.resolve(here, "../../../../contracts");
const srcDir = path.resolve(here, "..");
const botDir = path.resolve(srcDir, "..");

/** `import "x";`, `import {A} from "x";` and `import * as A from "x";`, across lines. */
const SOLIDITY_IMPORT = /^\s*import\s+(?:[^"';]*?\sfrom\s+)?["']([^"']+)["']/gm;

const packageOf = (specifier: string) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");

/** Every in-repo Solidity file the given sources import, transitively, and every package they import. */
function solidityImports(sources: string[]): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const pending = [...sources];
  while (pending.length > 0) {
    const source = pending.pop()!;
    if (!source.startsWith("src/")) {
      packages.add(packageOf(source));
      continue;
    }
    if (files.has(source)) continue;
    files.add(source);
    for (const [, target] of readFileSync(path.join(contractsDir, source), "utf8").matchAll(SOLIDITY_IMPORT)) {
      pending.push(target!.startsWith(".") ? path.posix.join(path.posix.dirname(source), target!) : target!);
    }
  }
  return { files, packages };
}

/**
 * `import ... from "./x"`, `export ... from "./x"` and `import("./x")`, bare `"."` and `".."` included: relative
 * module specifiers only.
 */
const TS_IMPORT = /(?:\b(?:import|export)\s+(?:[^"';]*?\sfrom\s+)?|\bimport\(\s*)["'](\.\.?(?:\/[^"']*)?)["']/g;

/** `tsx src/<file>.ts`: how package.json's scripts and the operator docs run a module of the bot. */
const TSX_ENTRY = /\btsx\s+src\/([\w./-]+\.ts)\b/g;

/** The bot's entry points, relative to src/: every module package.json's scripts, the README or the RUNBOOK run. */
function entryPoints(): string[] {
  const texts = ["package.json", "README.md", "RUNBOOK.md"].map((file) =>
    readFileSync(path.join(botDir, file), "utf8")
  );
  return [...new Set(texts.flatMap((text) => [...text.matchAll(TSX_ENTRY)].map(([, entry]) => entry!)))].sort();
}

/** The modules runtime code loads: the bot's entry points and every module they import. */
function runtimeModules(): Set<string> {
  const modules = new Set<string>();
  const pending = entryPoints().map((entry) => path.join(srcDir, entry));
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (modules.has(file)) continue;
    modules.add(file);
    if (!file.endsWith(".ts")) continue;
    for (const [, specifier] of readFileSync(file, "utf8").matchAll(TS_IMPORT)) {
      const base = path.resolve(path.dirname(file), specifier!);
      const resolved = [base, `${base}.ts`, path.join(base, "index.ts")].find(
        (candidate) => existsSync(candidate) && statSync(candidate).isFile()
      );
      if (!resolved) throw new Error(`${path.relative(srcDir, file)} imports ${specifier}, which does not resolve`);
      pending.push(resolved);
    }
  }
  return modules;
}

describe("tests-only contract fixture (fixtures/test-contracts.json)", () => {
  it("matches the current Solidity sources", () => {
    // On failure: `yarn workspace @kleros/kleros-v2-contracts build`, then
    // `yarn workspace @kleros/gateway-balancer-bot export-contracts`, and commit src/contracts and fixtures.
    const fixture = readTestContractsFixture();
    expect(hashContractSources(contractsDir)).toBe(CONTRACT_SOURCES_HASH);
    expect(fixture.sourceHash).toBe(CONTRACT_SOURCES_HASH);
  });

  it("holds exactly the exported test contracts, each deployable as is", () => {
    const fixture = readTestContractsFixture();
    expect(Object.keys(fixture.contracts).sort()).toEqual([...TEST_CONTRACT_NAMES].sort());
    expect(TEST_CONTRACTS.map(([name]) => name).sort()).toEqual([...TEST_CONTRACT_NAMES].sort());
    for (const [name, artifactPath] of TEST_CONTRACTS) {
      const contract = testContract(name as TestContractName);
      expect(contract.source, name).toBe(path.posix.dirname(artifactPath));
      expect(contract.bytecode, name).toMatch(/^0x(?:[0-9a-f]{2})+$/); // at least one byte, nothing to link
      expect(contract.abi.length, name).toBeGreaterThan(0);
    }
    expect(testContract("KlerosCoreRuler").abi).toContainEqual(
      expect.objectContaining({ type: "function", name: "changeRulingModeToManual" })
    );
    expect(() => testContract("Missing" as TestContractName)).toThrow(/Missing is not in .*test-contracts\.json/);
  });

  it("hashes every in-repo source the exported contracts import, and their packages by version", () => {
    const exported = [...RUNTIME_CONTRACTS, ...TEST_CONTRACTS].map(([, artifactPath]) =>
      path.posix.dirname(artifactPath)
    );
    const { files, packages } = solidityImports(exported);
    const unhashed = [...files].filter(
      (file) => !CONTRACT_SOURCES.some((source) => file === source || file.startsWith(`${source}/`))
    );
    expect(unhashed).toEqual([]);
    expect([...packages].filter((name) => !CONTRACT_PACKAGES.includes(name))).toEqual([]);
    // Both import forms are followed, so an empty result is not a scan that matched nothing.
    expect(files).toContain("src/arbitration/interfaces/IArbitratorV2.sol"); // `import {A} from` in KlerosCoreRuler
    expect(files).toContain("src/gateway/interfaces/IForeignGateway.sol"); // `import "x";` in ForeignGateway
    expect([...packages].sort()).toEqual([...CONTRACT_PACKAGES].sort());
  });

  it("is never loaded by runtime code", () => {
    // The operator runs the bot, the LI.FI probe and the mainnet config generator; a missed one would go unwalked.
    expect(entryPoints()).toEqual(expect.arrayContaining(["main.ts", "lifi/probe.ts", "mainnet/cli.ts"]));
    const modules = runtimeModules();
    const rel = (file: string) => path.relative(srcDir, file).split(path.sep).join("/");
    // The walk reaches the runtime ABIs through the gateway adapter, so an empty result is not a walk that stopped.
    expect([...modules].map(rel)).toEqual(
      expect.arrayContaining([
        "main.ts",
        "lifi/probe.ts",
        "mainnet/cli.ts",
        "mainnet/generate.ts",
        "gateway/foreignGateway.ts",
        "contracts/abi.ts",
      ])
    );
    expect([...modules].map(rel)).not.toContain("contracts/testContracts.ts");
    const naming = [...modules].filter(
      (file) => file.endsWith(".ts") && readFileSync(file, "utf8").includes("test-contracts.json")
    );
    expect(naming.map(rel)).toEqual([]);
    // The runtime barrel does not re-export the loader, so a later `from "../contracts"` cannot pull it in.
    expect(readFileSync(path.join(here, "index.ts"), "utf8")).not.toMatch(/testContracts/);
  });
});
