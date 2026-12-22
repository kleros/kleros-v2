import { concat, http, keccak256, toFunctionSelector, type Hex, type TransactionReceipt } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { homeGatewayAbi } from "../contracts/abi";
import { testContract } from "../contracts/testContracts";
import type { TxRequest } from "../domain";
import { classify, type CallOutcome, type HomeStateView } from "../dispute/classify";
import { acceptedGatewayVersions, disputeConfigSchema } from "../dispute/config";
import { ViemChainClient } from "../platform/chains/chainClient";
import { Redactor } from "../platform/redact";
import { startAnvil, type AnvilInstance } from "../platform/testkit/anvil";
import type { DisputeMessage, DisputeReceivedLog } from "../ports";
import {
  CREATE_RECEIVED_DISPUTE_SELECTOR,
  checkCreateMessage,
  computeDisputeHash,
  decodeDisputeMessage,
  encodeDisputeMessage,
} from "./disputeMessage";
import { ForeignDisputeGatewayAdapter } from "./foreignDisputes";
import { HomeDisputeGatewayAdapter } from "./homeDisputes";
import {
  call,
  deployTwoStep,
  dispatchedMessages,
  LIGHTBULB_EXTRA_DATA,
  makeLeg,
  MIN_JURORS,
  read,
  send,
  ZERO_ADDRESS,
  type TwoStepAnvil,
  type YahoMessage,
} from "./twoStepAnvil";
import { checkGatewayVersions } from "./versionGate";

/**
 * The dispute adapters, the message checks and the classifier against the compiled two-step gateways,
 * with the contracts of the tests-only export. Two Anvils with their own chain IDs (8453 foreign, 42161 home), so a
 * hash built with the wrong chain or gateway cannot pass. The test plays Yaru on both legs; KlerosCoreRuler is the
 * court. The bot side reads through `ViemChainClient` with the real redactor holding a secret, so every revert the
 * classifier reads went through it, as in production.
 */

const FOREIGN_CHAIN_ID = 8453;
const HOME_CHAIN_ID = 42161;
const TEMPLATE_URI = "https://example.org/kleros/lightbulb-template.json?v=1";
const SECRET_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const PAIR = "base-arbitrum";

const selector = (signature: string) => toFunctionSelector(`function ${signature}`);
const lower = (address: string) => address.toLowerCase();

let foreignAnvil: AnvilInstance;
let homeAnvil: AnvilInstance;
let stack: TwoStepAnvil;
let home: HomeDisputeGatewayAdapter;
let foreign: ForeignDisputeGatewayAdapter;
let homeChain: ViemChainClient;
let foreignChain: ViemChainClient;
const redactor = new Redactor([SECRET_KEY]);

beforeAll(async () => {
  [foreignAnvil, homeAnvil] = await Promise.all([startAnvil(FOREIGN_CHAIN_ID), startAnvil(HOME_CHAIN_ID)]);
  stack = await deployTwoStep(makeLeg(foreignAnvil), makeLeg(homeAnvil), { templateUri: TEMPLATE_URI });
  homeChain = new ViemChainClient(HOME_CHAIN_ID, http(homeAnvil.url), redactor.text);
  foreignChain = new ViemChainClient(FOREIGN_CHAIN_ID, http(foreignAnvil.url), redactor.text);
  home = new HomeDisputeGatewayAdapter(PAIR, homeChain, stack.contracts.homeGateway);
  foreign = new ForeignDisputeGatewayAdapter(PAIR, foreignChain, stack.contracts.foreignGateway);
});

afterAll(async () => {
  await Promise.all([foreignAnvil?.stop(), homeAnvil?.stop()]);
});

/** The lane's pre-simulation from the bot's EOA: the estimate, or the error `ChainClient` threw. */
async function simulate(chain: ViemChainClient, request: TxRequest): Promise<CallOutcome> {
  try {
    return { kind: "simulated", gas: await chain.estimateGas(request, stack.accounts.bot) };
  } catch (error) {
    return { kind: "simulation-error", error };
  }
}

