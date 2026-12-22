import { decodeFunctionData, encodeAbiParameters, encodeErrorResult, slice, toFunctionSelector, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { foreignGatewayAbi, homeGatewayAbi } from "../contracts/abi";
import type { DisputeRecord, JsonValue, Notification, TxRequest } from "../domain";
import {
  computeDisputeHash,
  CREATE_RECEIVED_DISPUTE_SELECTOR,
  decodeDisputeMessage,
  encodeDisputeMessage,
} from "../gateway/disputeMessage";
import { withBuffer } from "../platform/executor/executor";
import { ABORTED, GAS_CAP, GAS_RESERVE, type SubmitOptions, type SubmitOutcome } from "../ports";
import {
  EXAMPLE_ADDRESSES,
  exampleConfig,
  fakeHash,
  FakeForeignDisputeGateway,
  FakeHomeDisputeGateway,
  makeFakePorts,
  type FakeForeignDispute,
  type FakePorts,
} from "../testing";
import { createDisputeLoops } from "./index";
import { bufferedGas, MAX_RECHECKS, submitKey, UNCONFIRMED, WAITING_FUNDS_REMINDER_MS } from "./loop";

const PAIR = "usdc-home";
const GAS_PRICE = 3n * 10n ** 9n;
const CREATE_GAS = 250_000n;
const EXECUTE_GAS = 90_000n;
const FAILURE_GAS = 300_000n;
const COST = 10n ** 17n;
const DAY_MS = 86_400_000;

/**
 * The pair's home reporter route (oracle 0's reporter) and its reporter lane observation, in the shape
 * `src/reporter/loop.ts` `recordCapacity` writes.
 */
const ROUTE_KEY = "reporter:home->usdc-home";
const READY_ROUTE = {
  routeId: "home->usdc-home",
  pairId: "usdc-home",
  chainId: 1003,
  reporter: EXAMPLE_ADDRESSES.reporterHomeToUsdc,
  balance: 10n ** 17n,
  lowWater: 10n ** 16n,
  target: 5n * 10n ** 16n,
  costPerMessage: 10n ** 15n,
  holding: 0n,
  suspended: false,
  reason: null,
  openOperation: null,
};
/** Oracle 1's home reporter: no route of the topology serves it. */
const UNROUTED_REPORTER = "0x00000000000000000000000000000000000000e1";

const toJson = (value: unknown) => value as JsonValue;
const revertError = (data: Hex | "none") => new Error(`Execution reverted for an unknown reason. revertData=${data}`);
/** A revert with no data: `ChainClient` writes `revertData=none`. */
const NO_DATA = "none";
/** Revert data shorter than a selector: it decodes as nothing (`malformed`). */
const MALFORMED: Hex = "0x1234";
const hgError = (errorName: string, args?: readonly unknown[]) =>
  encodeErrorResult({ abi: homeGatewayAbi, errorName, args } as never);
const fgError = (errorName: string) => encodeErrorResult({ abi: foreignGatewayAbi, errorName } as never);
/** `Error(string)`: a court-side or arbitrable revert with a reason. */
const errorString = (text: string): Hex => `0x08c379a0${encodeAbiParameters([{ type: "string" }], [text]).slice(2)}`;

/**
 * The two gateways' contract logic, enough for the lane: the pre-simulation (`estimateGas`) and the executor's own
 * simulation answer from it, and a confirmed submit applies the call's effect and leaves a receipt.
 */
class World {
  homeBalance = 10n ** 18n;
  /**
   * A court-side revert of `arbitrator.arbitrationCost`: on chain it comes before the HomeGateway's balance check, so
   * it wins over `InsufficientFunds` (HomeGateway.sol `createReceivedDispute`).
   */
  costRevert: Hex | null = null;
  /**
   * A court-side revert of `arbitrator.createDispute` (after the HomeGateway's own checks, the balance check included);
   * `none`: no revert data.
   */
  createRevert: Hex | "none" | null = null;
  /** The create's simulation alone throws a transport error (no revert data). */
  createTransport = false;
  /** The arbitrable's revert inside `executeRuling`. */
  executeRevert: Hex | null = null;
  executeGas = EXECUTE_GAS;
  createGas = CREATE_GAS;
  /** Runs inside a submit before the executor simulates: someone else's transaction lands first. */
  beforeSubmit: ((request: TxRequest) => void) | null = null;
  /** Answers a submit instead of the simulation (pending, replaced, a refusal...); null: simulate. */
  outcome: ((request: TxRequest, options: SubmitOptions) => SubmitOutcome | null) | null = null;
  /**
   * `sendCreationFailure`'s simulation: `dispatch` reverts with no data past the timeout check (a bridge reporter short
   * of its fee); `stripped` is a node that drops every revert's data, the timeout check's included; `malformed` is a
   * node that cuts every revert's data to two bytes, the timeout check's included.
   */
  failureRevert: "dispatch" | "stripped" | "malformed" | null = null;
  failureGas = FAILURE_GAS;
  /** Every simulation throws a transport error (no revert data): a rate limit, a timeout. */
  rpcDown = false;
  private block = 2000n;

  constructor(private readonly h: Pick<Harness, "home" | "foreign" | "ports">) {}

  private isHome(request: TxRequest): boolean {
    return request.to.toLowerCase() === this.h.home.address.toLowerCase();
  }

  /** The gas of the call, or the revert it throws, as `ChainClient.estimateGas` would. */
  simulate(request: TxRequest): bigint {
    const { home, foreign, ports } = this.h;
    if (this.rpcDown) throw new Error("HTTP request failed. Status: 429");
    if (this.isHome(request)) {
      const { functionName, args } = decodeFunctionData({ abi: homeGatewayAbi, data: request.data! });
      if (functionName === "createReceivedDispute") {
        const message = decodeDisputeMessage(slice(request.data!, 4));
        const hash = computeDisputeHash(message, home.foreignChainId, home.foreignGateway);
        const state = home.received.get(hash.toLowerCase());
        if (!state || state.receivedAt === 0n) throw revertError(hgError("DisputeDoesNotExist"));
        if (state.created) throw revertError(hgError("DisputeAlreadyCreated"));
        if (state.creationFailed) throw revertError(hgError("CreationFailureAlreadySent"));
        if (this.createTransport) throw new Error("The request took too long to respond.");
        // `arbitrationCost`, then the balance check, then `createDispute`.
        if (this.costRevert) throw revertError(this.costRevert);
        if (this.homeBalance < COST) throw revertError(hgError("InsufficientFunds", [COST, this.homeBalance]));
        if (this.createRevert) throw revertError(this.createRevert);
        return this.createGas;
      }
      if (functionName === "sendCreationFailure") {
        const state = home.received.get((args![0] as Hex).toLowerCase());
        const now = BigInt(Math.floor(ports.clock.now().getTime() / 1000));
        const data = (reason: Hex) =>
          this.failureRevert === "stripped" ? NO_DATA : this.failureRevert === "malformed" ? MALFORMED : reason;
        // `_pendingDispute`, then the timeout check, then the dispatch.
        if (!state || state.receivedAt === 0n) throw revertError(data(hgError("DisputeDoesNotExist")));
        if (state.created) throw revertError(data(hgError("DisputeAlreadyCreated")));
        if (state.creationFailed) throw revertError(data(hgError("CreationFailureAlreadySent")));
        if (now < state.receivedAt + home.creationTimeoutValue) {
          throw revertError(data(hgError("CreationTimeoutNotPassed")));
        }
        if (this.failureRevert === "malformed") throw revertError(MALFORMED);
        if (this.failureRevert) throw revertError(NO_DATA);
        return this.failureGas;
      }
      throw new Error(`World: unexpected home call ${functionName}`);
    }
    const { functionName, args } = decodeFunctionData({ abi: foreignGatewayAbi, data: request.data! });
    if (functionName !== "executeRuling") throw new Error(`World: unexpected foreign call ${functionName}`);
    const dispute = foreign.disputes.get(args![0] as bigint);
    if (!dispute) throw revertError(fgError("DisputeDoesNotExist"));
    if (!dispute.data.ruled) throw revertError(fgError("RulingNotReceived"));
    if (dispute.ruling.executed) throw revertError(fgError("RulingAlreadyExecuted"));
    if (this.executeRevert) throw revertError(this.executeRevert);
    return this.executeGas;
  }

  /** The call's effect, as a mined transaction. */
  apply(request: TxRequest): void {
    const { home, foreign } = this.h;
    if (this.isHome(request)) {
      const { functionName, args } = decodeFunctionData({ abi: homeGatewayAbi, data: request.data! });
      if (functionName === "sendCreationFailure") {
        home.update(args![0] as Hex, { creationFailed: true });
        return;
      }
      const message = decodeDisputeMessage(slice(request.data!, 4));
      home.update(computeDisputeHash(message, home.foreignChainId, home.foreignGateway), { created: true });
      this.homeBalance -= COST;
      return;
    }
    const { args } = decodeFunctionData({ abi: foreignGatewayAbi, data: request.data! });
    foreign.execute(args![0] as bigint);
  }

  /** The executor: its own simulation, then a confirmed transaction with a receipt. */
  submit(request: TxRequest, options: SubmitOptions): SubmitOutcome {
    this.beforeSubmit?.(request);
    const scripted = this.outcome?.(request, options);
    if (scripted) return scripted;
    let gas: bigint;
    try {
      gas = this.simulate(request);
    } catch (error) {
      return { status: "failed", error: `execution reverted ${(error as Error).message.split(". ")[1]}` };
    }
    if (options.maxGas !== undefined && withBuffer(gas, 20) > options.maxGas) {
      return { status: "failed", error: `gas-cap: ${gas} above ${options.maxGas} revertData=none` };
    }
    this.apply(request);
    return this.confirm(request, options.idempotencyKey, gas);
  }

  confirm(request: TxRequest, key: string, gasUsed: bigint): SubmitOutcome {
    const hash = fakeHash(key);
    const chain = this.h.ports.chains.get(request.chainId)!;
    const blockNumber = ++this.block;
    chain.receipts.set(hash, {
      hash,
      blockNumber,
      status: "success",
      gasUsed,
      effectiveGasPrice: GAS_PRICE,
      from: this.h.ports.executor.signer,
      to: request.to,
    });
    return { status: "confirmed", hash, blockNumber, gasUsed };
  }
}

interface Harness {
  ports: FakePorts;
  home: FakeHomeDisputeGateway;
  foreign: FakeForeignDisputeGateway;
  world: World;
  tickForeign(): Promise<Awaited<ReturnType<import("../domain").Loop["tick"]>>>;
  tickHome(): Promise<Awaited<ReturnType<import("../domain").Loop["tick"]>>>;
  /** One foreign tick, then one home tick. */
  tick(): Promise<void>;
  row(foreignId: bigint): Promise<DisputeRecord>;
  summary(): Promise<Record<string, unknown>>;
  /** A dispute created and relayed on the ForeignGateway and delivered to the HomeGateway. */
  dispute(input?: Parameters<FakeForeignDisputeGateway["createDispute"]>[0]): FakeForeignDispute;
  /** A new lane over the same journal (a restart). */
  restart(): Harness;
}

function setup(
  pairConfig: Record<string, unknown> = {},
  dispute: Record<string, unknown> = {},
  options: { route?: Record<string, unknown> | null } = {}
): Harness {
  const config = exampleConfig({
    dispute: { ...dispute, pairs: { [PAIR]: { enabled: true, homeStartBlock: 0, confirmations: 1, ...pairConfig } } },
  } as never);
  const ports = makeFakePorts(config);
  const pair = config.topology.pairs.find((candidate) => candidate.id === PAIR)!;
  const foreign = new FakeForeignDisputeGateway(PAIR, pair.foreignChainId, pair.foreignGateway);
  const home = new FakeHomeDisputeGateway(
    PAIR,
    pair.homeChainId,
    pair.homeGateway,
    BigInt(pair.foreignChainId),
    pair.foreignGateway
  );
  // Creation-failure guards b and c hold unless a test says otherwise: both default oracles have a home reporter,
  // oracle 0's is the pair's home route (ready by the reporter lane's observation), oracle 1's no route serves.
  home.reporters.set(0n, EXAMPLE_ADDRESSES.reporterHomeToUsdc);
  home.reporters.set(1n, UNROUTED_REPORTER);
  const route = options.route === undefined ? READY_ROUTE : options.route;
  if (route) void ports.journal.recordObservation(ROUTE_KEY, toJson(route), ports.clock.now()); // written at once
  return build(ports, home, foreign);
}

function build(ports: FakePorts, home: FakeHomeDisputeGateway, foreign: FakeForeignDisputeGateway): Harness {
  const harness = { ports, home, foreign } as Harness;
  const world = new World(harness);
  harness.world = world;
  for (const chain of ports.chains.values()) chain.estimate = (request) => world.simulate(request);
  ports.executor.script(
    () => true,
    (request, options) => world.submit(request, options)
  );
  const loops = createDisputeLoops(ports, {
    gateways: { home: new Map([[PAIR, home]]), foreign: new Map([[PAIR, foreign]]) },
  });
  const loop = (suffix: string) => loops.find((candidate) => candidate.id === `dispute:${PAIR}:${suffix}`)!;
  const ctx = () => ({ now: ports.clock.now(), signal: new AbortController().signal });
  harness.tickForeign = () => loop("foreign").tick(ctx());
  harness.tickHome = () => loop("home").tick(ctx());
  harness.tick = async () => {
    await harness.tickForeign();
    await harness.tickHome();
  };
  harness.row = async (foreignId) => (await ports.journal.getDispute(PAIR, foreignId))!;
  harness.summary = async () =>
    (await ports.journal.observations(`dispute:${PAIR}`)).find((entry) => entry.key === `dispute:${PAIR}`)!
      .value as Record<string, unknown>;
  harness.dispute = (input) => {
    const created = foreign.createDispute(input);
    if (created.data.relayed) {
      const nowS = BigInt(Math.floor(ports.clock.now().getTime() / 1000));
      home.deliver(created.message, { receivedAt: nowS, blockNumber: 990n });
    }
    return created;
  };
  harness.restart = () => {
    // A restarted process: a new lane and executor script over the same journal and chains.
    const next = build(ports, home, foreign);
    return next;
  };
  return harness;
}

/**
 * The pair's warning for disputes it has not moved for `stallAlertMs` (one key per warning, from this prefix): tests of
 * the other alerts leave it out.
 */
const STALLED_KEY = `dispute:${PAIR}:stalled:`;
const isStalled = (sent: Notification) => sent.dedupKey.startsWith(STALLED_KEY);
/** What the notifier received, the pair's stalled-disputes warning left out; `severity` keeps only that severity. */
const alerts = (h: Pick<Harness, "ports">, severity?: Notification["severity"]) =>
  h.ports.notifier.sent.filter((sent) => !isStalled(sent) && (!severity || sent.severity === severity));

const callsTo = (h: Harness, functionName: string) =>
  h.ports.executor.submissions.filter((submission) => {
    const abi =
      submission.request.to.toLowerCase() === h.home.address.toLowerCase() ? homeGatewayAbi : foreignGatewayAbi;
    return decodeFunctionData({ abi, data: submission.request.data! }).functionName === functionName;
  });

describe("bufferedGas", () => {
  it("is the executor's own gas-limit buffer, so the soft cap and maxGas agree", () => {
    for (const estimate of [0n, 1n, 21_000n, 99_999n, 250_001n]) {
      for (const percent of [0, 1, 20, 33, 200])
        expect(bufferedGas(estimate, percent)).toBe(withBuffer(estimate, percent));
    }
  });

  it("names each attempt's key after its operation, call and attempt", () => {
    expect(submitKey("op-1", "create", 3)).toBe("op:op-1:step:create:a3");
  });
});

describe("dispute lane: discovery", () => {
  it("probes foreign IDs from 1 at a confirmed block, stops at the first gap and resumes from the cursor", async () => {
    const h = setup({ maxProbePerTick: 2, confirmations: 3 });
    h.ports.chains.get(1001)!.blockNumber = 500n;
    for (let i = 0; i < 3; i++) h.dispute();
    await h.tickForeign();
    expect((await h.ports.journal.listDisputes({ pairId: PAIR })).map((row) => row.foreignId)).toEqual([1n, 2n]);
    expect(await h.ports.journal.getDisputeCursor(PAIR, "probe")).toBe(3n);
    // Read at head - confirmations + 1 (the head counts as one).
    expect(h.foreign.reads.filter((read) => read.method === "disputeHash").map((read) => read.blockNumber)).toContain(
      498n
    );
    await h.tickForeign();
    await h.tickForeign();
    expect((await h.ports.journal.listDisputes({ pairId: PAIR })).map((row) => row.foreignId)).toEqual([1n, 2n, 3n]);
    expect(await h.ports.journal.getDisputeCursor(PAIR, "probe")).toBe(4n);
    expect((await h.row(1n)).stage).toBe("awaiting-delivery");
  });

  it("records a dispute its arbitrable has not relayed as not-relayed, and follows it once relayed", async () => {
    const h = setup();
    const dispute = h.dispute({ relayed: false });
    await h.tickForeign();
    expect((await h.row(1n)).stage).toBe("not-relayed");
    dispute.data.relayed = true;
    h.home.deliver(dispute.message, { receivedAt: 1_767_225_600n, blockNumber: 995n });
    // The scan stores the message and wakes the row before its hourly re-read.
    await h.tickHome();
    expect((await h.row(1n)).message).not.toBeNull();
    expect((await h.row(1n)).nextCheckAt).toBeNull();
    await h.tickForeign();
    expect((await h.row(1n)).stage).toBe("awaiting-delivery");
  });

  it("stores each delivered message with its locator, scanning in chunks up to the confirmed block", async () => {
    const h = setup({ logChunkBlocks: 400, confirmations: 2 });
    h.dispute();
    await h.tickForeign();
    await h.tickHome();
    // Head 1000, confirmations 2: up to block 999, from homeStartBlock 0 in chunks of 400.
    expect(h.home.logQueries.slice(0, 3)).toEqual([
      { fromBlock: 0n, toBlock: 399n },
      { fromBlock: 400n, toBlock: 799n },
      { fromBlock: 800n, toBlock: 999n },
    ]);
    expect(await h.ports.journal.getDisputeCursor(PAIR, "home-log")).toBe(1000n);
    const row = await h.row(1n);
    expect(row.message).toMatchObject({ data: h.home.logs[0]!.message.data, blockNumber: 990n, logIndex: 0 });
  });

  it("stops the scan at a relayed dispute the probe has not reached, and stores it once the probe has", async () => {
    const h = setup({ maxProbePerTick: 1 });
    h.dispute();
    h.dispute();
    await h.tickForeign(); // probes #1 only
    await h.tickHome();
    // Both deliveries are in block 990: the scan waits there for #2.
    expect(await h.ports.journal.getDisputeCursor(PAIR, "home-log")).toBe(990n);
    expect(h.ports.notifier.sent).toEqual([]);
    await h.tickForeign(); // probes #2
    await h.tickHome();
    expect((await h.row(2n)).message).not.toBeNull();
    expect(await h.ports.journal.getDisputeCursor(PAIR, "home-log")).toBe(1001n);
  });

  it("raises one critical per unknown delivery and never services it", async () => {
    const h = setup();
    const forged = h.foreign.createDispute(); // used for its message only
    h.foreign.disputes.delete(forged.foreignId);
    h.home.deliver({ ...forged.message, foreignDisputeID: 99n }, { blockNumber: 980n });
    await h.tick();
    await h.tick();
    const critical = h.ports.notifier.bySeverity("critical");
    expect(critical).toHaveLength(1);
    expect(critical[0]!.title).toContain("Unknown dispute");
    expect(h.ports.executor.submissions).toEqual([]);
    expect(await h.ports.journal.listDisputes({ pairId: PAIR })).toEqual([]);
    expect((await h.summary()).unknownDeliveries).toBe(1);
    // A restart remembers it (the home observation), so no second critical.
    const restarted = h.restart();
    await h.ports.journal.setDisputeCursor(PAIR, "home-log", 0n);
    await restarted.tick();
    expect(h.ports.notifier.bySeverity("critical")).toHaveLength(1);
  });

  it("reads an unknown delivery again once its dispute shows relayed, and creates it, with one warning", async () => {
    const h = setup();
    const dispute = h.foreign.createDispute();
    h.home.deliver(dispute.message, { receivedAt: BigInt(Math.floor(h.ports.clock.now().getTime() / 1000)) });
    // The foreign RPC lags behind the relay when the scan reads the delivery.
    const disputeData = h.foreign.disputeData.bind(h.foreign);
    let lagging = true;
    h.foreign.disputeData = async (hash, block) => {
      const data = await disputeData(hash, block);
      return lagging ? { ...data, relayed: false } : data;
    };
    await h.tickHome();
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.title)).toEqual([
      expect.stringContaining("Unknown dispute"),
    ]);
    expect(await h.ports.journal.getDisputeCursor(PAIR, "home-log")).toBe(1001n);
    lagging = false;
    await h.tickForeign(); // the probe records it, relayed
    await h.tickHome();
    expect(h.ports.notifier.bySeverity("warning").map((sent) => sent.title)).toEqual([
      expect.stringContaining("its unknown delivery is now relayed"),
    ]);
    expect((await h.row(1n)).message).toMatchObject({ data: h.home.logs[0]!.message.data, blockNumber: 1000n });
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect((await h.row(1n)).stage).toBe("created");
    expect(await h.ports.journal.getDisputeCursor(PAIR, "home-log")).toBe(1001n);
    await h.tick();
    expect(h.ports.notifier.sent).toHaveLength(2);
  });

  it("never stores a delivery for a dispute the ForeignGateway has not relayed: one critical", async () => {
    const h = setup();
    const dispute = h.dispute({ relayed: false });
    await h.tickForeign();
    expect((await h.row(1n)).stage).toBe("not-relayed");
    // Delivered at home before its arbitrable relayed it: it did not come from the ForeignGateway.
    h.home.deliver(dispute.message, { receivedAt: 1_767_225_600n, blockNumber: 995n });
    await h.tickHome();
    await h.tickHome();
    expect((await h.row(1n)).message).toBeNull();
    const critical = h.ports.notifier.bySeverity("critical");
    expect(critical).toHaveLength(1);
    expect(critical[0]!.title).toContain("Unknown dispute");
    expect(critical[0]!.body).toContain("dispute #1, which the ForeignGateway has not relayed");
    expect((await h.summary()).unknownDeliveries).toBe(1);
    // Relayed afterwards: it is no longer an unknown delivery; the delivered message is read again (with one
    // warning) and created.
    dispute.data.relayed = true;
    h.ports.clock.advance(3_600_000);
    await h.tickForeign();
    expect(h.ports.executor.submissions).toEqual([]);
    await h.tickHome();
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(h.ports.notifier.bySeverity("critical")).toHaveLength(1);
  });
});

