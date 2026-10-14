// The chain-backed SwitchData: viem public clients read both chains, the wagmi config's connected wallet writes on the
// foreign chain. Devnet: `ruling.rule` uses the anvil dev account on the home chain. Mainnet (Base and Arbitrum One):
// log queries are bounded and incremental, oracle names are static, and `ruling.rule` goes through the injected
// wallet of `rulers(HomeGateway)` on the home chain only.
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  parseEventLogs,
  zeroAddress,
  type Chain,
  type PublicClient,
  type Transport,
} from "viem";
import { arbitrum, base } from "viem/chains";
import type { Config } from "wagmi";
import { getAccount, switchChain, writeContract } from "wagmi/actions";
import {
  adapterAbi,
  allErrorsAbi,
  erc20Abi,
  foreignGatewayAbi,
  homeGatewayAbi,
  lightbulbAbi,
  reporterAbi,
  rulerAbi,
  yahoAbi,
  yaruAbi,
} from "./abi";
import { MAINNET_BASE_LOGS, type ParsedDevnetEnv, type ParsedEnv, type ParsedMainnetEnv } from "./env";
import {
  CANCELLED_BEFORE_SENDING,
  describeError,
  MINED_REVERT,
  SwitchError,
  toSwitchError,
  withLead,
  type ErrorContext,
} from "./errors";
import { buildRequest, projectTo, stageSteps, type LegFacts, type RequestFacts } from "./lifecycle";
import { createLogScanner, type EventQuery, type LogScanner } from "./logs";
import { amountPaid, assembleQuote, decodeCourtAndJurors } from "./quote";
import { normalizeSelection, validateSelection } from "./selection";
import type {
  Address,
  ChainInfo,
  CostQuote,
  Hex,
  Oracle,
  OracleSelection,
  PayToken,
  RulingAction,
  SwitchData,
  SwitchRequest,
  Unsubscribe,
} from "./types";

/** anvil's first well-known dev account (mnemonic "test test ... junk"): governor, ruler and test wallet. */
export const DEV_ACCOUNT: Address = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

export const WATCH_INTERVAL_MS = 1000;
const POLL_MS = 250; // receipts on the local anvil chains (viem defaults to 4 s)
/** Public RPCs throttle: the mainnet app polls no faster than every 4 s (receipts) and 5 s (a request's progress). */
export const MAINNET_POLL_MS = 4000;
export const MAINNET_WATCH_INTERVAL_MS = 5000;

/** A public RPC that answers 429 is not asked again at once: the poll and the Retry buttons are the retries. */
export const mainnetHttp = (url: string): Transport => http(url, { retryCount: 0 });

/** How many polls a just-mined request waits for the Base log node, which may be a block behind the receipt's node. */
export const MAINNET_READ_BACK_TRIES = 3;

/** The first non-null `read()`, trying again after `waitMs` up to `tries` more times; null if it never appears. */
export async function readBack<T>(read: () => Promise<T | null>, tries: number, waitMs: number): Promise<T | null> {
  let value = await read();
  for (let i = 0; value === null && i < tries; i++) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    value = await read();
  }
  return value;
}

/** The deployed reporters have no `name()`: the oracles of the Veashi deployment by id (0 CCIP, 1 LayerZero, 2 Axelar). */
export const MAINNET_ORACLE_NAMES = ["CCIP", "LayerZero", "Axelar"] as const;

export function mainnetChains(): { foreign: Chain; home: Chain } {
  return { foreign: base, home: arbitrum };
}

export function chainsOf(env: ParsedEnv): { foreign: Chain; home: Chain } {
  return env.mode === "mainnet" ? mainnetChains() : devnetChains(env);
}

/** The explorer link of a transaction, from the viem chain's own block explorer (Basescan, Arbiscan). */
export function explorerTxUrl(chain: Chain): ((hash: Hex) => string) | null {
  const url = chain.blockExplorers?.default.url;
  return url ? (hash) => `${url}/tx/${hash}` : null;
}

export function devnetChains(env: ParsedDevnetEnv): { foreign: Chain; home: Chain } {
  const make = (c: ParsedDevnetEnv["foreign"]) =>
    defineChain({
      id: c.chainId,
      name: c.name,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [c.rpcUrl] } },
      testnet: true,
    });
  return { foreign: make(env.foreign), home: make(env.home) };
}

