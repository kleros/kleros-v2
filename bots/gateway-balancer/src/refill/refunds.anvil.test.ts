import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFunctionData, http, type Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appConfigSchema, type PairConfig } from "../config/schema";
import { foreignGatewayAbi } from "../contracts/abi";
import { testContract } from "../contracts/testContracts";
import type { Address, Asset, Loop } from "../domain";
import { createDisputeLoops } from "../dispute";
import { createDisputeGateways, createGatewayAdapters, createRefundReserve } from "../gateway";
import {
  call,
  deployTwoStep,
  dispatchedMessages,
  makeLeg,
  read,
  send,
  type TwoStepAnvil,
  type YahoMessage,
} from "../gateway/twoStepAnvil";
import { ViemChainClient } from "../platform/chains/chainClient";
import { LivenessBoard } from "../platform/health/liveness";
import { SqliteJournal } from "../platform/journal/sqliteJournal";
import { Redactor } from "../platform/redact";
import { startAnvil, type AnvilInstance } from "../platform/testkit/anvil";
import type { CorePorts, DisputeGateways, RefundReading, RefundReserve, TxExecutor } from "../ports";
import { FakeClock, FakeLogger, FakeNotifier, noNetwork } from "../testing";
import { pairRefillSettings } from "./config";
import { arbitrationClaimKey, planRefill } from "./planner";
import { RefundHoldBack } from "./refunds";

/**
 * The refund reserve against the real two-step gateways on one Anvil, deployed as
 * contracts/deploy/03-veashi-mock.ts deploys them (YaruMock delivery, `yaru: "mock"`), with GatewayLightbulb as the
 * arbitrable and an unfunded HomeGateway, so nothing is ever created. The dispute lane's foreign loop indexes the
 * disputes (its probe); the test itself plays everyone else: another account sends the creation failure and executes
 * it, the test's relayer delivers it through YaruMock. Each owed set is read at the head and at an earlier block.
 */

const CHAIN_ID = 31337;
const PAIR = "anvil-pair";
const ZERO: Address = "0x0000000000000000000000000000000000000000";

/** The bot sends nothing here: the dispute loop only indexes, nobody is executed or created by it. */
const silentExecutor = (signer: Address): TxExecutor => ({
  signer,
  submit: async (request) => {
    throw new Error(`the test's bot sends nothing (asked to send to ${request.to})`);
  },
  resolve: async () => undefined,
  recover: async () => ({ resolved: 0, rebroadcast: 0, unknown: [] }),
});

let anvil: AnvilInstance;
let stack: TwoStepAnvil;
let dir: string;
let journal: SqliteJournal;
let clock: FakeClock;
let ports: CorePorts;
let gateways: DisputeGateways;
let reserve: RefundReserve;
let foreignLoop: Loop;
let pair: PairConfig;
let eth: Asset;
let lightbulb: ReturnType<typeof testContract>;
const disputes: Array<{ foreignId: bigint; hash: Hex; messages: YahoMessage[] }> = [];
let failureMessages: YahoMessage[] = [];
const blocks: Record<string, bigint> = {};