describe("dispute lane: a delivery the log scan missed", () => {
  const HOME_CHAIN = 1003;
  const homeChain = (h: Harness) => h.ports.chains.get(HOME_CHAIN)!;
  const cursor = (h: Harness) => h.ports.journal.getDisputeCursor(PAIR, "home-log");
  const missedWarnings = (h: Harness) => h.ports.notifier.sent.filter((sent) => sent.title.includes("log scan missed"));

  /**
   * The home chain's block times: `perSecond` blocks a second from 10,000 s before the bot clock's start at block 0
   * (several blocks share one timestamp when `perSecond` is above one, as on Arbitrum).
   */
  function homeTimes(h: Harness, perSecond = 1n): (blockNumber: bigint) => bigint {
    const start = BigInt(Math.floor(h.ports.clock.now().getTime() / 1000)) - 10_000n;
    const at = (blockNumber: bigint) => start + blockNumber / perSecond;
    homeChain(h).timestampOf = at;
    return at;
  }

  /**
   * The home `getLogs` backend: while `head` is set, it serves the blocks up to it only, with no error (a
   * load-balanced provider whose `getLogs` backend lags the one that answered the head).
   */
  function lagLogs(h: Harness): { head: bigint | null } {
    const lag: { head: bigint | null } = { head: null };
    const serve = h.home.disputeReceivedLogs.bind(h.home);
    h.home.disputeReceivedLogs = async (fromBlock, toBlock) => {
      const last = lag.head !== null && lag.head < toBlock ? lag.head : toBlock;
      return last < fromBlock ? [] : serve(fromBlock, last);
    };
    return lag;
  }

  /** A dispute relayed, then delivered at home block `blockNumber` at that block's time. */
  function deliverAt(h: Harness, at: (blockNumber: bigint) => bigint, blockNumber: bigint): FakeForeignDispute {
    const dispute = h.foreign.createDispute();
    h.home.deliver(dispute.message, { blockNumber, receivedAt: at(blockNumber) });
    return dispute;
  }

  it("reads again a delivery a lagging getLogs backend left out and creates the dispute, warning once", async () => {
    const h = setup();
    const at = homeTimes(h);
    const lag = lagLogs(h);
    const dispute = deliverAt(h, at, 990n);
    // The getLogs backend is at block 989 while the one that answered the head is at 1000.
    lag.head = 989n;
    await h.tick();
    expect(await cursor(h)).toBe(1001n);
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "no-message", message: null });
    lag.head = null;
    await h.tick();
    // The block before the cursor is later than the delivery: the scan goes back to the first block of its time.
    expect(await cursor(h)).toBe(990n);
    expect(missedWarnings(h)).toEqual([
      expect.objectContaining({
        severity: "warning",
        title: `Dispute #1 of ${PAIR}: the log scan missed its delivery`,
        dedupKey: `dispute:${PAIR}:missed:${dispute.hash}`,
      }),
    ]);
    expect(missedWarnings(h)[0]!.body).toContain("home block 990");
    await h.tick();
    expect((await h.row(1n)).message).toMatchObject({ blockNumber: 990n, data: h.home.logs[0]!.message.data });
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(await h.row(1n)).toMatchObject({ stage: "created", homeCreated: true });
    expect(await cursor(h)).toBe(1001n);
    await h.tick();
    expect(alerts(h)).toHaveLength(1);
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
  });

  it("finds the missed delivery after a restart, from the journal and the chain", async () => {
    const h = setup();
    const at = homeTimes(h);
    const lag = lagLogs(h);
    deliverAt(h, at, 990n);
    lag.head = 989n;
    await h.tick();
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "no-message", message: null });
    lag.head = null;
    const restarted = h.restart();
    await restarted.tick();
    expect(await cursor(h)).toBe(990n);
    await restarted.tick();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(await restarted.row(1n)).toMatchObject({ stage: "created", homeCreated: true });
    expect(missedWarnings(h)).toHaveLength(1);
  });

  it("moves the scan back once per dispute every backoff.maxMs while the backend lags, warning once", async () => {
    const h = setup();
    const at = homeTimes(h);
    const lag = lagLogs(h);
    deliverAt(h, at, 990n);
    lag.head = 989n;
    await h.tick();
    await h.tick();
    expect(await cursor(h)).toBe(990n);
    await h.tick(); // read again, short again
    expect(await cursor(h)).toBe(1001n);
    const restarted = h.restart();
    const reads = homeChain(h).timestampQueries.length;
    for (let i = 0; i < 5; i++) {
      h.ports.clock.advance(60_000);
      await restarted.tick();
    }
    // Inside the interval: no second move, and no timestamp read either (no dispute is due a search).
    expect(await cursor(h)).toBe(1001n);
    expect(homeChain(h).timestampQueries).toHaveLength(reads);
    h.ports.clock.advance(3_600_000);
    lag.head = null;
    await restarted.tick();
    expect(await cursor(h)).toBe(990n);
    await restarted.tick();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(missedWarnings(h)).toHaveLength(1);
    expect(alerts(h)).toHaveLength(1);
  });

  it("leaves alone a delivery in a block the scan has not reached: one timestamp read per tick, no move", async () => {
    const h = setup({ confirmations: 20 }); // the scan reads up to block 981
    const at = homeTimes(h);
    deliverAt(h, at, 990n);
    await h.tick();
    expect(await cursor(h)).toBe(982n);
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "no-message", message: null });
    // Checked before the row had its delivery time: nothing to read.
    expect(homeChain(h).timestampQueries).toEqual([]);
    await h.tick();
    await h.tick();
    expect(homeChain(h).timestampQueries).toEqual([981n, 981n]);
    expect(await cursor(h)).toBe(982n);
    expect(alerts(h)).toEqual([]);
    // The head moves on: the scan reaches the delivery by itself.
    homeChain(h).blockNumber = 1010n;
    await h.tick();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(alerts(h)).toEqual([]);
  });

  it("leaves alone a delivery in a later block of the same second as the last block scanned", async () => {
    const h = setup({ confirmations: 12 }); // the scan reads up to block 989
    const at = homeTimes(h, 4n); // four blocks a second: 988 to 991 share one timestamp
    expect(at(991n)).toBe(at(989n));
    deliverAt(h, at, 991n);
    await h.tick();
    await h.tick();
    await h.tick();
    expect(await cursor(h)).toBe(990n);
    expect(homeChain(h).timestampQueries).toEqual([989n, 989n]);
    expect(alerts(h)).toEqual([]);
    homeChain(h).blockNumber = 1010n;
    await h.tick();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(alerts(h)).toEqual([]);
  });

  it("never moves the scan before homeStartBlock: a delivery before it waits, with no warning", async () => {
    const h = setup({ homeStartBlock: 995 });
    const at = homeTimes(h);
    deliverAt(h, at, 990n);
    await h.tick();
    await h.tick();
    expect(await cursor(h)).toBe(1001n);
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "no-message", message: null });
    expect(alerts(h)).toEqual([]);
    // No block from 995 has its time: it is searched again only after backoff.maxMs.
    const reads = homeChain(h).timestampQueries.length;
    for (let i = 0; i < 3; i++) {
      h.ports.clock.advance(60_000);
      await h.tick();
    }
    expect(homeChain(h).timestampQueries).toHaveLength(reads);
    h.ports.clock.advance(3_600_000);
    await h.tick();
    expect(homeChain(h).timestampQueries.length).toBeGreaterThan(reads);
    expect(homeChain(h).timestampQueries.every((blockNumber) => blockNumber >= 995n)).toBe(true);
    expect(await cursor(h)).toBe(1001n);
    expect(alerts(h)).toEqual([]);
    expect(h.ports.executor.submissions).toEqual([]);
  });

  it("still reads again a missed delivery when another dispute's delivery is before homeStartBlock", async () => {
    const h = setup({ homeStartBlock: 995 });
    const at = homeTimes(h);
    const lag = lagLogs(h);
    deliverAt(h, at, 990n); // #1, before homeStartBlock
    const missed = deliverAt(h, at, 997n); // #2
    lag.head = 996n;
    await h.tick();
    lag.head = null;
    for (let i = 0; i < 3; i++) await h.tick();
    expect(await h.row(2n)).toMatchObject({ stage: "created", homeCreated: true });
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "no-message", message: null });
    expect(missedWarnings(h).map((sent) => sent.dedupKey)).toEqual([`dispute:${PAIR}:missed:${missed.hash}`]);
    expect(alerts(h)).toHaveLength(1);
  });

  it("leaves the scan waiting for the probe where it is, and creates each dispute once", async () => {
    const h = setup({ maxProbePerTick: 1 });
    const at = homeTimes(h);
    const first = h.foreign.createDispute();
    const second = h.foreign.createDispute();
    // One block: #2's delivery first, then #1's.
    h.home.deliver(second.message, { blockNumber: 990n, receivedAt: at(990n) });
    h.home.deliver(first.message, { blockNumber: 990n, receivedAt: at(990n) });
    await h.tick(); // the probe records #1 only: the scan waits at block 990 for #2
    for (let i = 0; i < 3; i++) await h.tickHome();
    expect(await cursor(h)).toBe(990n);
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "no-message", message: null });
    expect(homeChain(h).timestampQueries).toEqual([989n, 989n, 989n]);
    await h.tick(); // the probe records #2
    await h.tick();
    expect(await cursor(h)).toBe(1001n);
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(2);
    expect(await h.row(1n)).toMatchObject({ stage: "created", homeCreated: true });
    expect(await h.row(2n)).toMatchObject({ stage: "created", homeCreated: true });
    expect(alerts(h)).toEqual([]);
  });

  it("leaves an unknown delivery that becomes relayed to its own read-again, with its one warning", async () => {
    const h = setup();
    const at = homeTimes(h);
    const dispute = h.dispute({ relayed: false });
    await h.tickForeign();
    h.home.deliver(dispute.message, { blockNumber: 995n, receivedAt: at(995n) });
    await h.tickHome();
    await h.tickHome();
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.title)).toEqual([
      expect.stringContaining("Unknown dispute"),
    ]);
    dispute.data.relayed = true;
    h.ports.clock.advance(3_600_000);
    await h.tick();
    await h.tick();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(await h.row(1n)).toMatchObject({ stage: "created", homeCreated: true });
    expect(h.ports.notifier.bySeverity("warning").map((sent) => sent.title)).toEqual([
      expect.stringContaining("its unknown delivery is now relayed"),
    ]);
    expect(missedWarnings(h)).toEqual([]);
    expect(await cursor(h)).toBe(1001n);
  });

  it("moves nothing on a block the node does not know or a failing read, and searches again later", async () => {
    const h = setup();
    const at = homeTimes(h);
    const lag = lagLogs(h);
    deliverAt(h, at, 990n);
    lag.head = 989n;
    await h.tick();
    lag.head = null;
    // A node that does not know the blocks from the delivery's on: it steps back to one it knows, which is before
    // the delivery, so nothing is searched.
    homeChain(h).timestampOf = (blockNumber) => (blockNumber >= 990n ? null : at(blockNumber));
    await h.tick();
    expect(homeChain(h).timestampQueries).toEqual([1000n, 999n, 998n, 996n, 992n, 984n]);
    expect(await cursor(h)).toBe(1001n);
    // One that does not know the blocks after 989: the search meets one and concludes nothing.
    homeChain(h).timestampOf = (blockNumber) => (blockNumber > 989n && blockNumber < 1000n ? null : at(blockNumber));
    await h.tick();
    expect(await cursor(h)).toBe(1001n);
    // That dispute is searched again only after backoff.initialMs.
    const reads = homeChain(h).timestampQueries.length;
    await h.tick();
    expect(homeChain(h).timestampQueries).toHaveLength(reads);
    h.ports.clock.advance(60_000);
    homeChain(h).timestampOf = () => {
      throw new Error("HTTP request failed.");
    };
    const failed = await h.tickHome();
    expect(failed.summary).toContain("missed delivery check: HTTP request failed.");
    expect(await cursor(h)).toBe(1001n);
    expect(alerts(h)).toEqual([]);
    homeChain(h).timestampOf = at;
    await h.tickHome();
    expect(await cursor(h)).toBe(990n);
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(missedWarnings(h)).toHaveLength(1);
  });

  it("steps back to a block the node knows when the block reads lag the head as getLogs does", async () => {
    const h = setup();
    const at = homeTimes(h);
    const lag = lagLogs(h);
    // One backend answers getLogs and the block reads, 3 blocks behind the one that answers the head.
    const behind = 3n;
    homeChain(h).timestampOf = (blockNumber) =>
      blockNumber > homeChain(h).blockNumber - behind ? null : at(blockNumber);
    deliverAt(h, at, 999n);
    lag.head = homeChain(h).blockNumber - behind;
    await h.tick();
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "no-message", message: null });
    // The head moves on every tick, and the backend stays behind it: the block before the cursor is never known.
    for (let i = 0; i < 3; i++) {
      homeChain(h).blockNumber += 10n;
      lag.head = homeChain(h).blockNumber - behind;
      await h.tick();
    }
    expect(missedWarnings(h)).toHaveLength(1);
    expect(missedWarnings(h)[0]!.body).toContain("home block 999");
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(await h.row(1n)).toMatchObject({ stage: "created", homeCreated: true });
  });
});