/** The lightbulb call for a selection and token: the right overload and the value to send. */
export function requestCall(
  selection: OracleSelection | null,
  token: PayToken,
  total: bigint,
  usdc: Address
):
  | { functionName: "requestSwitch"; args: [] | [bigint[], bigint]; value: bigint }
  | { functionName: "requestSwitchWithToken"; args: [Address] | [bigint[], bigint, Address]; value: 0n } {
  const custom = selection
    ? ([selection.oracleIds.map(BigInt), BigInt(selection.threshold)] as [bigint[], bigint])
    : null;
  if (token === "native") return { functionName: "requestSwitch", args: custom ?? [], value: total };
  return { functionName: "requestSwitchWithToken", args: custom ? [...custom, usdc] : [usdc], value: 0n };
}

interface OracleWiring {
  oracle: Oracle;
  disputeAdapter: Address; // dispute leg, on the home chain
  rulingAdapter: Address; // ruling leg, on the foreign chain
}

type Message = {
  nonce: bigint;
  targetChainId: bigint;
  threshold: bigint;
  sender: Address;
  receiver: Address;
  data: Hex;
  reporters: readonly Address[];
  adapters: readonly Address[];
};

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The SwitchError for a failure; before anything was sent it leads with "Cancelled before sending.". */
export function toFailure(error: unknown, beforeSending: boolean, context: ErrorContext): SwitchError {
  const switched = toSwitchError(error, context);
  if (!beforeSending || error instanceof SwitchError) return switched;
  return new SwitchError(withLead(CANCELLED_BEFORE_SENDING, switched.message), error);
}

export interface RuleDeps {
  request: (disputeId: bigint) => Promise<{ homeDisputeId: bigint | null; ruling: number } | null>;
  simulate: (args: readonly [bigint, bigint, boolean, boolean]) => Promise<unknown>;
  write: (args: readonly [bigint, bigint, boolean, boolean]) => Promise<Hex>;
  waitForReceipt: (hash: Hex) => Promise<{ status: string }>;
  fail: (error: unknown, beforeSending?: boolean) => Promise<never>;
}

/** devnet.rule's logic with its I/O injected, so tests can fake each step. */
export async function runRule(deps: RuleDeps, disputeId: bigint, ruling: 1 | 2): Promise<Hex> {
  let sent = false;
  try {
    const current = await deps.request(disputeId);
    if (!current)
      throw new SwitchError(`${CANCELLED_BEFORE_SENDING} Dispute #${disputeId} does not exist on the devnet.`);
    if (current.homeDisputeId === null) {
      throw new SwitchError(
        `${CANCELLED_BEFORE_SENDING} The dispute has not reached Kleros Court yet: wait until it is received on the home chain.`
      );
    }
    if (current.ruling !== 0) throw new SwitchError(`${CANCELLED_BEFORE_SENDING} This dispute already has a ruling.`);
    const args = [current.homeDisputeId, BigInt(ruling), false, false] as const;
    await deps.simulate(args);
    const hash = await deps.write(args);
    sent = true;
    const receipt = await deps.waitForReceipt(hash);
    if (receipt.status !== "success")
      throw new SwitchError(`${MINED_REVERT}\nThe ruling transaction ${hash} reverted.`);
    return hash;
  } catch (error) {
    return deps.fail(error, !sent);
  }
}

export interface MainnetRuleDeps {
  request: RuleDeps["request"];
  /** `KlerosCoreRuler.rulers(HomeGateway)`; a failed lookup rejects and nothing is sent. */
  ruler: () => Promise<Address>;
  /** The wagmi account: status, address, chain and the connector that holds it. */
  account: () => { status: string; address?: Address; chainId?: number; connectorType?: string };
  switchChain: (chainId: number) => Promise<unknown>;
  homeChainId: number;
  simulate: (args: readonly [bigint, bigint, boolean, boolean], account: Address) => Promise<unknown>;
  write: (args: readonly [bigint, bigint, boolean, boolean]) => Promise<Hex>;
  waitForReceipt: RuleDeps["waitForReceipt"];
  fail: RuleDeps["fail"];
}

/**
 * The mainnet ruling: only the injected wallet of `rulers(HomeGateway)`, on the home chain (switched on this explicit
 * action, then checked again), with exactly `executeRuling(homeDisputeId, ruling, false, false)`.
 */