const errorOf = (outcome: CallOutcome) => {
  if (outcome.kind !== "simulation-error") throw new Error(`expected a simulation error, got ${outcome.kind}`);
  return (outcome.error as Error).message;
};

/** The bot's EOA sends the request (as the executor would), and the outcome it would report. */
async function submitAsBot(leg: TwoStepAnvil["home"], request: TxRequest): Promise<CallOutcome> {
  const receipt: TransactionReceipt = await send(leg, stack.accounts.bot, request.to, request.data);
  expect(receipt.status).toBe("success");
  return {
    kind: "submitted",
    outcome: {
      status: "confirmed",
      hash: receipt.transactionHash,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
    },
  };
}

async function homeState(hash: Hex): Promise<HomeStateView> {
  const { receivedAt, created, creationFailed } = await home.receivedDispute(hash);
  return { receivedAt, created, creationFailed };
}

async function foreignState(foreignId: bigint) {
  const ruling = await foreign.receivedRuling(foreignId);
  const hash = await foreign.disputeHash(foreignId);
  const { ruled } = await foreign.disputeData(hash);
  return { ruled, executed: ruling.executed };
}

describe("two-step dispute adapters on Anvil", () => {
  let hash: Hex;
  let log: DisputeReceivedLog;
  let message: DisputeMessage;
  let request: TxRequest;
  let homeDisputeId: bigint;
  let delivered: YahoMessage;

  it("finds a relayed dispute on both gateways under the hash both computed", async () => {
    const { foreignId, messages } = await stack.requestSwitch();
    expect(foreignId).toBe(1n);
    expect(messages).toHaveLength(1);
    delivered = messages[0]!;
    await stack.deliverHome(messages);

    const dispute = await foreign.readDispute(1n);
    expect(dispute).not.toBeNull();
    expect(dispute!.data).toMatchObject({
      id: 1n,
      ruled: false,
      relayed: true,
      feeToken: ZERO_ADDRESS,
      feesForJurors: stack.feeForJuror * MIN_JURORS,
      feesForBridging: 0n,
    });
    expect(lower(dispute!.data.arbitrable)).toBe(lower(stack.contracts.lightbulb));
    expect(dispute!.ruling).toEqual({ ruling: 0n, creationFailed: false, executed: false });
    expect(dispute!.refundPending).toBe(false);
    expect(await foreign.readDispute(2n)).toBeNull();

    const logs = await home.disputeReceivedLogs(0n, await homeChain.getBlockNumber());
    expect(logs).toHaveLength(1);
    log = logs[0]!;
    hash = dispute!.hash;
    expect(log.hash).toBe(hash);
    // What Yaru delivered, what DisputeReceived logged and what the bot re-encodes are the same bytes.
    expect(log.message.data).toBe(messages[0]!.data);
    message = decodeDisputeMessage(log.message.data);
    expect(message).toMatchObject({
      foreignDisputeID: 1n,
      choices: 2n,
      extraData: LIGHTBULB_EXTRA_DATA,
      externalDisputeID: 1n,
      templateId: 0n,
      templateUri: TEMPLATE_URI,
      oracleIDs: [0n, 1n],
      threshold: 2n,
    });
    expect(encodeDisputeMessage(message)).toBe(log.message.data);

    const received = await home.receivedDispute(hash);
    expect(received).toMatchObject({ created: false, creationFailed: false, threshold: 2n, oracleIDs: [0n, 1n] });
    expect(received.receivedAt).toBeGreaterThan(0n);
    expect(received.messageHash).toBe(keccak256(log.message.data));

    // The HomeGateway's recomputation, with the foreign chain ID and gateway, is the ForeignGateway's own hash.
    expect(computeDisputeHash(message, FOREIGN_CHAIN_ID, stack.contracts.foreignGateway)).toBe(hash);
    expect(computeDisputeHash(message, HOME_CHAIN_ID, stack.contracts.foreignGateway)).not.toBe(hash);
    expect(computeDisputeHash(message, FOREIGN_CHAIN_ID, stack.contracts.homeGateway)).not.toBe(hash);

    const { blockNumber, transactionHash, logIndex } = log.message;
    const locator = { blockNumber, transactionHash, logIndex };
    expect(await home.disputeReceivedLogAt(hash, locator)).toEqual(log);
    expect(await home.disputeReceivedLogAt(hash, { ...locator, logIndex: locator.logIndex + 1 })).toBeNull();
    expect(await home.disputeReceivedLogAt(`0x${"1".repeat(64)}`, locator)).toBeNull();
  });

  it("builds the create from the delivered bytes and refuses a redacted or altered copy", async () => {
    const check = await home.createTx(hash, log.message.data);
    if (!check.ok) throw new Error(check.detail);
    request = check.request;
    expect(request).toEqual({
      chainId: HOME_CHAIN_ID,
      to: stack.contracts.homeGateway,
      value: 0n,
      data: concat([CREATE_RECEIVED_DISPUTE_SELECTOR, log.message.data]),
    });
    expect(check.message.templateUri).toBe(TEMPLATE_URI);

    // The redaction hazard: the copy a redacted store would give back hashes to another message.
    expect(redactor.text(TEMPLATE_URI)).toBe("[redacted-url]");
    const redacted = encodeDisputeMessage({ ...message, templateUri: redactor.text(TEMPLATE_URI) });
    expect(await home.createTx(hash, redacted)).toMatchObject({ ok: false, reason: "message-hash" });
    // The HomeGateway would refuse it too, with UnexpectedMessage: never a creation failure.
    const unexpected = await simulate(homeChain, {
      ...request,
      data: concat([CREATE_RECEIVED_DISPUTE_SELECTOR, redacted]),
    });
    expect(errorOf(unexpected)).toMatch(new RegExp(`revertData=${selector("UnexpectedMessage()")}$`));
    expect(
      classify("create", unexpected, { home: await homeState(hash), messageVerified: true, pastDeadline: true })
    ).toMatchObject({ class: "unexpected-message", action: "park", qualifiesForFailure: false });

    // Another extraData is another dispute: the HomeGateway has not received it (DisputeDoesNotExist), so an
    // unchecked calldata must never count as a court revert for the creation failure.
    const altered = encodeDisputeMessage({ ...message, extraData: `${LIGHTBULB_EXTRA_DATA}00` as Hex });
    expect(await home.createTx(hash, altered)).toMatchObject({ ok: false, reason: "message-hash" });
    const missing = await simulate(homeChain, {
      ...request,
      data: concat([CREATE_RECEIVED_DISPUTE_SELECTOR, altered]),
    });
    expect(errorOf(missing)).toMatch(new RegExp(`revertData=${selector("DisputeDoesNotExist()")}$`));
    expect(
      classify("create", missing, { home: await homeState(hash), messageVerified: false, pastDeadline: true })
    ).toMatchObject({ class: "court-reverted", qualifiesForFailure: false });

    // A hash made with the wrong chain ID is refused before any call.
    const received = await home.receivedDispute(hash);
    expect(
      checkCreateMessage({
        chainId: HOME_CHAIN_ID,
        homeGateway: stack.contracts.homeGateway,
        hash,
        messageData: log.message.data,
        received,
        foreignChainId: BigInt(HOME_CHAIN_ID),
        foreignGateway: stack.contracts.foreignGateway,
      })
    ).toMatchObject({ ok: false, reason: "dispute-hash" });
  });

  it("reads an unfunded HomeGateway's InsufficientFunds, via the redactor, as waiting for funds", async () => {
    const outcome = await simulate(homeChain, request);
    const text = errorOf(outcome);
    expect(text).toMatch(new RegExp(`revertData=${selector("InsufficientFunds(uint256,uint256)")}[0-9a-f]{128}$`));
    const cost = stack.feeForJuror * MIN_JURORS;
    for (const pastDeadline of [false, true]) {
      expect(
        classify("create", outcome, { home: await homeState(hash), messageVerified: true, pastDeadline })
      ).toMatchObject({
        class: "insufficient-funds",
        action: "wait-funds",
        qualifiesForFailure: false,
        funds: { required: cost, available: 0n },
      });
    }
  });

  it("classifies RulingModeNotSet from KlerosCoreRuler as an unnamed court revert", async () => {
    const funded = await send(stack.home, stack.accounts.governor, stack.contracts.homeGateway, "0x", {
      value: 10n ** 18n,
    });
    expect(funded.status).toBe("success");
    const outcome = await simulate(homeChain, request);
    const rulingModeNotSet = selector("RulingModeNotSet()");
    // The selector is the ruler's own error, which the HomeGateway ABI does not have.
    expect(testContract("KlerosCoreRuler").abi).toContainEqual(
      expect.objectContaining({ type: "error", name: "RulingModeNotSet" })
    );
    expect(errorOf(outcome)).toMatch(new RegExp(`revertData=${rulingModeNotSet}$`));
    const state = await homeState(hash);
    expect(classify("create", outcome, { home: state, messageVerified: true, pastDeadline: false })).toMatchObject({
      class: "court-reverted-unnamed",
      action: "backoff",
      qualifiesForFailure: false,
      revert: { kind: "unnamed", selector: rulingModeNotSet },
    });
    expect(
      classify("create", outcome, { home: state, messageVerified: true, pastDeadline: true }).qualifiesForFailure
    ).toBe(true);
  });

  it("reads DisputeDoesNotExist from a ruler in automatic mode as a court revert that qualifies", async () => {
    const ruler = testContract("KlerosCoreRuler");
    await call(
      stack.home,
      stack.accounts.ruler,
      stack.contracts.ruler,
      ruler.abi,
      "changeRulingModeToAutomaticPreset",
      [stack.contracts.homeGateway, 1n, false, false]
    );
    const outcome = await simulate(homeChain, request);
    expect(errorOf(outcome)).toMatch(new RegExp(`revertData=${selector("DisputeDoesNotExist()")}$`));
    const state = await homeState(hash);
    expect(state.receivedAt).toBeGreaterThan(0n);
    expect(classify("create", outcome, { home: state, messageVerified: true, pastDeadline: true })).toMatchObject({
      class: "court-reverted",
      action: "backoff",
      qualifiesForFailure: true,
      revert: { kind: "named", name: "DisputeDoesNotExist" },
    });
  });

  it("creates with the bot's request; a repeat reverts DisputeAlreadyCreated, done by state only", async () => {
    const ruler = testContract("KlerosCoreRuler");
    await call(stack.home, stack.accounts.ruler, stack.contracts.ruler, ruler.abi, "changeRulingModeToManual", [
      stack.contracts.homeGateway,
    ]);
    const stale = await homeState(hash);
    const ready = await simulate(homeChain, request);
    expect(classify("create", ready, { home: stale, messageVerified: true, pastDeadline: false })).toMatchObject({
      class: "ready",
      action: "submit",
    });

    const confirmed = await submitAsBot(stack.home, request);
    const fresh = await homeState(hash);
    expect(fresh.created).toBe(true);
    expect(classify("create", confirmed, { home: fresh, messageVerified: true, pastDeadline: false })).toMatchObject({
      class: "confirmed",
      action: "done",
      done: true,
    });
    homeDisputeId = await read<bigint>(stack.home, stack.contracts.homeGateway, homeGatewayAbi, "disputeHashtoID", [
      hash,
    ]);

    const again = await simulate(homeChain, request);
    expect(errorOf(again)).toMatch(new RegExp(`revertData=${selector("DisputeAlreadyCreated()")}$`));
    expect(classify("create", again, { home: fresh, messageVerified: true, pastDeadline: true })).toMatchObject({
      class: "done-elsewhere",
      action: "done",
      done: true,
      qualifiesForFailure: false,
    });
    // The same revert with a state read that lags: read again, never done, never a failure.
    expect(classify("create", again, { home: stale, messageVerified: true, pastDeadline: true })).toMatchObject({
      class: "selector-contradicts-state",
      action: "recheck",
      done: false,
      qualifiesForFailure: false,
    });
  });

  it("executes the relayed ruling, which switches the lightbulb; a repeat is done by state only", async () => {
    const executeTx = foreign.executeRulingTx(1n);
    const early = await simulate(foreignChain, executeTx);
    expect(errorOf(early)).toMatch(new RegExp(`revertData=${selector("RulingNotReceived()")}$`));
    expect(classify("execute", early, { foreign: await foreignState(1n) })).toMatchObject({
      class: "not-ruled",
      action: "wait",
    });
    // The ForeignGateway's own guard with a state read that already says ruled: the simulation lagged, so it is read
    // again and counts no attempt.
    expect(classify("execute", early, { foreign: { ruled: true, executed: false } })).toMatchObject({
      class: "selector-contradicts-state",
      action: "recheck",
      done: false,
    });

    const { messages } = await stack.rule(homeDisputeId, 1n);
    expect(messages).toHaveLength(1);
    await stack.deliverForeign(messages);
    const ruled = await foreign.readDispute(1n);
    expect(ruled!.data.ruled).toBe(true);
    expect(ruled!.ruling).toEqual({ ruling: 1n, creationFailed: false, executed: false });

    const ready = await simulate(foreignChain, executeTx);
    expect(classify("execute", ready, { foreign: await foreignState(1n) })).toMatchObject({ class: "ready" });
    const confirmed = await submitAsBot(stack.foreign, executeTx);
    const lightbulb = testContract("GatewayLightbulb");
    expect(
      await read<boolean>(stack.foreign, stack.contracts.lightbulb, lightbulb.abi, "lightbulbIsOn", [
        stack.accounts.requester,
      ])
    ).toBe(true);
    const done = await foreignState(1n);
    expect(classify("execute", confirmed, { foreign: done })).toMatchObject({ class: "confirmed", done: true });

    const again = await simulate(foreignChain, executeTx);
    expect(errorOf(again)).toMatch(new RegExp(`revertData=${selector("RulingAlreadyExecuted()")}$`));
    expect(classify("execute", again, { foreign: done })).toMatchObject({ class: "done-elsewhere", done: true });
    // The selector is shared with KlerosCoreRuler and KlerosCoreBase: with executed false it is the arbitrable's.
    expect(classify("execute", again, { foreign: { ruled: true, executed: false } })).toMatchObject({
      class: "arbitrable-reverted",
      action: "backoff",
      done: false,
    });
  });

  it("gates the failure on chain time; it lands first, the create is moot, the refund pends", async () => {
    const second = await stack.requestSwitch();
    expect(second.foreignId).toBe(2n);
    await stack.deliverHome(second.messages);
    const dispute = await foreign.readDispute(2n);
    const secondHash = dispute!.hash;
    const [secondLog] = (await home.disputeReceivedLogs(0n, await homeChain.getBlockNumber())).filter(
      (entry) => entry.hash === secondHash
    );
    const failureTx = home.sendCreationFailureTx(secondHash);

    const early = await simulate(homeChain, failureTx);
    expect(errorOf(early)).toMatch(new RegExp(`revertData=${selector("CreationTimeoutNotPassed()")}$`));
    expect(classify("failure", early, { home: await homeState(secondHash) })).toMatchObject({
      class: "timeout-not-passed",
      action: "wait",
      deadline: "not-passed",
    });

    const timeout = await home.creationTimeout();
    expect(timeout).toBe(7n * 24n * 3600n);
    await homeAnvil.rpc("evm_increaseTime", [Number(timeout)]);
    await homeAnvil.rpc("evm_mine");
    const late = await simulate(homeChain, failureTx);
    expect(classify("failure", late, { home: await homeState(secondHash) })).toMatchObject({
      class: "ready",
      action: "submit",
      deadline: "passed",
    });

    // The final create attempt still passes here (funded, ruler manual): the bot creates rather than fails.
    const createCheck = await home.createTx(secondHash, secondLog!.message.data);
    if (!createCheck.ok) throw new Error(createCheck.detail);
    const finalAttempt = await simulate(homeChain, createCheck.request);
    expect(
      classify("create", finalAttempt, { home: await homeState(secondHash), messageVerified: true, pastDeadline: true })
    ).toMatchObject({ class: "ready", action: "submit", qualifiesForFailure: false });

    // Someone else sends the failure first.
    const sent = await send(stack.home, stack.accounts.other, failureTx.to, failureTx.data);
    expect(sent.status).toBe("success");
    const afterFailure = await homeState(secondHash);
    expect(afterFailure.creationFailed).toBe(true);
    const failureAgain = await simulate(homeChain, failureTx);
    expect(errorOf(failureAgain)).toMatch(new RegExp(`revertData=${selector("CreationFailureAlreadySent()")}$`));
    expect(classify("failure", failureAgain, { home: afterFailure })).toMatchObject({
      class: "done-elsewhere",
      done: true,
    });
    const createAgain = await simulate(homeChain, createCheck.request);
    expect(errorOf(createAgain)).toMatch(new RegExp(`revertData=${selector("CreationFailureAlreadySent()")}$`));
    expect(
      classify("create", createAgain, { home: afterFailure, messageVerified: true, pastDeadline: true })
    ).toMatchObject({ class: "moot", action: "done", done: true, qualifiesForFailure: false });

    // The failure reaches the ForeignGateway; executing it leaves the refund pending.
    await stack.deliverForeign(dispatchedMessages(sent, stack.contracts.homeYaho));
    const failed = await foreign.readDispute(2n);
    expect(failed!.data.ruled).toBe(true);
    expect(failed!.ruling).toEqual({ ruling: 0n, creationFailed: true, executed: false });
    await submitAsBot(stack.foreign, foreign.executeRulingTx(2n));
    const executed = await foreign.readDispute(2n);
    expect(executed!.ruling.executed).toBe(true);
    expect(executed!.refundPending).toBe(true);
  });

  it("gates on version() of both gateways: the deployed HomeGateway is 0.9.3, the ForeignGateway 0.9.0", async () => {
    const defaults = acceptedGatewayVersions(disputeConfigSchema.parse({}));
    expect(await checkGatewayVersions(home, foreign, defaults)).toEqual({
      status: "supported",
      home: "0.9.3",
      foreign: "0.9.0",
    });
    // A configuration that accepts 0.9.0 alone, from both, refuses this HomeGateway.
    expect(await checkGatewayVersions(home, foreign, { home: ["0.9.0"], foreign: ["0.9.0"] })).toMatchObject({
      status: "unsupported",
      home: "0.9.3",
      foreign: "0.9.0",
    });
    expect(await checkGatewayVersions(home, foreign, { home: ["0.8.0"], foreign: ["0.8.0"] })).toMatchObject({
      status: "unsupported",
      home: "0.9.3",
      foreign: "0.9.0",
    });
    // A contract without version() (a Yaho), and an address with no contract.
    const noVersion = new HomeDisputeGatewayAdapter(PAIR, homeChain, stack.contracts.homeYaho);
    expect(await noVersion.version()).toBeNull();
    const noContract = new ForeignDisputeGatewayAdapter(
      PAIR,
      foreignChain,
      "0x000000000000000000000000000000000000dEaD"
    );
    expect(await noContract.version()).toBeNull();
    expect(await checkGatewayVersions(noVersion, noContract, defaults)).toMatchObject({
      status: "unsupported",
      home: null,
      foreign: null,
    });
    // A contract that answers every call with no data and no revert (code STOP, as a fallback that does not revert):
    // not a gateway, so unsupported, never an unreadable RPC problem.
    const silent = "0x000000000000000000000000000000000000c0DE";
    await homeAnvil.rpc("anvil_setCode", [silent, "0x00"]);
    expect(await homeChain.getCode(silent)).toBe("0x00");
    const silentHome = new HomeDisputeGatewayAdapter(PAIR, homeChain, silent);
    expect(await silentHome.version()).toBeNull();
    expect(await checkGatewayVersions(silentHome, foreign, defaults)).toMatchObject({
      status: "unsupported",
      home: null,
      foreign: "0.9.0",
    });
  });

  it("reads an unknown delivery as a hash the ForeignGateway never relayed", async () => {
    // A message that passed the oracle threshold at home without coming from the ForeignGateway: Yaru delivers it.
    const forged = { ...message, foreignDisputeID: 99n, externalDisputeID: 99n };
    const from = await homeChain.getBlockNumber();
    await stack.deliverHome([
      { ...delivered, messageId: delivered.messageId + 1000n, data: encodeDisputeMessage(forged) },
    ]);
    const forgedHash = computeDisputeHash(forged, FOREIGN_CHAIN_ID, stack.contracts.foreignGateway);
    const logs = await home.disputeReceivedLogs(from + 1n, await homeChain.getBlockNumber());
    expect(logs.map((entry) => entry.hash)).toEqual([forgedHash]);
    expect((await home.receivedDispute(forgedHash)).receivedAt).toBeGreaterThan(0n);
    expect(await foreign.disputeData(forgedHash)).toEqual({
      id: 0n,
      ruled: false,
      arbitrable: ZERO_ADDRESS,
      relayed: false,
      feeToken: ZERO_ADDRESS,
      feesForJurors: 0n,
      feesForBridging: 0n,
    });
    // A relayed one, for contrast.
    expect((await foreign.disputeData(hash)).relayed).toBe(true);
  });
});