describe("dispute lane: the ruling path", () => {
  it("creates, follows the ruling and executes, booking each call's gas on the row", async () => {
    const h = setup();
    h.dispute();
    await h.tick();
    const creates = callsTo(h, "createReceivedDispute");
    expect(creates).toHaveLength(1);
    const operation = (await h.ports.journal.listOperations({ kind: "dispute-creation" }))[0]!;
    expect(creates[0]!.options).toMatchObject({
      idempotencyKey: submitKey(operation.id, "create", 1),
      operationId: operation.id,
      maxGas: 3_000_000n,
    });
    expect(creates[0]!.request.gas).toBeUndefined();
    expect(operation).toMatchObject({ status: "completed", pairId: PAIR, scopes: [{ kind: "gas", chainId: 1003 }] });
    let row = await h.row(1n);
    expect(row).toMatchObject({ stage: "created", homeCreated: true, openOperationId: null, lastClass: "confirmed" });
    expect(row.gas.create).toEqual({ gasUsed: CREATE_GAS, spentWei: CREATE_GAS * GAS_PRICE });

    await h.tick();
    expect(h.ports.executor.submissions).toHaveLength(1);
    h.foreign.receive(1n, { ruling: 1n });
    await h.tick();
    const executes = callsTo(h, "executeRuling");
    expect(executes).toHaveLength(1);
    expect(executes[0]!.options.maxGas).toBe(1_000_000n);
    row = await h.row(1n);
    expect(row).toMatchObject({ stage: "done", ruled: true, executed: true, openOperationId: null });
    expect(row.gas.execute).toEqual({ gasUsed: EXECUTE_GAS, spentWei: EXECUTE_GAS * GAS_PRICE });
    expect((await h.ports.journal.listOperations({ kind: "ruling-execution" }))[0]!.status).toBe("completed");
    expect(h.ports.notifier.sent).toEqual([]);
    await h.tick();
    expect(h.ports.executor.submissions).toHaveLength(2);
    expect(await h.summary()).toMatchObject({ disputes: 1, stages: { done: 1 }, inFlight: 0 });
  });

  it("marks a dispute created by someone else done by state, with no submit and no notification", async () => {
    const h = setup();
    const dispute = h.dispute();
    await h.tickForeign();
    h.home.update(dispute.hash, { created: true });
    await h.tickHome();
    expect(h.ports.executor.submissions).toEqual([]);
    expect((await h.row(1n)).stage).toBe("created");
    h.foreign.receive(1n, { ruling: 2n });
    h.foreign.execute(1n);
    await h.tickForeign();
    expect(h.ports.executor.submissions).toEqual([]);
    expect((await h.row(1n)).stage).toBe("done");
    expect(h.ports.notifier.sent).toEqual([]);
  });

  it("settles a race lost between its simulation and the executor's by state, with no attention", async () => {
    const h = setup();
    const dispute = h.dispute();
    await h.tickForeign();
    h.world.beforeSubmit = () => h.home.update(dispute.hash, { created: true });
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(1);
    expect(h.ports.executor.submissions[0]!.outcome.status).toBe("failed");
    const [operation] = await h.ports.journal.listOperations({ kind: "dispute-creation" });
    expect(operation!.status).toBe("completed");
    expect(await h.row(1n)).toMatchObject({ stage: "created", lastClass: "done-elsewhere", openOperationId: null });
    expect(h.ports.notifier.sent).toEqual([]);

    h.world.beforeSubmit = null;
    h.foreign.receive(1n, { ruling: 1n });
    h.world.beforeSubmit = () => h.foreign.execute(1n);
    await h.tickForeign();
    expect(await h.row(1n)).toMatchObject({ stage: "done", lastClass: "done-elsewhere" });
    expect(await h.ports.journal.listOperations({ status: "attention" })).toEqual([]);
    expect(h.ports.notifier.sent).toEqual([]);
  });

  it("books the gas of its own transaction that reverted because another one landed first, done by state", async () => {
    const h = setup();
    const dispute = h.dispute();
    await h.tickForeign();
    // Same block, ours second: the other create is mined first, ours reverts DisputeAlreadyCreated on chain.
    h.world.outcome = (request, options) => {
      h.home.update(dispute.hash, { created: true });
      const mined = h.world.confirm(request, options.idempotencyKey, 30_000n);
      const data = hgError("DisputeAlreadyCreated");
      return {
        status: "reverted",
        hash: (mined as { hash: Hex }).hash,
        reason: `execution reverted revertData=${data}`,
      };
    };
    await h.tickHome();
    const row = await h.row(1n);
    expect(row).toMatchObject({ stage: "created", lastClass: "done-elsewhere", openOperationId: null });
    expect(row.attempts.create).toBe(0);
    expect(row.gas.create).toEqual({ gasUsed: 30_000n, spentWei: 30_000n * GAS_PRICE });
    expect((await h.ports.journal.listOperations({ kind: "dispute-creation" }))[0]!.status).toBe("completed");
    expect(h.ports.notifier.sent).toEqual([]);
  });

  it("retries a refusal after the backoff under a new operation and key, counting no attempt", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    h.world.outcome = () => ({
      status: "failed",
      error: `${ABORTED} shutdown requested before signing revertData=none`,
    });
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "aborted", openOperationId: null });
    expect((await h.row(1n)).attempts.create).toBe(0);
    // One warning, and nothing again before backoff.initialMs (not one failed operation per tick).
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(1);
    expect(h.ports.notifier.bySeverity("warning").map((sent) => sent.title)).toEqual([
      expect.stringContaining("refused before signing"),
    ]);
    h.world.outcome = null;
    h.ports.clock.advance(60_000);
    await h.tickHome();
    const keys = h.ports.executor.submissions.map((submission) => submission.options.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    const operations = await h.ports.journal.listOperations({ kind: "dispute-creation" });
    expect(operations.map((operation) => operation.status).sort()).toEqual(["completed", "failed"]);
    expect((await h.row(1n)).stage).toBe("created");
  });

  it("resumes a pending transaction by its key and books its gas once", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    let key = "";
    h.world.outcome = (_, options) => {
      key = options.idempotencyKey;
      return { status: "pending", hash: fakeHash(options.idempotencyKey) };
    };
    await h.tickHome();
    expect((await h.row(1n)).openOperationId).not.toBeNull();
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(1);
    // Mined meanwhile.
    const request = h.ports.executor.submissions[0]!.request;
    h.world.apply(request);
    h.ports.executor.settle(key, h.world.confirm(request, key, CREATE_GAS));
    await h.tickHome();
    await h.tickHome();
    const row = await h.row(1n);
    expect(row).toMatchObject({ stage: "created", openOperationId: null });
    expect(row.gas.create).toEqual({ gasUsed: CREATE_GAS, spentWei: CREATE_GAS * GAS_PRICE });
    expect(h.ports.executor.submissions).toHaveLength(1);
  });

  it("books the gas exactly once when a crash left a closed operation linked to its row", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    // The process dies after closing the operation and before the row's write.
    const journal = h.ports.journal;
    const update = journal.updateDispute.bind(journal);
    let crashes = 1;
    journal.updateDispute = async (pairId, foreignId, change) => {
      if (change.addGas && crashes-- > 0) throw new Error("killed");
      return update(pairId, foreignId, change);
    };
    await h.tickHome();
    const [operation] = await journal.listOperations({ kind: "dispute-creation" });
    expect(operation!.status).toBe("completed");
    expect(await h.row(1n)).toMatchObject({ stage: "received", openOperationId: operation!.id });
    // Nothing was booked before the crashed row write.
    expect((await h.row(1n)).gas).toEqual({
      create: { gasUsed: 0n, spentWei: 0n },
      execute: { gasUsed: 0n, spentWei: 0n },
      failure: { gasUsed: 0n, spentWei: 0n },
    });
    await h.tickHome();
    const row = await h.row(1n);
    expect(row).toMatchObject({ stage: "created", openOperationId: null });
    expect(row.gas.create).toEqual({ gasUsed: CREATE_GAS, spentWei: CREATE_GAS * GAS_PRICE });
    await h.tickHome();
    expect((await h.row(1n)).gas.create).toEqual({ gasUsed: CREATE_GAS, spentWei: CREATE_GAS * GAS_PRICE });
    expect(h.ports.executor.submissions).toHaveLength(1);
  });

  it("fails an operation a crash left before its first submit, and starts a new attempt", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    const stale = await h.ports.journal.createOperation({
      kind: "dispute-creation",
      description: "left by a crash",
      scopes: [],
      pairId: PAIR,
      payload: { foreignId: 1n, hash: (await h.row(1n)).hash, action: "create" },
    });
    await h.ports.journal.updateDispute(PAIR, 1n, { openOperationId: stale.id });
    await h.tickHome();
    expect((await h.ports.journal.getOperation(stale.id))!.status).toBe("failed");
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect((await h.row(1n)).stage).toBe("created");
  });

  it("marks a replaced transaction attention once, stops sending, and closes the row by state", async () => {
    const h = setup();
    const dispute = h.dispute();
    await h.tickForeign();
    h.world.outcome = (_, options) => ({
      status: "replaced",
      hash: fakeHash(options.idempotencyKey),
      replacedByHash: fakeHash("other"),
    });
    await h.tickHome();
    const [operation] = await h.ports.journal.listOperations({ kind: "dispute-creation" });
    expect(operation!.status).toBe("attention");
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
    h.world.outcome = null;
    await h.tickHome();
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(1);
    expect((await h.row(1n)).openOperationId).toBe(operation!.id);
    h.home.update(dispute.hash, { created: true });
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "created", openOperationId: null });
    expect((await h.ports.journal.getOperation(operation!.id))!.status).toBe("attention");
    expect(h.ports.notifier.sent).toHaveLength(1);
  });

  it("marks a pending create attention once when resolve returns unknown, and sends nothing more", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    let key = "";
    h.world.outcome = (_, options) => {
      key = options.idempotencyKey;
      return { status: "pending", hash: fakeHash(options.idempotencyKey) };
    };
    await h.tickHome();
    h.world.outcome = null;
    h.ports.executor.settle(key, { status: "unknown", hash: fakeHash(key), detail: "the node lost the transaction" });
    await h.tickHome();
    const [operation] = await h.ports.journal.listOperations({ kind: "dispute-creation" });
    expect(operation!.status).toBe("attention");
    expect(await h.row(1n)).toMatchObject({
      stage: "received",
      lastClass: "attention",
      openOperationId: operation!.id,
    });
    await h.tickHome();
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(1);
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
    expect((await h.summary()).attention).toBe(1);
  });

  it("keeps servicing the other disputes while one is in attention", async () => {
    const h = setup();
    h.dispute();
    h.dispute();
    await h.tickForeign();
    h.world.outcome = (_, options) => ({
      status: "replaced",
      hash: fakeHash(options.idempotencyKey),
      replacedByHash: null,
    });
    await h.tickHome(); // #1 is sent and replaced; #2 waits for the next submit slot
    h.world.outcome = null;
    await h.tickHome(); // #1 in attention takes no slot: #2 is created
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(2);
    expect((await h.row(2n)).stage).toBe("created");
    expect(await h.row(1n)).toMatchObject({ stage: "received" });
    expect((await h.row(1n)).openOperationId).not.toBeNull();
  });

  it("unlinks an attention operation the operator closed, then services the dispute again", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    h.world.outcome = (_, options) => ({
      status: "replaced",
      hash: fakeHash(options.idempotencyKey),
      replacedByHash: null,
    });
    await h.tickHome();
    h.world.outcome = null;
    const [operation] = await h.ports.journal.listOperations({ kind: "dispute-creation" });
    expect(operation!.status).toBe("attention");
    // close-operation: the operator found the transaction dropped.
    await h.ports.journal.updateOperation(operation!.id, { status: "failed", lastError: "closed by the operator" });
    await h.tickHome();
    expect((await h.row(1n)).openOperationId).toBeNull();
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(2);
    expect((await h.row(1n)).stage).toBe("created");
    expect((await h.ports.journal.getOperation(operation!.id))!.status).toBe("failed");
    expect(h.ports.notifier.sent).toHaveLength(1);
  });

  it("believes someone else's create only once it is confirmed, and sends nothing meanwhile", async () => {
    const h = setup({ confirmations: 3 });
    const dispute = h.dispute();
    await h.tickForeign();
    // Another account's create is in the head block only: the confirmed block does not show it yet.
    h.home.update(dispute.hash, { created: true });
    const receivedDispute = h.home.receivedDispute.bind(h.home);
    let deep = false;
    h.home.receivedDispute = async (hash, block) => {
      const received = await receivedDispute(hash, block);
      return block !== undefined && !deep ? { ...received, created: false } : received;
    };
    await h.tickHome();
    await h.tickHome();
    expect(h.ports.executor.submissions).toEqual([]);
    // Held where it was: the home loop had not read it yet.
    expect(await h.row(1n)).toMatchObject({ stage: "awaiting-delivery", homeCreated: false, lastClass: UNCONFIRMED });
    expect(h.home.reads).toContainEqual({ method: "receivedDispute", blockNumber: 998n });
    deep = true;
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "created", homeCreated: true });
    expect(h.ports.notifier.sent).toEqual([]);
  });

  it("creates a dispute whose head-only create by someone else was reorged out", async () => {
    const h = setup({ confirmations: 3 });
    const dispute = h.dispute();
    await h.tickForeign();
    const receivedDispute = h.home.receivedDispute.bind(h.home);
    h.home.receivedDispute = async (hash, block) => {
      const received = await receivedDispute(hash, block);
      return block !== undefined ? { ...received, created: false } : received;
    };
    // The race lost to the executor's simulation: the state at the head shows it created, the confirmed block not.
    h.world.beforeSubmit = () => h.home.update(dispute.hash, { created: true });
    await h.tickHome();
    h.world.beforeSubmit = null;
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: UNCONFIRMED, openOperationId: null });
    // That block is reorged out and the other create is not mined again.
    h.home.update(dispute.hash, { created: false });
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(2);
    expect(await h.row(1n)).toMatchObject({ stage: "created", lastClass: "confirmed" });
  });

  it("forgets a stored message whose log left its block, scans again from there, and creates", async () => {
    const h = setup();
    h.dispute(); // delivered at block 990
    await h.tickForeign();
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(1);
    // A second dispute, whose stored copy fails the message checks and whose log a reorg moved to block 996.
    const second = h.dispute();
    await h.tickForeign();
    const log = h.home.logs.find((entry) => entry.hash === second.hash)!;
    const wrong = encodeDisputeMessage({ ...decodeDisputeMessage(log.message.data), templateUri: "redacted" });
    await h.ports.journal.updateDispute(PAIR, 2n, { message: { ...log.message, data: wrong } });
    await h.ports.journal.setDisputeCursor(PAIR, "home-log", 1001n);
    const moved = { ...log.message, blockNumber: 996n, transactionHash: fakeHash("re-mined") };
    h.home.logs.splice(h.home.logs.indexOf(log), 1, { hash: log.hash, message: moved });
    await h.tickHome();
    expect((await h.row(2n)).message).toBeNull();
    expect(await h.ports.journal.getDisputeCursor(PAIR, "home-log")).toBe(990n);
    expect(h.ports.executor.submissions).toHaveLength(1);
    await h.tickHome();
    expect((await h.row(2n)).message).toEqual(moved);
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(2);
    expect((await h.row(2n)).stage).toBe("created");
    expect(await h.ports.journal.getDisputeCursor(PAIR, "home-log")).toBe(1001n);
  });

  it("keeps a waiting dispute whose foreign hash went to zero, with one warning and no create", async () => {
    const h = setup();
    h.world.homeBalance = 0n;
    h.dispute();
    await h.tick();
    expect((await h.row(1n)).stage).toBe("waiting-funds");
    h.world.homeBalance = 10n ** 18n;
    const kept = h.foreign.disputes.get(1n)!;
    h.foreign.disputes.delete(1n); // the head lost it (a reorg deeper than the confirmations)
    await h.tickHome();
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(h.ports.executor.submissions).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ hash: kept.hash, stage: "waiting-funds", lastClass: "hash-missing" });
    expect((await h.summary()).waitingFunds).toMatchObject({ count: 1, demandWei: COST });
    expect(h.ports.notifier.bySeverity("warning").map((sent) => sent.title)).toEqual([
      expect.stringContaining("cannot pay"),
      expect.stringContaining("missing from the ForeignGateway"),
    ]);
    // Back at the head: created.
    h.foreign.disputes.set(1n, kept);
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("created");
  });

  /** Moves the fake's dispute #2 to ID 1, as a reorg of the foreign chain would re-mine it. */
  function remine(h: Harness): FakeForeignDispute {
    const other = h.foreign.createDispute();
    h.foreign.disputes.delete(other.foreignId);
    h.foreign.disputes.delete(1n);
    other.foreignId = 1n;
    other.data.id = 1n;
    h.foreign.disputes.set(1n, other);
    return other;
  }

  it("resets a row whose foreign ID now holds another dispute (a reorg)", async () => {
    const h = setup();
    h.dispute();
    await h.tick();
    expect((await h.row(1n)).stage).toBe("created");
    const other = remine(h);
    await h.tickForeign();
    const row = await h.row(1n);
    expect(row).toMatchObject({ hash: other.hash, message: null, homeCreated: false, stage: "awaiting-delivery" });
    expect(row.gas.create).toEqual({ gasUsed: 0n, spentWei: 0n });
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
  });

  it("warns once when the dispute of a create in attention moves, and resets the row once it is closed", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    h.world.outcome = (_, options) => ({
      status: "replaced",
      hash: fakeHash(options.idempotencyKey),
      replacedByHash: null,
    });
    await h.tickHome();
    h.world.outcome = null;
    const [operation] = await h.ports.journal.listOperations({ kind: "dispute-creation" });
    expect(operation!.status).toBe("attention");
    const kept = await h.row(1n);
    const other = remine(h);
    for (let i = 0; i < 3; i++) {
      await h.tick();
      h.ports.clock.advance(60_000);
    }
    // Kept as it is while the operation is linked, with one warning naming the move.
    expect(await h.row(1n)).toMatchObject({ hash: kept.hash, openOperationId: operation!.id, lastClass: "reorged" });
    const moved = h.ports.notifier.sent.filter((sent) => sent.title.includes("changed while its operation"));
    expect(moved).toHaveLength(1);
    expect(moved[0]).toMatchObject({
      severity: "warning",
      operationId: operation!.id,
      dedupKey: `dispute:${PAIR}:1:moved:${other.hash}`,
    });
    expect(moved[0]!.body).toContain(other.hash);
    // close-operation: the row starts over on the new dispute, with the 'changed' warning.
    await h.ports.journal.updateOperation(operation!.id, { status: "failed", lastError: "closed by the operator" });
    h.ports.clock.advance(60_000);
    await h.tickHome();
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ hash: other.hash, openOperationId: null, homeCreated: false });
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1); // the replaced one only
    expect(h.ports.notifier.sent.map((sent) => sent.title)).toEqual([
      expect.stringContaining("needs attention"),
      expect.stringContaining("changed while its operation needs attention"),
      expect.stringContaining("changed: the row starts over"),
    ]);
  });

  it("warns once when the dispute of an executeRuling in attention moves, keeping the row as it is", async () => {
    const h = setup();
    h.dispute();
    await h.tick();
    h.foreign.receive(1n, { ruling: 1n });
    h.world.outcome = (_, options) => ({
      status: "replaced",
      hash: fakeHash(options.idempotencyKey),
      replacedByHash: null,
    });
    await h.tickForeign();
    h.world.outcome = null;
    const [operation] = await h.ports.journal.listOperations({ kind: "ruling-execution" });
    expect(operation!.status).toBe("attention");
    const kept = await h.row(1n);
    const other = remine(h);
    for (let i = 0; i < 3; i++) {
      await h.tickForeign();
      h.ports.clock.advance(60_000);
    }
    expect(await h.row(1n)).toMatchObject({ hash: kept.hash, openOperationId: operation!.id, lastClass: "reorged" });
    expect(h.ports.notifier.sent.map((sent) => sent.dedupKey)).toEqual([
      `dispute:${PAIR}:1:attention:${operation!.id}`,
      `dispute:${PAIR}:1:moved:${other.hash}`,
    ]);
  });

  it("never creates a received dispute whose foreign ID now holds another one: the row starts over", async () => {
    const h = setup();
    h.world.homeBalance = 0n;
    h.dispute();
    await h.tick();
    expect((await h.row(1n)).stage).toBe("waiting-funds");
    h.world.homeBalance = 10n ** 18n;
    const other = remine(h);
    await h.tickHome();
    expect(h.ports.executor.submissions).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ hash: other.hash, message: null, stage: "awaiting-delivery" });
    expect(h.ports.notifier.bySeverity("warning").map((sent) => sent.title)).toEqual([
      expect.stringContaining("cannot pay"),
      expect.stringContaining("changed"),
    ]);
    expect((await h.summary()).waitingFunds).toMatchObject({ count: 0 });
  });

  it("resets a row the reorg changed before its delivery when the scan finds the new dispute's message", async () => {
    const h = setup();
    h.foreign.createDispute(); // relayed, never delivered
    await h.tickForeign();
    const other = remine(h);
    h.home.deliver(other.message, {
      blockNumber: 995n,
      receivedAt: BigInt(Math.floor(h.ports.clock.now().getTime() / 1000)),
    });
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ hash: other.hash, homeCreated: true, stage: "created" });
    expect(await h.ports.journal.getDisputeCursor(PAIR, "home-log")).toBe(1001n);
  });

  it("waits for a message it does not have, never creating without one", async () => {
    const h = setup({ homeStartBlock: 995 });
    h.dispute(); // delivered at block 990, before homeStartBlock
    await h.tick();
    await h.tick();
    expect(h.ports.executor.submissions).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "no-message" });
    expect((await h.summary()).noMessage).toBe(1);
  });

  it("re-fetches a stored message that fails the message checks by its locator, then creates", async () => {
    const g = setup();
    g.dispute();
    await g.tickForeign();
    // A wrong copy stored (e.g. a redacted templateUri): the log on chain is right.
    const good = g.home.logs[0]!;
    const wrong = encodeDisputeMessage({ ...decodeDisputeMessage(good.message.data), templateUri: "redacted" });
    await g.ports.journal.updateDispute(PAIR, 1n, { message: { ...good.message, data: wrong } });
    await g.ports.journal.setDisputeCursor(PAIR, "home-log", 1001n);
    await g.tickHome();
    expect(callsTo(g, "createReceivedDispute")).toHaveLength(1);
    expect((await g.row(1n)).message!.data).toBe(good.message.data);
  });

  it("parks a dispute whose delivered message still fails the message checks, with one critical", async () => {
    const h = setup();
    const dispute = h.foreign.createDispute();
    const wrong = encodeDisputeMessage({ ...dispute.message, templateUri: "not what was hashed" });
    h.home.deliver(dispute.message, { blockNumber: 990n, receivedAt: 1_767_225_600n, data: wrong });
    await h.tick();
    await h.tick();
    expect(h.ports.executor.submissions).toEqual([]);
    expect((await h.row(1n)).stage).toBe("parked");
    expect((await h.row(1n)).parkedReason).toMatch(/^create: /);
    expect(h.ports.notifier.bySeverity("critical")).toHaveLength(1);
    expect((await h.summary()).parked).toEqual([{ foreignId: 1n, reason: (await h.row(1n)).parkedReason }]);
    // Someone creates it by hand: the park ends.
    h.home.update(dispute.hash, { created: true });
    h.ports.clock.advance(DAY_MS);
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("created");
  });
});

