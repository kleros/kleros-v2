// The seam between the data module (implements it) and the pages (render it).
// Changed for the mainnet mode: `devnet?.rule` became `ruling` (both modes), `approveUsdc` takes the selection.
// Field names follow contracts/src/gateway/{ForeignGateway,HomeGateway}.sol and contracts/src/gateway/mock/GatewayLightbulb.sol.

export type Hex = `0x${string}`;
export type Address = Hex;

export type ChainKey = "foreign" | "home"; // foreign = Base-like devnet chain, home = Arbitrum-like devnet chain

export interface ChainInfo {
  key: ChainKey;
  id: number;
  name: string; // shown in the UI, e.g. "Base (devnet)"
  rpcUrl: string; // a local anvil URL on the devnet, the allowlisted public RPC on mainnet
  explorerTxUrl: ((hash: Hex) => string) | null; // null on the devnet: the UI shows the hash, copyable, without a link
}

export interface Oracle {
  id: number; // the same oracle ID on both gateways (addOracle)
  name: string; // "Vea", "CCIP", "LayerZero", "deBridge"
  via: string; // reporter · adapter names, e.g. "VeaReporter · VeaAdapter"
  enabled: boolean; // ForeignGateway.setOracleEnabled
  bridgingCostWei: bigint; // ForeignGateway oracle bridging cost (both legs)
}

export interface OracleSelection {
  oracleIds: number[]; // sorted, distinct
  threshold: number; // 1..oracleIds.length
}

export type PayToken = "native" | "usdc";

export interface CostQuote {
  selection: OracleSelection | null; // null = the gateway's default oracles
  token: PayToken;
  jurorFees: bigint; // in the token's smallest unit
  bridging: { oracleId: number; amount: bigint }[];
  total: bigint; // what GatewayLightbulb pulls or requires (arbitrationCost)
  decimals: number; // 18 for native, the token's decimals for USDC
  symbol: string; // "ETH" or "USDC"
}

export type SelectionError =
  | { kind: "empty" } // no oracle chosen
  | { kind: "threshold-too-high"; threshold: number; selected: number } // ForeignGateway would revert InvalidThreshold
  | { kind: "disabled-oracle"; oracleId: number };

// The lifecycle of one switch request, in order. A request only moves forward; `failed` can happen at any step.
export type RequestStage =
  | "submitted" // requestSwitch tx mined on the foreign chain (LightbulbRequested)
  | "dispute-relaying" // dispute message dispatched; oracles reporting on the home chain
  | "dispute-received" // threshold met, HomeGateway.onMessage ran, dispute created on the arbitrator
  | "ruled" // the arbitrator gave a ruling (KlerosCoreRuler, manual mode on the devnet)
  | "ruling-relaying" // HomeGateway.rule dispatched the ruling; oracles reporting on the foreign chain
  | "switched" // ForeignGateway.onMessage → GatewayLightbulb.rule; LightbulbSwitched emitted
  | "failed";

export interface StageTx {
  stage: Exclude<RequestStage, "failed">;
  chain: ChainKey;
  label: string; // the contract call, e.g. "requestSwitch", "executeMessages", "executeRuling"
  hash: Hex;
}

export interface OracleReport {
  oracleId: number;
  leg: "dispute" | "ruling";
  status: "pending" | "reported" | "failed";
}

export interface SwitchRequest {
  disputeId: bigint; // ForeignGateway dispute ID
  homeDisputeId: bigint | null; // set once dispute-received
  owner: Address;
  selection: OracleSelection; // the effective oracles and threshold (the default resolved)
  paid: { token: PayToken; amount: bigint };
  stage: RequestStage;
  ruling: 0 | 1 | 2; // 0 = none yet, 1 = on, 2 = off
  reports: OracleReport[];
  txs: StageTx[];
  error: string | null; // a plain-language reason when stage = "failed"
  updatedAt: number; // ms since epoch
}

export interface GatewayBalances {
  homeGatewayWei: bigint; // HomeGateway native balance
  foreignGatewayWei: bigint;
  foreignGatewayUsdc: bigint;
  costPerDisputeWei: bigint;
}

export interface Rates {
  homeNativeRate: bigint; // ForeignGateway homeNativeRate
  usdcPerNative: bigint; // ForeignGateway currency rate for USDC, scaled as the contract stores it
  feeForJuror: bigint; // per juror, General Court
  jurors: number;
  maxChangeBps: number; // keeper guardrails
  cooldownSeconds: number;
}

export interface OpsSnapshot {
  chains: { foreign: ChainInfo; home: ChainInfo };
  addresses: Record<string, Address>; // ForeignGateway, HomeGateway, GatewayLightbulb, KlerosCoreRuler, USDC, ...
  balances: GatewayBalances;
  rates: Rates;
  oracles: Oracle[];
  defaultSelection: OracleSelection;
}

export interface WalletState {
  status: "disconnected" | "connecting" | "connected" | "wrong-chain";
  address: Address | null;
  chainId: number | null;
}

export type Unsubscribe = () => void;

/**
 * Giving the court's ruling. Devnet: the anvil-unlocked dev account, offered with the test wallet. Mainnet:
 * `KlerosCoreRuler.rulers(HomeGateway)`, through the injected wallet on the home chain only.
 */
export interface RulingAction {
  kind: "devnet" | "mainnet";
  /** The account that may give the ruling; rejects while it cannot be read (the UI then offers nothing). */
  ruler(): Promise<Address>;
  /** 1 = on, 2 = off, for the request's home dispute; resolves with the transaction hash once mined. */
  rule(disputeId: bigint, ruling: 1 | 2): Promise<Hex>;
}

export interface SwitchData {
  chains(): { foreign: ChainInfo; home: ChainInfo };
  oracles(): Promise<Oracle[]>;
  defaultSelection(): Promise<OracleSelection>;
  validateSelection(selection: OracleSelection, oracles: Oracle[]): SelectionError | null;
  quote(selection: OracleSelection | null, token: PayToken): Promise<CostQuote>;
  bulbIsOn(owner: Address): Promise<boolean>; // GatewayLightbulb.lightbulbIsOn
  usdcAllowance(owner: Address): Promise<bigint>; // to GatewayLightbulb
  // Approves the Lightbulb for exactly `amount`, which must equal the gateway's current cost for the selection (a
  // larger or stale amount is refused before anything is sent). Waits for the receipt.
  approveUsdc(amount: bigint, selection: OracleSelection | null): Promise<Hex>;
  requestSwitch(selection: OracleSelection | null, token: PayToken): Promise<SwitchRequest>; // waits for the receipt
  request(disputeId: bigint): Promise<SwitchRequest | null>;
  requests(owner: Address): Promise<SwitchRequest[]>; // newest first
  watchRequest(disputeId: bigint, onChange: (request: SwitchRequest) => void): Unsubscribe;
  // ops(): Promise<OpsSnapshot> — deferred with the Ops page to a later run.
  // The ruling action; undefined on the devnet without the test wallet.
  ruling?: RulingAction;
}
