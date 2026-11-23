/**
 * Tests only: the two-step Veashi gateways on Anvil, as contracts/deploy/03-veashi-mock.ts wires them, with the test
 * as the Yaru of each leg. Never imported by runtime code (it reads `fixtures/test-contracts.json`, which the image
 * does not ship) and it signs nothing: every transaction goes through Anvil's own unlocked accounts
 * (`eth_sendTransaction`).
 *
 * - The foreign leg (ForeignGateway, its Yaho, the dispute-leg reporters and adapters, a GatewayLightbulb) and the
 *   home leg (HomeGateway, KlerosCoreRuler, its Yaho, the ruling-leg reporters and adapters) may be two Anvils with
 *   their own chain IDs, or the same one, as in 03.
 * - Each oracle has a ReporterMock on each leg, whose dispatcher is that leg's gateway, writing into an AdapterMock
 *   on its own leg: what a bridge would carry.
 * - By default the relayer EOA is each gateway's `yaru`: `deliverHome` and `deliverForeign` call `onMessage` with the
 *   message a Yaho dispatched, exactly as Yaru passes it on (D-C: Yaru is not the bot's job, so its Hashi check is left
 *   out). With `yaru: "mock"` (one Anvil only, as in 03) each gateway's `yaru` is a YaruMock over one Hashi, and the
 *   relayer EOA delivers through `YaruMock.executeMessages`, which checks the message against the adapters.
 */