describe("dispute lane: funds, deadlines and caps", () => {
  it("waits for funds, publishes the demand, warns once and creates once funded", async () => {
    const h = setup();
    h.world.homeBalance = 4n * 10n ** 16n;
    h.dispute();
    h.dispute();
    await h.tick();
    await h.tick();
    expect(h.ports.executor.submissions).toEqual([]);
    expect((await h.row(1n)).stage).toBe("waiting-funds");
    expect(await h.summary()).toMatchObject({
      waitingFunds: { count: 2, demandWei: 2n * COST, pastDeadline: 0 },
      stages: { "waiting-funds": 2 },
    });
    expect(h.ports.notifier.sent.map((sent) => sent.severity)).toEqual(["warning"]);
    expect(await h.ports.journal.listOperations({})).toEqual([]);

    h.world.homeBalance = 10n ** 18n;
    await h.tickHome();
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(2);
    expect(await h.summary()).toMatchObject({ waitingFunds: { count: 0, demandWei: 0n }, stages: { created: 2 } });
    expect(h.ports.notifier.sent).toHaveLength(1);
  });

  it("raises a critical for disputes past the deadline waiting for funds, daily, and never fails them", async () => {
    const h = setup();
    h.world.homeBalance = 0n;
    h.dispute();
    await h.tick();
    h.ports.clock.advance(8 * DAY_MS);
    await h.tickHome();
    await h.tickHome();
    expect(h.ports.notifier.bySeverity("critical")).toHaveLength(1);
    expect(await h.row(1n)).toMatchObject({ stage: "waiting-funds" });
    expect((await h.summary()).waitingFunds).toMatchObject({ count: 1, pastDeadline: 1 });
    h.ports.clock.advance(WAITING_FUNDS_REMINDER_MS);
    await h.tickHome();
    expect(h.ports.notifier.bySeverity("critical")).toHaveLength(2);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
  });

  it("tells the operator to fund before the timeout: past it anyone can fail a dispute waiting for funds", async () => {
    const h = setup();
    h.world.homeBalance = 0n;
    h.dispute();
    await h.tick();
    const [warning] = h.ports.notifier.bySeverity("warning");
    expect(warning.title).toContain("cannot pay for new disputes");
    expect(warning.action).toContain("before their creation timeout: past it anyone can send their creation failure");
    expect(warning.action).toContain("only when the pair's referenceCaseCostEth is set");
    h.ports.clock.advance(8 * DAY_MS);
    await h.tickHome();
    const [critical] = h.ports.notifier.bySeverity("critical");
    expect(critical.title).toContain("past their creation timeout, waiting for funds");
    expect(critical.action).toContain("anyone can already send these disputes' creation failure");
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
  });

  it("sends the creation failure past the timeout on chain time once the final create reverts in court", async () => {
    const h = setup();
    h.world.createRevert = errorString("court says no");
    h.dispute();
    await h.tick();
    expect((await h.row(1n)).stage).toBe("received");
    // Inside the margin before the deadline: the chain says not yet, so neither failure-due nor a failure.
    h.ports.clock.advance(7 * DAY_MS - 60_000);
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("received");
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    // Past it on chain time: the final create reverts for the court (the revert qualifies for a creation failure),
    // the guards hold, it is sent.
    h.ports.clock.advance(3_600_000);
    await h.tickHome();
    const [failure] = callsTo(h, "sendCreationFailure");
    expect(callsTo(h, "createReceivedDispute")).toEqual([]);
    const [operation] = await h.ports.journal.listOperations({ kind: "creation-failure" });
    expect(operation).toMatchObject({ status: "completed", scopes: [{ kind: "gas", chainId: 1003 }] });
    expect(failure!.options).toMatchObject({
      idempotencyKey: submitKey(operation!.id, "failure", 1),
      maxGas: 3_000_000n,
    });
    expect(failure!.request).toMatchObject({ value: 0n });
    expect(failure!.request.gas).toBeUndefined();
    const row = await h.row(1n);
    expect(row).toMatchObject({ stage: "creation-failed", homeCreationFailed: true, openOperationId: null });
    expect(row.gas.failure).toEqual({ gasUsed: FAILURE_GAS, spentWei: FAILURE_GAS * GAS_PRICE });
    expect(alerts(h)).toEqual([]);
    // Nothing more at home; the foreign leg executes it once the failure is delivered there.
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(1);
    await h.tickForeign();
    expect((await h.row(1n)).stage).toBe("creation-failed");
    h.foreign.receive(1n, { creationFailed: true });
    await h.tickForeign();
    expect(callsTo(h, "executeRuling")).toHaveLength(1);
    expect(await h.row(1n)).toMatchObject({
      stage: "refund-owed",
      foreignCreationFailed: true,
      executed: true,
      refundPending: true,
    });
    expect(alerts(h)).toEqual([]);
  });

  it("keeps a waiting dispute past its deadline waiting through an RPC error: same demand, no new alert", async () => {
    const h = setup();
    h.world.homeBalance = 0n;
    h.dispute();
    await h.tick();
    h.ports.clock.advance(8 * DAY_MS);
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("waiting-funds");
    const waiting = (await h.summary()).waitingFunds;
    expect(waiting).toMatchObject({ count: 1, demandWei: COST, pastDeadline: 1 });
    expect(alerts(h).map((sent) => sent.severity)).toEqual(["warning", "critical"]);
    // One tick where both simulations (the create's and the deadline's) fail with a rate limit: nothing is proven.
    h.world.rpcDown = true;
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "waiting-funds", lastClass: "rpc-error" });
    expect((await h.summary()).waitingFunds).toEqual(waiting);
    h.world.rpcDown = false;
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("waiting-funds");
    expect((await h.summary()).waitingFunds).toEqual(waiting);
    expect(alerts(h)).toHaveLength(2);
  });

  it("keeps a waiting dispute waiting through a create revert with no data: same demand, no new alert", async () => {
    const h = setup();
    h.world.homeBalance = 0n;
    h.dispute();
    await h.tick();
    h.ports.clock.advance(8 * DAY_MS);
    await h.tickHome();
    const waiting = (await h.summary()).waitingFunds;
    expect(waiting).toMatchObject({ count: 1, demandWei: COST, pastDeadline: 1 });
    expect(alerts(h)).toHaveLength(2);
    // A node that strips revert data for one tick: InsufficientFunds comes back with none, which proves nothing.
    for (const chain of h.ports.chains.values()) {
      chain.estimate = () => {
        throw revertError(NO_DATA);
      };
    }
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "waiting-funds", lastClass: "empty-revert" });
    expect((await h.summary()).waitingFunds).toEqual(waiting);
    for (const chain of h.ports.chains.values()) chain.estimate = (request) => h.world.simulate(request);
    h.ports.clock.advance(120_000); // past the backoff of that attempt
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "waiting-funds", lastClass: "insufficient-funds" });
    expect((await h.summary()).waitingFunds).toEqual(waiting);
    expect(alerts(h)).toHaveLength(2);
  });

  it("keeps a failure-due dispute failure-due when one tick's reads fail", async () => {
    const h = setup();
    h.world.createRevert = errorString("court says no");
    // The failure's dispatch reverts (a reporter short of its fee), so the dispute stays failure-due.
    h.world.failureRevert = "dispatch";
    h.dispute();
    await h.tick();
    h.ports.clock.advance(7 * DAY_MS + 3_600_000);
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("failure-due");
    h.world.rpcDown = true;
    h.ports.clock.advance(3_600_000);
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "failure-due", lastClass: "rpc-error" });
    expect((await h.summary()).failureDue).toBe(1);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
  });

  it("leaves waiting-funds once the pre-simulation passes, even when the executor then refuses", async () => {
    const h = setup();
    h.world.homeBalance = 0n;
    h.dispute();
    await h.tick();
    expect((await h.summary()).waitingFunds).toMatchObject({ count: 1 });
    h.world.homeBalance = 10n ** 18n;
    h.world.outcome = () => ({
      status: "failed",
      error: `${ABORTED} shutdown requested before signing revertData=none`,
    });
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "aborted", openOperationId: null });
    expect((await h.summary()).waitingFunds).toMatchObject({ count: 0, demandWei: 0n, oldest: null });
  });

  it("marks failure-due when the failure's dispatch reverts with no data, past the deadline", async () => {
    const h = setup();
    h.world.createRevert = errorString("court says no");
    h.world.failureRevert = "dispatch";
    h.dispute();
    await h.tick();
    h.ports.clock.advance(7 * DAY_MS + 3_600_000);
    await h.tickHome();
    // The deadline is read from that revert (the bot clock past it too); the failure's own pre-simulation then
    // reverts the same way, so nothing is sent and the failure's attempt is counted (the create's is from before).
    const row = await h.row(1n);
    expect(row).toMatchObject({ stage: "failure-due", lastClass: "empty-revert" });
    expect(row.attempts).toMatchObject({ create: 1, failure: 1 });
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
  });

  it("does not read a revert with no data as the deadline while the bot clock is before it", async () => {
    // A node that strips revert data: CreationTimeoutNotPassed comes back with none.
    const h = setup({ creationFailure: { marginSeconds: 3_600 } });
    h.world.createRevert = errorString("court says no");
    h.world.failureRevert = "stripped";
    h.dispute();
    await h.tick();
    h.ports.clock.advance(7 * DAY_MS - 1_800_000); // inside the margin, before the deadline
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("received");
  });

  it("does not mark a dispute failure-due while the chain says its timeout has not passed", async () => {
    const h = setup({ creationFailure: { marginSeconds: 3_600 } });
    h.world.createRevert = errorString("court says no");
    h.dispute();
    await h.tick();
    h.ports.clock.advance(7 * DAY_MS - 1_800_000); // inside the margin, before the deadline
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("received");
  });

  it("skips a call above its soft cap, warns once, and sends nothing", async () => {
    const h = setup({ gasCaps: { createReceivedDispute: 260_000 } });
    h.dispute();
    await h.tick();
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "over-soft-cap" });
    h.ports.clock.advance(120_000);
    await h.tickHome();
    expect(h.ports.executor.submissions).toEqual([]);
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
    expect((await h.summary()).overCap).toBe(1);
    // An over-cap skip never counts as a revert.
    expect((await h.row(1n)).attempts.create).toBe(0);
    // Under the cap again (buffer included): sent.
    h.world.createGas = 200_000n;
    h.ports.clock.advance(120_000);
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
  });

  it("handles the executor's gas-cap refusal as the soft cap: one warning, the backoff, no attempt", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    // The executor's own estimate, a moment after the lane's, is above maxGas (another block, another node).
    h.world.beforeSubmit = () => {
      h.world.createGas = 2_600_000n;
    };
    await h.tickHome();
    const [refused] = h.ports.executor.submissions;
    expect(refused!.outcome).toMatchObject({ status: "failed", error: expect.stringMatching(`^${GAS_CAP}`) });
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "gas-cap", openOperationId: null });
    expect((await h.row(1n)).attempts.create).toBe(0);
    expect(h.ports.notifier.bySeverity("warning").map((sent) => sent.title)).toEqual([
      expect.stringContaining("over its gas cap"),
    ]);
    expect((await h.summary()).overCap).toBe(1);
    // Not tried again before the backoff, then under a new operation and key.
    h.world.beforeSubmit = null;
    h.world.createGas = CREATE_GAS;
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(1);
    h.ports.clock.advance(60_000);
    await h.tickHome();
    const keys = h.ports.executor.submissions.map((submission) => submission.options.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect((await h.row(1n)).stage).toBe("created");
    expect(h.ports.notifier.sent).toHaveLength(1);
  });

  it("backs a gas-reserve refusal off, warns once, retries under a new key, counting no attempt", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    h.world.outcome = () => ({
      status: "failed",
      error: `${GAS_RESERVE} operator gas reserve on home is 0 wei after this transaction revertData=none`,
    });
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "gas-reserve", openOperationId: null });
    expect((await h.row(1n)).attempts.create).toBe(0);
    // Still short at the next try: no second warning.
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(2);
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
    expect(await h.ports.journal.listOperations({ kind: "dispute-creation", status: "failed" })).toHaveLength(2);
    h.world.outcome = null;
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(2);
    h.ports.clock.advance(60_000);
    await h.tickHome();
    const keys = h.ports.executor.submissions.map((submission) => submission.options.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    expect((await h.row(1n)).stage).toBe("created");
    expect((await h.row(1n)).attempts.create).toBe(0);
    expect(h.ports.notifier.sent).toHaveLength(1);
  });

  it("backs off a reverting create and warns once after warnAfterAttempts", async () => {
    const h = setup();
    h.world.createRevert = errorString("court says no");
    h.dispute();
    await h.tick();
    for (let i = 0; i < 6; i++) {
      h.ports.clock.advance(3_600_000);
      await h.tickHome();
    }
    expect((await h.row(1n)).attempts.create).toBe(7);
    expect(alerts(h, "warning")).toHaveLength(1);
    expect(h.ports.executor.submissions).toEqual([]);
  });
});

