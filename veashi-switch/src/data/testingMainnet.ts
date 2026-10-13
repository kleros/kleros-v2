// Fixtures for the mainnet unit tests (Node only: the configuration script loads the Veashi SDK, which pulls ethers).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMainnetConfig, type MainnetConfigFile } from "../../scripts/lib/mainnetConfig";
import { parseMainnetEnv, type ParsedMainnetEnv } from "./env";

export const FIXTURE_DEPLOYMENTS = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "scripts",
  "fixtures",
  "deployments"
);

/** The mainnet.json the script writes for the recorded deploy fixture (a fresh deep copy each call). */
export const mainnetJson = (): MainnetConfigFile => JSON.parse(JSON.stringify(buildMainnetConfig(FIXTURE_DEPLOYMENTS)));
export const mainnetEnv = (): ParsedMainnetEnv => parseMainnetEnv(mainnetJson());