beforeAll(async () => {
  anvil = await startAnvil(CHAIN_ID);
  const leg = makeLeg(anvil);
  stack = await deployTwoStep(leg, leg, { yaru: "mock" });
  lightbulb = testContract("GatewayLightbulb");
  clock = new FakeClock(new Date());
  dir = mkdtempSync(join(tmpdir(), "refund-anvil-"));
  const redactor = new Redactor([anvil.url]);
  journal = SqliteJournal.open(
    join(dir, "journal.sqlite"),
    { instanceId: randomUUID(), pid: process.pid, startedAt: clock.now(), staleAfterMs: 60_000 },
    { redactor, now: () => clock.now() }
  );
  const config = appConfigSchema.parse({
    topology: {
      chains: [{ id: CHAIN_ID, name: "anvil", rpcUrlEnv: "ANVIL_RPC_URL", nativeSymbol: "ETH", confirmations: 1 }],
      pairs: [
        {
          id: PAIR,
          foreignChainId: CHAIN_ID,
          foreignGateway: stack.contracts.foreignGateway,
          homeChainId: CHAIN_ID,
          homeGateway: stack.contracts.homeGateway,
          collectedAssets: [{ chainId: CHAIN_ID, address: "native", symbol: "ETH", decimals: 18 }],
        },
      ],
      routes: [],
    },
    platform: {},
    refill: { referenceCaseCostEth: "0.001", depositMethod: "nativeTransfer" },
    refund: { holdDays: 30 },
    lifi: {},
    reporter: {},
    rates: {},
    dispute: { pairs: { [PAIR]: { enabled: true, homeStartBlock: 0 } } },
  });
  const transport = http(anvil.url, { retryCount: 0 });
  ports = {
    config,
    logger: new FakeLogger(),
    clock,
    journal,
    chains: new Map([[CHAIN_ID, new ViemChainClient(CHAIN_ID, transport, redactor.text)]]),
    executor: silentExecutor(stack.accounts.bot),
    notifier: new FakeNotifier(),
    liveness: new LivenessBoard(redactor.text),
    signer: stack.accounts.bot,
    fetch: noNetwork,
  };
  gateways = createDisputeGateways(ports);
  reserve = createRefundReserve(ports, { gateways });
  foreignLoop = createDisputeLoops(ports, { gateways }).find((loop) => loop.id === `dispute:${PAIR}:foreign`)!;
  pair = config.topology.pairs[0]!;
  eth = { ...pair.collectedAssets[0]! } as Asset;
}, 120_000);

