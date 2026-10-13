// Test support (never imported by the app): the Veashi deployment on Base and Arbitrum One as two `FakeChain`s, built
// from the ABIs and a parsed mainnet.json (the recorded deploy fixture), so the quote path and a request's lifecycle
// can be read with no network. The numbers are the recorded mainnet-test parameters (CCIP/LayerZero/Axelar round trips).
import {
  encodeAbiParameters,
  encodeEventTopics,
  getAbiItem,
  parseEther,
  zeroAddress,
  type Abi,
  type AbiEvent,
  type Address,
  type Hex,
} from "viem";
import {
  erc20Abi,
  foreignGatewayAbi,
  homeGatewayAbi,
  lightbulbAbi,
  rulerAbi,
  yahoAbi,
  yaruAbi,
  adapterAbi,
} from "./abi";
import { FakeChain, type RpcLog } from "./fakeRpc";
import type { ParsedMainnetEnv } from "./env";

export const BRIDGING_COST = [parseEther("0.00017"), parseEther("0.00034"), parseEther("0.00006")]; // per oracle id
export const FEE_FOR_JUROR = 130_000_000_000n; // x 3 jurors = the ruler's 3.9e11 wei case cost
export const JURORS = 3n;
export const USDC_PER_ETH = 2500n;
export const USDC_RATE_IN_ETH = (10n ** 12n * 10n ** 6n) / USDC_PER_ETH;
export const EXTRA_DATA = encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [0n, JURORS]);
export const DEFAULT_ORACLES = [0n, 1n, 2n];
export const DEFAULT_THRESHOLD = 2n;

/** The gateway's cost in ETH for the oracles: juror fees plus each oracle's round trip. */
export const costFor = (ids: readonly bigint[]) =>
  FEE_FOR_JUROR * JURORS + ids.reduce((t, id) => t + BRIDGING_COST[Number(id)], 0n);
/** ForeignGateway.convertEthToTokenAmount for the 6-decimal USDC rate. */
export const toUsdc = (wei: bigint) => (wei * 10n ** 6n) / USDC_RATE_IN_ETH;

/** The adapter of an oracle on each chain, derived from the id (not recorded: the app only reads them). */
export const adapterOf = (side: "foreign" | "home", id: number): Address =>
  `0x${side === "foreign" ? "a0" : "b0"}${id.toString(16).padStart(38, "0")}` as Address;
export const reporterOf = (side: "foreign" | "home", id: number): Address =>
  `0x${side === "foreign" ? "c0" : "d0"}${id.toString(16).padStart(38, "0")}` as Address;

export interface MainnetWorld {
  env: ParsedMainnetEnv;
  foreign: FakeChain;
  home: FakeChain;
  /** What the foreign gateway says a USDC payer's allowance is (the e2e and unit tests change it). */
  allowance: { value: bigint };
  /** KlerosCoreRuler.rulers(HomeGateway). */
  ruler: { value: Address };
}

/** The two chains answering every read the Request page makes (oracles, defaults, quotes in ETH and USDC). */
export function createMainnetWorld(
  env: ParsedMainnetEnv,
  heads: { foreign: bigint; home: bigint } = { foreign: 45_000_000n, home: 420_000_000n }
): MainnetWorld {
  const foreign = new FakeChain(env.foreign.chainId, heads.foreign);
  const home = new FakeChain(env.home.chainId, heads.home);
  const fa = env.addresses.foreign;
  const ha = env.addresses.home;
  const allowance = { value: 0n };
  const ruler = { value: "0x9d3f6a1e2B7c4850D1e6F93A7B2c04E58f1a6d3B" as Address };

  foreign.contract(fa.ForeignGateway, foreignGatewayAbi, foreignHandlers(fa.USDC));
  foreign.contract(fa.GatewayLightbulb, lightbulbAbi, {
    arbitratorExtraData: () => EXTRA_DATA,
    lightbulbIsOn: () => false,
  });
  foreign.contract(fa.USDC, erc20Abi, {
    decimals: () => 6,
    symbol: () => "USDC",
    balanceOf: () => 100_000_000n,
    allowance: () => allowance.value,
  });
  home.contract(ha.KlerosCoreRuler, rulerAbi, { rulers: () => ruler.value, executeRuling: () => undefined });
  home.contract(ha.HomeGateway, homeGatewayAbi, {
    getReceivedDispute: () => ({ received: false, threshold: 0n, oracleIDs: [] }),
  });
  return { env, foreign, home, allowance, ruler };
}

/** An event log encoded from its ABI (indexed arguments as topics, the rest as data). */
export function eventLog(
  abi: Abi,
  eventName: string,
  args: Record<string, unknown>,
  address: Address,
  blockNumber: bigint,
  transactionHash: Hex
): RpcLog {
  const item = getAbiItem({ abi, name: eventName }) as AbiEvent;
  const topics = encodeEventTopics({ abi, eventName, args } as never) as Hex[];
  const plain = item.inputs.filter((i) => !i.indexed);
  const data = plain.length ? encodeAbiParameters(plain, plain.map((i) => args[i.name as string]) as never) : "0x";
  return { address, topics, data, blockNumber, transactionHash };
}

