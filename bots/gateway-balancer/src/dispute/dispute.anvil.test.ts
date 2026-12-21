import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeFunctionData, http, parseEventLogs, toFunctionSelector, type Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appConfigSchema } from "../config/schema";
import { foreignGatewayAbi, homeGatewayAbi } from "../contracts/abi";
import { testContract } from "../contracts/testContracts";
import type { Address, DisputeRecord, Loop, TxRequest } from "../domain";
import { createDisputeGateways, HomeDisputeGatewayAdapter } from "../gateway";
import {
  computeDisputeHash,
  CREATE_RECEIVED_DISPUTE_SELECTOR,
  decodeDisputeMessage,
  encodeDisputeMessage,
} from "../gateway/disputeMessage";
import {
  call,
  deployTwoStep,
  dispatchedMessages,
  LIGHTBULB_EXTRA_DATA,
  makeLeg,
  MIN_JURORS,
  read,
  send,
  type TwoStepAnvil,
  type YahoMessage,
} from "../gateway/twoStepAnvil";
import { ViemChainClient } from "../platform/chains/chainClient";
import { systemClock } from "../platform/clock";
import { PlatformExecutor } from "../platform/executor/executor";
import { createLedgerAudit } from "../platform/ledger/audit";
import { ViemExecutorRpc } from "../platform/executor/rpc";
import { LivenessBoard } from "../platform/health/liveness";
import { SqliteJournal } from "../platform/journal/sqliteJournal";
import { Redactor } from "../platform/redact";
import { REVERTING_RUNTIME, startAnvil, type AnvilInstance } from "../platform/testkit/anvil";
import type { Clock, CorePorts, SubmitOptions, SubmitOutcome, TxExecutor } from "../ports";
import { FakeLogger, FakeNotifier, noNetwork } from "../testing";
import { pairDisputeConfigSchema } from "./config";
import { createDisputeLoops } from "./index";
import { bufferedGas } from "./loop";

/**
 * The dispute lane end to end on one Anvil, deployed as contracts/deploy/03-veashi-mock.ts deploys it: a
 * YahoMock and a YaruMock per leg over one Hashi, a ReporterMock and an AdapterMock per oracle per leg (dispatcher: the
 * gateway), both gateways behind UUPS proxies, KlerosCoreRuler in manual mode as the court and a GatewayLightbulb as
 * the arbitrable. The test plays the Yaru relayer: it parses `MessageDispatched` and calls
 * `YaruMock.executeMessages`. The bot runs as in production: the factory, the real adapters over `ViemChainClient`,
 * the real executor signing with the bot's key, a SQLite journal and a redactor holding a secret and the RPC URL.
 */

const CHAIN_ID = 31337;
const PAIR = "anvil-pair";
const TEMPLATE_URI = "https://example.org/kleros/lightbulb-template.json?v=1";
const MNEMONIC = "test test test test test test test test test test test junk";
const HOUR_MS = 3_600_000;
const SEND_CREATION_FAILURE_SELECTOR = toFunctionSelector("sendCreationFailure(bytes32)");

/** The bot's view of time: the wall clock, shifted by what the test advances (the chain's time is left alone). */
class OffsetClock implements Clock {
  offsetMs = 0;
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return systemClock.sleep(ms, signal);
  }
}

/** Counts what reaches the executor; `before` lets another account act first (a race). */
class RacingExecutor implements TxExecutor {
  readonly requests: TxRequest[] = [];
  before: ((request: TxRequest) => Promise<void>) | null = null;
  constructor(private readonly inner: PlatformExecutor) {}
  get signer(): Address {
    return this.inner.signer;
  }
  async submit(request: TxRequest, options: SubmitOptions): Promise<SubmitOutcome> {
    this.requests.push(request);
    await this.before?.(request);
    return this.inner.submit(request, options);
  }
  resolve(key: string) {
    return this.inner.resolve(key);
  }
  recover() {
    return this.inner.recover();
  }
}

let anvil: AnvilInstance;
let stack: TwoStepAnvil;
let dir: string;
let journal: SqliteJournal;
let clock: OffsetClock;
let notifier: FakeNotifier;
let executor: RacingExecutor;
let foreignLoop: Loop;
let homeLoop: Loop;
let lightbulb: ReturnType<typeof testContract>;
let auditLedger: () => Promise<unknown>;
const gasUsed: Record<string, bigint[]> = { createReceivedDispute: [], executeRuling: [], sendCreationFailure: [] };
let chain: ViemChainClient;

