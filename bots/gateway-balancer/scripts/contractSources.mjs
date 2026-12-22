// The Solidity sources the exported ABIs and bytecode depend on, hashed so a test can tell when they changed.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Directories and files under contracts/ whose changes require a new export: every in-repo file the exported
 * contracts import (testContracts.test.ts follows the imports and checks it). KlerosCoreRuler is exported for tests.
 */
export const CONTRACT_SOURCES = [
  "src/gateway",
  "src/proxy",
  "src/libraries",
  "src/token/TestERC20.sol",
  "src/arbitration/interfaces",
  "src/arbitration/devtools/KlerosCoreRuler.sol",
];

/**
 * Every npm package the exported contracts import, hashed by its installed version (testContracts.test.ts follows
 * the imports and checks it): the SDK for Hashi, the gateways and the mocks; OpenZeppelin for IERC20 and for the
 * ERC20 compiled into TestERC20. export-contracts.mjs also compares the files themselves with the build.
 */
export const CONTRACT_PACKAGES = ["@kleros/veashi-sdk", "@openzeppelin/contracts"];

/** [export name, artifact path under contracts/artifacts]: the runtime exports, in abi.ts and bytecode.json. */
export const RUNTIME_CONTRACTS = [
  ["foreignGateway", "src/gateway/ForeignGateway.sol/ForeignGateway.json"],
  ["homeGateway", "src/gateway/HomeGateway.sol/HomeGateway.json"],
  ["uupsProxy", "src/proxy/UUPSProxy.sol/UUPSProxy.json"],
  ["testErc20", "src/token/TestERC20.sol/TestERC20.json"],
];

/**
 * [contract name, artifact path under contracts/artifacts]: the contracts only the Anvil tests deploy, in
 * fixtures/test-contracts.json (never in src/contracts, which ships). Their proxy is the runtime uupsProxy.
 */
export const TEST_CONTRACTS = [
  ["GatewayLightbulb", "src/gateway/mock/GatewayLightbulb.sol/GatewayLightbulb.json"],
  ["KlerosCoreRuler", "src/arbitration/devtools/KlerosCoreRuler.sol/KlerosCoreRuler.json"],
  ["YahoMock", "src/gateway/mock/VeashiMocks.sol/YahoMock.json"],
  ["YaruMock", "src/gateway/mock/VeashiMocks.sol/YaruMock.json"],
  ["ReporterMock", "src/gateway/mock/VeashiMocks.sol/ReporterMock.json"],
  ["AdapterMock", "src/gateway/mock/VeashiMocks.sol/AdapterMock.json"],
  ["Hashi", "@kleros/veashi-sdk/contracts/Hashi.sol/Hashi.json"],
];

function listFiles(target) {
  if (!statSync(target).isDirectory()) return [target];
  return readdirSync(target)
    .sort()
    .flatMap((entry) => listFiles(path.join(target, entry)));
}

/**
 * The copy of package `name` the contracts build resolves: the first node_modules copy at or above contractsDir.
 * The SDK's exports map blocks require.resolve of its package.json, hence the walk.
 */
export function installedPackageDir(contractsDir, name) {
  for (let dir = path.resolve(contractsDir); ; dir = path.dirname(dir)) {
    const packageDir = path.join(dir, "node_modules", name);
    if (existsSync(path.join(packageDir, "package.json"))) return packageDir;
    if (path.dirname(dir) === dir) throw new Error(`${name} is not installed at or above ${contractsDir}`);
  }
}

/** The version of `name` the contracts build resolves. */
export function installedPackageVersion(contractsDir, name) {
  return JSON.parse(readFileSync(path.join(installedPackageDir(contractsDir, name), "package.json"), "utf8")).version;
}

export function hashContractSources(contractsDir) {
  const hash = createHash("sha256");
  for (const source of CONTRACT_SOURCES) {
    for (const file of listFiles(path.join(contractsDir, source)).filter((f) => f.endsWith(".sol"))) {
      hash.update(path.relative(contractsDir, file));
      hash.update("\0");
      hash.update(readFileSync(file));
      hash.update("\0");
    }
  }
  for (const name of CONTRACT_PACKAGES) {
    hash.update(`${name}@${installedPackageVersion(contractsDir, name)}`);
    hash.update("\0");
  }
  return hash.digest("hex");
}