describe("dispute lane: the creation failure", () => {
  const PAST_DEADLINE_MS = 7 * DAY_MS + 3_600_000;
  const RULING_MODE_NOT_SET = toFunctionSelector("RulingModeNotSet()");
  const panic = (code: bigint): Hex => `0x4e487b71${code.toString(16).padStart(64, "0")}`;
  const failureCriticals = (h: Harness) =>
    h.ports.notifier.bySeverity("critical").filter((sent) => sent.title.includes("cannot be failed yet"));

  /** A dispute whose create the court reverts with `reason` before its deadline, then the clock past the deadline. */
  async function overdue(h: Harness, reason: Hex | "none" | null = errorString("court says no")) {
    h.world.createRevert = reason;
    const dispute = h.dispute();
    await h.tick();
    expect((await h.row(dispute.foreignId)).stage).toBe(reason ? "received" : "created");
    h.ports.clock.advance(PAST_DEADLINE_MS);
    return dispute;
  }

  it.each([
    ["Error(string)", errorString("court says no")],
    ["Panic", panic(0x11n)],
    ["a custom error the HomeGateway ABI does not name", `${RULING_MODE_NOT_SET}` as Hex],
    ["DisputeDoesNotExist with receivedAt set (a ruler ruling inside createDispute)", hgError("DisputeDoesNotExist")],
    ["another HomeGateway error", hgError("TransferFailed")],
  ])("sends the failure when the final create reverts with %s", async (_, reason) => {
    const h = setup();
    await overdue(h, reason);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
    expect(callsTo(h, "createReceivedDispute")).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ stage: "creation-failed", homeCreationFailed: true });
    expect(h.ports.notifier.sent).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, (h: Harness) => void, string]>([
    ["a revert with no data", {}, (h) => (h.world.createRevert = NO_DATA), "empty-revert"],
    ["revert data that does not decode", {}, (h) => (h.world.createRevert = MALFORMED), "malformed-revert"],
    ["a transport error", {}, (h) => (h.world.createTransport = true), "rpc-error"],
    [
      "a soft-cap skip",
      { gasCaps: { createReceivedDispute: 260_000 } },
      (h) => (h.world.createRevert = null),
      "over-soft-cap",
    ],
    [
      "an aborted: refusal",
      {},
      (h) => {
        h.world.createRevert = null;
        h.world.outcome = () => ({ status: "failed", error: `${ABORTED} shutdown requested revertData=none` });
      },
      "aborted",
    ],
    [
      "a gas-reserve: refusal",
      {},
      (h) => {
        h.world.createRevert = null;
        h.world.outcome = () => ({ status: "failed", error: `${GAS_RESERVE} reserve short revertData=none` });
      },
      "gas-reserve",
    ],
    [
      "a gas-cap: refusal",
      {},
      (h) => {
        h.world.createRevert = null;
        h.world.outcome = () => ({ status: "failed", error: `${GAS_CAP} 2600000 above 3000000 revertData=none` });
      },
      "gas-cap",
    ],
    ["a missing stored message (homeStartBlock after the delivery)", { homeStartBlock: 995 }, () => {}, "no-message"],
    [
      "DisputeAlreadyCreated while the state says not created (a lagging node)",
      {},
      (h) => (h.world.createRevert = hgError("DisputeAlreadyCreated")),
      "selector-contradicts-state",
    ],
    [
      "CreationFailureAlreadySent while the state says not failed (a lagging node)",
      {},
      (h) => (h.world.createRevert = hgError("CreationFailureAlreadySent")),
      "selector-contradicts-state",
    ],
  ])("never fails on %s: it retries, with one critical per dispute", async (_, pairConfig, fault, cls) => {
    const h = setup(pairConfig);
    await overdue(h);
    fault(h);
    for (let i = 0; i < 4; i++) {
      await h.tickHome();
      h.ports.clock.advance(3_600_000);
    }
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    expect(await h.ports.journal.listOperations({ kind: "creation-failure" })).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ stage: "failure-due", lastClass: cls, homeCreationFailed: false });
    expect(failureCriticals(h)).toHaveLength(1);
    expect(failureCriticals(h)[0]!.dedupKey).toBe(`dispute:${PAIR}:1:failure-undecided`);
    if (cls === "no-message") return; // the message never arrives: it is never failed
    // Once a final attempt proves the court's reason, the failure goes.
    h.world.createRevert = errorString("court says no");
    h.world.createTransport = false;
    h.world.outcome = null;
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
    expect((await h.row(1n)).stage).toBe("creation-failed");
    expect(failureCriticals(h)).toHaveLength(1);
  });

  it.each([
    ["DisputeAlreadyCreated", { created: true }, "done-elsewhere", "created"],
    ["CreationFailureAlreadySent", { creationFailed: true }, "moot", "creation-failed"],
  ])(
    "confirms a final create reverting %s by state past the deadline: done, no failure, no critical",
    async (_, effect, cls, stage) => {
      const h = setup();
      const dispute = await overdue(h);
      // Another account's transaction lands between the lane's state read and the final create's pre-simulation.
      h.ports.chains.get(1003)!.estimate = (request) => {
        if (request.data!.startsWith(CREATE_RECEIVED_DISPUTE_SELECTOR)) h.home.update(dispute.hash, effect);
        return h.world.simulate(request);
      };
      await h.tickHome();
      expect(await h.row(1n)).toMatchObject({ stage, lastClass: cls, openOperationId: null });
      await h.tickHome();
      expect(h.ports.executor.submissions).toEqual([]);
      expect(await h.ports.journal.listOperations({})).toEqual([]);
      expect(h.ports.notifier.sent).toEqual([]);
      expect((await h.summary()).failureHeld).toEqual([]);
    }
  );

  it("remembers that critical across a restart (the home observation)", async () => {
    const h = setup({ homeStartBlock: 995 });
    await overdue(h);
    await h.tickHome();
    expect(failureCriticals(h)).toHaveLength(1);
    const restarted = h.restart();
    h.ports.clock.advance(3_600_000);
    await restarted.tickHome();
    expect(await restarted.row(1n)).toMatchObject({ stage: "failure-due", lastClass: "no-message" });
    expect(failureCriticals(h)).toHaveLength(1);
  });

  it("never fails on UnexpectedMessage or a message that fails the message checks: it parks, a bot bug", async () => {
    const unexpected = setup();
    await overdue(unexpected);
    unexpected.world.createRevert = hgError("UnexpectedMessage");
    await unexpected.tickHome();
    const mangled = setup();
    const dispute = await overdue(mangled);
    // The stored message and the log at its locator both carry other bytes (a redacted templateUri, say).
    const wrong = encodeDisputeMessage({ ...dispute.message, templateUri: "https://[redacted]" });
    mangled.home.logs[0]!.message.data = wrong;
    const stored = (await mangled.row(1n)).message!;
    await mangled.ports.journal.updateDispute(PAIR, 1n, { message: { ...stored, data: wrong } });
    await mangled.tickHome();
    for (const h of [unexpected, mangled]) {
      h.ports.clock.advance(DAY_MS);
      await h.tickHome();
      expect(callsTo(h, "sendCreationFailure")).toEqual([]);
      const row = await h.row(1n);
      expect(row.stage).toBe("parked");
      expect(row.parkedReason).toMatch(/^create: /);
      expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.title)).toEqual([
        expect.stringContaining("cannot be built"),
      ]);
    }
  });

  it("never fails for funding: past the deadline it waits, with the daily critical, then creates", async () => {
    const h = setup();
    h.world.homeBalance = 0n;
    h.dispute();
    await h.tick();
    h.ports.clock.advance(PAST_DEADLINE_MS);
    for (let day = 0; day < 3; day++) {
      await h.tickHome();
      h.ports.clock.advance(DAY_MS);
    }
    expect(await h.row(1n)).toMatchObject({ stage: "waiting-funds", lastClass: "insufficient-funds" });
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.dedupKey)).toEqual([
      `dispute:${PAIR}:waiting-funds-overdue`,
      `dispute:${PAIR}:waiting-funds-overdue`,
      `dispute:${PAIR}:waiting-funds-overdue`,
    ]);
    // Funded past the deadline: the final attempt passes, so it is created, never failed.
    h.world.homeBalance = 10n ** 18n;
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(await h.row(1n)).toMatchObject({ stage: "created", homeCreationFailed: false });
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
  });

  it("fails an unfunded dispute whose court refuses arbitrationCost, read before the balance check", async () => {
    const h = setup();
    h.world.homeBalance = 0n;
    h.world.costRevert = errorString("court not supported");
    h.dispute();
    await h.tick();
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "court-reverted" });
    expect((await h.summary()).waitingFunds).toMatchObject({ count: 0, demandWei: 0n });
    h.ports.clock.advance(PAST_DEADLINE_MS);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
    expect(callsTo(h, "createReceivedDispute")).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ stage: "creation-failed", homeCreationFailed: true });
  });

  it("waits for funds when the court would refuse only in createDispute, after the balance check", async () => {
    const h = setup();
    h.world.homeBalance = 0n;
    h.world.createRevert = errorString("court says no");
    h.dispute();
    await h.tick();
    expect(await h.row(1n)).toMatchObject({ stage: "waiting-funds", lastClass: "insufficient-funds" });
    h.ports.clock.advance(PAST_DEADLINE_MS);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ stage: "waiting-funds", lastClass: "insufficient-funds" });
    expect((await h.summary()).waitingFunds).toMatchObject({ count: 1 });
  });

  it("creates a dispute past its deadline when its final attempt passes, never failing it", async () => {
    const h = setup();
    await overdue(h);
    h.world.createRevert = null;
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ stage: "created", homeCreated: true });
  });

  it("holds the failure while a create operation of the dispute is in attention (guard a)", async () => {
    const h = setup();
    const dispute = await overdue(h);
    const stale = await h.ports.journal.createOperation({
      kind: "dispute-creation",
      description: "an earlier create whose transaction was lost",
      scopes: [],
      pairId: PAIR,
      payload: toJson({ foreignId: 1n, hash: dispute.hash, action: "create" }),
    });
    await h.ports.journal.updateOperation(stale.id, { status: "attention", lastError: "unknown" });
    await h.tickHome();
    await h.tickHome();
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ stage: "failure-due", lastClass: "failure-guard-a" });
    expect(alerts(h, "warning").map((sent) => sent.dedupKey)).toEqual([`dispute:${PAIR}:1:failure-guard-a`]);
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.dedupKey)).toEqual([
      `dispute:${PAIR}:failure-held`,
    ]);
    expect((await h.summary()).failureHeld).toEqual([{ foreignId: 1n, guard: "a", since: expect.any(String) }]);
    // The operator closes it: the failure goes after the backoff.
    await h.ports.journal.updateOperation(stale.id, { status: "failed", lastError: "closed by the operator" });
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
    expect((await h.summary()).failureHeld).toEqual([]);
  });

  it("parks a failure too few oracles could carry, with one critical, and sends it later (guard b)", async () => {
    const h = setup({ executeRuling: { recheckMs: 6 * 3_600_000 } });
    h.home.reporters.delete(1n); // muted: oracles(1).outboundReporter is zero
    await overdue(h);
    await h.tickHome();
    let row = await h.row(1n);
    expect(row).toMatchObject({ stage: "parked", lastClass: "failure-guard-b" });
    expect(row.parkedReason).toMatch(/^failure: guard b: 1 of the dispute's 2 oracles/);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    const titles = () => h.ports.notifier.bySeverity("critical").map((sent) => sent.title);
    expect(titles()).toEqual([
      expect.stringContaining("could never verify"),
      expect.stringContaining("their creation failure held"),
    ]);
    expect((await h.summary()).parked).toEqual([{ foreignId: 1n, reason: row.parkedReason }]);
    // Not read again before recheckMs; at it, the create is tried first, then the oracles: still parked, silently.
    await h.tickHome();
    h.ports.clock.advance(6 * 3_600_000);
    const creates = h.home.reads.filter((read) => read.method === "receivedDispute").length;
    await h.tickHome();
    expect(h.home.reads.filter((read) => read.method === "receivedDispute").length).toBeGreaterThan(creates);
    row = await h.row(1n);
    expect(row).toMatchObject({ stage: "parked", lastClass: "failure-guard-b" });
    expect(row.nextCheckAt!.getTime()).toBe(h.ports.clock.now().getTime() + 6 * 3_600_000);
    expect(titles()).toHaveLength(2);
    // The governor gives oracle 1 a reporter again: the next re-check sends it.
    h.home.reporters.set(1n, UNROUTED_REPORTER);
    h.ports.clock.advance(6 * 3_600_000);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
    expect((await h.row(1n)).stage).toBe("creation-failed");
    expect(titles()).toHaveLength(2);
  });

  it("counts a light-client oracle of creationFailure.lightClientOracles towards the threshold (guard b)", async () => {
    const h = setup({ creationFailure: { lightClientOracles: [1] } });
    h.home.reporters.delete(1n);
    await overdue(h);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
    // Both muted: one light client is not enough for threshold 2.
    const other = setup({ creationFailure: { lightClientOracles: [1] } });
    other.home.reporters.clear();
    await overdue(other);
    await other.tickHome();
    expect(callsTo(other, "sendCreationFailure")).toEqual([]);
    expect((await other.row(1n)).parkedReason).toContain("1 of the dispute's 2 oracles");
  });

  it("leaves a guard-b park when a later create attempt passes: the create wins", async () => {
    const h = setup({ executeRuling: { recheckMs: 6 * 3_600_000 } });
    h.home.reporters.clear();
    await overdue(h);
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("parked");
    h.world.createRevert = null;
    h.ports.clock.advance(6 * 3_600_000);
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(await h.row(1n)).toMatchObject({ stage: "created", homeCreated: true });
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    await h.tickHome();
    expect((await h.summary()).failureHeld).toEqual([]);
  });

  it("holds the failure while a home reporter route is not observed, suspended or short (guard c)", async () => {
    const h = setup({}, {}, { route: null });
    await overdue(h);
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "failure-due", lastClass: "failure-guard-c" });
    expect((await h.row(1n)).lastError).toContain("home->usdc-home: no reporter observation yet");
    const record = (value: Record<string, unknown>) =>
      h.ports.journal.recordObservation(ROUTE_KEY, toJson({ ...READY_ROUTE, ...value }), h.ports.clock.now());
    await record({ suspended: true, reason: "no costPerMessage configured" });
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect((await h.row(1n)).lastError).toContain("suspended (no costPerMessage configured)");
    await record({ balance: 10n ** 15n });
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect((await h.row(1n)).lastError).toContain("short (balance 1000000000000000 below low-water");
    await record({ balance: null });
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect((await h.row(1n)).lastError).toContain("balance unknown");
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    // One warning for the dispute and guard; the held critical again a day later, while it lasts.
    expect(alerts(h, "warning").map((sent) => sent.dedupKey)).toEqual([`dispute:${PAIR}:1:failure-guard-c`]);
    expect(h.ports.notifier.bySeverity("critical")).toHaveLength(1);
    h.ports.clock.advance(DAY_MS);
    await h.tickHome();
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.dedupKey)).toEqual([
      `dispute:${PAIR}:failure-held`,
      `dispute:${PAIR}:failure-held`,
    ]);
    // Ready: the failure goes.
    await record({});
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
    expect(alerts(h, "warning")).toHaveLength(1);
  });

  it("reads only the routes of this pair on its home chain serving the dispute's reporters (guard c)", async () => {
    const h = setup();
    // Oracle 1's reporter is the eth-home pair's home reporter: that pair's route does not serve this one.
    h.home.reporters.set(1n, EXAMPLE_ADDRESSES.reporterHomeToEth);
    await h.ports.journal.recordObservation(
      "reporter:home->eth-home",
      toJson({ ...READY_ROUTE, suspended: true, reason: "attention" }),
      h.ports.clock.now()
    );
    await overdue(h);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
  });

  it("holds the failure while the ForeignGateway shows the dispute not relayed (guard d)", async () => {
    const h = setup();
    const dispute = await overdue(h);
    dispute.data.relayed = false; // a lagging foreign RPC
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "failure-due", lastClass: "failure-guard-d" });
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    expect(alerts(h, "warning").map((sent) => sent.dedupKey)).toEqual([`dispute:${PAIR}:1:failure-guard-d`]);
    dispute.data.relayed = true;
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
  });

  it("lets a create that lands while the failure is held win", async () => {
    const h = setup({}, {}, { route: { ...READY_ROUTE, suspended: true, reason: "attention" } });
    await overdue(h);
    await h.tickHome();
    expect((await h.row(1n)).lastClass).toBe("failure-guard-c");
    h.world.createRevert = null; // the court accepts again
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    expect((await h.row(1n)).stage).toBe("created");
    expect((await h.summary()).failureHeld).toEqual([]);
  });

  it("settles a failure another create beat by state: done, no attention, no create of its own", async () => {
    const h = setup();
    const dispute = await overdue(h);
    // Another account creates it after the lane decided to fail it, before the executor's own simulation.
    h.world.beforeSubmit = () => h.home.update(dispute.hash, { created: true });
    await h.tickHome();
    h.world.beforeSubmit = null;
    const [operation] = await h.ports.journal.listOperations({ kind: "creation-failure" });
    expect(operation!.status).toBe("completed");
    expect(await h.row(1n)).toMatchObject({ stage: "created", lastClass: "moot", openOperationId: null });
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toEqual([]);
    expect(h.ports.executor.submissions).toHaveLength(1);
    expect(await h.ports.journal.listOperations({ status: "attention" })).toEqual([]);
    expect(h.ports.notifier.sent).toEqual([]);
  });

  it("sends no create while its failure is pending, and no failure while its create is pending", async () => {
    const h = setup();
    await overdue(h);
    let key = "";
    h.world.outcome = (_, options) => {
      key = options.idempotencyKey;
      return { status: "pending", hash: fakeHash(key) };
    };
    await h.tickHome();
    expect(key).toMatch(/:step:failure:a1$/);
    h.world.outcome = null;
    h.world.createRevert = null; // the court would accept a create now
    for (let i = 0; i < 3; i++) {
      h.ports.clock.advance(3_600_000);
      await h.tickHome();
    }
    expect(h.ports.executor.submissions).toHaveLength(1);
    const request = h.ports.executor.submissions[0]!.request;
    h.world.apply(request);
    h.ports.executor.settle(key, h.world.confirm(request, key, FAILURE_GAS));
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "creation-failed", openOperationId: null });
    expect((await h.row(1n)).gas.failure.gasUsed).toBe(FAILURE_GAS);

    // The other way round: a create pending past the deadline holds every failure back.
    const other = setup();
    await overdue(other);
    other.world.createRevert = null;
    other.world.outcome = (_, options) => ({ status: "pending", hash: fakeHash(options.idempotencyKey) });
    await other.tickHome();
    other.world.outcome = null;
    other.world.createRevert = errorString("court says no");
    for (let i = 0; i < 3; i++) {
      other.ports.clock.advance(3_600_000);
      await other.tickHome();
    }
    expect(callsTo(other, "sendCreationFailure")).toEqual([]);
    expect(other.ports.executor.submissions).toHaveLength(1);
    expect((await other.row(1n)).openOperationId).not.toBeNull();
  });

  it("marks a replaced sendCreationFailure attention, sends nothing more, closes the row by state", async () => {
    const h = setup();
    const dispute = await overdue(h);
    h.world.outcome = (_, options) => ({
      status: "replaced",
      hash: fakeHash(options.idempotencyKey),
      replacedByHash: fakeHash("other"),
    });
    await h.tickHome();
    h.world.outcome = null;
    const [operation] = await h.ports.journal.listOperations({ kind: "creation-failure" });
    expect(operation!.status).toBe("attention");
    h.world.createRevert = null;
    for (let i = 0; i < 3; i++) {
      h.ports.clock.advance(3_600_000);
      await h.tickHome();
    }
    expect(h.ports.executor.submissions).toHaveLength(1);
    expect((await h.row(1n)).openOperationId).toBe(operation!.id);
    h.home.update(dispute.hash, { creationFailed: true });
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "creation-failed", openOperationId: null });
    expect((await h.ports.journal.getOperation(operation!.id))!.status).toBe("attention");
    expect(alerts(h).map((sent) => sent.title)).toEqual([
      expect.stringContaining("sendCreationFailure for dispute #1 of usdc-home needs attention"),
    ]);
  });

  it("closes a row on a replaced or unknown outcome by state only once that state is confirmed", async () => {
    const h = setup({ confirmations: 3 });
    const dispute = h.dispute();
    await h.tickForeign();
    let key = "";
    h.world.outcome = (_, options) => {
      key = options.idempotencyKey;
      return { status: "pending", hash: fakeHash(options.idempotencyKey) };
    };
    await h.tickHome();
    h.world.outcome = null;
    // Someone else's create shows at the head only, and the bot's own transaction is lost.
    h.home.update(dispute.hash, { created: true });
    const receivedDispute = h.home.receivedDispute.bind(h.home);
    let deep = false;
    h.home.receivedDispute = async (hash, block) => {
      const received = await receivedDispute(hash, block);
      return block !== undefined && !deep ? { ...received, created: false } : received;
    };
    h.ports.executor.settle(key, { status: "unknown", hash: fakeHash(key), detail: "the node lost the transaction" });
    await h.tickHome();
    const [operation] = await h.ports.journal.listOperations({ kind: "dispute-creation" });
    expect(operation!.status).toBe("attention");
    // The head says created, the confirmed block does not: the row keeps its operation and its facts.
    expect(await h.row(1n)).toMatchObject({
      stage: "received",
      homeCreated: false,
      lastClass: "attention",
      openOperationId: operation!.id,
    });
    deep = true;
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "created", homeCreated: true, openOperationId: null });
    expect(h.ports.executor.submissions).toHaveLength(1);
  });

  it("reads malformed deadline revert data as passed only past the deadline by the bot clock", async () => {
    // A node that cuts revert data: CreationTimeoutNotPassed comes back as two bytes that decode as nothing.
    const h = setup({ creationFailure: { marginSeconds: 3_600 } });
    h.world.failureRevert = "malformed";
    h.world.createRevert = errorString("court says no");
    h.dispute();
    await h.tick();
    h.ports.clock.advance(7 * DAY_MS - 1_800_000); // inside the margin, before the deadline
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("received");
    expect((await h.row(1n)).attempts.failure).toBe(0);
    h.ports.clock.advance(3_600_000); // past it
    await h.tickHome();
    // Passed: the final create qualifies, the guards hold, and the failure's own pre-simulation reverts malformed.
    const row = await h.row(1n);
    expect(row).toMatchObject({ stage: "failure-due", lastClass: "malformed-revert" });
    expect(row.attempts.failure).toBe(1);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
  });

  it("backs a refused failure off, warns once per dispute and call, and retries under a new key", async () => {
    const h = setup();
    await overdue(h);
    let refuse = true;
    h.world.outcome = (request) =>
      refuse && request.data!.startsWith(toFunctionSelector("sendCreationFailure(bytes32)"))
        ? { status: "failed", error: `${GAS_RESERVE} operator gas reserve on home is 0 wei revertData=none` }
        : null;
    await h.tickHome();
    let row = await h.row(1n);
    expect(row).toMatchObject({ stage: "failure-due", lastClass: "gas-reserve", openOperationId: null });
    expect(row.attempts.failure).toBe(0);
    // Not again before backoff.initialMs.
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(1);
    // Refused again after it (the final create runs first each time): still one warning.
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(2);
    expect(alerts(h, "warning").map((sent) => sent.dedupKey)).toEqual([`dispute:${PAIR}:1:failure:refused`]);
    refuse = false;
    h.ports.clock.advance(60_000);
    await h.tickHome();
    const keys = h.ports.executor.submissions.map((submission) => submission.options.idempotencyKey);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((key) => key.endsWith(":step:failure:a1"))).toBe(true);
    expect(callsTo(h, "createReceivedDispute")).toEqual([]);
    row = await h.row(1n);
    expect(row).toMatchObject({ stage: "creation-failed", homeCreationFailed: true });
    expect(row.attempts.failure).toBe(0);
    expect(await h.ports.journal.listOperations({ kind: "creation-failure", status: "failed" })).toHaveLength(2);
    expect(h.ports.notifier.bySeverity("critical")).toEqual([]);
  });

  it("warns once per dispute and guard as a held failure moves between guards", async () => {
    const h = setup({}, {}, { route: { ...READY_ROUTE, suspended: true, reason: "attention" } });
    const dispute = await overdue(h);
    await h.tickHome();
    expect((await h.row(1n)).lastClass).toBe("failure-guard-c");
    await h.ports.journal.recordObservation(ROUTE_KEY, toJson(READY_ROUTE), h.ports.clock.now());
    dispute.data.relayed = false;
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect((await h.row(1n)).lastClass).toBe("failure-guard-d");
    dispute.data.relayed = true;
    await h.ports.journal.recordObservation(
      ROUTE_KEY,
      toJson({ ...READY_ROUTE, suspended: true, reason: "attention" }),
      h.ports.clock.now()
    );
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect((await h.row(1n)).lastClass).toBe("failure-guard-c");
    expect(alerts(h, "warning").map((sent) => sent.dedupKey)).toEqual([
      `dispute:${PAIR}:1:failure-guard-c`,
      `dispute:${PAIR}:1:failure-guard-d`,
    ]);
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.dedupKey)).toEqual([
      `dispute:${PAIR}:failure-held`,
    ]);
    expect((await h.summary()).failureHeld).toEqual([{ foreignId: 1n, guard: "c", since: expect.any(String) }]);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
  });

  it("raises the held critical again only a day later, even across a visit that proves nothing", async () => {
    const h = setup({}, {}, { route: { ...READY_ROUTE, suspended: true, reason: "attention" } });
    await overdue(h);
    await h.tickHome();
    const held = () =>
      h.ports.notifier.bySeverity("critical").filter((sent) => sent.dedupKey === `dispute:${PAIR}:failure-held`);
    expect(held()).toHaveLength(1);
    // One visit where the final create's simulation fails on the transport: it never qualifies (its own critical).
    h.world.createTransport = true;
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect((await h.row(1n)).lastClass).toBe("rpc-error");
    // Held again by the same guard minutes later: no second held critical, no second warning.
    h.world.createTransport = false;
    h.ports.clock.advance(3_600_000);
    await h.tickHome();
    expect((await h.row(1n)).lastClass).toBe("failure-guard-c");
    expect(held()).toHaveLength(1);
    expect(alerts(h, "warning")).toHaveLength(1);
    h.ports.clock.advance(DAY_MS);
    await h.tickHome();
    expect(held()).toHaveLength(2);
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.dedupKey)).toEqual([
      `dispute:${PAIR}:failure-held`,
      `dispute:${PAIR}:1:failure-undecided`,
      `dispute:${PAIR}:failure-held`,
    ]);
  });

  it("lets the next final attempt decide after its own create reverts on chain past the deadline", async () => {
    const h = setup();
    await overdue(h);
    const attempts = (await h.row(1n)).attempts.create; // the court's reverts before the deadline
    // The final create's pre-simulation passes; the transaction then reverts on chain (a receipt carries no data).
    h.world.createRevert = null;
    h.world.outcome = (request, options) => {
      if (!request.data!.startsWith(CREATE_RECEIVED_DISPUTE_SELECTOR)) return null;
      const mined = h.world.confirm(request, options.idempotencyKey, 30_000n) as { hash: Hex };
      return { status: "reverted", hash: mined.hash, reason: "execution reverted revertData=none" };
    };
    await h.tickHome();
    h.world.outcome = null;
    let row = await h.row(1n);
    expect(row).toMatchObject({ stage: "failure-due", homeCreated: false, openOperationId: null });
    expect(row.attempts.create).toBe(attempts + 1);
    expect(alerts(h)).toEqual([]);
    // The next visit, after the backoff, is the final attempt: the court's reason qualifies and the failure goes.
    h.world.createRevert = errorString("court says no");
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    h.ports.clock.advance(3_600_000); // backoff.maxMs
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
    row = await h.row(1n);
    expect(row.stage).toBe("creation-failed");
    expect(row.gas.create.gasUsed).toBe(30_000n);
    expect(alerts(h)).toEqual([]);
  });

  it("skips a failure above its soft cap with one warning, counting no attempt", async () => {
    const h = setup({ gasCaps: { sendCreationFailure: 300_000 } });
    await overdue(h);
    await h.tickHome();
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ stage: "failure-due", lastClass: "over-soft-cap" });
    expect((await h.row(1n)).attempts.failure).toBe(0);
    expect(alerts(h, "warning").map((sent) => sent.title)).toEqual([
      expect.stringContaining("sendCreationFailure for dispute #1 of usdc-home is over its gas cap"),
    ]);
    h.world.failureGas = 200_000n;
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
  });

  it("holds the failure while the bot's own create is in attention past its deadline (guard a)", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    h.world.outcome = (_, options) => ({
      status: "replaced",
      hash: fakeHash(options.idempotencyKey),
      replacedByHash: null,
    });
    await h.tickHome();
    h.world.outcome = null;
    const [operation] = await h.ports.journal.listOperations({ kind: "dispute-creation" });
    expect(operation!.status).toBe("attention");
    // The court reverts every create from now on; before the deadline nothing is held.
    h.world.createRevert = errorString("court says no");
    await h.tickHome();
    expect((await h.row(1n)).stage).toBe("received");
    // The timeout passes while the operation is in attention: held by guard a, with its warning and the critical.
    h.ports.clock.advance(PAST_DEADLINE_MS);
    await h.tickHome();
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({
      stage: "failure-due",
      lastClass: "attention",
      openOperationId: operation!.id,
      nextCheckAt: null,
    });
    expect(await h.summary()).toMatchObject({
      failureDue: 1,
      attention: 1,
      failureHeld: [{ foreignId: 1n, guard: "a", since: expect.any(String) }],
    });
    const warnings = () => alerts(h, "warning").map((sent) => sent.dedupKey);
    const criticals = () => h.ports.notifier.bySeverity("critical").map((sent) => sent.dedupKey);
    expect(warnings()).toEqual([`dispute:${PAIR}:1:attention:${operation!.id}`, `dispute:${PAIR}:1:failure-guard-a`]);
    expect(criticals()).toEqual([`dispute:${PAIR}:failure-held`]);
    expect(h.ports.notifier.bySeverity("critical")[0]!.body).toContain(`create operation ${operation!.id}`);
    // Again a day later while it lasts, and nothing is sent meanwhile.
    h.ports.clock.advance(DAY_MS);
    await h.tickHome();
    expect(criticals()).toEqual([`dispute:${PAIR}:failure-held`, `dispute:${PAIR}:failure-held`]);
    expect(warnings()).toHaveLength(2);
    expect(h.ports.executor.submissions).toHaveLength(1);
    // The operator closes it: the row is unlinked, then the final create reverts in court and the failure goes.
    await h.ports.journal.updateOperation(operation!.id, { status: "failed", lastError: "closed by the operator" });
    await h.tickHome();
    expect((await h.row(1n)).openOperationId).toBeNull();
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(1);
    expect((await h.row(1n)).stage).toBe("creation-failed");
    await h.tickHome();
    expect((await h.summary()).failureHeld).toEqual([]);
  });

  it("names no guard once guards a-d pass and the failure itself does not go", async () => {
    const h = setup({}, {}, { route: null });
    await overdue(h);
    await h.tickHome();
    expect((await h.row(1n)).lastClass).toBe("failure-guard-c");
    const held = () =>
      h.ports.notifier.bySeverity("critical").filter((sent) => sent.dedupKey === `dispute:${PAIR}:failure-held`);
    expect(held()).toHaveLength(1);
    expect((await h.summary()).failureHeld).toEqual([{ foreignId: 1n, guard: "c", since: expect.any(String) }]);
    // The reporter lane funds the route, but the failure's own dispatch now reverts (a reporter no route serves).
    await h.ports.journal.recordObservation(ROUTE_KEY, toJson(READY_ROUTE), h.ports.clock.now());
    h.world.failureRevert = "dispatch";
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "failure-due", lastClass: "empty-revert" });
    expect((await h.summary()).failureHeld).toEqual([{ foreignId: 1n, guard: null, since: expect.any(String) }]);
    // A day later no critical names guard c: no guard holds it.
    h.ports.clock.advance(DAY_MS);
    await h.tickHome();
    expect(held()).toHaveLength(1);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    // Held by guard c again: no second warning for it, and the daily critical names it again.
    await h.ports.journal.recordObservation(
      ROUTE_KEY,
      toJson({ ...READY_ROUTE, suspended: true, reason: "attention" }),
      h.ports.clock.now()
    );
    h.ports.clock.advance(3_600_000);
    await h.tickHome();
    expect((await h.row(1n)).lastClass).toBe("failure-guard-c");
    expect(alerts(h, "warning").map((sent) => sent.dedupKey)).toEqual([`dispute:${PAIR}:1:failure-guard-c`]);
    expect(held()).toHaveLength(2);
  });

  it("sends no create while a creation failure operation of the dispute is in attention", async () => {
    const h = setup();
    const dispute = await overdue(h);
    const stale = await h.ports.journal.createOperation({
      kind: "creation-failure",
      description: "an earlier creation failure whose transaction was lost",
      scopes: [],
      pairId: PAIR,
      payload: toJson({ foreignId: 1n, hash: dispute.hash, action: "failure" }),
    });
    await h.ports.journal.updateOperation(stale.id, { status: "attention", lastError: "unknown" });
    h.world.createRevert = null; // the court would accept a create now
    await h.tickHome();
    await h.tickHome();
    expect(h.ports.executor.submissions).toEqual([]);
    expect((await h.row(1n)).lastClass).toBe("failure-in-flight");
    expect((await h.row(1n)).lastError).toContain(`creation failure operation ${stale.id} is attention`);
    // The operator closes it: the create goes.
    await h.ports.journal.updateOperation(stale.id, { status: "failed", lastError: "closed by the operator" });
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    expect((await h.row(1n)).stage).toBe("created");
  });

  it.each([
    ["before the failure shows anywhere", false],
    ["while the failure shows at the head only", true],
  ])(
    "marks an unknown sendCreationFailure attention %s, and closes the row only once failed at depth",
    async (_, atHead) => {
      const h = setup({ confirmations: 3 });
      const dispute = await overdue(h);
      let key = "";
      h.world.outcome = (_, options) => {
        key = options.idempotencyKey;
        return { status: "pending", hash: fakeHash(key) };
      };
      await h.tickHome();
      h.world.outcome = null;
      expect(key).toMatch(/:step:failure:a1$/);
      // The confirmed block lags the head: a creation failure shows there only once `deep`.
      const receivedDispute = h.home.receivedDispute.bind(h.home);
      let deep = false;
      h.home.receivedDispute = async (hash, block) => {
        const received = await receivedDispute(hash, block);
        return block !== undefined && !deep ? { ...received, creationFailed: false } : received;
      };
      if (atHead) h.home.update(dispute.hash, { creationFailed: true });
      h.ports.executor.settle(key, { status: "unknown", hash: fakeHash(key), detail: "the node lost the transaction" });
      await h.tickHome();
      const [operation] = await h.ports.journal.listOperations({ kind: "creation-failure" });
      expect(operation!.status).toBe("attention");
      // Settled against the head, the row keeps its operation and its facts until the confirmed block agrees.
      const linked = { stage: "failure-due", homeCreationFailed: false, openOperationId: operation!.id };
      expect(await h.row(1n)).toMatchObject({ ...linked, lastClass: "attention" });
      // The court accepts creates again: still nothing is sent, neither a create nor another failure.
      h.world.createRevert = null;
      for (let i = 0; i < 3; i++) {
        h.ports.clock.advance(3_600_000);
        await h.tickHome();
      }
      expect(h.ports.executor.submissions).toHaveLength(1);
      expect(await h.row(1n)).toMatchObject(linked);
      // The lost failure lands: at the head first, then at the confirmed block.
      h.home.update(dispute.hash, { creationFailed: true });
      await h.tickHome();
      expect(await h.row(1n)).toMatchObject(linked);
      deep = true;
      await h.tickHome();
      expect(await h.row(1n)).toMatchObject({
        stage: "creation-failed",
        homeCreationFailed: true,
        openOperationId: null,
      });
      expect((await h.ports.journal.getOperation(operation!.id))!.status).toBe("attention");
      expect(h.ports.executor.submissions).toHaveLength(1);
      expect(alerts(h).map((sent) => sent.title)).toEqual([
        expect.stringContaining("sendCreationFailure for dispute #1 of usdc-home needs attention"),
      ]);
    }
  );

  it("warns once when the creation failure keeps reverting, after warnAfterAttempts", async () => {
    const h = setup();
    await overdue(h);
    h.world.failureRevert = "dispatch";
    for (let i = 0; i < 5; i++) {
      await h.tickHome();
      h.ports.clock.advance(3_600_000);
    }
    expect(await h.row(1n)).toMatchObject({ stage: "failure-due", lastClass: "empty-revert" });
    expect((await h.row(1n)).attempts.failure).toBe(5);
    expect(alerts(h).map((sent) => sent.dedupKey)).toEqual([`dispute:${PAIR}:1:failure:reverting`]);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
  });

  it("sweeps creation failure operations a crash left unlinked: fails one never submitted", async () => {
    const h = setup();
    const dispute = await overdue(h);
    // The process died between recording the operation and linking it to the row.
    const stale = await h.ports.journal.createOperation({
      kind: "creation-failure",
      description: "left by a crash",
      scopes: [],
      pairId: PAIR,
      payload: toJson({ foreignId: 1n, hash: dispute.hash, action: "failure" }),
    });
    h.world.createRevert = null; // the court accepts a create: only an open failure operation could hold it
    await h.tickHome();
    expect((await h.ports.journal.getOperation(stale.id))!.status).toBe("failed");
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect((await h.row(1n)).stage).toBe("created");
  });

  it("sweeps creation failure operations a crash left unlinked: links a sent one again and books its gas", async () => {
    const h = setup();
    const dispute = await overdue(h);
    // The failure was sent and confirmed, then the process died before the row's write that links it.
    const operation = await h.ports.journal.createOperation({
      kind: "creation-failure",
      description: "left by a crash",
      scopes: [],
      pairId: PAIR,
      payload: toJson({ foreignId: 1n, hash: dispute.hash, action: "failure" }),
    });
    const key = submitKey(operation.id, "failure", 1);
    await h.ports.journal.updateOperation(operation.id, {
      step: "submitting",
      stepPayload: toJson({ key, attempt: 1, hash: null }),
    });
    const request = h.home.sendCreationFailureTx(dispute.hash);
    h.world.apply(request);
    h.ports.executor.settle(key, h.world.confirm(request, key, FAILURE_GAS));
    await h.tickHome();
    expect((await h.ports.journal.getOperation(operation.id))!.status).toBe("completed");
    const row = await h.row(1n);
    expect(row).toMatchObject({ stage: "creation-failed", openOperationId: null });
    expect(row.gas.failure).toEqual({ gasUsed: FAILURE_GAS, spentWei: FAILURE_GAS * GAS_PRICE });
    expect(h.ports.executor.submissions).toEqual([]);
  });

  it("moves a row back to received when the failure's own simulation says the timeout has not passed", async () => {
    const h = setup();
    await overdue(h);
    // The deadline's read reverts with no data (counted as passed, the bot clock being past it too), and the failure's
    // own pre-simulation then reverts CreationTimeoutNotPassed with data: a lagging or reorged backend.
    const failureSelector = toFunctionSelector("sendCreationFailure(bytes32)");
    let failureReads = 0;
    h.ports.chains.get(1003)!.estimate = (request) => {
      if (!request.data!.startsWith(failureSelector)) return h.world.simulate(request);
      failureReads += 1;
      throw revertError(failureReads === 1 ? NO_DATA : hgError("CreationTimeoutNotPassed"));
    };
    await h.tickHome();
    expect(failureReads).toBe(2);
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "timeout-not-passed" });
    expect(h.ports.executor.submissions).toEqual([]);
    expect(alerts(h)).toEqual([]);
  });

  it("warns once per call: one call's refusal does not silence another call's first refusal", async () => {
    // Home: the failure is refused, then the court accepts again and the create is refused too.
    const h = setup();
    await overdue(h);
    h.world.outcome = () => ({
      status: "failed",
      error: `${GAS_RESERVE} operator gas reserve on home is 0 wei revertData=none`,
    });
    await h.tickHome();
    expect((await h.row(1n)).lastClass).toBe("gas-reserve");
    h.world.createRevert = null;
    h.ports.clock.advance(60_000);
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
    expect(alerts(h, "warning").map((sent) => sent.dedupKey)).toEqual([
      `dispute:${PAIR}:1:failure:refused`,
      `dispute:${PAIR}:1:create:refused`,
    ]);
    // Foreign: the create is aborted, someone else creates it, and the bot's executeRuling is refused later.
    const other = setup();
    const dispute = other.dispute();
    await other.tickForeign();
    other.world.outcome = () => ({ status: "failed", error: `${ABORTED} shutdown requested revertData=none` });
    await other.tickHome();
    expect((await other.row(1n)).lastClass).toBe("aborted");
    other.home.update(dispute.hash, { created: true });
    other.ports.clock.advance(60_000);
    await other.tickHome();
    expect(await other.row(1n)).toMatchObject({ stage: "created", lastClass: "aborted" });
    other.foreign.receive(1n, { ruling: 1n });
    other.world.outcome = () => ({
      status: "failed",
      error: `${GAS_RESERVE} operator gas reserve on foreign is 0 wei revertData=none`,
    });
    await other.tickForeign();
    expect(callsTo(other, "executeRuling")).toHaveLength(1);
    expect(alerts(other, "warning").map((sent) => sent.dedupKey)).toEqual([
      `dispute:${PAIR}:1:create:refused`,
      `dispute:${PAIR}:1:execute:refused`,
    ]);
  });

  it("warns once per call over its gas cap: a create over its cap does not silence the failure's", async () => {
    const h = setup({ gasCaps: { createReceivedDispute: 260_000, sendCreationFailure: 300_000 } });
    h.dispute();
    await h.tick();
    expect((await h.row(1n)).lastClass).toBe("over-soft-cap");
    // Past the deadline the court reverts the create (it qualifies), and the failure is over its own cap.
    h.world.createRevert = errorString("court says no");
    h.ports.clock.advance(PAST_DEADLINE_MS);
    await h.tickHome();
    expect(await h.row(1n)).toMatchObject({ stage: "failure-due", lastClass: "over-soft-cap" });
    expect(alerts(h, "warning").map((sent) => sent.dedupKey)).toEqual([
      `dispute:${PAIR}:1:create:over-cap`,
      `dispute:${PAIR}:1:failure:over-cap`,
    ]);
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
  });
});