export async function runMainnetRule(deps: MainnetRuleDeps, disputeId: bigint, ruling: 1 | 2): Promise<Hex> {
  let sent = false;
  try {
    const current = await deps.request(disputeId);
    if (!current) throw new SwitchError(`${CANCELLED_BEFORE_SENDING} Request #${disputeId} does not exist.`);
    if (current.homeDisputeId === null) {
      throw new SwitchError(
        `${CANCELLED_BEFORE_SENDING} The dispute has not reached Kleros Court yet: wait until it is received on the home chain.`
      );
    }
    if (current.ruling !== 0) throw new SwitchError(`${CANCELLED_BEFORE_SENDING} This dispute already has a ruling.`);
    let account = deps.account();
    if (account.status !== "connected" || !account.address) {
      throw new SwitchError(`${CANCELLED_BEFORE_SENDING} Connect the court ruler's wallet first.`);
    }
    if (account.connectorType !== "injected") {
      throw new SwitchError(`${CANCELLED_BEFORE_SENDING} Only a browser wallet can give the ruling.`);
    }
    const ruler = await deps.ruler();
    const connected = account.address;
    if (ruler.toLowerCase() !== connected.toLowerCase()) {
      throw new SwitchError(`${CANCELLED_BEFORE_SENDING} Only the court's ruler account can give this ruling.`);
    }
    if (account.chainId !== deps.homeChainId) {
      await deps.switchChain(deps.homeChainId);
      account = deps.account();
    }
    if (
      account.status !== "connected" ||
      account.chainId !== deps.homeChainId ||
      account.address?.toLowerCase() !== connected.toLowerCase()
    ) {
      throw new SwitchError(
        `${CANCELLED_BEFORE_SENDING} Switch your wallet to the court's network to give the ruling.`
      );
    }
    const args = [current.homeDisputeId, BigInt(ruling), false, false] as const;
    await deps.simulate(args, connected);
    const hash = await deps.write(args);
    sent = true;
    const receipt = await deps.waitForReceipt(hash);
    if (receipt.status !== "success")
      throw new SwitchError(`${MINED_REVERT}\nThe ruling transaction ${hash} reverted.`);
    return hash;
  } catch (error) {
    return deps.fail(error, !sent);
  }
}

export interface ApproveDeps {
  lightbulb: Address;
  /** The gateway's cost for the selection in USDC right now. */
  liveCost: (selection: OracleSelection | null) => Promise<bigint>;
  /** The connected account, on the foreign chain (switched when needed). */
  account: () => Promise<Address>;
  simulate: (args: readonly [Address, bigint], account: Address) => Promise<unknown>;
  write: (args: readonly [Address, bigint]) => Promise<Hex>;
  waitForReceipt: RuleDeps["waitForReceipt"];
  fail: RuleDeps["fail"];
}

/** Approves the Lightbulb for exactly the gateway's current cost: never more, and never a stale amount. */
export async function runApprove(deps: ApproveDeps, amount: bigint, selection: OracleSelection | null): Promise<Hex> {
  let sent = false;
  try {
    const account = await deps.account();
    const cost = await deps.liveCost(selection);
    if (amount !== cost) {
      throw new SwitchError(
        `${CANCELLED_BEFORE_SENDING} The approval must equal the request fee exactly (the app never approves more). The fee has changed: refresh the cost and try again.\nApproval of ${amount} where the gateway asks ${cost}.`
      );
    }
    const args = [deps.lightbulb, amount] as const;
    await deps.simulate(args, account);
    const hash = await deps.write(args);
    sent = true;
    const receipt = await deps.waitForReceipt(hash);
    if (receipt.status !== "success")
      throw new SwitchError(`${MINED_REVERT}\nThe USDC approval transaction ${hash} reverted.`);
    return hash;
  } catch (error) {
    return deps.fail(error, !sent);
  }
}

export interface ChainSwitchOptions {
  /** Replaces the HTTP transport of a chain, or of Base's log queries (`use` "logs"; the unit tests inject recorded
   * ones); never set by the app. */
  transport?: (chain: "foreign" | "home", use?: "logs") => Transport;
  /** viem's block-number cache (ms) for a test that moves the chain head between two reads; the app keeps the default. */
  cacheTime?: number;
}