beforeAll(async () => {
  anvil = await startAnvil(CHAIN_ID);
  const leg = makeLeg(anvil);
  stack = await deployTwoStep(leg, leg, { templateUri: TEMPLATE_URI, homeFunding: 10n ** 18n, yaru: "mock" });
  lightbulb = testContract("GatewayLightbulb");
  const ruler = testContract("KlerosCoreRuler");
  await call(stack.home, stack.accounts.ruler, stack.contracts.ruler, ruler.abi, "changeRulingModeToManual", [
    stack.contracts.homeGateway,
  ]);

  const account = mnemonicToAccount(MNEMONIC, { addressIndex: 6 });
  expect(account.address.toLowerCase()).toBe(stack.accounts.bot.toLowerCase());
  clock = new OffsetClock();
  notifier = new FakeNotifier();
  dir = mkdtempSync(join(tmpdir(), "dispute-anvil-"));
  const redactor = new Redactor([anvil.url, "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"]);
  journal = SqliteJournal.open(
    join(dir, "journal.sqlite"),
    { instanceId: randomUUID(), pid: process.pid, startedAt: clock.now(), staleAfterMs: 60_000 },
    { redactor, now: () => clock.now() }
  );
  const transport = http(anvil.url, { retryCount: 0 });
  const logger = new FakeLogger();
  const rpc = new ViemExecutorRpc(transport, redactor.text, CHAIN_ID);
  executor = new RacingExecutor(
    new PlatformExecutor({
      account,
      chains: new Map([
        [
          CHAIN_ID,
          {
            chainId: CHAIN_ID,
            name: "anvil",
            confirmations: 1,
            rpc,
          },
        ],
      ]),
      journal,
      clock,
      logger,
      notifier,
      redact: redactor.text,
      signal: new AbortController().signal,
      options: {
        waitMs: 10_000,
        pollIntervalMs: 50,
        stuckAfterMs: HOUR_MS,
        baseFeeMultiplier: 2,
        gasLimitBufferPercent: 20,
        replayMaxAttempts: 5,
        replayMaxAgeMs: 600_000,
      },
    })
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
    platform: { executor: { gasLimitBufferPercent: 20 } },
    refill: { depositMethod: "nativeTransfer" },
    lifi: {},
    reporter: {},
    rates: {},
    dispute: { pairs: { [PAIR]: { enabled: true, homeStartBlock: 0 } } },
  });
  const ports: CorePorts = {
    config,
    logger,
    clock,
    journal,
    chains: new Map([[CHAIN_ID, (chain = new ViemChainClient(CHAIN_ID, transport, redactor.text))]]),
    executor,
    notifier,
    liveness: new LivenessBoard(redactor.text),
    signer: account.address,
    fetch: noNetwork,
  };
  const loops = createDisputeLoops(ports, { gateways: createDisputeGateways(ports) });
  const audit = createLedgerAudit({
    topology: config.topology,
    chains: ports.chains,
    reserveRpc: new Map([[CHAIN_ID, rpc]]),
    journal,
    notifier,
    logger,
    signer: account.address,
  });
  auditLedger = () => audit.tick(ctx());
  foreignLoop = loops.find((loop) => loop.id === `dispute:${PAIR}:foreign`)!;
  homeLoop = loops.find((loop) => loop.id === `dispute:${PAIR}:home`)!;
}, 120_000);