describe("dispute lane: the version gate read again", () => {
  const PAST_DEADLINE_MS = 7 * DAY_MS + 3_600_000;

  it("reads both versions again every versionRecheckMs, and turns the lane off on an in-place upgrade", async () => {
    const h = setup({}, { versionRecheckMs: 3_600_000 });
    const versionReads = () => h.home.reads.filter((read) => read.method === "version").length;
    await h.tick();
    expect(versionReads()).toBe(1);
    h.ports.clock.advance(3_599_000);
    await h.tick();
    expect(versionReads()).toBe(1);
    h.ports.clock.advance(1_000);
    await h.tickForeign();
    expect(versionReads()).toBe(2);
    h.foreign.versionValue = "0.9.1";
    h.ports.clock.advance(3_600_000);
    expect((await h.tickHome()).status).toBe("suspended");
    expect((await h.tickForeign()).status).toBe("suspended");
    h.ports.clock.advance(3_600_000);
    expect((await h.tickHome()).status).toBe("suspended");
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.title)).toEqual([
      expect.stringContaining("unsupported gateway version"),
    ]);
    expect((await h.summary()).versionGate).toMatchObject({ status: "unsupported", foreign: "0.9.1" });
  });

  it("reads the gate again before a failure, and sends nothing on an unsupported answer", async () => {
    const h = setup({}, { versionRecheckMs: 30 * DAY_MS });
    h.world.createRevert = errorString("court says no");
    h.dispute();
    await h.tick();
    // Upgraded in place well within versionRecheckMs of the last read: only the read before the failure sees it.
    h.home.versionValue = "0.9.1";
    h.ports.clock.advance(PAST_DEADLINE_MS);
    expect((await h.tickHome()).status).toBe("suspended");
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    expect(await h.ports.journal.listOperations({ kind: "creation-failure" })).toEqual([]);
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.title)).toEqual([
      expect.stringContaining("unsupported gateway version"),
    ]);
    expect((await h.tickForeign()).status).toBe("suspended");
    expect((await h.tickHome()).status).toBe("suspended");
    expect(h.ports.notifier.bySeverity("critical")).toHaveLength(1);
  });

  it("does nothing more for the pair this tick when the gate is unreadable before a failure", async () => {
    const h = setup({}, { versionRecheckMs: 30 * DAY_MS });
    h.world.createRevert = errorString("court says no");
    h.dispute();
    h.dispute();
    await h.tick();
    h.ports.clock.advance(PAST_DEADLINE_MS);
    const before = await h.row(2n);
    const version = h.home.version.bind(h.home);
    h.home.version = async () => {
      throw new Error("HTTP request failed. Status: 503");
    };
    expect((await h.tickHome()).status).toBe("deferred");
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    // #1 stopped at the gate; #2 was not serviced at all this tick.
    expect((await h.row(2n)).updatedAt).toEqual(before.updatedAt);
    h.home.version = version;
    await h.tickHome();
    await h.tickHome();
    expect(callsTo(h, "sendCreationFailure")).toHaveLength(2);
    expect(alerts(h)).toEqual([]);
  });
});

