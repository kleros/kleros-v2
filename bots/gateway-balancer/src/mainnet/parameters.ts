/**
 * Operator-reviewable values of the generated mainnet configuration (decisions [G6], [L3], [L9]). Review every value
 * here before generating `config/mainnet.json` (RUNBOOK, "Mainnet launch"). Addresses of Yaho, Yaru, reporters and
 * adapters are NOT here: they come from the `@kleros/veashi-sdk` getters ([G3]); the gateway addresses come from the
 * operator's deploy output.
 */

/** Base, the foreign chain: the ForeignGateway collects the fees there. */
export const FOREIGN_CHAIN_ID = 8453;
/** Arbitrum One, the home chain: the HomeGateway pays the arbitrator there. */
export const HOME_CHAIN_ID = 42161;

export const PAIR_ID = "base-arbitrum";

/**
 * hardhat-deploy names of the Veashi deployments, written by `contracts/deploy/1x-veashi-*.ts` under
 * `contracts/deployments/<network>/<name>.json`. Must equal `contracts/deploy/utils/veashi/deploymentNames.json`
 * (checked by a test).
 */
export const DEPLOYMENT_NAMES = {
  foreignGateway: "VeashiForeignGateway",
  homeGateway: "VeashiHomeGateway",
  ruler: "VeashiKlerosCoreRuler",
  lightbulb: "VeashiGatewayLightbulb",
} as const;

/** hardhat-deploy network names (`contracts/hardhat.config.ts`), i.e. the folders under `contracts/deployments`. */
export const DEPLOYMENT_NETWORKS = { foreign: "base", home: "arbitrum" } as const;

export const CHAINS = {
  home: {
    id: HOME_CHAIN_ID,
    name: "arbitrum",
    rpcUrlEnv: "ARBITRUM_RPC_URL",
    nativeSymbol: "ETH",
    wrappedNative: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    confirmations: 3,
    explorerTxUrl: "https://arbiscan.io/tx/{hash}",
  },
  foreign: {
    id: FOREIGN_CHAIN_ID,
    name: "base",
    rpcUrlEnv: "BASE_RPC_URL",
    nativeSymbol: "ETH",
    wrappedNative: "0x4200000000000000000000000000000000000006",
    confirmations: 3,
    explorerTxUrl: "https://basescan.org/tx/{hash}",
  },
} as const;

/** Native USDC on Base (Circle), the one ERC20 the ForeignGateway accepts. */
export const USDC_BASE = {
  address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  symbol: "USDC",
  decimals: 6,
} as const;

/**
 * The three Veashi bridges, in the order of the gateways' oracle IDs (CCIP 0, LayerZero 1, Axelar 2, decisions [O11]).
 * `key` is the SDK's `Bridges` value; `label` names the route.
 */
export const ORACLE_BRIDGES = [
  { oracleId: 0, key: "ccip", label: "ccip" },
  { oracleId: 1, key: "lz", label: "lz" },
  { oracleId: 2, key: "axelar", label: "axelar" },
] as const;

export type BridgeKey = (typeof ORACLE_BRIDGES)[number]["key"];

/**
 * The safety margin over the recorded live quotes (decisions [G3]): ×3/2, then rounded up to a multiple of
 * `COST_ROUNDING_WEI` (0.00001 ETH). Defined once in this workspace (and once in `contracts/deploy/utils/veashi/
 * parameters.ts`); the literals below were derived with it from `fixtures/live-quotes-2026-10-13.json`, and the tests
 * recompute them from that fixture with their own arithmetic ([L10]): a changed margin, rounding or literal fails.
 */
export const COST_MARGIN = { numerator: 3n, denominator: 2n } as const;
export const COST_ROUNDING_WEI = 10_000_000_000_000n;

/**
 * Wei per message of each reporter route: the route's recorded quote (CCIP `getFee`, LayerZero `quote` with the
 * reporter's `gasLimit()`, Axelar the reporter's fixed `fee()` of 2e13 wei) × `COST_MARGIN`, rounded up. The Axelar
 * margin is the bot's estimate only: the reporter keeps paying its fixed 0.00002 ETH (RUNBOOK 10.3).
 */
