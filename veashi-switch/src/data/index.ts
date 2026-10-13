// The data module the pages read and write through. Exported names and signatures are frozen for the run
// (see features/veashi-switch-ui/prd.md, "The seam"); the implementation lives in the sibling files.
import { arbitrum, base } from "viem/chains";
import { createConfig, http, injected, mock, type Config, type CreateConnectorFn } from "wagmi";
import { BUILD_MODE, CONFIG_FILE, type AppMode } from "../mode";
import { createChainSwitchData, DEV_ACCOUNT, devnetChains } from "./chain";
import { parseDevnetEnv, parseMainnetEnv, type ParsedMainnetEnv } from "./env";
import type { Address, SwitchData } from "./types";

export * from "./types";

/** What scripts/devnet.sh writes to public/devnet.json after deploying, and the app fetches at startup. */
export interface DevnetEnv {
  foreign: { chainId: number; rpcUrl: string; name: string };
  home: { chainId: number; rpcUrl: string; name: string };
  addresses: {
    foreign: Record<string, Address>; // ForeignGateway, GatewayLightbulb, USDC, Yaho, Yaru, adapters...
    home: Record<string, Address>; // HomeGateway, KlerosCoreRuler, Yaho, Yaru, adapters...
  };
  testWallet: boolean; // true when the app may offer the dev-account test connector (devnet only)
}

/** What `loadEnv` returns: the raw devnet file, or the parsed mainnet one (parsed where it is loaded). */
export type AppEnv = DevnetEnv | ParsedMainnetEnv;
export type { ParsedMainnetEnv };

const isMainnet = (env: AppEnv): env is ParsedMainnetEnv => "mode" in env && env.mode === "mainnet";

/** Fetches the build's own config file (`/devnet.json` or `/mainnet.json`, never the other); rejects in plain language. */
export async function loadEnv(mode: AppMode = BUILD_MODE): Promise<AppEnv> {
  const file = CONFIG_FILE[mode];
  const missing =
    mode === "mainnet"
      ? `mainnet.json is missing: generate it from the deployment with the mainnet configuration script (see the README), then reload.`
      : "The local devnet is not running: start it with `yarn devnet`, then reload.";
  let response: Response;
  try {
    response = await fetch(`/${file}`, { cache: "no-store" });
  } catch {
    throw new Error(missing);
  }
  if (!response.ok) {
    throw new Error(
      mode === "mainnet"
        ? missing
        : "The local devnet is not running (no devnet.json): start it with `yarn devnet`, then reload."
    );
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch {
    throw new Error(
      mode === "mainnet"
        ? "mainnet.json is not valid JSON: generate it again with the mainnet configuration script."
        : "devnet.json is not valid JSON: restart the devnet with `yarn devnet`."
    );
  }
  return mode === "mainnet" ? parseMainnetEnv(json) : parseDevnetEnv(json);
}

/** Fetches /devnet.json; rejects with a plain-language error when the devnet is not running. */
export const loadDevnetEnv = async (): Promise<DevnetEnv> => (await loadEnv("devnet")) as DevnetEnv;

/** wagmi config. Devnet: the two devnet chains, the injected connector, plus the test connector when env.testWallet.
 * Mainnet: viem's `base` and `arbitrum` and the injected connector only, never a test wallet or a mock connector. */
export function createWagmiConfig(env: AppEnv): Config {
  if (isMainnet(env)) {
    return createConfig({
      chains: [base, arbitrum],
      connectors: [injected({ shimDisconnect: true })],
      transports: { [base.id]: http(env.foreign.rpcUrl), [arbitrum.id]: http(env.home.rpcUrl) },
    });
  }
  const chains = devnetChains(parseDevnetEnv(env));
  const connectors: CreateConnectorFn[] = [injected({ shimDisconnect: true })];
  // The anvil dev account, unlocked on the devnet: the mock connector forwards eth_sendTransaction to anvil.
  if (BUILD_MODE === "devnet" && env.testWallet) connectors.push(mock({ accounts: [DEV_ACCOUNT] }));
  return createConfig({
    chains: [chains.foreign, chains.home],
    connectors,
    transports: {
      [chains.foreign.id]: http(env.foreign.rpcUrl),
      [chains.home.id]: http(env.home.rpcUrl),
    },
  });
}

/** The chain-backed SwitchData over viem clients for both chains and the connected wallet. */
export function createSwitchData(env: AppEnv, config: Config): SwitchData {
  return createChainSwitchData(isMainnet(env) ? env : parseDevnetEnv(env), config);
}