afterAll(async () => {
  await journal?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const head = () => stack.foreign.client.getBlockNumber();
const owed = async (atBlock?: bigint) => reserve.owed(PAIR, eth, atBlock ?? (await head()));
const jurorFees = async () =>
  (
    await read<readonly [bigint, bigint, bigint]>(
      stack.foreign,
      stack.contracts.foreignGateway,
      foreignGatewayAbi,
      "availableFees",
      [ZERO]
    )
  )[1];
const feesForJurors = async (hash: Hex) => (await gateways.foreign.get(PAIR)!.disputeData(hash)).feesForJurors;
const indexByProbe = async () => {
  const result = await foreignLoop.tick({ now: clock.now(), signal: new AbortController().signal });
  expect(result.status, result.summary).not.toBe("failed");
};
const sets = (reading: RefundReading) =>
  reading.status === "owed" ? reading.refunds.map((refund) => [refund.foreignId, refund.set]) : reading.status;

describe("the refund reserve on Anvil", () => {
  it("is index-behind until the dispute lane's probe indexes the disputes, then owes nothing", async () => {
    for (const from of [stack.accounts.requester, stack.accounts.other]) {
      const { foreignId, messages } = await stack.requestSwitch(from);
      await stack.deliverHome(messages);
      const hash = await gateways.foreign.get(PAIR)!.disputeHash(foreignId);
      disputes.push({ foreignId, hash, messages });
    }
    expect(disputes.map((d) => d.foreignId)).toEqual([1n, 2n]);
    expect(await owed()).toMatchObject({ status: "index-behind", nextId: 1n });

    await indexByProbe();
    expect(await journal.getDisputeCursor(PAIR, "probe")).toBe(3n);
    const reading = await owed();
    expect(reading).toMatchObject({ status: "owed", refunds: [], total: 0n, jurorFees: await jurorFees() });
    expect(await jurorFees()).toBe((await feesForJurors(disputes[0]!.hash)) * 2n);
  });

  it("(iii) counts a creation failure sent at home and not yet received; never a dispute only past its timeout", async () => {
    const home = gateways.home.get(PAIR)!;
    const timeout = await home.creationTimeout();
    await anvil.rpc("evm_increaseTime", [Number(timeout) + 1]);
    await anvil.rpc("evm_mine");
    blocks.beforeFailure = await head();
    // Both disputes are past their timeout now (set (iv)): neither is owed.
    expect(sets(await owed())).toEqual([]);

    const failureTx = home.sendCreationFailureTx(disputes[0]!.hash);
    const sent = await send(stack.home, stack.accounts.other, failureTx.to, failureTx.data);
    expect(sent.status).toBe("success");
    failureMessages = dispatchedMessages(sent, stack.contracts.homeYaho);
    blocks.failureSent = await head();

    const amount = await feesForJurors(disputes[0]!.hash);
    expect(await owed()).toMatchObject({
      status: "owed",
      homeBlock: blocks.failureSent,
      refunds: [{ foreignId: 1n, hash: disputes[0]!.hash, set: "failure-sent", amount }],
      total: amount,
    });
    // Pinned: at the block before the failure, nothing was owed.
    expect(await owed(blocks.beforeFailure)).toMatchObject({ status: "owed", refunds: [], total: 0n });
  });

  it("(ii) counts the failure once received on the foreign chain, through YaruMock, until executed", async () => {
    await stack.deliverForeign(failureMessages);
    blocks.failureReceived = await head();
    expect(sets(await owed())).toEqual([[1n, "failure-received"]]);
    expect(sets(await owed(blocks.failureSent))).toEqual([[1n, "failure-sent"]]);
  });

  it("(i) counts the refund executed by another account and not claimed", async () => {
    await call(
      stack.foreign,
      stack.accounts.other,
      stack.contracts.foreignGateway,
      foreignGatewayAbi,
      "executeRuling",
      [1n]
    );
    expect(sets(await owed())).toEqual([[1n, "executed"]]);
    expect(sets(await owed(blocks.failureReceived))).toEqual([[1n, "failure-received"]]);
    expect(sets(await owed(blocks.beforeFailure))).toEqual([]);
  });

  it("leaves the refund on the gateway: the hold-back's sweep, then claimRefund succeeds; a full sweep would not", async () => {
    const refund = await feesForJurors(disputes[0]!.hash);
    const [balance] = await createGatewayAdapters(ports).treasuries.get(PAIR)!.balances();
    expect(balance!.arbitration).toBe(2n * refund); // balances() stays raw: the reporter lane's view is unchanged

    const hold = await new RefundHoldBack({ ports, pair, reserve, sweeps: true }).read([balance!], clock.now());
    expect(hold.kind).toBe("ok");
    const key = arbitrationClaimKey(PAIR, eth);
    expect(hold.assets.get(key)).toMatchObject({ owed: refund, released: 0n, held: refund });
    expect((await journal.getDispute(PAIR, 1n))!.owedSince).toEqual(clock.now());

    const plan = planRefill({
      pairId: PAIR,
      settings: pairRefillSettings(ports.config.refill, PAIR),
      availableNative: 0n,
      balances: [balance!],
      openClaims: new Map(),
      ethValue: (_, amount) => amount,
      refundsHeld: new Map([[key, hold.assets.get(key)!.held]]),
    });
    expect(plan).toMatchObject({ kind: "sweep", sweep: [{ amount: refund }], heldBack: [{ amount: refund }] });
    const sweep = plan.kind === "sweep" ? plan.sweep[0]!.amount : 0n;

    // Without the hold-back, the whole balance is swept and the refund cannot be claimed.
    const snapshot = await anvil.rpc<Hex>("evm_snapshot");
    await call(
      stack.foreign,
      stack.accounts.keeper,
      stack.contracts.foreignGateway,
      foreignGatewayAbi,
      "withdrawFees",
      [ZERO, 2n * refund, 0n]
    );
    const claim = encodeFunctionData({ abi: lightbulb.abi, functionName: "claimRefund", args: [1n] } as never);
    const failed = await send(stack.foreign, stack.accounts.other, stack.contracts.lightbulb, claim, { gas: 500_000n });
    expect(failed.status).toBe("reverted");
    await anvil.rpc("evm_revert", [snapshot]);

    await call(
      stack.foreign,
      stack.accounts.keeper,
      stack.contracts.foreignGateway,
      foreignGatewayAbi,
      "withdrawFees",
      [ZERO, sweep, 0n]
    );
    const owner = stack.accounts.requester;
    const before = await stack.foreign.client.getBalance({ address: owner });
    const claimed = await send(stack.foreign, stack.accounts.other, stack.contracts.lightbulb, claim);
    expect(claimed.status).toBe("success");
    expect((await stack.foreign.client.getBalance({ address: owner })) - before).toBe(refund);
    expect(await owed()).toMatchObject({ status: "owed", refunds: [], total: 0n, jurorFees: 0n });
  });

  it("is behind again for a new dispute until the probe indexes it", async () => {
    const { foreignId } = await stack.requestSwitch(stack.accounts.requester);
    expect(foreignId).toBe(3n);
    expect(await owed()).toMatchObject({ status: "index-behind", nextId: 3n });
    await indexByProbe();
    expect(await owed()).toMatchObject({ status: "owed", refunds: [] });
  });
});