import {
  createPublicClient,
  encodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  http,
  parseEventLogs,
  toHex,
  type Abi,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import bytecode from "../contracts/bytecode.json";
import { foreignGatewayAbi, homeGatewayAbi, uupsProxyAbi } from "../contracts/abi";
import { testContract } from "../contracts/testContracts";
import type { Address, Hex } from "../domain";
import type { AnvilInstance } from "../platform/testkit/anvil";

export const ZERO_ADDRESS: Address = "0x0000000000000000000000000000000000000000";
export const GENERAL_COURT = 1n;
export const MIN_JURORS = 3n;
export const DISPUTE_KIT_CLASSIC = 1n;
export const ORACLES = 2;
export const THRESHOLD = 2n;

/** A message as Yaho dispatched it and Yaru takes it. */
export interface YahoMessage {
  messageId: bigint;
  nonce: bigint;
  targetChainId: bigint;
  threshold: bigint;
  sender: Address;
  receiver: Address;
  data: Hex;
  reporters: readonly Address[];
  adapters: readonly Address[];
}

export interface Leg {
  anvil: AnvilInstance;
  chainId: number;
  client: PublicClient;
}

export interface TwoStepOptions {
  /** The court's fee per juror on KlerosCoreRuler, mirrored on the ForeignGateway (homeNativeRate is 1e18). */
  feeForJuror?: bigint;
  /** What the HomeGateway is funded with; 0 leaves `createReceivedDispute` at `InsufficientFunds`. */
  homeFunding?: bigint;
  templateUri?: string;
  /**
   * Who delivers: "relayer" (default) makes the relayer EOA each gateway's `yaru`; "mock" deploys a Hashi and a
   * YaruMock per leg, as contracts/deploy/03-veashi-mock.ts does. "mock" needs both legs on one Anvil: Yaru reads the
   * adapters, which the reporters write on their own chain.
   */
  yaru?: "relayer" | "mock";
}

export interface TwoStepAccounts {
  governor: Address;
  keeper: Address;
  /** Each gateway's `yaru`. */
  relayer: Address;
  /** The ruler of the HomeGateway on KlerosCoreRuler, once a ruling mode is set from it. */
  ruler: Address;
  requester: Address;
  /** A third party that races the bot. */
  other: Address;
  /** The bot's EOA. */
  bot: Address;
}

export interface TwoStepContracts {
  foreignGateway: Address;
  homeGateway: Address;
  ruler: Address;
  lightbulb: Address;
  foreignYaho: Address;
  homeYaho: Address;
  foreignReporters: Address[];
  homeReporters: Address[];
  /** Each gateway's `yaru`: the relayer EOA, or a YaruMock (`yaru: "mock"`). */
  homeYaru: Address;
  foreignYaru: Address;
}

const testAbi = (name: Parameters<typeof testContract>[0]) => testContract(name).abi;

/** `abi.encode(court, minJurors, disputeKit)`, the lightbulb's arbitrator extra data. */
export const LIGHTBULB_EXTRA_DATA: Hex = encodeAbiParameters(
  [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
  [GENERAL_COURT, MIN_JURORS, DISPUTE_KIT_CLASSIC]
);

export function makeLeg(anvil: AnvilInstance): Leg {
  return { anvil, chainId: anvil.chainId, client: createPublicClient({ transport: http(anvil.url) }) };
}

/** Sends from an unlocked Anvil account and returns the receipt; the caller checks its status. */
export async function send(
  leg: Leg,
  from: Address,
  to: Address | null,
  data: Hex = "0x",
  options: { value?: bigint; gas?: bigint } = {}
): Promise<TransactionReceipt> {
  const tx: Record<string, string> = { from, data };
  if (to) tx.to = to;
  if (options.value) tx.value = toHex(options.value);
  if (options.gas) tx.gas = toHex(options.gas);
  const hash = await leg.anvil.rpc<Hex>("eth_sendTransaction", [tx]);
  return leg.client.waitForTransactionReceipt({ hash, pollingInterval: 50 });
}

/** Sends a call and throws unless it succeeds. */
export async function call(
  leg: Leg,
  from: Address,
  to: Address,
  abi: Abi | readonly unknown[],
  functionName: string,
  args: readonly unknown[] = [],
  value?: bigint
): Promise<TransactionReceipt> {
  const receipt = await send(leg, from, to, encodeFunctionData({ abi, functionName, args } as never), { value });
  if (receipt.status !== "success") throw new Error(`${functionName} reverted in ${receipt.transactionHash}`);
  return receipt;
}

export async function read<T>(
  leg: Leg,
  address: Address,
  abi: Abi | readonly unknown[],
  functionName: string,
  args: readonly unknown[] = []
): Promise<T> {
  return (await leg.client.readContract({ address, abi, functionName, args } as never)) as T;
}

export async function deploy(
  leg: Leg,
  from: Address,
  abi: Abi | readonly unknown[],
  code: Hex,
  args: readonly unknown[] = []
): Promise<Address> {
  const receipt = await send(leg, from, null, encodeDeployData({ abi, bytecode: code, args } as never));
  if (receipt.status !== "success" || !receipt.contractAddress) throw new Error("deployment reverted");
  return receipt.contractAddress;
}

async function deployProxy(leg: Leg, from: Address, implementation: Address, initData: Hex): Promise<Address> {
  return deploy(leg, from, uupsProxyAbi, bytecode.uupsProxy as Hex, [implementation, initData]);
}

/** The messages `yaho` dispatched in a transaction, in order. */
export function dispatchedMessages(receipt: TransactionReceipt, yaho: Address): YahoMessage[] {
  const logs = parseEventLogs({
    abi: testAbi("YahoMock"),
    eventName: "MessageDispatched",
    logs: receipt.logs.filter((log) => log.address.toLowerCase() === yaho.toLowerCase()),
  }) as unknown as Array<{ args: { messageId: bigint; message: Omit<YahoMessage, "messageId"> } }>;
  return logs.map(({ args }) => ({
    messageId: args.messageId,
    nonce: args.message.nonce,
    targetChainId: args.message.targetChainId,
    threshold: args.message.threshold,
    sender: args.message.sender,
    receiver: args.message.receiver,
    data: args.message.data,
    reporters: [...args.message.reporters],
    adapters: [...args.message.adapters],
  }));
}

export interface TwoStepAnvil {
  foreign: Leg;
  home: Leg;
  accounts: TwoStepAccounts;
  contracts: TwoStepContracts;
  feeForJuror: bigint;
  /** The lightbulb pays this on the foreign chain; the ruler charges `feeForJuror * MIN_JURORS` on the home chain. */
  arbitrationCost(): Promise<bigint>;
  /** `GatewayLightbulb.requestSwitch()` from `from`: creates, pays and relays a dispute in one transaction. */
  requestSwitch(from?: Address): Promise<{ foreignId: bigint; receipt: TransactionReceipt; messages: YahoMessage[] }>;
  /** Yaru on the home chain: `HomeGateway.onMessage` for each message the foreign Yaho dispatched. */
  deliverHome(messages: readonly YahoMessage[]): Promise<TransactionReceipt[]>;
  /** Yaru on the foreign chain: `ForeignGateway.onMessage` for each message the home Yaho dispatched. */
  deliverForeign(messages: readonly YahoMessage[]): Promise<TransactionReceipt[]>;
  /** `KlerosCoreRuler.executeRuling` from the ruler EOA; returns the ruling-leg messages it dispatched. */
  rule(homeDisputeId: bigint, ruling: bigint): Promise<{ receipt: TransactionReceipt; messages: YahoMessage[] }>;
}

/** Deploys and wires both legs. The ruler's ruling mode for the HomeGateway is left unset. */
export async function deployTwoStep(foreign: Leg, home: Leg, options: TwoStepOptions = {}): Promise<TwoStepAnvil> {
  const feeForJuror = options.feeForJuror ?? 10n ** 15n;
  const eoas = await foreign.anvil.rpc<Address[]>("eth_accounts");
  const [governor, keeper, relayer, ruler, requester, other, bot] = eoas as [
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
  ];
  const accounts: TwoStepAccounts = { governor, keeper, relayer, ruler, requester, other, bot };
  const yahoMock = testContract("YahoMock");
  const reporterMock = testContract("ReporterMock");
  const adapterMock = testContract("AdapterMock");
  const yaruMock = testContract("YaruMock");
  const mockYaru = options.yaru === "mock";
  if (mockYaru && foreign.anvil.url !== home.anvil.url) {
    throw new Error('yaru: "mock" needs both legs on one Anvil: Yaru checks the adapters on its own chain');
  }

  // Messaging: each leg's Yaho, and per oracle a reporter writing into an adapter on its own leg.
  const homeYaho = await deploy(home, governor, yahoMock.abi, yahoMock.bytecode);
  const foreignYaho = await deploy(foreign, governor, yahoMock.abi, yahoMock.bytecode);
  const homeReporters: Address[] = [];
  const rulingAdapters: Address[] = [];
  const foreignReporters: Address[] = [];
  const disputeAdapters: Address[] = [];
  for (let i = 0; i < ORACLES; i++) {
    const homeReporter = await deploy(home, governor, reporterMock.abi, reporterMock.bytecode, [homeYaho]);
    homeReporters.push(homeReporter);
    rulingAdapters.push(await deploy(home, governor, adapterMock.abi, adapterMock.bytecode, [homeReporter]));
    const foreignReporter = await deploy(foreign, governor, reporterMock.abi, reporterMock.bytecode, [foreignYaho]);
    foreignReporters.push(foreignReporter);
    disputeAdapters.push(await deploy(foreign, governor, adapterMock.abi, adapterMock.bytecode, [foreignReporter]));
  }

  // Each leg's Yaru executes the other leg's Yaho messages (03): a YaruMock over one Hashi, or the relayer EOA.
  let homeYaru: Address = relayer;
  let foreignYaru: Address = relayer;
  if (mockYaru) {
    const hashiContract = testContract("Hashi");
    const hashi = await deploy(home, governor, hashiContract.abi, hashiContract.bytecode);
    homeYaru = await deploy(home, governor, yaruMock.abi, yaruMock.bytecode, [
      hashi,
      foreignYaho,
      BigInt(foreign.chainId),
    ]);
    foreignYaru = await deploy(foreign, governor, yaruMock.abi, yaruMock.bytecode, [
      hashi,
      homeYaho,
      BigInt(home.chainId),
    ]);
  }

  // The court: KlerosCoreRuler behind a proxy, general court at `feeForJuror`.
  const rulerContract = testContract("KlerosCoreRuler");
  const rulerImplementation = await deploy(home, governor, rulerContract.abi, rulerContract.bytecode);
  const rulerAddress = await deployProxy(
    home,
    governor,
    rulerImplementation,
    encodeFunctionData({
      abi: rulerContract.abi,
      functionName: "initialize",
      args: [governor, "0x00000000000000000000000000000000000000aa", [0n, 10_000n, feeForJuror, 511n]],
    })
  );

  const homeImplementation = await deploy(home, governor, homeGatewayAbi, bytecode.homeGateway as Hex);
  const homeGateway = await deployProxy(
    home,
    governor,
    homeImplementation,
    encodeFunctionData({
      abi: homeGatewayAbi,
      functionName: "initialize",
      args: [
        governor,
        rulerAddress,
        BigInt(foreign.chainId),
        ZERO_ADDRESS, // set below, once the ForeignGateway exists
        homeYaho,
        homeYaru,
        homeReporters.map((reporter, i) => ({
          outboundReporter: reporter,
          outboundAdapter: rulingAdapters[i]!,
          inboundAdapter: disputeAdapters[i]!,
        })),
      ],
    })
  );

  const foreignImplementation = await deploy(foreign, governor, foreignGatewayAbi, bytecode.foreignGateway as Hex);
  const foreignGateway = await deployProxy(
    foreign,
    governor,
    foreignImplementation,
    encodeFunctionData({
      abi: foreignGatewayAbi,
      functionName: "initialize",
      args: [
        governor,
        keeper,
        BigInt(home.chainId),
        homeGateway,
        foreignYaho,
        foreignYaru,
        10n ** 18n,
        foreignReporters.map((reporter, i) => ({
          outboundReporter: reporter,
          outboundAdapter: disputeAdapters[i]!,
          inboundAdapter: rulingAdapters[i]!,
          enabled: true,
        })),
        [...Array(ORACLES).keys()].map(BigInt),
        THRESHOLD,
      ],
    })
  );
  if (foreignGateway.toLowerCase() === homeGateway.toLowerCase()) {
    throw new Error("the two gateways got the same address: the hashes could not tell them apart");
  }

  await call(home, governor, homeGateway, homeGatewayAbi, "changeForeignGateway", [foreignGateway]);
  for (const reporter of homeReporters)
    await call(home, governor, reporter, reporterMock.abi, "setDispatcher", [homeGateway]);
  for (const reporter of foreignReporters) {
    await call(foreign, governor, reporter, reporterMock.abi, "setDispatcher", [foreignGateway]);
  }
  await call(foreign, governor, foreignGateway, foreignGatewayAbi, "changeCourtJurorFee", [GENERAL_COURT, feeForJuror]);
  if (options.homeFunding) {
    const funded = await send(home, governor, homeGateway, "0x", { value: options.homeFunding });
    if (funded.status !== "success") throw new Error("funding the HomeGateway reverted");
  }

  const lightbulbContract = testContract("GatewayLightbulb");
  const lightbulb = await deploy(foreign, governor, lightbulbContract.abi, lightbulbContract.bytecode, [
    foreignGateway,
    LIGHTBULB_EXTRA_DATA,
    0n,
    options.templateUri ?? "",
  ]);

  const contracts: TwoStepContracts = {
    foreignGateway,
    homeGateway,
    ruler: rulerAddress,
    lightbulb,
    foreignYaho,
    homeYaho,
    foreignReporters,
    homeReporters,
    homeYaru,
    foreignYaru,
  };

  const arbitrationCost = () =>
    read<bigint>(foreign, foreignGateway, foreignGatewayAbi, "arbitrationCost", [LIGHTBULB_EXTRA_DATA]);

  const deliver = async (
    leg: Leg,
    gateway: Address,
    abi: Abi,
    sourceChainId: number,
    messages: readonly YahoMessage[]
  ) => {
    const receipts: TransactionReceipt[] = [];
    for (const message of messages) {
      if (mockYaru) {
        // As a relayer: Yaru recomputes the message ID, checks the adapters against Hashi, then calls onMessage.
        const yaru = gateway === homeGateway ? homeYaru : foreignYaru;
        const { messageId: _, ...yaruMessage } = message;
        receipts.push(await call(leg, relayer, yaru, yaruMock.abi, "executeMessages", [[yaruMessage]]));
        continue;
      }
      receipts.push(
        await call(leg, relayer, gateway, abi, "onMessage", [
          message.messageId,
          BigInt(sourceChainId),
          message.sender,
          message.threshold,
          message.adapters,
          message.data,
        ])
      );
    }
    return receipts;
  };

  return {
    foreign,
    home,
    accounts,
    contracts,
    feeForJuror,
    arbitrationCost,
    async requestSwitch(from = requester) {
      const cost = await arbitrationCost();
      const receipt = await call(foreign, from, lightbulb, lightbulbContract.abi, "requestSwitch", [], cost);
      const [requested] = parseEventLogs({
        abi: lightbulbContract.abi,
        eventName: "LightbulbRequested",
        logs: receipt.logs,
      }) as unknown as Array<{ args: { _disputeID: bigint } }>;
      if (!requested) throw new Error("requestSwitch emitted no LightbulbRequested");
      return { foreignId: requested.args._disputeID, receipt, messages: dispatchedMessages(receipt, foreignYaho) };
    },
    deliverHome: (messages) => deliver(home, homeGateway, homeGatewayAbi as Abi, foreign.chainId, messages),
    deliverForeign: (messages) => deliver(foreign, foreignGateway, foreignGatewayAbi as Abi, home.chainId, messages),
    async rule(homeDisputeId, ruling) {
      const receipt = await call(home, ruler, rulerAddress, rulerContract.abi, "executeRuling", [
        homeDisputeId,
        ruling,
        false,
        false,
      ]);
      return { receipt, messages: dispatchedMessages(receipt, homeYaho) };
    },
  };
}