export const COST_PER_MESSAGE_WEI: Record<"foreignToHome" | "homeToForeign", Record<BridgeKey, bigint>> = {
  // Base -> Arbitrum (dispute leg): quotes 63883476538787, 116029841355179, 20000000000000 wei.
  foreignToHome: { ccip: 100_000_000_000_000n, lz: 180_000_000_000_000n, axelar: 30_000_000_000_000n },
  // Arbitrum -> Base (ruling leg): quotes 43693467393620, 103376019220557, 20000000000000 wei.
  homeToForeign: { ccip: 70_000_000_000_000n, lz: 160_000_000_000_000n, axelar: 30_000_000_000_000n },
};

/**
 * `ForeignGateway.oracleBridgingCost` per bridge, in Base wei: the round trip charged per dispute, the sum of both
 * routes' `COST_PER_MESSAGE_WEI` (RUNBOOK 10.4). Equal to `MAINNET_DEFAULTS.oracles[].bridgingCost` of the contracts
 * (both recomputed from the same fixture by the tests). A dispute with the default oracles credits their sum,
 * 0.00057 ETH, to the native bridging pool the reporter routes are funded from.
 */
export const ORACLE_BRIDGING_COST_WEI: Record<BridgeKey, bigint> = {
  ccip: 170_000_000_000_000n,
  lz: 340_000_000_000_000n,
  axelar: 60_000_000_000_000n,
};

/**
 * Reporter thresholds (decisions [L3], [O12]), in messages. The section defaults are never the reporter defaults
 * (20/100): every route gets explicit values.
 *
 * - Base routes (dispute leg) are funded on Base from Base ETH bridging fees, no LI.FI transfer: they keep the small
 *   [L3] values, `targetMessages` at most 10.
 * - Arbitrum routes (ruling leg) are funded through LI.FI from Base, so a top-up must be a transfer LI.FI routes:
 *   `minTopUpMessages = ceil(0.0012 ETH / costPerMessage)`, `lowWaterMessages = ceil(minTopUpMessages / 3)`,
 *   `targetMessages = lowWaterMessages + minTopUpMessages` (decisions [O12]). Each route then exposes 0.002-0.003 ETH
 *   to anyone dispatching through it (pre-audit reporters, RUNBOOK 10.9).
 *
 * A refill near low water costs about `(targetMessages - lowWaterMessages) x costPerMessage`; a drained reporter
 * `targetMessages x costPerMessage`.
 */
export const REPORTER_DEFAULTS = { lowWaterMessages: 3, targetMessages: 10, minTopUpMessages: 2 } as const;

export interface RouteMessageThresholds {
  lowWaterMessages: number;
  targetMessages: number;
  minTopUpMessages: number;
}

export const REPORTER_THRESHOLDS: Record<
  "foreignToHome" | "homeToForeign",
  Record<BridgeKey, RouteMessageThresholds>
> = {
  foreignToHome: { ccip: REPORTER_DEFAULTS, lz: REPORTER_DEFAULTS, axelar: REPORTER_DEFAULTS },
  homeToForeign: {
    // 0.0012 / 0.00007 -> 18; ceil(18 / 3) = 6; 6 + 18 = 24.
    ccip: { lowWaterMessages: 6, targetMessages: 24, minTopUpMessages: 18 },
    // 0.0012 / 0.00016 -> 8; ceil(8 / 3) = 3; 3 + 8 = 11.
    lz: { lowWaterMessages: 3, targetMessages: 11, minTopUpMessages: 8 },
    // 0.0012 / 0.00003 -> 40; ceil(40 / 3) = 14; 14 + 40 = 54.
    axelar: { lowWaterMessages: 14, targetMessages: 54, minTopUpMessages: 40 },
  },
};

/**
 * ETH paid by the HomeGateway to the arbitrator for one Lightbulb case: the KlerosCoreRuler's
 * `arbitrationCost(extraData)` = `feeForJuror x minJurors` of the contracts' mainnet parameters
 * (`contracts/deploy/utils/veashi/parameters.ts`: 1.3e11 wei x 3 jurors = 3.9e11 wei, about $0.001 at 2500 USD/ETH).
 * A contracts test compares the two ([L7], [O6]).
 */