describe("dispute lane: executeRuling", () => {
  async function ruled(h: Harness) {
    h.dispute();
    await h.tick();
    h.foreign.receive(1n, { ruling: 1n });
  }

  it("gives a reverting arbitrable up after maxAttempts with one warning, then re-checks slowly", async () => {
    const h = setup({ executeRuling: { maxAttempts: 3, recheckMs: 6 * 3_600_000 } });
    await ruled(h);
    h.world.executeRevert = errorString("lightbulb broken");
    for (let i = 0; i < 6; i++) {
      await h.tickForeign();
      h.ports.clock.advance(3_600_000);
    }
    const row = await h.row(1n);
    expect(row).toMatchObject({ stage: "parked", lastClass: "arbitrable-reverted" });
    expect(row.attempts.execute).toBe(3);
    expect(row.parkedReason).toMatch(/^execute: /);
    expect(alerts(h, "warning")).toHaveLength(1);
    expect(callsTo(h, "executeRuling")).toEqual([]);
    // Executed by someone else: done at the slow re-check.
    h.foreign.execute(1n);
    h.ports.clock.advance(6 * 3_600_000);
    await h.tickForeign();
    expect((await h.row(1n)).stage).toBe("done");
    expect(alerts(h)).toHaveLength(1);
  });

  it("never retries a given-up execution, even once the arbitrable would accept it", async () => {
    const recheckMs = 6 * 3_600_000;
    const h = setup({ executeRuling: { maxAttempts: 3, recheckMs } });
    await ruled(h);
    h.world.executeRevert = errorString("lightbulb broken");
    for (let i = 0; i < 6; i++) {
      await h.tickForeign();
      h.ports.clock.advance(3_600_000);
    }
    expect(await h.row(1n)).toMatchObject({ stage: "parked", attempts: { execute: 3 } });
    // Every executeRuling simulation, the lane's pre-simulation and the executor's own.
    let simulations = 0;
    const simulate = h.world.simulate.bind(h.world);
    h.world.simulate = (request) => {
      if (request.to.toLowerCase() === h.foreign.address.toLowerCase()) simulations += 1;
      return simulate(request);
    };
    // The arbitrable accepts again: the slow re-checks read `executed` only, and send nothing.
    h.world.executeRevert = null;
    for (let i = 0; i < 3; i++) {
      h.ports.clock.advance(recheckMs);
      await h.tickForeign();
    }
    expect(callsTo(h, "executeRuling")).toEqual([]);
    expect(simulations).toBe(0);
    expect(await h.row(1n)).toMatchObject({ stage: "parked", attempts: { execute: 3 } });
    expect(alerts(h, "warning")).toHaveLength(1);
    expect(alerts(h)).toHaveLength(1);
    // Executed by someone else: done at the next re-check.
    h.foreign.execute(1n);
    h.ports.clock.advance(recheckMs);
    await h.tickForeign();
    expect((await h.row(1n)).stage).toBe("done");
    expect(callsTo(h, "executeRuling")).toEqual([]);
  });

  it("bounds the rechecks of a simulation the state contradicts, then backs off with one warning", async () => {
    const h = setup();
    await ruled(h);
    // A lagging backend: the simulation says RulingNotReceived while the read says ruled.
    h.world.executeRevert = fgError("RulingNotReceived");
    for (let i = 0; i < MAX_RECHECKS; i++) await h.tickForeign();
    expect(await h.row(1n)).toMatchObject({ lastClass: "selector-contradicts-state" });
    expect((await h.row(1n)).attempts.execute).toBe(0);
    await h.tickForeign();
    expect((await h.row(1n)).attempts.execute).toBe(1);
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
  });

  it("waits longer, counting nothing, when the state cannot be read after a revert, with one warning", async () => {
    const h = setup();
    await ruled(h);
    h.world.executeRevert = errorString("lightbulb broken");
    // Every state read after a simulation fails (the first read of each tick succeeds).
    const readDispute = h.foreign.readDispute.bind(h.foreign);
    let reads = 0;
    h.foreign.readDispute = async (id, block) => {
      if (block === undefined && reads++ % 2 === 1) throw new Error("rpc flake");
      return readDispute(id, block);
    };
    for (let i = 0; i <= MAX_RECHECKS; i++) await h.tickForeign();
    const row = await h.row(1n);
    expect(row).toMatchObject({ stage: "ruled", lastClass: "state-unread" });
    expect(row.attempts.execute).toBe(0);
    expect(row.nextCheckAt!.getTime()).toBeGreaterThan(h.ports.clock.now().getTime());
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
  });

  it("ends a row's turn when it settles a resumed transaction: one mined revert counts one attempt", async () => {
    const h = setup();
    await ruled(h);
    let key = "";
    h.world.outcome = (_, options) => {
      key = options.idempotencyKey;
      return { status: "pending", hash: fakeHash(options.idempotencyKey) };
    };
    await h.tickForeign();
    h.world.outcome = null;
    h.world.executeRevert = errorString("lightbulb broken");
    const request = h.ports.executor.submissions.at(-1)!.request;
    const mined = h.world.confirm(request, key, 50_000n) as { hash: Hex };
    h.ports.executor.settle(key, {
      status: "reverted",
      hash: mined.hash,
      reason: "execution reverted revertData=none",
    });
    await h.tickForeign();
    const row = await h.row(1n);
    expect(row).toMatchObject({ stage: "ruled", lastClass: "arbitrable-reverted", openOperationId: null });
    expect(row.attempts.execute).toBe(1);
    expect(row.gas.execute).toEqual({ gasUsed: 50_000n, spentWei: 50_000n * GAS_PRICE });
    expect(row.nextCheckAt!.getTime()).toBe(h.ports.clock.now().getTime() + 60_000);
  });

  it("marks a replaced executeRuling attention once, and closes the row once it shows executed", async () => {
    const h = setup();
    await ruled(h);
    h.world.outcome = (_, options) => ({
      status: "replaced",
      hash: fakeHash(options.idempotencyKey),
      replacedByHash: fakeHash("other"),
    });
    await h.tickForeign();
    h.world.outcome = null;
    const [operation] = await h.ports.journal.listOperations({ kind: "ruling-execution" });
    expect(operation!.status).toBe("attention");
    await h.tickForeign();
    await h.tickForeign();
    expect(callsTo(h, "executeRuling")).toHaveLength(1);
    expect(await h.row(1n)).toMatchObject({ stage: "ruled", openOperationId: operation!.id });
    h.foreign.execute(1n);
    await h.tickForeign();
    expect(await h.row(1n)).toMatchObject({ stage: "done", executed: true, openOperationId: null });
    expect((await h.ports.journal.getOperation(operation!.id))!.status).toBe("attention");
    expect(h.ports.notifier.sent).toHaveLength(1);
  });

  it("believes someone else's executeRuling only once it is confirmed, and sends nothing meanwhile", async () => {
    const h = setup({ confirmations: 3 });
    await ruled(h);
    h.foreign.execute(1n); // in the head block only
    const readDispute = h.foreign.readDispute.bind(h.foreign);
    let deep = false;
    h.foreign.readDispute = async (id, block) => {
      const state = await readDispute(id, block);
      return state && block !== undefined && !deep ? { ...state, ruling: { ...state.ruling, executed: false } } : state;
    };
    await h.tickForeign();
    await h.tickForeign();
    expect(callsTo(h, "executeRuling")).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ stage: "created", executed: false, lastClass: UNCONFIRMED });
    deep = true;
    await h.tickForeign();
    expect(await h.row(1n)).toMatchObject({ stage: "done", executed: true });
    expect(h.ports.notifier.sent).toEqual([]);
  });

  it("leaves an arbitrable off the allowlist alone", async () => {
    const h = setup({ executeRuling: { arbitrables: ["0x00000000000000000000000000000000000000aa"] } });
    await ruled(h);
    await h.tickForeign();
    expect(callsTo(h, "executeRuling")).toEqual([]);
    expect(await h.row(1n)).toMatchObject({ stage: "ruled", lastClass: "not-allowlisted" });
  });

  it("submits at most maxSubmitsPerTick per tick", async () => {
    const h = setup();
    h.dispute();
    h.dispute();
    h.dispute();
    await h.tickForeign();
    await h.tickHome();
    expect(h.ports.executor.submissions).toHaveLength(1);
    await h.tickHome();
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(3);
  });
});

