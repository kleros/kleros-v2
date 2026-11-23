import { decodeFunctionData, encodeAbiParameters, encodeErrorResult, slice, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { foreignGatewayAbi, homeGatewayAbi } from "../contracts/abi";
import type { DisputeRecord, TxRequest } from "../domain";
import { computeDisputeHash, decodeDisputeMessage, encodeDisputeMessage } from "../gateway/disputeMessage";
import { withBuffer } from "../platform/executor/executor";
import { ABORTED, GAS_CAP, GAS_RESERVE, type SubmitOptions, type SubmitOutcome } from "../ports";
import {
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
const COST = 10n ** 17n;
const DAY_MS = 86_400_000;

const revertError = (data: Hex | "none") => new Error(`Execution reverted for an unknown reason. revertData=${data}`);
/** A revert with no data: `ChainClient` writes `revertData=none`. */
const NO_DATA = "none";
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
  /** A court-side revert of `createReceivedDispute` (after the HomeGateway's own checks). */
  createRevert: Hex | null = null;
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
   * of its fee); `stripped` is a node that drops every revert's data, the timeout check's included.
   */
  failureRevert: "dispatch" | "stripped" | null = null;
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
        if (this.homeBalance < COST) throw revertError(hgError("InsufficientFunds", [COST, this.homeBalance]));
        if (this.createRevert) throw revertError(this.createRevert);
        return this.createGas;
      }
      if (functionName === "sendCreationFailure") {
        const state = home.received.get((args![0] as Hex).toLowerCase())!;
        const now = BigInt(Math.floor(ports.clock.now().getTime() / 1000));
        const stripped = this.failureRevert === "stripped";
        if (now < state.receivedAt + home.creationTimeoutValue) {
          throw revertError(stripped ? NO_DATA : hgError("CreationTimeoutNotPassed"));
        }
        if (this.failureRevert) throw revertError(NO_DATA);
        return 300_000n;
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

function setup(pairConfig: Record<string, unknown> = {}, dispute: Record<string, unknown> = {}): Harness {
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

  it("raises one critical per unknown delivery and never services it (R10)", async () => {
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

  it("never stores a delivery for a dispute the ForeignGateway has not relayed: one critical (R10)", async () => {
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
    // Relayed afterwards: R10 no longer holds; the delivered message is read again (with one warning) and created.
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

  it("marks a dispute created by someone else done by state, with no submit and no notification (R6)", async () => {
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

  it("retries a refusal under a new operation and key, counting no attempt (R3)", async () => {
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
    h.world.outcome = null;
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
    expect(await h.row(1n)).toMatchObject({ stage: "received", openOperationId: operation!.id, gas: {} });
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

  it("marks a replaced transaction attention once, stops sending, and closes the row by state (R4)", async () => {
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

  it("marks a pending create attention once when resolve returns unknown, and sends nothing more (R4)", async () => {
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

  it("believes someone else's create only once it is confirmed, and sends nothing meanwhile (R6)", async () => {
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
    // A second dispute, whose stored copy fails the R1 checks and whose log a reorg moved to block 996.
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

  it("re-fetches a stored message that fails the R1 checks by its locator, then creates", async () => {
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

  it("parks a dispute whose delivered message still fails the R1 checks, with one critical", async () => {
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
  it("waits for funds, publishes the demand, warns once and creates once funded (D-B)", async () => {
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

  it("marks a dispute past its creation timeout failure-due, by chain time, and never sends the failure", async () => {
    const h = setup();
    h.world.createRevert = errorString("court says no");
    h.dispute();
    await h.tick();
    expect((await h.row(1n)).stage).toBe("received");
    // The bot clock is past the deadline but within the margin of it: the chain decides.
    h.ports.clock.advance(7 * DAY_MS - 60_000);
    h.ports.clock.advance(3_600_000);
    await h.tickHome();
    let row = await h.row(1n);
    expect(row).toMatchObject({ stage: "failure-due", lastClass: "court-reverted" });
    expect(row.attempts.create).toBeGreaterThan(0);
    expect((await h.summary()).failureDue).toBe(1);
    for (let i = 0; i < 5; i++) {
      h.ports.clock.advance(3_600_000);
      await h.tickHome();
    }
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
    // The create still lands past the deadline (R6): whichever lands first wins.
    h.world.createRevert = null;
    h.ports.clock.advance(3_600_000);
    await h.tickHome();
    row = await h.row(1n);
    expect(row.stage).toBe("created");
    expect(callsTo(h, "sendCreationFailure")).toEqual([]);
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
    expect(h.ports.notifier.sent.map((sent) => sent.severity)).toEqual(["warning", "critical"]);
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
    expect(h.ports.notifier.sent).toHaveLength(2);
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
    expect(h.ports.notifier.sent).toHaveLength(2);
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
    expect(h.ports.notifier.sent).toHaveLength(2);
  });

  it("keeps a failure-due dispute failure-due when one tick's reads fail", async () => {
    const h = setup();
    h.world.createRevert = errorString("court says no");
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
    expect(await h.row(1n)).toMatchObject({ stage: "failure-due", lastClass: "court-reverted" });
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

  it("skips a call above its soft cap, warns once, and sends nothing (R5)", async () => {
    const h = setup({ gasCaps: { createReceivedDispute: 260_000 } });
    h.dispute();
    await h.tick();
    expect(await h.row(1n)).toMatchObject({ stage: "received", lastClass: "over-soft-cap" });
    h.ports.clock.advance(120_000);
    await h.tickHome();
    expect(h.ports.executor.submissions).toEqual([]);
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
    expect((await h.summary()).overCap).toBe(1);
    // R5: an over-cap skip never counts as a revert (D-A).
    expect((await h.row(1n)).attempts.create).toBe(0);
    // Under the cap again (buffer included): sent.
    h.world.createGas = 200_000n;
    h.ports.clock.advance(120_000);
    await h.tickHome();
    expect(callsTo(h, "createReceivedDispute")).toHaveLength(1);
  });

  it("handles the executor's gas-cap refusal as the soft cap: one warning, the backoff, no attempt (R5)", async () => {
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

  it("retries a gas-reserve refusal under a new operation and key, counting no attempt (R3)", async () => {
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
    h.world.outcome = null;
    await h.tickHome();
    const keys = h.ports.executor.submissions.map((submission) => submission.options.idempotencyKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect((await h.row(1n)).stage).toBe("created");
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
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
    expect(h.ports.executor.submissions).toEqual([]);
  });
});

describe("dispute lane: executeRuling", () => {
  async function ruled(h: Harness) {
    h.dispute();
    await h.tick();
    h.foreign.receive(1n, { ruling: 1n });
  }

  it("gives a reverting arbitrable up after maxAttempts with one warning, then re-checks slowly (R8)", async () => {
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
    expect(h.ports.notifier.bySeverity("warning")).toHaveLength(1);
    expect(callsTo(h, "executeRuling")).toEqual([]);
    // Executed by someone else: done at the slow re-check.
    h.foreign.execute(1n);
    h.ports.clock.advance(6 * 3_600_000);
    await h.tickForeign();
    expect((await h.row(1n)).stage).toBe("done");
    expect(h.ports.notifier.sent).toHaveLength(1);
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

  it("marks a replaced executeRuling attention once, and closes the row once it shows executed (R4)", async () => {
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

  it("believes someone else's executeRuling only once it is confirmed, and sends nothing meanwhile (R6)", async () => {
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

describe("dispute lane: the version gate (R2)", () => {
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