export const REFERENCE_CASE_COST_ETH = "0.00000039";

/**
 * HomeGateway float in cases (decisions [O6]), lowered for the cheap mainnet test (operator, 2026-10-14): the bot
 * refills when the HomeGateway's native balance is strictly below low water (300 cases, 0.000117 ETH) and aims at the
 * target (600 cases, 0.000234 ETH); the 300-case gap (0.000117 ETH) stays above the 0.0001 ETH economic minimum, the
 * smallest Base ETH -> Arbitrum ETH transfer live LI.FI quoted (GasZip) and the bot's policy approved on 2026-10-14. These decide when and how high, not the transfer size: a refill
 * sweeps each collected asset's whole claimable juror-fee balance at or above its economic minimum, and defers a
 * smaller one (`src/refill/planner.ts`).
 */
export const REFILL = {
  lowWaterCases: 300,
  targetCases: 600,
  economicMinimums: { ETH: "0.0001", USDC: "5" },
} as const;

/** Operator gas floor per chain, in wei: a `gas-low` warning below it (RUNBOOK section 5). */
export const MINIMUM_GAS_RESERVE_WEI = { [HOME_CHAIN_ID]: "200000000000000", [FOREIGN_CHAIN_ID]: "200000000000000" };

/** LI.FI: chains and assets in scope and a small test budget per transfer and per day. */
export const LIFI_LIMITS = [
  { chainId: FOREIGN_CHAIN_ID, asset: "native", decimals: 18, perTransfer: "0.05", daily: "0.1" },
  {
    chainId: FOREIGN_CHAIN_ID,
    asset: USDC_BASE.address,
    decimals: USDC_BASE.decimals,
    perTransfer: "100",
    daily: "200",
  },
] as const;

/**
 * LI.FI allowlists (decisions [O7], [O13], [L1], [L14]): exactly what the bot's own policy needs for the steered
 * quotes recorded in `fixtures/lifi-quotes-2026-10-13.json` (`steered-*`), every entry on Base (the only source chain)
 * and justified by one of them (`allowlists.test.ts`: a tool name, `transactionRequest.to`, an approval address or an
 * address decoded from the calldata). Nothing is widened automatically: a new tool is decoded in the guard
 * (`src/lifi/calldata.ts`) first, then added here after review (RUNBOOK 10.12, `lifi-probe`).
 *
 * With these tools the lifi client requests `allowBridges=layerswap,gasZipBridge&allowExchanges=okx` ([L14]: the
 * allowlisted tools the guard decodes). `okx` stays allowlisted per [O13]/[L1] but nothing depends on it: its steered
 * Base USDC 25 -> Base ETH quote is a permanent rejection (the guard's 1-wei minReturn check), so same-chain
 * USDC -> ETH on Base stays deferred.
 *
 * - Tools: `feeCollection` (LI.FI's fee step in every quote), `layerswap` (Base ETH 0.002 and Base USDC 5 to Arbitrum
 *   ETH), `gasZipBridge` (Base ETH 0.001 to Arbitrum ETH), `okx` (Base USDC 25 to Base ETH, the [L1] pin). `nordstern`
 *   and `relaydepository` stay out: the guard cannot decode them.
 * - Targets and spenders: the LI.FI Diamond, every steered quote's `transactionRequest.to` and approval address.
 * - Swap contracts (`SwapData.callTo`/`approveTo`): LI.FI's fee collector, the fee step of every quote, and the okx
 *   router and approval proxy the okx quote's swap step names.
 * - Fee recipients: LI.FI's fee wallet, the payee of the fee forwarder in every steered quote's calldata. An
 *   observation from the fixture: verify it with LI.FI before launch (`src/lifi/README.md`, decisions [L41]).
 * - LayerSwap depositories: the depository the steered LayerSwap quotes (ETH and USDC input alike) pay. Verify it
 *   with LayerSwap before launch.
 */