type EventLog = { address: Address; transactionHash: Hex; args: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

export function createChainSwitchData(env: ParsedEnv, config: Config, options: ChainSwitchOptions = {}): SwitchData {
  const mainnet = env.mode === "mainnet";
  const chains = chainsOf(env);
  const pollingInterval = mainnet ? MAINNET_POLL_MS : POLL_MS;
  const watchInterval = mainnet ? MAINNET_WATCH_INTERVAL_MS : WATCH_INTERVAL_MS;
  const transportOf = (key: "foreign" | "home") =>
    options.transport?.(key) ?? (mainnet ? mainnetHttp(env[key].rpcUrl) : http(env[key].rpcUrl));
  const foreign = createPublicClient({
    chain: chains.foreign,
    transport: transportOf("foreign"),
    pollingInterval,
    cacheTime: options.cacheTime,
  }) as PublicClient;
  const home = createPublicClient({
    chain: chains.home,
    transport: transportOf("home"),
    pollingInterval,
    cacheTime: options.cacheTime,
  }) as PublicClient;
  // Mainnet: every log query starts at the deployment block, in bounded ranges, incrementally. The devnet has no limit.
  // Base's logs come from their own node (MAINNET_BASE_LOGS), which reads its head afresh on every scan: the receipts
  // come from the other node, and a cached head could end a scan before a block that node already returned.
  const baseLogs = (): PublicClient =>
    createPublicClient({
      chain: chains.foreign,
      transport: options.transport?.("foreign", "logs") ?? mainnetHttp(MAINNET_BASE_LOGS.rpcUrl),
      pollingInterval,
      cacheTime: 0,
    }) as PublicClient;
  const scanners: Record<"foreign" | "home", LogScanner | null> = mainnet
    ? {
        foreign: createLogScanner(baseLogs(), (env as ParsedMainnetEnv).deployBlock.foreign, MAINNET_BASE_LOGS.chunk),
        home: createLogScanner(home, (env as ParsedMainnetEnv).deployBlock.home),
      }
    : { foreign: null, home: null };
  const events = async (key: "foreign" | "home", query: EventQuery): Promise<EventLog[]> => {
    const scanner = scanners[key];
    if (scanner) return (await scanner.events(query)) as unknown as EventLog[];
    const client = key === "foreign" ? foreign : home;
    return (await client.getContractEvents({ ...query, fromBlock: 0n } as never)) as unknown as EventLog[];
  };
  const simulateAs: Address = mainnet ? zeroAddress : DEV_ACCOUNT;
  const fa = env.addresses.foreign;
  const ha = env.addresses.home;
  const lightbulb = fa.GatewayLightbulb;
  const gateway = fa.ForeignGateway;
  const usdc = fa.USDC;

  const info = (key: "foreign" | "home"): ChainInfo => ({
    key,
    id: env[key].chainId,
    name: env[key].name,
    rpcUrl: env[key].rpcUrl,
    explorerTxUrl: mainnet ? explorerTxUrl(chains[key]) : null,
  });

  let wiringCache: Promise<OracleWiring[]> | null = null;
  const wiring = (): Promise<OracleWiring[]> => {
    wiringCache ??= readWiring().catch((e) => {
      wiringCache = null;
      throw e;
    });
    return wiringCache;
  };

  async function readWiring(): Promise<OracleWiring[]> {
    const count = Number(
      await foreign.readContract({ address: gateway, abi: foreignGatewayAbi, functionName: "oracleCount" })
    );
    return Promise.all(
      Array.from({ length: count }, async (_, id) => {
        const [reporter, disputeAdapter, rulingAdapter, enabled] = await foreign.readContract({
          address: gateway,
          abi: foreignGatewayAbi,
          functionName: "oracles",
          args: [BigInt(id)],
        });
        const cost = await foreign.readContract({
          address: gateway,
          abi: foreignGatewayAbi,
          functionName: "oracleBridgingCost",
          args: [BigInt(id)],
        });
        let name = `Oracle #${id}`;
        if (mainnet) {
          // the deployed reporters have no name(): static names by id
          name = MAINNET_ORACLE_NAMES[id] ?? name;
        } else if (reporter !== zeroAddress) {
          name = await foreign
            .readContract({ address: reporter, abi: reporterAbi, functionName: "name" })
            .catch(() => name);
        }
        const label = name.charAt(0).toUpperCase() + name.slice(1);
        return {
          oracle: {
            id,
            name,
            via: mainnet ? `${name} reporter and adapter` : `${label}Reporter · ${label}Adapter`,
            enabled,
            bridgingCostWei: cost,
          },
          disputeAdapter,
          rulingAdapter,
        };
      })
    );
  }

  const errorContext = async (): Promise<ErrorContext> => {
    const oracles = await wiring().catch(() => [] as OracleWiring[]);
    return {
      mode: env.mode,
      homeChainName: env.home.name,
      oracleName: (id) => oracles.find((w) => w.oracle.id === id)?.oracle.name ?? `Oracle #${id}`,
    };
  };
  const fail = async (error: unknown, beforeSending = false): Promise<never> => {
    throw toFailure(error, beforeSending, await errorContext());
  };

  let extraDataCache: Promise<Hex> | null = null;
  const extraData = () =>
    (extraDataCache ??= foreign.readContract({
      address: lightbulb,
      abi: lightbulbAbi,
      functionName: "arbitratorExtraData",
    }));

  async function defaultSelection(): Promise<OracleSelection> {
    const { oracleIDs, threshold } = await foreign.readContract({
      address: gateway,
      abi: foreignGatewayAbi,
      functionName: "getDefaultOracles",
    });
    return { oracleIds: oracleIDs.map(Number), threshold: Number(threshold) };
  }

  /** The gateway's own cost for the selection and token (the overload the Lightbulb calls). */
  async function costOf(sel: OracleSelection | null, token: PayToken): Promise<bigint> {
    const data = await extraData();
    const read = (args: readonly unknown[]) =>
      foreign.readContract({
        address: gateway,
        abi: foreignGatewayAbi,
        functionName: "arbitrationCost",
        args,
      } as never) as Promise<bigint>;
    const ids = sel ? sel.oracleIds.map(BigInt) : [];
    if (token === "native") return sel ? read([data, ids]) : read([data]);
    return sel ? read([data, ids, usdc]) : read([data, usdc]);
  }

  async function quote(selection: OracleSelection | null, token: PayToken): Promise<CostQuote> {
    const sel = selection ? normalizeSelection(selection) : null;
    const data = await extraData();
    const oracleIds = sel ? sel.oracleIds : (await defaultSelection()).oracleIds;
    const read = <T>(functionName: string, args: readonly unknown[]) =>
      foreign.readContract({ address: gateway, abi: foreignGatewayAbi, functionName, args } as never) as Promise<T>;

    const total = await costOf(sel, token);

    let { courtId, jurors } = decodeCourtAndJurors(data);
    let feeForJuror = await read<bigint>("feeForJuror", [courtId]);
    if (feeForJuror === 0n && courtId !== 0n) {
      courtId = 0n;
      feeForJuror = await read<bigint>("feeForJuror", [0n]);
    }
    const homeNativeRate = await read<bigint>("homeNativeRate", []);
    const bridgingCosts: Record<number, bigint> = {};
    for (const id of oracleIds) bridgingCosts[id] = await read<bigint>("oracleBridgingCost", [BigInt(id)]);

    let decimals = 18;
    let symbol = "ETH";
    let toToken = (amount: bigint) => amount;
    if (token === "usdc") {
      const [rateAccepted, rateInEth, rateDecimals] = await read<[boolean, bigint, number]>("currencyRates", [usdc]);
      void rateAccepted;
      decimals = await foreign.readContract({ address: usdc, abi: erc20Abi, functionName: "decimals" });
      symbol = await foreign.readContract({ address: usdc, abi: erc20Abi, functionName: "symbol" });
      // ForeignGateway.convertEthToTokenAmount, computed locally to avoid one call per line.
      toToken = (amount: bigint) => (amount * 10n ** BigInt(rateDecimals)) / rateInEth;
    }
    return assembleQuote({
      selection: sel,
      oracleIds,
      token,
      feeForJuror,
      jurors,
      homeNativeRate,
      bridgingCosts,
      toToken,
      total,
      decimals,
      symbol,
    });
  }

  async function reportsOf(
    client: PublicClient,
    messageId: bigint,
    adapters: { oracleId: number; adapter: Address }[]
  ): Promise<LegFacts["reports"]> {
    const logs = await events(client === foreign ? "foreign" : "home", {
      address: adapters.map((a) => a.adapter),
      abi: adapterAbi,
      eventName: "HashStored",
      args: { id: messageId },
    });
    return adapters.map(({ oracleId, adapter }) => ({
      oracleId,
      txHash: logs.find((l) => sameAddress(l.address, adapter))?.transactionHash ?? null,
    }));
  }

  async function legFacts(
    source: PublicClient,
    target: PublicClient,
    dispatchTx: Hex,
    messageId: bigint,
    yaru: Address,
    adapters: { oracleId: number; adapter: Address }[],
    threshold: number
  ): Promise<LegFacts> {
    const receipt = await source.getTransactionReceipt({ hash: dispatchTx });
    const dispatched = parseEventLogs({ abi: yahoAbi, logs: receipt.logs, eventName: "MessageDispatched" }).find(
      (l) => l.args.messageId === messageId
    );
    const reports = await reportsOf(target, messageId, adapters);
    const executed = await events(target === foreign ? "foreign" : "home", {
      address: yaru,
      abi: yaruAbi,
      eventName: "MessageExecuted",
      args: { messageId },
    });
    const executedTx = executed[0]?.transactionHash ?? null;
    let failure: string | null = null;
    const reported = reports.filter((r) => r.txHash).length;
    if (!executedTx && dispatched && reported >= threshold) {
      // Enough oracles reported but nothing executed yet: simulate the execution to see whether it would revert.
      try {
        await target.simulateContract({
          address: yaru,
          abi: [...yaruAbi, ...allErrorsAbi],
          functionName: "executeMessages",
          args: [[dispatched.args.message as Message]],
          account: simulateAs,
        });
      } catch (error) {
        const text = describeError(error, await errorContext());
        // A race with the relayer executing it right now is not a failure.
        if (text !== describeError({ data: { errorName: "MessageIdAlreadyExecuted", args: [] } })) failure = text;
      }
    }
    return { messageId, dispatchTx, reports, executedTx, failure };
  }

  async function factsFor(disputeId: bigint): Promise<RequestFacts | null> {
    const requested = await events("foreign", {
      address: lightbulb,
      abi: lightbulbAbi,
      eventName: "LightbulbRequested",
      args: { _disputeID: disputeId },
    });
    const log = requested[0];
    if (!log) return null;
    const oracles = await wiring();
    const receipt = await foreign.getTransactionReceipt({ hash: log.transactionHash });
    const block = await foreign.getBlock({ blockNumber: receipt.blockNumber });
    const relayed = parseEventLogs({ abi: foreignGatewayAbi, logs: receipt.logs, eventName: "DisputeRelayed" })[0];
    const owner = log.args._owner as Address;

    let selection: OracleSelection = { oracleIds: [], threshold: 0 };
    let paid: RequestFacts["paid"] = { token: "native", amount: 0n };
    let dispute: LegFacts | null = null;
    let received = false;
    let homeDisputeId: bigint | null = null;
    let ruling: RequestFacts["ruling"] = null;
    let rulingLeg: LegFacts | null = null;
    let switched: RequestFacts["switched"] = null;

    if (relayed) {
      const { _disputeHash: disputeHash, _messageId: messageId } = relayed.args;
      const chosen = await foreign.readContract({
        address: gateway,
        abi: foreignGatewayAbi,
        functionName: "getDisputeOracles",
        args: [disputeHash],
      });
      selection = { oracleIds: chosen.oracleIDs.map(Number), threshold: Number(chosen.threshold) };
      const data = await foreign.readContract({
        address: gateway,
        abi: foreignGatewayAbi,
        functionName: "disputeHashtoDisputeData",
        args: [disputeHash],
      });
      const feeToken = data[4];
      paid = {
        token: sameAddress(feeToken, usdc) ? "usdc" : "native",
        amount: amountPaid({ feesForJurors: data[5], feesForBridging: data[6] }),
      };
      const wire = (id: number) => oracles.find((w) => w.oracle.id === id);

      dispute = await legFacts(
        foreign,
        home,
        log.transactionHash,
        messageId,
        ha.Yaru,
        selection.oracleIds.map((oracleId) => ({ oracleId, adapter: wire(oracleId)?.disputeAdapter ?? zeroAddress })),
        selection.threshold
      );
      const receivedDispute = await home.readContract({
        address: ha.HomeGateway,
        abi: homeGatewayAbi,
        functionName: "getReceivedDispute",
        args: [disputeHash],
      });
      received = receivedDispute.received;
      if (received) {
        homeDisputeId = await home.readContract({
          address: ha.HomeGateway,
          abi: homeGatewayAbi,
          functionName: "disputeHashtoID",
          args: [disputeHash],
        });
        const dispatched = await events("home", {
          address: ha.HomeGateway,
          abi: homeGatewayAbi,
          eventName: "RulingDispatched",
          args: { _disputeHash: disputeHash },
        });
        const rulingLog = dispatched[0];
        if (rulingLog) {
          ruling = { value: rulingLog.args._ruling as bigint, tx: rulingLog.transactionHash };
          rulingLeg = await legFacts(
            home,
            foreign,
            rulingLog.transactionHash,
            rulingLog.args._messageId as bigint,
            fa.Yaru,
            selection.oracleIds.map((oracleId) => ({
              oracleId,
              adapter: wire(oracleId)?.rulingAdapter ?? zeroAddress,
            })),
            selection.threshold
          );
          const switchedLogs = await events("foreign", {
            address: lightbulb,
            abi: lightbulbAbi,
            eventName: "LightbulbSwitched",
            args: { _disputeID: disputeId },
          });
          if (switchedLogs[0]) switched = { tx: switchedLogs[0].transactionHash };
        }
      }
    }

    return {
      disputeId,
      owner,
      selection,
      paid,
      requestTx: log.transactionHash,
      requestedAt: Number(block.timestamp) * 1000,
      dispute,
      homeDisputeId,
      received,
      ruling,
      rulingLeg,
      switched,
      updatedAt: Date.now(),
    };
  }

  async function request(disputeId: bigint): Promise<SwitchRequest | null> {
    try {
      const facts = await factsFor(disputeId);
      if (!facts) return null;
      const ctx = await errorContext();
      return buildRequest(facts, ctx.oracleName);
    } catch (error) {
      return fail(error);
    }
  }

  async function connectedAccount(): Promise<Address> {
    const account = getAccount(config);
    if (account.status !== "connected" || !account.address)
      throw new SwitchError(`${CANCELLED_BEFORE_SENDING} Connect a wallet first.`);
    if (account.chainId !== env.foreign.chainId) {
      await switchChain(config, { chainId: env.foreign.chainId });
    }
    return account.address;
  }

  async function usdcAllowance(owner: Address): Promise<bigint> {
    return foreign.readContract({ address: usdc, abi: erc20Abi, functionName: "allowance", args: [owner, lightbulb] });
  }

  const approveDeps = (): ApproveDeps => ({
    lightbulb,
    liveCost: (selection) => costOf(selection ? normalizeSelection(selection) : null, "usdc"),
    account: connectedAccount,
    simulate: (args, account) =>
      foreign.simulateContract({
        address: usdc,
        abi: [...erc20Abi, ...allErrorsAbi],
        functionName: "approve",
        args,
        account,
      }),
    write: (args) =>
      writeContract(config, {
        address: usdc,
        abi: erc20Abi,
        functionName: "approve",
        args,
        chainId: env.foreign.chainId,
      }),
    waitForReceipt: (hash) => foreign.waitForTransactionReceipt({ hash }),
    fail,
  });
  const approveUsdc = (amount: bigint, selection: OracleSelection | null): Promise<Hex> =>
    runApprove(approveDeps(), amount, selection);

  async function requestSwitch(selection: OracleSelection | null, token: PayToken): Promise<SwitchRequest> {
    let sent = false;
    try {
      const sel = selection ? normalizeSelection(selection) : null;
      if (sel) {
        const invalid = validateSelection(
          sel,
          (await wiring()).map((w) => w.oracle)
        );
        if (invalid?.kind === "empty") throw new SwitchError(`${CANCELLED_BEFORE_SENDING} Choose at least one oracle.`);
        if (invalid?.kind === "threshold-too-high") {
          throw new SwitchError(
            `${CANCELLED_BEFORE_SENDING} The agreement threshold (${invalid.threshold}) must be between 1 and the number of oracles selected (${invalid.selected}).`
          );
        }
        if (invalid?.kind === "disabled-oracle") {
          throw new SwitchError(
            `${CANCELLED_BEFORE_SENDING} An oracle is not available. Choose other oracles.\nOracle #${invalid.oracleId} is not enabled on the gateway.`
          );
        }
      }
      const account = await connectedAccount();
      const { total } = await quote(sel, token);
      if (token === "usdc" && (await usdcAllowance(account)) < total) await approveUsdc(total, sel);

      const call = requestCall(sel, token, total, usdc);
      const abi = [...lightbulbAbi, ...allErrorsAbi];
      await foreign.simulateContract({ address: lightbulb, abi, ...call, account } as never);
      const hash = await writeContract(config, {
        address: lightbulb,
        abi: lightbulbAbi,
        ...call,
        chainId: env.foreign.chainId,
      } as never);
      sent = true;
      const receipt = await foreign.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") {
        throw new SwitchError(`${MINED_REVERT}\nThe request transaction ${hash} reverted.`);
      }
      const requested = parseEventLogs({ abi: lightbulbAbi, logs: receipt.logs, eventName: "LightbulbRequested" })[0];
      if (!requested)
        throw new SwitchError("The request was mined but the Lightbulb emitted no LightbulbRequested event.");
      const id = requested.args._disputeID;
      const built = await readBack(() => request(id), mainnet ? MAINNET_READ_BACK_TRIES : 0, pollingInterval);
      if (!built) throw new SwitchError("The request was mined but cannot be read back from the devnet.");
      return projectTo(built, "submitted");
    } catch (error) {
      return fail(error, !sent);
    }
  }

  async function requests(owner: Address): Promise<SwitchRequest[]> {
    const logs = await events("foreign", {
      address: lightbulb,
      abi: lightbulbAbi,
      eventName: "LightbulbRequested",
      args: { _owner: owner },
    });
    const ids = logs.map((l) => l.args._disputeID as bigint).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
    const out: SwitchRequest[] = [];
    for (const id of ids) {
      const r = await request(id);
      if (r) out.push(r);
    }
    return out;
  }

  function watchRequest(disputeId: bigint, onChange: (request: SwitchRequest) => void): Unsubscribe {
    let stopped = false;
    let previous: SwitchRequest | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      try {
        const next = await request(disputeId);
        if (stopped) return;
        if (next) {
          for (const step of stageSteps(previous, next)) {
            if (stopped) return;
            onChange(step);
          }
          previous = next;
          if (next.stage === "switched") return; // final
        }
      } catch {
        // The devnet may be restarting; try again on the next tick.
      }
      if (!stopped) timer = setTimeout(tick, watchInterval);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }

  async function ruleOnDevnet(disputeId: bigint, ruling: 1 | 2): Promise<Hex> {
    // The dev account is unlocked on anvil: eth_sendTransaction, no key in the app.
    const wallet = createWalletClient({ chain: chains.home, transport: http(env.home.rpcUrl), account: DEV_ACCOUNT });
    return runRule(
      {
        request,
        simulate: (args) =>
          home.simulateContract({
            address: ha.KlerosCoreRuler,
            abi: [...rulerAbi, ...allErrorsAbi],
            functionName: "executeRuling",
            args,
            account: DEV_ACCOUNT,
          }),
        write: (args) =>
          wallet.writeContract({ address: ha.KlerosCoreRuler, abi: rulerAbi, functionName: "executeRuling", args }),
        waitForReceipt: (hash) => home.waitForTransactionReceipt({ hash }),
        fail,
      },
      disputeId,
      ruling
    );
  }

  const rulerOf = () =>
    home.readContract({
      address: ha.KlerosCoreRuler,
      abi: rulerAbi,
      functionName: "rulers",
      args: [ha.HomeGateway],
    }) as Promise<Address>;

  function ruleOnMainnet(disputeId: bigint, ruling: 1 | 2): Promise<Hex> {
    return runMainnetRule(
      {
        request,
        ruler: rulerOf,
        account: () => {
          const a = getAccount(config);
          return { status: a.status, address: a.address, chainId: a.chainId, connectorType: a.connector?.type };
        },
        switchChain: (chainId) => switchChain(config, { chainId }),
        homeChainId: env.home.chainId,
        simulate: (args, account) =>
          home.simulateContract({
            address: ha.KlerosCoreRuler,
            abi: [...rulerAbi, ...allErrorsAbi],
            functionName: "executeRuling",
            args,
            account,
          }),
        write: (args) =>
          writeContract(config, {
            address: ha.KlerosCoreRuler,
            abi: rulerAbi,
            functionName: "executeRuling",
            args,
            chainId: env.home.chainId,
          }),
        waitForReceipt: (hash) => home.waitForTransactionReceipt({ hash }),
        fail,
      },
      disputeId,
      ruling
    );
  }

  const rulingAction: RulingAction | undefined = mainnet
    ? { kind: "mainnet", ruler: rulerOf, rule: ruleOnMainnet }
    : env.testWallet
      ? { kind: "devnet", ruler: async () => DEV_ACCOUNT, rule: ruleOnDevnet }
      : undefined;

  return {
    chains: () => ({ foreign: info("foreign"), home: info("home") }),
    oracles: async () => (await wiring().catch(fail)).map((w) => w.oracle),
    defaultSelection: () => defaultSelection().catch(fail),
    validateSelection,
    quote: (selection, token) => quote(selection, token).catch(fail),
    bulbIsOn: (owner) =>
      foreign
        .readContract({ address: lightbulb, abi: lightbulbAbi, functionName: "lightbulbIsOn", args: [owner] })
        .catch(fail),
    usdcAllowance: (owner) => usdcAllowance(owner).catch(fail),
    approveUsdc,
    requestSwitch,
    request,
    requests: (owner) => requests(owner).catch(fail),
    watchRequest,
    ruling: rulingAction,
  };
}