describe("dispute lane: the version gate", () => {
  it("services the 0.9.0 ForeignGateway with a 0.9.3 or 0.9.0 HomeGateway, by default", async () => {
    for (const home of ["0.9.3", "0.9.0"]) {
      const h = setup();
      h.home.versionValue = home;
      h.dispute();
      await h.tick();
      expect(callsTo(h, "createReceivedDispute"), home).toHaveLength(1);
      expect((await h.summary()).versionGate, home).toEqual({
        status: "supported",
        home,
        foreign: "0.9.0",
        detail: null,
      });
      expect(h.ports.notifier.bySeverity("critical"), home).toEqual([]);
    }
  });

  it("accepts 0.9.3 from the HomeGateway only through dispute.supportedHomeGatewayVersions", async () => {
    const off = setup({}, { supportedHomeGatewayVersions: [] });
    off.dispute();
    expect((await off.tickHome()).status).toBe("suspended");
    expect(off.ports.notifier.bySeverity("critical")[0]!.body).toContain(
      'HomeGateway version "0.9.3", ForeignGateway version "0.9.0"; supported: HomeGateway "0.9.0", ' +
        'ForeignGateway "0.9.0"'
    );
    const listed = setup({}, { supportedGatewayVersions: ["0.9.0", "0.9.2"] });
    listed.home.versionValue = "0.9.2";
    listed.dispute();
    await listed.tick();
    expect(callsTo(listed, "createReceivedDispute")).toHaveLength(1);
  });

  it("turns the pair's lane off on an unsupported version, with one critical across ticks and restarts", async () => {
    const h = setup();
    h.foreign.versionValue = "0.8.0";
    h.dispute();
    expect((await h.tickForeign()).status).toBe("suspended");
    expect((await h.tickHome()).status).toBe("suspended");
    expect(h.ports.notifier.bySeverity("critical")).toHaveLength(1);
    expect(await h.ports.journal.listDisputes({ pairId: PAIR })).toEqual([]);
    const restarted = h.restart();
    expect((await restarted.tickForeign()).status).toBe("suspended");
    expect(h.ports.notifier.bySeverity("critical")).toHaveLength(1);
    expect((await h.summary()).versionGate).toMatchObject({ status: "unsupported" });
  });

  it("says in the critical that the refill goes on only for the one-step 0.8.0 pair", async () => {
    const critical = async (home: string, foreign: string) => {
      const h = setup();
      h.home.versionValue = home;
      h.foreign.versionValue = foreign;
      expect((await h.tickHome()).status).toBe("suspended");
      const sent = h.ports.notifier.bySeverity("critical");
      expect(sent).toHaveLength(1);
      return sent[0];
    };
    const oneStep = await critical("0.8.0", "0.8.0");
    expect(oneStep.body).toContain("which owe no refunds: the refill, the reporter funding and the rate updates go on");
    expect(oneStep.body).not.toContain("holds the pair's sweep");
    expect(oneStep.action).toContain("None on the one-step pair");
    for (const [home, foreign] of [
      ["0.8.0", "0.9.0"],
      ["0.9.0", "0.8.0"],
      ["0.9.3", "0.8.0"],
      ["0.9.1", "0.9.0"],
      ["0.9.0", "0.9.3"],
      ["0.9.3", "0.9.3"],
    ]) {
      const other = await critical(home, foreign);
      expect(other.body, `${home}/${foreign}`).toContain("the refill holds the pair's sweep");
      expect(other.body, `${home}/${foreign}`).not.toContain("go on as before");
      expect(other.action, `${home}/${foreign}`).toContain(
        "disabling dispute servicing does not release the refill's sweep"
      );
    }
  });

  it("fails the tick while a version is unreadable, and reads it again", async () => {
    const h = setup();
    h.home.failReads = new Error("rpc down");
    expect((await h.tickHome()).status).toBe("failed");
    expect(h.ports.notifier.sent).toEqual([]);
    h.home.failReads = null;
    h.dispute();
    await h.tick();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
  });
});

describe("dispute lane: reads that keep failing and disputes that stop moving", () => {
  const MINUTE = 60_000;
  const HOUR = 3_600_000;
  /** `platform.schedule.failingAfterMs` by default (15 minutes): the lane's threshold for its reads. */
  const FAILING_MINUTES = 15;
  const stalledWarnings = (h: Harness) => h.ports.notifier.sent.filter(isStalled);
  const stalledOf = async (h: Harness) =>
    (await h.summary()).stalled as { count: number; disputes: Array<Record<string, unknown>> };

  it("alerts a home log scan failing for the failing-loop threshold while its ticks never fail", async () => {
    const h = setup();
    h.dispute();
    await h.tickForeign();
    // A provider that caps eth_getLogs below logChunkBlocks: every chunk is refused, the other reads answer.
    const disputeReceivedLogs = h.home.disputeReceivedLogs.bind(h.home);
    h.home.disputeReceivedLogs = async () => {
      throw new Error("query exceeds max block range 2000");
    };
    const start = h.ports.clock.now().getTime();
    const statuses = new Set<string>();
    for (let minute = 0; minute < FAILING_MINUTES; minute++) {
      statuses.add((await h.tickHome()).status);
      h.ports.clock.advance(MINUTE);
    }
    // 14 minutes of failures: nothing yet. The row is serviced (no message yet), so no tick fails.
    expect(statuses).toEqual(new Set(["deferred"]));
    expect(h.ports.notifier.sent).toEqual([]);
    expect(h.ports.liveness.problems()).toEqual([]);
    expect((await h.tickHome()).status).toBe("deferred"); // 15 minutes after the first failure
    const [critical] = h.ports.notifier.bySeverity("critical");
    expect(critical).toMatchObject({
      title: `The DisputeReceived log scan of ${PAIR} keeps failing`,
      dedupKey: `dispute:${PAIR}:scan-failing:${start}`,
      pairId: PAIR,
    });
    expect(critical!.body).toContain("16 in a row, the last: query exceeds max block range 2000");
    expect(critical!.action).toContain(`dispute.pairs.${PAIR}.logChunkBlocks (10000 blocks)`);
    expect(h.ports.liveness.problems()).toEqual([
      {
        key: `dispute:${PAIR}:scan`,
        summary: expect.stringContaining("last: query exceeds max block range 2000"),
        since: new Date(start),
      },
    ]);
    // Again at every failed scan, under the same key: the notifier lets it through once per dedup window.
    h.ports.clock.advance(MINUTE);
    await h.tickHome();
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.dedupKey)).toEqual([
      critical!.dedupKey,
      critical!.dedupKey,
    ]);
    // The first scan that succeeds clears the problem with one info, and the dispute is created.
    h.home.disputeReceivedLogs = disputeReceivedLogs;
    h.ports.clock.advance(MINUTE);
    await h.tickHome();
    await h.tickHome();
    expect(h.ports.liveness.problems()).toEqual([]);
    expect(h.ports.notifier.bySeverity("info")).toMatchObject([
      {
        title: `The DisputeReceived log scan of ${PAIR} works again`,
        dedupKey: `dispute:${PAIR}:scan-recovered:${start}`,
      },
    ]);
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
  });

  it("alerts a foreign probe that keeps failing; a probe that succeeds in between starts the count again", async () => {
    const h = setup();
    h.dispute();
    await h.tick();
    expect((await h.row(1n)).stage).toBe("created");
    h.dispute();
    // The probe reads at a confirmed block; the rows' own reads (the head) still answer.
    const readDispute = h.foreign.readDispute.bind(h.foreign);
    let failing = true;
    h.foreign.readDispute = async (id, block) => {
      if (failing && block !== undefined) throw new Error("HTTP request failed. Status: 503");
      return readDispute(id, block);
    };
    for (let minute = 0; minute < 14; minute++) {
      expect((await h.tickForeign()).status).toBe("deferred");
      h.ports.clock.advance(MINUTE);
    }
    failing = false;
    await h.tickForeign(); // records #2: the streak ends before the threshold, with nothing sent
    failing = true;
    h.dispute();
    h.ports.clock.advance(MINUTE);
    for (let minute = 0; minute < 15; minute++) {
      await h.tickForeign();
      h.ports.clock.advance(MINUTE);
    }
    // 28 minutes of failures with one success in between: no streak has lasted the threshold yet.
    expect(h.ports.notifier.sent).toEqual([]);
    expect(h.ports.liveness.problems()).toEqual([]);
    await h.tickForeign();
    expect(h.ports.notifier.bySeverity("critical").map((sent) => sent.title)).toEqual([
      `The dispute probe of ${PAIR} keeps failing`,
    ]);
    expect(h.ports.liveness.problems().map((problem) => problem.key)).toEqual([`dispute:${PAIR}:probe`]);
    failing = false;
    await h.tickForeign();
    expect(h.ports.liveness.problems()).toEqual([]);
    expect(h.ports.notifier.bySeverity("info").map((sent) => sent.title)).toEqual([
      `The dispute probe of ${PAIR} works again`,
    ]);
    expect((await h.ports.journal.listDisputes({ pairId: PAIR })).map((row) => row.foreignId)).toEqual([1n, 2n, 3n]);
  });

  it("drops a failing read's liveness problem when the lane turns off", async () => {
    const h = setup({}, { versionRecheckMs: 30 * MINUTE });
    h.home.disputeReceivedLogs = async () => {
      throw new Error("query exceeds max block range 2000");
    };
    for (let minute = 0; minute <= FAILING_MINUTES; minute++) {
      await h.tickHome();
      h.ports.clock.advance(MINUTE);
    }
    expect(h.ports.liveness.problems().map((problem) => problem.key)).toEqual([`dispute:${PAIR}:scan`]);
    h.home.versionValue = "0.9.1";
    h.ports.clock.advance(30 * MINUTE);
    expect((await h.tickHome()).status).toBe("suspended");
    expect(h.ports.liveness.problems()).toEqual([]);
  });

  it("lists a delivered dispute whose estimateGas keeps failing in transport, from stallAlertMs on", async () => {
    const h = setup();
    // Every eth_estimateGas fails with no revert data (a rate limit), the create's and the deadline's alike.
    h.world.rpcDown = true;
    h.dispute();
    const deliveredAt = h.ports.clock.now().toISOString();
    await h.tick();
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "rpc-error" });
    h.ports.clock.advance(HOUR - MINUTE);
    await h.tick();
    expect(h.ports.notifier.sent).toEqual([]);
    expect(await stalledOf(h)).toEqual({ count: 0, disputes: [] });
    h.ports.clock.advance(MINUTE);
    await h.tick();
    const warnings = stalledWarnings(h);
    expect(warnings).toHaveLength(1); // one for the pair, from whichever loop lists it first
    expect(warnings[0]).toMatchObject({
      severity: "warning",
      title: `Disputes of ${PAIR} have stopped moving`,
      pairId: PAIR,
    });
    expect(warnings[0]!.body).toContain(`#1 (received, rpc-error, since ${deliveredAt})`);
    expect(warnings[0]!.action).toContain("rpc-error (the chain's RPC fails eth_estimateGas)");
    expect(await stalledOf(h)).toEqual({
      count: 1,
      disputes: [
        {
          foreignId: 1n,
          stage: "received",
          lastClass: "rpc-error",
          lastError: "createReceivedDispute: no revert proven: HTTP request failed. Status: 429",
          since: deliveredAt,
        },
      ],
    });
    // It stays listed while the RPC fails, with no new warning within the day, then leaves the list once the
    // dispute is created.
    h.ports.clock.advance(HOUR);
    await h.tick();
    expect(stalledWarnings(h)).toHaveLength(1);
    expect((await stalledOf(h)).count).toBe(1);
    h.world.rpcDown = false;
    await h.tick();
    const sent = h.ports.notifier.sent.length;
    await h.tick();
    expect((await h.row(1n)).stage).toBe("created");
    expect(await stalledOf(h)).toEqual({ count: 0, disputes: [] });
    expect(h.ports.notifier.sent).toHaveLength(sent);
  });

  it("warns again at once when a dispute joins the list, else daily, each warning under its own key", async () => {
    const h = setup();
    h.world.homeBalance = 0n; // the HomeGateway cannot pay: its disputes wait for funds with no time limit
    h.dispute();
    await h.tick();
    h.ports.clock.advance(30 * MINUTE);
    h.dispute();
    await h.tick();
    h.ports.clock.advance(30 * MINUTE);
    await h.tick();
    expect(stalledWarnings(h)).toHaveLength(1);
    expect(stalledWarnings(h)[0]!.body).toMatch(/^1 dispute\(s\)/);
    // #2 joins half an hour later, inside the notifier's dedup window of the first warning: a new one at once.
    for (let minute = 0; minute < 30; minute++) {
      h.ports.clock.advance(MINUTE);
      await h.tick();
    }
    expect(stalledWarnings(h)).toHaveLength(2);
    expect(stalledWarnings(h)[1]!.body).toMatch(/^2 dispute\(s\)/);
    // The same list: nothing more until a day after the last warning.
    for (let hour = 0; hour < 23; hour++) {
      h.ports.clock.advance(HOUR);
      await h.tick();
    }
    h.ports.clock.advance(HOUR - MINUTE);
    await h.tick();
    expect(stalledWarnings(h)).toHaveLength(2);
    h.ports.clock.advance(MINUTE);
    await h.tick();
    expect(stalledWarnings(h)).toHaveLength(3);
    const keys = stalledWarnings(h).map((sent) => sent.dedupKey);
    expect(new Set(keys).size).toBe(keys.length);
    // #1 leaves the list once created, and joins it again once ruled and not executed: a new warning at once.
    h.world.homeBalance = 10n ** 18n;
    await h.tick();
    expect((await h.row(1n)).stage).toBe("created");
    expect((await stalledOf(h)).disputes.map((entry) => entry.foreignId)).toEqual([2n]);
    h.foreign.receive(1n, { ruling: 1n });
    h.world.rpcDown = true;
    await h.tick();
    h.ports.clock.advance(HOUR);
    await h.tick();
    expect(stalledWarnings(h)).toHaveLength(4);
    expect(stalledWarnings(h)[3]!.body).toContain("#1 (ruled, rpc-error, since");
  });

  it("lists a dispute whose transaction stays pending", async () => {
    const h = setup();
    h.world.outcome = (_, options) => ({ status: "pending", hash: fakeHash(options.idempotencyKey) });
    h.dispute();
    await h.tick();
    h.ports.clock.advance(HOUR);
    await h.tickHome();
    const [listed] = (await stalledOf(h)).disputes;
    expect(listed).toMatchObject({ foreignId: 1n, stage: "received", lastClass: "pending" });
    expect(listed!.lastError).toMatch(/^operation .+ is open: its transaction is not final$/);
    expect(stalledWarnings(h)[0]!.body).toContain("#1 (received, pending, since");
  });

  it("lists a ruled dispute not executed stallAlertMs after the lane saw it ruled; a restart counts anew", async () => {
    const h = setup();
    h.dispute();
    await h.tick();
    h.ports.clock.advance(3 * HOUR); // created long ago: only the ruling's age counts
    h.foreign.receive(1n, { ruling: 1n });
    h.world.rpcDown = true;
    const seenAt = h.ports.clock.now().toISOString();
    await h.tickForeign();
    expect(await h.row(1n)).toMatchObject({ stage: "ruled", lastClass: "rpc-error" });
    h.ports.clock.advance(HOUR - MINUTE);
    await h.tickForeign();
    expect(h.ports.notifier.sent).toEqual([]);
    h.ports.clock.advance(MINUTE);
    await h.tickForeign();
    expect(stalledWarnings(h)).toHaveLength(1);
    expect(stalledWarnings(h)[0]!.body).toContain(`#1 (ruled, rpc-error, since ${seenAt})`);
    // That time is in memory: after a restart the count starts at its first tick.
    const restarted = h.restart();
    restarted.world.rpcDown = true;
    await restarted.tickForeign();
    expect(await stalledOf(h)).toEqual({ count: 0, disputes: [] });
    h.ports.clock.advance(HOUR);
    await restarted.tickForeign();
    expect((await stalledOf(h)).disputes).toMatchObject([{ foreignId: 1n, stage: "ruled", lastClass: "rpc-error" }]);
  });

  it("leaves out a ruled dispute of an arbitrable off the allowlist", async () => {
    const h = setup({ executeRuling: { arbitrables: ["0x00000000000000000000000000000000000000aa"] } });
    h.dispute();
    await h.tick();
    h.foreign.receive(1n, { ruling: 1n });
    for (let hour = 0; hour < 8; hour++) {
      await h.tick();
      h.ports.clock.advance(HOUR);
    }
    await h.tick();
    expect(await h.row(1n)).toMatchObject({ stage: "ruled", lastClass: "not-allowlisted" });
    expect(h.ports.notifier.sent).toEqual([]);
    expect(await stalledOf(h)).toEqual({ count: 0, disputes: [] });
  });

  it("leaves out a parked dispute: its execution given up", async () => {
    const h = setup({ executeRuling: { maxAttempts: 1 } });
    h.dispute();
    await h.tick();
    h.foreign.receive(1n, { ruling: 1n });
    h.world.executeRevert = errorString("lightbulb broken");
    await h.tickForeign();
    expect((await h.row(1n)).stage).toBe("parked");
    h.ports.clock.advance(8 * HOUR);
    await h.tick();
    expect(stalledWarnings(h)).toEqual([]);
    expect(await stalledOf(h)).toEqual({ count: 0, disputes: [] });
  });
});