export const LIFI_DIAMOND = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE";
export const LIFI_FEE_COLLECTOR = "0xCE40449B773a3E6E5e769ADb4e567179d4828cbd";
export const OKX_ROUTER = "0x67d03631FE51B741C0C00c4E16eb662AC84381df";
export const OKX_APPROVAL_PROXY = "0x57df6092665eb6058DE53939612413ff4B09114E";
export const LIFI_FEE_WALLET = "0xC06ebbefD94032B85424D51906e2A335EFAe264B";
export const LAYERSWAP_DEPOSITORY = "0x2Fc617E933a52713247CE25730f6695920B3befe";

export const LIFI_ALLOWLISTS = {
  allowedTools: ["feeCollection", "layerswap", "gasZipBridge", "okx"],
  allowedTargets: [{ chainId: FOREIGN_CHAIN_ID, address: LIFI_DIAMOND }],
  allowedSpenders: [{ chainId: FOREIGN_CHAIN_ID, address: LIFI_DIAMOND }],
  allowedSwapContracts: [
    { chainId: FOREIGN_CHAIN_ID, address: LIFI_FEE_COLLECTOR },
    { chainId: FOREIGN_CHAIN_ID, address: OKX_ROUTER },
    { chainId: FOREIGN_CHAIN_ID, address: OKX_APPROVAL_PROXY },
  ],
  feeRecipients: [{ chainId: FOREIGN_CHAIN_ID, address: LIFI_FEE_WALLET }],
  layerSwapDepositories: [{ chainId: FOREIGN_CHAIN_ID, address: LAYERSWAP_DEPOSITORY }],
} as const;

/**
 * Chainlink USD feeds (decisions [L9]). Source: Chainlink data feeds, https://docs.chain.link/data-feeds/price-feeds/
 * addresses (Arbitrum One and Base mainnet), as recorded in `src/rates/example-config.json`. All answer with 8
 * decimals. Heartbeats recorded from the same pages: ETH/USD 86400 s on Arbitrum and 1200 s on Base, USDC/USD 86400 s
 * on both. `freshnessSeconds`:
 *
 * - ETH/USD 3600 s on both chains. On Base that is the 1200 s heartbeat with a margin. On Arbitrum the feed updates
 *   when the price moves past its deviation threshold, usually within the hour, but only its 86400 s heartbeat is
 *   guaranteed: a quiet hour leaves it stale (decisions [L7]). The aggregator then drops it and the Chainlink family
 *   still counts through Base ETH/USD; `price-unavailable` needs both Chainlink ETH/USD feeds stale, or CoinGecko
 *   down (RUNBOOK 10.11).
 * - USDC/USD 90000 s on both chains: the 86400 s heartbeat plus a margin.
 *
 * Verify each address, decimals and heartbeat before launch (RUNBOOK, "Parameters to review").
 */
export const CHAINLINK_FEEDS = {
  [HOME_CHAIN_ID]: {
    ETH: { address: "0x639Fe6ab55C921f74e7fac1ee960C0B6293ba612", freshnessSeconds: 3600 },
    USDC: { address: "0x50834F3163758fcC1Df9973b6e91f0F0F0434aD3", freshnessSeconds: 90000 },
  },
  [FOREIGN_CHAIN_ID]: {
    ETH: { address: "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70", freshnessSeconds: 3600 },
    USDC: { address: "0x7e860098F58bBFC8648a4311b374B1D669a2bc6B", freshnessSeconds: 90000 },
  },
} as const;

/** CoinGecko, the second source family; its API key is read from this variable (the name only, never a value). */
export const COINGECKO = {
  apiKeyEnv: "COINGECKO_API_KEY",
  apiKeyHeader: "x-cg-demo-api-key",
  coinIds: { ETH: "ethereum", USDC: "usd-coin" },
  freshnessSeconds: 600,
} as const;

/**
 * Two families, Chainlink and CoinGecko, both required for a price (decisions [L9]): one provider outage stops rate
 * updates (`price-unavailable`) instead of publishing a single-source price.
 */
export const MIN_PRICE_SOURCES = 2;