afterAll(async () => {
  await journal?.close();
  await anvil?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const ctx = () => ({ now: clock.now(), signal: new AbortController().signal });
/** One scheduler round: the foreign loop, then the home loop (one tick at a time, as the scheduler runs them). */
async function cycle(): Promise<void> {
  for (const loop of [foreignLoop, homeLoop]) {
    const result = await loop.tick(ctx());
    expect(result.status, `${loop.id}: ${result.summary}`).not.toBe("failed");
  }
}
const row = async (foreignId: bigint) => (await journal.getDispute(PAIR, foreignId)) as DisputeRecord;
/**
 * What the notifier received from `from` on, the pair's warning for disputes it has not moved for `stallAlertMs` left
 * out: the tests that move the clock by hours or days are about the other alerts.
 */
const alertsSince = (from: number) =>
  notifier.sent.slice(from).filter((entry) => !entry.dedupKey.startsWith(`dispute:${PAIR}:stalled:`));
const summary = async () =>
  (await journal.observations(`dispute:${PAIR}`)).find((entry) => entry.key === `dispute:${PAIR}`)!.value as Record<
    string,
    unknown
  >;
const homeDisputeId = (hash: Hex) =>
  read<bigint>(stack.home, stack.contracts.homeGateway, homeGatewayAbi, "disputeHashtoID", [hash]);
const homeState = (hash: Hex) =>
  read<{ created: boolean; creationFailed: boolean; receivedAt: bigint }>(
    stack.home,
    stack.contracts.homeGateway,
    homeGatewayAbi,
    "getReceivedDispute",
    [hash]
  );
const homeBalance = () => stack.home.client.getBalance({ address: stack.contracts.homeGateway });
const sentBy = (functionName: "createReceivedDispute" | "executeRuling") =>
  executor.requests.filter((request) =>
    functionName === "createReceivedDispute"
      ? request.data!.startsWith(CREATE_RECEIVED_DISPUTE_SELECTOR)
      : request.to.toLowerCase() === stack.contracts.foreignGateway.toLowerCase()
  );
const isOn = (owner: Address) =>
  read<boolean>(stack.foreign, stack.contracts.lightbulb, lightbulb.abi, "lightbulbIsOn", [owner]);

/** A lightbulb request from `from`, relayed to the HomeGateway by the test's Yaru relayer. */
async function requestAndRelay(from: Address = stack.accounts.requester) {
  const { foreignId, messages } = await stack.requestSwitch(from);
  await stack.deliverHome(messages);
  return { foreignId, messages };
}

/** The court rules on the dispute, and the relayer carries the ruling back to the ForeignGateway. */
async function ruleAndRelay(hash: Hex, ruling: bigint): Promise<void> {
  const { messages } = await stack.rule(await homeDisputeId(hash), ruling);
  await stack.deliverForeign(messages);
}

describe("the dispute lane on Anvil", () => {
  it("creates, follows the ruling and executes it: the lightbulb switches", async () => {
    const owner = stack.accounts.requester;
    const { foreignId } = await requestAndRelay(owner);
    expect(foreignId).toBe(1n);
    await cycle();
    const created = await row(1n);
    expect(created).toMatchObject({
      stage: "created",
      homeCreated: true,
      openOperationId: null,
      lastClass: "confirmed",
    });
    expect((await homeState(created.hash)).created).toBe(true);
    // The stored message is the delivered bytes: the https templateUri went through the journal unredacted.
    expect(decodeDisputeMessage(created.message!.data).templateUri).toBe(TEMPLATE_URI);
    expect(sentBy("createReceivedDispute")).toHaveLength(1);
    const createOp = (await journal.listOperations({ kind: "dispute-creation" }))[0]!;
    expect(createOp).toMatchObject({ status: "completed", scopes: [{ kind: "gas", chainId: CHAIN_ID }] });
    const createTx = (await journal.listTransactions({ operationId: createOp.id }))[0]!;
    const createReceipt = await stack.home.client.getTransactionReceipt({ hash: createTx.hash! });
    expect(created.gas.create).toEqual({
      gasUsed: createReceipt.gasUsed,
      spentWei: createReceipt.gasUsed * createReceipt.effectiveGasPrice,
    });
    gasUsed.createReceivedDispute!.push(createReceipt.gasUsed);

    await cycle();
    expect(executor.requests).toHaveLength(1);
    await ruleAndRelay(created.hash, 1n);
    await cycle();
    const done = await row(1n);
    expect(done).toMatchObject({ stage: "done", ruled: true, executed: true, openOperationId: null });
    expect(sentBy("executeRuling")).toHaveLength(1);
    expect(await isOn(owner)).toBe(true);
    const executeOp = (await journal.listOperations({ kind: "ruling-execution" }))[0]!;
    expect(executeOp.status).toBe("completed");
    const executeTx = (await journal.listTransactions({ operationId: executeOp.id }))[0]!;
    const executeReceipt = await stack.foreign.client.getTransactionReceipt({ hash: executeTx.hash! });
    expect(done.gas.execute).toEqual({
      gasUsed: executeReceipt.gasUsed,
      spentWei: executeReceipt.gasUsed * executeReceipt.effectiveGasPrice,
    });
    gasUsed.executeRuling!.push(executeReceipt.gasUsed);
    expect(notifier.sent).toEqual([]);
    expect(await summary()).toMatchObject({ disputes: 1, stages: { done: 1 }, inFlight: 0, unknownDeliveries: 0 });
  });

  it("marks a dispute someone else created first done by state, without submitting", async () => {
    const { foreignId } = await requestAndRelay();
    await foreignLoop.tick(ctx());
    const pending = await row(foreignId);
    expect(pending.stage).toBe("awaiting-delivery");
    // Someone else creates it from the delivered message before the bot's home tick.
    const logs = await stack.home.client.getContractEvents({
      address: stack.contracts.homeGateway,
      abi: homeGatewayAbi,
      eventName: "DisputeReceived",
      fromBlock: 0n,
    });
    const delivered = logs.find((entry) => entry.args._disputeHash === pending.hash)!;
    const data = encodeDisputeMessage(delivered.args._message as never);
    const before = executor.requests.length;
    const createData = `${CREATE_RECEIVED_DISPUTE_SELECTOR}${data.slice(2)}` as Hex;
    const sent = await send(stack.home, stack.accounts.other, stack.contracts.homeGateway, createData);
    expect(sent.status).toBe("success");
    await cycle();
    expect(executor.requests.length).toBe(before);
    expect(await row(foreignId)).toMatchObject({ stage: "created", openOperationId: null });

    // Ruled; someone else executes before the bot's foreign tick.
    await ruleAndRelay(pending.hash, 2n);
    const execute = await send(
      stack.foreign,
      stack.accounts.other,
      stack.contracts.foreignGateway,
      encodeFunctionData({ abi: foreignGatewayAbi, functionName: "executeRuling", args: [foreignId] })
    );
    expect(execute.status).toBe("success");
    await cycle();
    expect(executor.requests.length).toBe(before);
    expect(await row(foreignId)).toMatchObject({ stage: "done", executed: true });
    expect(notifier.sent).toEqual([]);
  });

  it("settles races lost between its own simulation and the executor's by state, with no attention", async () => {
    const { foreignId, messages } = await requestAndRelay();
    expect(messages).toHaveLength(1);
    await foreignLoop.tick(ctx());
    const pending = await row(foreignId);
    // The other account sends the same call just before the executor simulates the bot's.
    executor.before = async (request) => {
      const raced = await send(stack.home, stack.accounts.other, request.to, request.data);
      expect(raced.status).toBe("success");
    };
    const before = executor.requests.length;
    await homeLoop.tick(ctx());
    executor.before = null;
    expect(executor.requests.length).toBe(before + 1);
    expect(await row(foreignId)).toMatchObject({
      stage: "created",
      lastClass: "done-elsewhere",
      openOperationId: null,
    });
    const creation = (await journal.listOperations({ kind: "dispute-creation" })).at(-1)!;
    expect(creation.status).toBe("completed");
    expect(await journal.listTransactions({ operationId: creation.id })).toEqual([
      expect.objectContaining({ status: "failed" }),
    ]);

    await ruleAndRelay(pending.hash, 1n);
    executor.before = async (request) => {
      const raced = await send(stack.foreign, stack.accounts.other, request.to, request.data);
      expect(raced.status).toBe("success");
    };
    await foreignLoop.tick(ctx());
    executor.before = null;
    expect(executor.requests.length).toBe(before + 2);
    expect(await row(foreignId)).toMatchObject({ stage: "done", lastClass: "done-elsewhere", openOperationId: null });
    expect((await journal.listOperations({ kind: "ruling-execution" })).at(-1)!.status).toBe("completed");
    expect(await journal.listOperations({ status: "attention" })).toEqual([]);
    expect(notifier.sent).toEqual([]);
  });

  it("waits for funds on InsufficientFunds, publishes the demand, and creates once funded", async () => {
    const balance = await homeBalance();
    await call(stack.home, stack.accounts.governor, stack.contracts.homeGateway, homeGatewayAbi, "withdraw", [
      stack.accounts.governor,
      balance,
    ]);
    const ruler = testContract("KlerosCoreRuler");
    const cost = await read<bigint>(stack.home, stack.contracts.ruler, ruler.abi, "arbitrationCost", [
      LIGHTBULB_EXTRA_DATA,
    ]);
    expect(cost).toBe(stack.feeForJuror * MIN_JURORS);
    const { foreignId } = await requestAndRelay();
    const before = executor.requests.length;
    await cycle();
    await cycle();
    expect(executor.requests.length).toBe(before);
    expect(await row(foreignId)).toMatchObject({ stage: "waiting-funds", lastClass: "insufficient-funds" });
    expect(await summary()).toMatchObject({ waitingFunds: { count: 1, demandWei: cost, pastDeadline: 0 } });
    expect(notifier.sent.map((sent) => sent.severity)).toEqual(["warning"]);
    expect(await journal.listOperations({ status: "attention" })).toEqual([]);

    await send(stack.home, stack.accounts.governor, stack.contracts.homeGateway, "0x", { value: balance });
    await cycle();
    expect(executor.requests.length).toBe(before + 1);
    expect(await row(foreignId)).toMatchObject({ stage: "created", openOperationId: null });
    expect(await summary()).toMatchObject({ waitingFunds: { count: 0, demandWei: 0n } });
    expect(notifier.sent).toHaveLength(1);
    gasUsed.createReceivedDispute!.push((await row(foreignId)).gas.create.gasUsed);
  });

  it("gives a reverting arbitrable up after maxAttempts with one warning", async () => {
    const { foreignId } = await requestAndRelay();
    await cycle();
    const created = await row(foreignId);
    expect(created.stage).toBe("created");
    await ruleAndRelay(created.hash, 1n);
    const code = await anvil.rpc<Hex>("eth_getCode", [stack.contracts.lightbulb, "latest"]);
    await anvil.rpc("anvil_setCode", [stack.contracts.lightbulb, REVERTING_RUNTIME]);
    const sent = notifier.sent.length;
    const before = executor.requests.length;
    try {
      for (let i = 0; i < 7; i++) {
        await foreignLoop.tick(ctx());
        clock.offsetMs += HOUR_MS; // past each backoff (at most backoff.maxMs)
      }
      const parked = await row(foreignId);
      expect(parked).toMatchObject({ stage: "parked", lastClass: "arbitrable-reverted" });
      expect(parked.attempts.execute).toBe(5);
      expect(parked.parkedReason).toMatch(/^execute: /);
      // Pre-simulated each time: nothing reached the executor, no gas spent.
      expect(executor.requests.length).toBe(before);
      expect(alertsSince(sent).map((entry) => [entry.severity, entry.title])).toEqual([
        ["warning", `executeRuling for dispute #${foreignId} of ${PAIR} given up`],
      ]);
    } finally {
      await anvil.rpc("anvil_setCode", [stack.contracts.lightbulb, code]);
    }
    // Someone executes it once the arbitrable accepts it: the slow re-check closes the row.
    await send(
      stack.foreign,
      stack.accounts.other,
      stack.contracts.foreignGateway,
      encodeFunctionData({ abi: foreignGatewayAbi, functionName: "executeRuling", args: [foreignId] })
    );
    clock.offsetMs += 6 * HOUR_MS;
    await foreignLoop.tick(ctx());
    expect((await row(foreignId)).stage).toBe("done");
  });

  it("fails a dispute whose final create the court reverts past its timeout, then refunds", async () => {
    const ruler = testContract("KlerosCoreRuler");
    const setMode = (functionName: string, args: readonly unknown[]) =>
      call(stack.home, stack.accounts.ruler, stack.contracts.ruler, ruler.abi, functionName, [
        stack.contracts.homeGateway,
        ...args,
      ]);
    // A ruler in automatic mode rules inside createDispute: a court-side revert of the create (DisputeDoesNotExist
    // with the dispute received), which qualifies for the failure once past the deadline.
    await setMode("changeRulingModeToAutomaticPreset", [1n, false, false]);
    try {
      const owner = stack.accounts.requester;
      const bulb = await isOn(owner);
      const { foreignId } = await requestAndRelay(owner);
      const before = executor.requests.length;
      const sent = notifier.sent.length;
      await cycle();
      expect(await row(foreignId)).toMatchObject({ stage: "received", lastClass: "court-reverted" });
      const hash = (await row(foreignId)).hash;
      const timeout = await read<bigint>(stack.home, stack.contracts.homeGateway, homeGatewayAbi, "creationTimeout");
      const homeGateway = new HomeDisputeGatewayAdapter(PAIR, chain, stack.contracts.homeGateway);
      // Before the deadline, its simulation reverts with data (CreationTimeoutNotPassed).
      const failureRequest = homeGateway.sendCreationFailureTx(hash);
      await expect(chain.estimateGas(failureRequest, stack.accounts.bot)).rejects.toThrow(/revertData=/);

      // Past the deadline by the bot's clock only: the chain says not yet, so nothing is failed.
      clock.offsetMs += Number(timeout) * 1000;
      await cycle();
      expect((await row(foreignId)).stage).toBe("received");
      expect(executor.requests.length).toBe(before);
      // And on chain time: the final create still reverts for the court, the guards hold, the failure is sent.
      await anvil.rpc("evm_increaseTime", [Number(timeout)]);
      await anvil.rpc("evm_mine");
      clock.offsetMs += HOUR_MS;
      await cycle();
      expect(executor.requests.length).toBe(before + 1);
      expect(executor.requests.at(-1)!.data!.startsWith(SEND_CREATION_FAILURE_SELECTOR)).toBe(true);
      const failed = await row(foreignId);
      expect(failed).toMatchObject({ stage: "creation-failed", homeCreationFailed: true, openOperationId: null });
      expect(await homeState(hash)).toMatchObject({ created: false, creationFailed: true });
      const failureOp = (await journal.listOperations({ kind: "creation-failure" }))[0]!;
      expect(failureOp).toMatchObject({ status: "completed", scopes: [{ kind: "gas", chainId: CHAIN_ID }] });
      const failureTx = (await journal.listTransactions({ operationId: failureOp.id }))[0]!;
      expect(failureTx.idempotencyKey).toMatch(/:step:failure:a1$/);
      const failureReceipt = await stack.home.client.getTransactionReceipt({ hash: failureTx.hash! });
      expect(failed.gas.failure).toEqual({
        gasUsed: failureReceipt.gasUsed,
        spentWei: failureReceipt.gasUsed * failureReceipt.effectiveGasPrice,
      });
      gasUsed.sendCreationFailure!.push(failureReceipt.gasUsed);

      // The test is the Yaru relayer: it carries the failure to the ForeignGateway, which records it.
      const messages = dispatchedMessages(failureReceipt, stack.contracts.homeYaho);
      expect(messages).toHaveLength(1);
      const [delivered] = await stack.deliverForeign(messages);
      const [received] = parseEventLogs({
        abi: foreignGatewayAbi,
        eventName: "CreationFailureReceived",
        logs: delivered!.logs,
      });
      expect(received!.args).toMatchObject({ _disputeID: foreignId, _disputeHash: hash });

      // The bot executes it: the lightbulb's onDisputeCreationFailed runs and the refund is pending.
      await cycle();
      expect(executor.requests.length).toBe(before + 2);
      const owed = await row(foreignId);
      expect(owed).toMatchObject({
        stage: "refund-owed",
        ruled: true,
        foreignCreationFailed: true,
        executed: true,
        refundPending: true,
      });
      const pending = await read<Hex>(
        stack.foreign,
        stack.contracts.foreignGateway,
        foreignGatewayAbi,
        "pendingRefunds",
        [foreignId]
      );
      expect(pending).toBe(hash);
      const executeOp = (await journal.listOperations({ kind: "ruling-execution" })).at(-1)!;
      const executeTx = (await journal.listTransactions({ operationId: executeOp.id }))[0]!;
      const executeReceipt = await stack.foreign.client.getTransactionReceipt({ hash: executeTx.hash! });
      const [closed] = parseEventLogs({
        abi: lightbulb.abi,
        eventName: "LightbulbRequestFailed",
        logs: executeReceipt.logs,
      }) as unknown as Array<{ args: { _owner: Address; _disputeID: bigint } }>;
      expect(closed!.args._owner.toLowerCase()).toBe(owner.toLowerCase());
      expect(closed!.args._disputeID).toBe(foreignId);
      expect(await isOn(owner)).toBe(bulb); // closed without switching
      expect(owed.gas.execute).toEqual({
        gasUsed: executeReceipt.gasUsed,
        spentWei: executeReceipt.gasUsed * executeReceipt.effectiveGasPrice,
      });
      expect(alertsSince(sent)).toEqual([]);
      expect(await journal.listOperations({ status: "attention" })).toEqual([]);
    } finally {
      await setMode("changeRulingModeToManual", []);
    }
  });

  it("never fails a dispute short of funds past its timeout, and creates it once funded", async () => {
    const balance = await homeBalance();
    await call(stack.home, stack.accounts.governor, stack.contracts.homeGateway, homeGatewayAbi, "withdraw", [
      stack.accounts.governor,
      balance,
    ]);
    const { foreignId } = await requestAndRelay();
    const before = executor.requests.length;
    const sent = notifier.sent.length;
    await cycle();
    expect(await row(foreignId)).toMatchObject({ stage: "waiting-funds", lastClass: "insufficient-funds" });
    const timeout = await read<bigint>(stack.home, stack.contracts.homeGateway, homeGatewayAbi, "creationTimeout");
    await anvil.rpc("evm_increaseTime", [Number(timeout) + 3_600]);
    await anvil.rpc("evm_mine");
    clock.offsetMs += Number(timeout) * 1000 + 2 * HOUR_MS;
    await cycle();
    await cycle();
    expect(await row(foreignId)).toMatchObject({ stage: "waiting-funds", lastClass: "insufficient-funds" });
    expect(await summary()).toMatchObject({ waitingFunds: { count: 1, pastDeadline: 1 } });
    // The chain would accept the failure (its simulation passes), but funding never fails a dispute.
    const homeGateway = new HomeDisputeGatewayAdapter(PAIR, chain, stack.contracts.homeGateway);
    const hash = (await row(foreignId)).hash;
    await chain.estimateGas(homeGateway.sendCreationFailureTx(hash), stack.accounts.bot);
    expect(executor.requests.length).toBe(before);
    expect((await homeState(hash)).creationFailed).toBe(false);
    expect(alertsSince(sent).map((entry) => [entry.severity, entry.dedupKey])).toEqual([
      ["warning", `dispute:${PAIR}:waiting-funds`],
      ["critical", `dispute:${PAIR}:waiting-funds-overdue`],
    ]);

    // Creation stays possible past the deadline: funded, the final attempt passes and the bot creates it.
    await send(stack.home, stack.accounts.governor, stack.contracts.homeGateway, "0x", { value: balance });
    clock.offsetMs += HOUR_MS;
    await cycle();
    expect(executor.requests.length).toBe(before + 1);
    expect(executor.requests.at(-1)!.data!.startsWith(CREATE_RECEIVED_DISPUTE_SELECTOR)).toBe(true);
    expect(await row(foreignId)).toMatchObject({ stage: "created", openOperationId: null });
    expect(await homeState(hash)).toMatchObject({ created: true, creationFailed: false });
    expect(await summary()).toMatchObject({ waitingFunds: { count: 0 }, failureDue: 0 });
  });

  it("raises one critical for an unknown delivery and never services it", async () => {
    // A message that passed the threshold at home without coming from the ForeignGateway: forged here by pointing the
    // HomeGateway's yaru at the relayer EOA for one call.
    const { messages } = await stack.requestSwitch();
    const real: YahoMessage = messages[0]!;
    const forged = { ...decodeDisputeMessage(real.data), foreignDisputeID: 99n, externalDisputeID: 99n };
    const { governor, relayer } = stack.accounts;
    await call(stack.home, governor, stack.contracts.homeGateway, homeGatewayAbi, "changeYaru", [relayer]);
    await call(stack.home, relayer, stack.contracts.homeGateway, homeGatewayAbi, "onMessage", [
      real.messageId + 1000n,
      BigInt(CHAIN_ID),
      stack.contracts.foreignGateway,
      real.threshold,
      real.adapters,
      encodeDisputeMessage(forged),
    ]);
    await call(stack.home, governor, stack.contracts.homeGateway, homeGatewayAbi, "changeYaru", [
      stack.contracts.homeYaru,
    ]);
    await stack.deliverHome(messages); // the real one, for contrast
    const sent = notifier.sent.length;
    const before = executor.requests.length;
    await cycle();
    await cycle();
    const critical = notifier.sent.slice(sent).filter((entry) => entry.severity === "critical");
    expect(critical).toHaveLength(1);
    expect(critical[0]!.title).toContain("Unknown dispute");
    expect((await summary()).unknownDeliveries).toBe(1);
    // Only the real dispute was created.
    expect(executor.requests.length).toBe(before + 1);
    const forgedHash = computeDisputeHash(forged, BigInt(CHAIN_ID), stack.contracts.foreignGateway);
    const rows = await journal.listDisputes({ pairId: PAIR });
    expect(rows.some((entry) => entry.hash.toLowerCase() === forgedHash.toLowerCase())).toBe(false);
    expect(rows.at(-1)).toMatchObject({ stage: "created" });
  });

  it("reads again a delivery a lagging getLogs backend left out, and creates it", async () => {
    // The bot's getLogs answers as a backend at the block before the delivery would: the logs up to it, no error.
    const getLogs = chain.getLogs.bind(chain);
    let lagHead: bigint | null = null;
    chain.getLogs = (async (address, event, fromBlock, toBlock) => {
      const last = lagHead !== null && lagHead < toBlock ? lagHead : toBlock;
      return last < fromBlock ? [] : getLogs(address, event, fromBlock, last);
    }) as typeof chain.getLogs;
    try {
      const sent = notifier.sent.length;
      const before = executor.requests.length;
      const { foreignId } = await requestAndRelay();
      const delivery = await stack.home.client.getBlockNumber();
      lagHead = delivery - 1n;
      await cycle();
      expect(await row(foreignId)).toMatchObject({ stage: "received", lastClass: "no-message", message: null });
      expect(await journal.getDisputeCursor(PAIR, "home-log")).toBe(delivery + 1n);
      lagHead = null;
      // A block a second later: the scan has passed the delivery's time, and goes back to its first block.
      await anvil.rpc("evm_increaseTime", [1]);
      await anvil.rpc("evm_mine");
      await cycle();
      expect(await journal.getDisputeCursor(PAIR, "home-log")).toBeLessThanOrEqual(delivery);
      await cycle();
      expect(await row(foreignId)).toMatchObject({ stage: "created", homeCreated: true, lastClass: "confirmed" });
      expect((await row(foreignId)).message).toMatchObject({ blockNumber: delivery });
      expect(executor.requests.length).toBe(before + 1);
      // The bot's clock is hours ahead of the chain's by now (the earlier tests moved it), so the delivery is listed.
      expect(alertsSince(sent).map((entry) => [entry.severity, entry.title])).toEqual([
        ["warning", `Dispute #${foreignId} of ${PAIR}: the log scan missed its delivery`],
      ]);
    } finally {
      chain.getLogs = getLogs;
    }
  });

  it("keeps the ledger audit green and the measured gas under the default caps", async () => {
    const sent = notifier.sent.length;
    await auditLedger();
    const [native] = await journal.observations(`ledger:${CHAIN_ID}:native`);
    expect(native!.value).toMatchObject({ state: "ok" });
    expect(notifier.sent.length).toBe(sent);
    // Every booked gas record is the sum of its dispute's mined receipts for that call, each booked once: gasUsed,
    // and gasUsed times effectiveGasPrice.
    const kinds = { create: "dispute-creation", execute: "ruling-execution", failure: "creation-failure" } as const;
    const receipts = new Map<string, { gasUsed: bigint; spentWei: bigint }>();
    let mined = 0;
    for (const [action, kind] of Object.entries(kinds)) {
      for (const operation of await journal.listOperations({ kind })) {
        const { foreignId } = operation.payload as { foreignId: bigint | string };
        const key = `${BigInt(foreignId)}:${action}`;
        const sum = receipts.get(key) ?? { gasUsed: 0n, spentWei: 0n };
        for (const tx of await journal.listTransactions({ operationId: operation.id })) {
          if (tx.status !== "confirmed" && tx.status !== "reverted") continue;
          const receipt = await stack.home.client.getTransactionReceipt({ hash: tx.hash! });
          sum.gasUsed += receipt.gasUsed;
          sum.spentWei += receipt.gasUsed * receipt.effectiveGasPrice;
          mined += 1;
        }
        receipts.set(key, sum);
      }
    }
    expect(mined).toBeGreaterThan(0);
    for (const entry of await journal.listDisputes({ pairId: PAIR })) {
      for (const action of ["create", "execute", "failure"] as const) {
        const expected = receipts.get(`${entry.foreignId}:${action}`) ?? { gasUsed: 0n, spentWei: 0n };
        expect(entry.gas[action], `dispute #${entry.foreignId} ${action}`).toEqual(expected);
      }
    }
    // The measured gas, recorded in src/dispute/README.md (KlerosCoreRuler in manual mode, 2 oracles, threshold 2).
    // The default caps leave room for the executor's 20% buffer (the lane's soft cap, `bufferedGas`) and a real court.
    // The earlier tests of this file fill the measurements: each call must have some.
    const caps = pairDisputeConfigSchema.parse({}).gasCaps;
    for (const call of ["createReceivedDispute", "executeRuling", "sendCreationFailure"] as const) {
      expect(gasUsed[call]!.length, call).toBeGreaterThan(0);
      for (const used of gasUsed[call]!) expect(bufferedGas(used, 20), call).toBeLessThan(caps[call]);
    }
    if (process.env.DISPUTE_GAS_REPORT) {
      console.info(
        "dispute lane gas",
        JSON.stringify(gasUsed, (_, value) => (typeof value === "bigint" ? `${value}` : value))
      );
    }
  });
});
