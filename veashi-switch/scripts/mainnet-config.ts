// Writes public/mainnet.json from the operator's deployment (Node only; reads files, never a network, never a key).
//   yarn workspace @kleros/veashi-switch mainnet:config [--deployments <dir>] [--out <file>]
// Defaults: ../contracts/deployments (VEASHI_DEPLOYMENTS_DIR) and public/mainnet.json (VEASHI_MAINNET_OUT).
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeMainnetConfig } from "./lib/mainnetConfig";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const deployments = resolve(
  arg("deployments") ?? process.env.VEASHI_DEPLOYMENTS_DIR ?? join(root, "..", "contracts", "deployments")
);
const out = resolve(arg("out") ?? process.env.VEASHI_MAINNET_OUT ?? join(root, "public", "mainnet.json"));

try {
  const config = writeMainnetConfig(deployments, out);
  console.log(
    `wrote ${out}: ForeignGateway ${config.addresses.foreign.ForeignGateway} (Base), HomeGateway ${config.addresses.home.HomeGateway} (Arbitrum One)`
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