export interface FakeRequest {
  disputeId: bigint;
  owner: Address;
  oracleIds: number[];
  threshold: number;
  requestTx: Hex;
  requestBlock: bigint;
  messageId: bigint;
  disputeHash: Hex;
  /** Oracles whose adapters stored the hash of the dispute message on the home chain, at `reportBlock` (a home-chain block). */
  reported: number[];
  reportBlock?: bigint;
  feesForJurors: bigint;
  feesForBridging: bigint;
  feeToken?: Address;
  /** The dispute message was executed on the home chain: HomeGateway received it as `homeDisputeId`. */
  received?: { homeDisputeId: bigint; executedTx: Hex; executedBlock?: bigint };
}

/** A request sent on Base whose dispute message the listed oracles have reported on Arbitrum One (not executed). */
export function addRequest(world: MainnetWorld, r: FakeRequest) {
  const { env, foreign, home } = world;
  const fa = env.addresses.foreign;
  const ha = env.addresses.home;
  const message = {
    nonce: r.messageId,
    targetChainId: BigInt(env.home.chainId),
    threshold: BigInt(r.threshold),
    sender: fa.ForeignGateway,
    receiver: ha.HomeGateway,
    data: "0x" as Hex,
    reporters: r.oracleIds.map((id) => reporterOf("foreign", id)),
    adapters: r.oracleIds.map((id) => adapterOf("home", id)),
  };
  const requested = eventLog(
    lightbulbAbi,
    "LightbulbRequested",
    { _owner: r.owner, _disputeID: r.disputeId, _oracleIDs: r.oracleIds.map(BigInt), _threshold: BigInt(r.threshold) },
    fa.GatewayLightbulb,
    r.requestBlock,
    r.requestTx
  );
  const relayed = eventLog(
    foreignGatewayAbi,
    "DisputeRelayed",
    { _disputeHash: r.disputeHash, _messageId: r.messageId },
    fa.ForeignGateway,
    r.requestBlock,
    r.requestTx
  );
  const dispatched = eventLog(
    yahoAbi,
    "MessageDispatched",
    { messageId: r.messageId, message },
    env.addresses.foreign.Yaho,
    r.requestBlock,
    r.requestTx
  );
  foreign.addLog(requested);
  foreign.addReceipt(r.requestTx, {
    blockNumber: r.requestBlock,
    logs: [relayed, dispatched],
    to: fa.GatewayLightbulb,
  });
  // ForeignGateway answers for this dispute (the contract functions already registered stay as they are)
  foreign.contract(fa.ForeignGateway, foreignGatewayAbi, {
    ...foreignHandlers(fa.USDC),
    getDisputeOracles: () => ({ oracleIDs: r.oracleIds.map(BigInt), threshold: BigInt(r.threshold) }),
    disputeHashtoDisputeData: () => [
      r.disputeId,
      false,
      fa.GatewayLightbulb,
      true,
      r.feeToken ?? zeroAddress,
      r.feesForJurors,
      r.feesForBridging,
    ],
  });
  for (const id of r.reported) {
    home.addLog(
      eventLog(
        adapterAbi,
        "HashStored",
        { id: r.messageId, hash: r.disputeHash },
        adapterOf("home", id),
        r.reportBlock ?? home.head - 100n,
        `0x${(0x500 + id).toString(16).padStart(64, "0")}` as Hex
      )
    );
  }
  if (r.received) {
    const got = r.received;
    home.addLog(
      eventLog(
        yaruAbi,
        "MessageExecuted",
        { messageId: r.messageId, message },
        ha.Yaru,
        got.executedBlock ?? home.head - 50n,
        got.executedTx
      )
    );
    home.contract(ha.HomeGateway, homeGatewayAbi, {
      getReceivedDispute: () => ({
        received: true,
        threshold: BigInt(r.threshold),
        oracleIDs: r.oracleIds.map(BigInt),
      }),
      disputeHashtoID: () => got.homeDisputeId,
    });
  }
  return message;
}

// ForeignGateway's reads (FakeChain.contract replaces a contract's handlers, so `addRequest` spreads these again).
function foreignHandlers(usdcAddress: Address) {
  return {
    oracleCount: () => 3n,
    oracles: ([id]: readonly unknown[]) => [
      reporterOf("foreign", Number(id)),
      adapterOf("home", Number(id)),
      adapterOf("foreign", Number(id)),
      true,
    ],
    oracleBridgingCost: ([id]: readonly unknown[]) => BRIDGING_COST[Number(id)],
    getDefaultOracles: () => ({ oracleIDs: DEFAULT_ORACLES, threshold: DEFAULT_THRESHOLD }),
    feeForJuror: () => FEE_FOR_JUROR,
    homeNativeRate: () => 10n ** 18n,
    currencyRates: () => [true, USDC_RATE_IN_ETH, 6],
    arbitrationCost: (args: readonly unknown[]) => {
      const ids = (args.find((a) => Array.isArray(a)) as bigint[] | undefined) ?? DEFAULT_ORACLES;
      const usdc = args.some((a) => typeof a === "string" && a.toLowerCase() === usdcAddress.toLowerCase());
      return usdc ? toUsdc(costFor(ids)) : costFor(ids);
    },
  };
}