describe("the two-step fixture on one Anvil, as contracts/deploy/03-veashi-mock.ts deploys it", () => {
  let single: AnvilInstance;
  let one: TwoStepAnvil;

  beforeAll(async () => {
    single = await startAnvil(HOME_CHAIN_ID);
    const leg = makeLeg(single);
    one = await deployTwoStep(leg, leg, { templateUri: TEMPLATE_URI });
  });

  afterAll(async () => {
    await single?.stop();
  });

  it("relays, creates, rules and executes with the source chain ID the same on both legs", async () => {
    const chain = new ViemChainClient(HOME_CHAIN_ID, http(single.url), redactor.text);
    const homeOne = new HomeDisputeGatewayAdapter(PAIR, chain, one.contracts.homeGateway);
    const foreignOne = new ForeignDisputeGatewayAdapter(PAIR, chain, one.contracts.foreignGateway);
    await send(one.home, one.accounts.governor, one.contracts.homeGateway, "0x", { value: 10n ** 18n });
    const ruler = testContract("KlerosCoreRuler");
    await call(one.home, one.accounts.ruler, one.contracts.ruler, ruler.abi, "changeRulingModeToManual", [
      one.contracts.homeGateway,
    ]);

    const { foreignId, messages } = await one.requestSwitch();
    await one.deliverHome(messages);
    const dispute = await foreignOne.readDispute(foreignId);
    const [logged] = await homeOne.disputeReceivedLogs(0n, await chain.getBlockNumber());
    expect(logged!.hash).toBe(dispute!.hash);
    expect(
      computeDisputeHash(decodeDisputeMessage(logged!.message.data), HOME_CHAIN_ID, one.contracts.foreignGateway)
    ).toBe(dispute!.hash);

    const check = await homeOne.createTx(dispute!.hash, logged!.message.data);
    if (!check.ok) throw new Error(check.detail);
    expect((await send(one.home, one.accounts.bot, check.request.to, check.request.data)).status).toBe("success");
    expect((await homeOne.receivedDispute(dispute!.hash)).created).toBe(true);

    const homeId = await read<bigint>(one.home, one.contracts.homeGateway, homeGatewayAbi, "disputeHashtoID", [
      dispute!.hash,
    ]);
    const ruling = await one.rule(homeId, 1n);
    await one.deliverForeign(ruling.messages);
    const executeTx = foreignOne.executeRulingTx(foreignId);
    expect((await send(one.foreign, one.accounts.bot, executeTx.to, executeTx.data)).status).toBe("success");
    expect((await foreignOne.readDispute(foreignId))!.ruling).toEqual({
      ruling: 1n,
      creationFailed: false,
      executed: true,
    });
  });
});
