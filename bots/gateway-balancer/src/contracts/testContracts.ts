/**
 * Tests only: ABI and creation bytecode of the contracts only the Anvil tests deploy (the Veashi mocks, the SDK's
 * Hashi, KlerosCoreRuler and GatewayLightbulb), read from `fixtures/test-contracts.json`, which
 * `scripts/export-contracts.mjs` writes from the Hardhat artifacts of contracts/. Never imported by runtime code and
 * not exported from `./index`: the Docker image carries no `fixtures` directory (testContracts.test.ts checks both).
 * The gateways, UUPSProxy and TestERC20 are in `./bytecode.json`.
 */
import { readFileSync } from "node:fs";
import type { Abi } from "viem";
import type { Hex } from "../domain";

/** The contracts in the fixture; keep in step with TEST_CONTRACTS in scripts/contractSources.mjs. */
export const TEST_CONTRACT_NAMES = [
  "GatewayLightbulb",
  "KlerosCoreRuler",
  "YahoMock",
  "YaruMock",
  "ReporterMock",
  "AdapterMock",
  "Hashi",
] as const;

export type TestContractName = (typeof TEST_CONTRACT_NAMES)[number];

export interface TestContract {
  /** The Solidity source, as Hardhat names it (`src/...` or `@kleros/veashi-sdk/...`). */
  source: string;
  abi: Abi;
  /** Creation bytecode; no library to link. */
  bytecode: Hex;
}

export interface TestContractsFixture {
  /** CONTRACT_SOURCES_HASH of the sources the artifacts were compiled from. */
  sourceHash: string;
  contracts: Record<string, TestContract>;
}

export const TEST_CONTRACTS_PATH = new URL("../../fixtures/test-contracts.json", import.meta.url);

export function readTestContractsFixture(): TestContractsFixture {
  return JSON.parse(readFileSync(TEST_CONTRACTS_PATH, "utf8")) as TestContractsFixture;
}

export function testContract(name: TestContractName): TestContract {
  const contract = readTestContractsFixture().contracts[name];
  if (!contract) throw new Error(`${name} is not in ${TEST_CONTRACTS_PATH.pathname}`);
  return contract;
}
