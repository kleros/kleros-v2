import { BaseError, encodeAbiParameters, encodeErrorResult, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { foreignGatewayAbi, homeGatewayAbi } from "../contracts/abi";
import type { DisputeAction } from "../domain";
import { ABORTED, GAS_CAP, GAS_RESERVE, type MessageCheckFailure, type SubmitOutcome } from "../ports";
import {
  CLASSES_BY_CALL,
  DISPUTE_CLASSES,
  UNNAMED_COURT_REVERT_QUALIFIES,
  classify,
  type CallOutcome,
  type ClassAction,
  type Classification,
  type ClassifyStates,
  type DisputeClass,
  type ForeignStateView,
  type HomeStateView,
} from "./classify";

// States read after the outcome.
const RECEIVED: HomeStateView = { receivedAt: 1_700_000_000n, created: false, creationFailed: false };
const NOT_DELIVERED: HomeStateView = { receivedAt: 0n, created: false, creationFailed: false };
const CREATED: HomeStateView = { ...RECEIVED, created: true };
const FAILED: HomeStateView = { ...RECEIVED, creationFailed: true };
const RULED: ForeignStateView = { ruled: true, executed: false };
const NOT_RULED: ForeignStateView = { ruled: false, executed: false };
const EXECUTED: ForeignStateView = { ruled: true, executed: true };

const TX: Hex = `0x${"ab".repeat(32)}`;
const OTHER_TX: Hex = `0x${"cd".repeat(32)}`;

const hg = (errorName: string, args?: readonly unknown[]) =>
  encodeErrorResult({ abi: homeGatewayAbi, errorName, args } as never);
const fg = (errorName: string) => encodeErrorResult({ abi: foreignGatewayAbi, errorName } as never);
const errorString = (message: string): Hex =>
  `0x08c379a0${encodeAbiParameters([{ type: "string" }], [message]).slice(2)}`;
const panic = (code: bigint): Hex => `0x4e487b71${encodeAbiParameters([{ type: "uint256" }], [code]).slice(2)}`;
/** KlerosCoreRuler's `RulingModeNotSet()`: a custom error the HomeGateway ABI does not have. */
const RULING_MODE_NOT_SET: Hex = "0xd8f24651";
const UNNAMED: Hex = "0xdeadbeef";

// Outcomes, in the forms ChainClient and the executor give them.
const simulated: CallOutcome = { kind: "simulated", gas: 210_000n };
const simRevert = (data: Hex | "none"): CallOutcome => ({
  kind: "simulation-error",
  // ChainClient errors reach the lane as plain Errors (`plainRpcError`) whose message carries the suffix.
  error: new Error(`Execution reverted for an unknown reason. revertData=${data}`),
});
const simError = (text: string): CallOutcome => ({ kind: "simulation-error", error: new Error(text) });
const submitted = (outcome: SubmitOutcome): CallOutcome => ({ kind: "submitted", outcome });
const confirmed = submitted({ status: "confirmed", hash: TX, blockNumber: 10n, gasUsed: 150_000n });
const pending = submitted({ status: "pending", hash: TX });
const replaced = submitted({ status: "replaced", hash: TX, replacedByHash: OTHER_TX });
const replacedUnknown = submitted({ status: "replaced", hash: TX, replacedByHash: null });
const unknown = submitted({ status: "unknown", hash: TX, detail: "nonce consumed, hash not found" });
const failed = (error: string) => submitted({ status: "failed", error });
const failedRevert = (data: Hex) => failed(`execution reverted revertData=${data}`);
const reverted = (reason: string | null) => submitted({ status: "reverted", hash: TX, reason });
const overCap: CallOutcome = { kind: "over-soft-cap", gas: 5_000_000n, cap: 2_000_000n };
const noMessage: CallOutcome = { kind: "no-message" };
const messageFailed = (reason: MessageCheckFailure, refetched = false): CallOutcome => ({
  kind: "message-check-failed",
  reason,
  detail: `${reason} for 0x01`,
  refetched,
});

const create = (home: HomeStateView | null, extra: { messageVerified?: boolean; pastDeadline?: boolean } = {}) => ({
  home,
  messageVerified: extra.messageVerified ?? true,
  pastDeadline: extra.pastDeadline ?? false,
});
const PAST = { pastDeadline: true };

type Expected = { class: DisputeClass; action: ClassAction } & Partial<
  Pick<Classification, "done" | "qualifiesForFailure" | "deadline" | "funds">
>;
type Case<C extends DisputeAction = DisputeAction> = {
  name: string;
  call: C;
  outcome: CallOutcome;
  state: ClassifyStates[C];
  expected: Expected;
};

const cases: Case[] = [
  // --- createReceivedDispute (plan §3.6 create rows, R7 final attempt) ---
  {
    name: "a passing simulation",
    call: "create",
    outcome: simulated,
    state: create(RECEIVED),
    expected: { class: "ready", action: "submit" },
  },
  {
    name: "a passing final attempt is still a create, never a failure (D-A)",
    call: "create",
    outcome: simulated,
    state: create(RECEIVED, PAST),
    expected: { class: "ready", action: "submit", qualifiesForFailure: false },
  },
  {
    name: "pending",
    call: "create",
    outcome: pending,
    state: create(RECEIVED),
    expected: { class: "pending", action: "resume", done: false },
  },
  {
    name: "pending, the state already created",
    call: "create",
    outcome: pending,
    state: create(CREATED),
    expected: { class: "pending", action: "resume", done: true },
  },
  {
    name: "replaced (R4)",
    call: "create",
    outcome: replaced,
    state: create(RECEIVED),
    expected: { class: "attention", action: "attention", done: false },
  },
  {
    name: "replaced by an unknown transaction, the state created (R4)",
    call: "create",
    outcome: replacedUnknown,
    state: create(CREATED),
    expected: { class: "attention", action: "attention", done: true },
  },
  {
    name: "unknown, the state failed (R4)",
    call: "create",
    outcome: unknown,
    state: create(FAILED),
    expected: { class: "attention", action: "attention", done: true },
  },
  {
    name: "no state read",
    call: "create",
    outcome: simRevert(hg("DisputeAlreadyCreated")),
    state: create(null, PAST),
    expected: { class: "state-unread", action: "recheck", done: false },
  },
  {
    name: "the bot's create confirmed",
    call: "create",
    outcome: confirmed,
    state: create(CREATED),
    expected: { class: "confirmed", action: "done", done: true },
  },
  {
    name: "DisputeAlreadyCreated, the state created: done elsewhere",
    call: "create",
    outcome: simRevert(hg("DisputeAlreadyCreated")),
    state: create(CREATED, PAST),
    expected: { class: "done-elsewhere", action: "done", done: true },
  },
  {
    name: "a passing simulation, the state created: the state wins",
    call: "create",
    outcome: simulated,
    state: create(CREATED),
    expected: { class: "done-elsewhere", action: "done", done: true },
  },
  {
    name: "CreationFailureAlreadySent, the state failed: moot",
    call: "create",
    outcome: simRevert(hg("CreationFailureAlreadySent")),
    state: create(FAILED, PAST),
    expected: { class: "moot", action: "done", done: true },
  },
  {
    name: "a reverted create, the state failed: moot",
    call: "create",
    outcome: reverted(`execution reverted revertData=${hg("CreationFailureAlreadySent")}`),
    state: create(FAILED),
    expected: { class: "moot", action: "done", done: true },
  },
  {
    name: "confirmed, the state lags",
    call: "create",
    outcome: confirmed,
    state: create(RECEIVED),
    expected: { class: "awaiting-state", action: "recheck", done: false },
  },
  {
    name: "DisputeDoesNotExist with receivedAt == 0: not delivered",
    call: "create",
    outcome: simRevert(hg("DisputeDoesNotExist")),
    state: create(NOT_DELIVERED, PAST),
    expected: { class: "not-delivered", action: "wait" },
  },
  {
    name: "not delivered, whatever the outcome",
    call: "create",
    outcome: simulated,
    state: create(NOT_DELIVERED),
    expected: { class: "not-delivered", action: "wait" },
  },
  {
    name: "no stored message",
    call: "create",
    outcome: noMessage,
    state: create(RECEIVED, PAST),
    expected: { class: "no-message", action: "wait" },
  },
  {
    name: "a message check failed: re-fetch by locator once (R1)",
    call: "create",
    outcome: messageFailed("message-hash"),
    state: create(RECEIVED, PAST),
    expected: { class: "message-mismatch", action: "refetch" },
  },
  {
    name: "a message check still failing after the re-fetch: park (R1)",
    call: "create",
    outcome: messageFailed("dispute-hash", true),
    state: create(RECEIVED, PAST),
    expected: { class: "message-mismatch", action: "park" },
  },
  {
    name: "undecodable stored bytes",
    call: "create",
    outcome: messageFailed("undecodable"),
    state: create(RECEIVED),
    expected: { class: "message-mismatch", action: "refetch" },
  },
  {
    name: "non-canonical stored bytes after the re-fetch",
    call: "create",
    outcome: messageFailed("not-canonical", true),
    state: create(RECEIVED),
    expected: { class: "message-mismatch", action: "park" },
  },
  {
    name: "the check read receivedAt 0, the state read did not: it lags",
    call: "create",
    outcome: messageFailed("not-received"),
    state: create(RECEIVED),
    expected: { class: "awaiting-state", action: "recheck" },
  },
  {
    name: "over the soft cap (R5)",
    call: "create",
    outcome: overCap,
    state: create(RECEIVED, PAST),
    expected: { class: "over-soft-cap", action: "skip" },
  },
  {
    name: "a passing simulation of a request the R1 checks did not build: never submitted (R1)",
    call: "create",
    outcome: simulated,
    state: create(RECEIVED, { ...PAST, messageVerified: false }),
    expected: { class: "message-unverified", action: "recheck" },
  },
  {
    name: "over the soft cap, a request the R1 checks did not build",
    call: "create",
    outcome: overCap,
    state: create(RECEIVED, { messageVerified: false }),
    expected: { class: "message-unverified", action: "recheck" },
  },
  {
    name: "a request the R1 checks did not build, the state created: the state wins",
    call: "create",
    outcome: simulated,
    state: create(CREATED, { messageVerified: false }),
    expected: { class: "done-elsewhere", action: "done", done: true },
  },
  {
    name: "the executor aborted",
    call: "create",
    outcome: failed(`${ABORTED} shutdown requested revertData=none`),
    state: create(RECEIVED, PAST),
    expected: { class: "aborted", action: "retry" },
  },
  {
    name: "the gas reserve is short",
    call: "create",
    outcome: failed(`${GAS_RESERVE} 0.01 ETH short revertData=none`),
    state: create(RECEIVED, PAST),
    expected: { class: "gas-reserve", action: "retry" },
  },
  {
    name: "above maxGas",
    call: "create",
    outcome: failed(`${GAS_CAP} 3000000 above 2000000 revertData=none`),
    state: create(RECEIVED, PAST),
    expected: { class: "gas-cap", action: "retry" },
  },
  {
    name: "a transport error in the simulation",
    call: "create",
    outcome: simError("HTTP request failed. Status: 503"),
    state: create(RECEIVED, PAST),
    expected: { class: "rpc-error", action: "retry" },
  },
  {
    name: "a timeout in the simulation",
    call: "create",
    outcome: simError("The request took too long to respond."),
    state: create(RECEIVED, PAST),
    expected: { class: "rpc-error", action: "retry" },
  },
  {
    name: "an executor failure with no prefix and no bytes",
    call: "create",
    outcome: failed("chain 42161 is not configured revertData=none"),
    state: create(RECEIVED, PAST),
    expected: { class: "unproven-failure", action: "retry" },
  },
  {
    name: "an executor revert with no bytes is unproven",
    call: "create",
    outcome: failed("execution reverted revertData=none"),
    state: create(RECEIVED, PAST),
    expected: { class: "unproven-failure", action: "retry" },
  },
  {
    name: "InsufficientFunds: wait for funds (D-B)",
    call: "create",
    outcome: simRevert(hg("InsufficientFunds", [3n * 10n ** 15n, 10n ** 15n])),
    state: create(RECEIVED, PAST),
    expected: {
      class: "insufficient-funds",
      action: "wait-funds",
      funds: { required: 3n * 10n ** 15n, available: 10n ** 15n },
    },
  },
  {
    name: "InsufficientFunds from the executor",
    call: "create",
    outcome: failedRevert(hg("InsufficientFunds", [5n, 0n])),
    state: create(RECEIVED),
    expected: { class: "insufficient-funds", action: "wait-funds", funds: { required: 5n, available: 0n } },
  },
  {
    name: "UnexpectedMessage for a checked message: park (R7)",
    call: "create",
    outcome: simRevert(hg("UnexpectedMessage")),
    state: create(RECEIVED, PAST),
    expected: { class: "unexpected-message", action: "park" },
  },
  {
    name: "UnexpectedMessage for a request the R1 checks did not build: park, never qualifies (R7)",
    call: "create",
    outcome: simRevert(hg("UnexpectedMessage")),
    state: create(RECEIVED, { ...PAST, messageVerified: false }),
    expected: { class: "unexpected-message", action: "park" },
  },
  {
    name: "DisputeAlreadyCreated, the state not created: read again (R6)",
    call: "create",
    outcome: simRevert(hg("DisputeAlreadyCreated")),
    state: create(RECEIVED, PAST),
    expected: { class: "selector-contradicts-state", action: "recheck", done: false },
  },
  {
    name: "CreationFailureAlreadySent, the state not failed: read again (R6)",
    call: "create",
    outcome: failedRevert(hg("CreationFailureAlreadySent")),
    state: create(RECEIVED, PAST),
    expected: { class: "selector-contradicts-state", action: "recheck", done: false },
  },
  {
    name: "DisputeDoesNotExist with receivedAt != 0: the court ruled inside createDispute",
    call: "create",
    outcome: simRevert(hg("DisputeDoesNotExist")),
    state: create(RECEIVED),
    expected: { class: "court-reverted", action: "backoff", qualifiesForFailure: false },
  },
  {
    name: "Error(string) from the court",
    call: "create",
    outcome: simRevert(errorString("court closed")),
    state: create(RECEIVED),
    expected: { class: "court-reverted", action: "backoff" },
  },
  {
    name: "a Panic from the court",
    call: "create",
    outcome: simRevert(panic(0x12n)),
    state: create(RECEIVED),
    expected: { class: "court-reverted", action: "backoff" },
  },
  {
    name: "a custom error no ABI names (RulingModeNotSet)",
    call: "create",
    outcome: simRevert(RULING_MODE_NOT_SET),
    state: create(RECEIVED),
    expected: { class: "court-reverted-unnamed", action: "backoff", qualifiesForFailure: false },
  },
  {
    name: "a mined revert with the court's bytes",
    call: "create",
    outcome: reverted(`execution reverted revertData=${UNNAMED}`),
    state: create(RECEIVED),
    expected: { class: "court-reverted-unnamed", action: "backoff" },
  },
  {
    name: "a revert without data",
    call: "create",
    outcome: simRevert("none"),
    state: create(RECEIVED, PAST),
    expected: { class: "empty-revert", action: "backoff", qualifiesForFailure: false },
  },
  {
    name: "a revert with 0x data",
    call: "create",
    outcome: simRevert("0x"),
    state: create(RECEIVED, PAST),
    expected: { class: "empty-revert", action: "backoff" },
  },
  {
    name: "a mined revert whose replay did not revert",
    call: "create",
    outcome: reverted("reverted on chain; the replay at block 9 did not revert revertData=none"),
    state: create(RECEIVED, PAST),
    expected: { class: "empty-revert", action: "backoff", qualifiesForFailure: false },
  },
  {
    name: "a mined revert with no reason stored",
    call: "create",
    outcome: reverted(null),
    state: create(RECEIVED, PAST),
    expected: { class: "empty-revert", action: "backoff" },
  },
  {
    name: "1-3 bytes of revert data",
    call: "create",
    outcome: simRevert("0x123456"),
    state: create(RECEIVED, PAST),
    expected: { class: "malformed-revert", action: "backoff", qualifiesForFailure: false },
  },
  {
    name: "a known selector whose arguments do not decode",
    call: "create",
    outcome: simRevert(hg("InsufficientFunds", [1n, 0n]).slice(0, 42) as Hex),
    state: create(RECEIVED, PAST),
    expected: { class: "malformed-revert", action: "backoff", qualifiesForFailure: false },
  },

  // --- executeRuling (plan §3.6 execute rows, R8) ---
  {
    name: "execute: a passing simulation",
    call: "execute",
    outcome: simulated,
    state: { foreign: RULED },
    expected: { class: "ready", action: "submit" },
  },
  {
    name: "execute: pending",
    call: "execute",
    outcome: pending,
    state: { foreign: RULED },
    expected: { class: "pending", action: "resume", done: false },
  },
  {
    name: "execute: unknown, the state executed",
    call: "execute",
    outcome: unknown,
    state: { foreign: EXECUTED },
    expected: { class: "attention", action: "attention", done: true },
  },
  {
    name: "execute: no state read",
    call: "execute",
    outcome: simRevert(fg("RulingAlreadyExecuted")),
    state: { foreign: null },
    expected: { class: "state-unread", action: "recheck" },
  },
  {
    name: "execute: the bot's execute confirmed",
    call: "execute",
    outcome: confirmed,
    state: { foreign: EXECUTED },
    expected: { class: "confirmed", action: "done", done: true },
  },
  {
    name: "execute: RulingAlreadyExecuted, the state executed",
    call: "execute",
    outcome: simRevert(fg("RulingAlreadyExecuted")),
    state: { foreign: EXECUTED },
    expected: { class: "done-elsewhere", action: "done", done: true },
  },
  {
    name: "execute: RulingAlreadyExecuted, executed false: the arbitrable's (shared selector, R6)",
    call: "execute",
    outcome: simRevert(fg("RulingAlreadyExecuted")),
    state: { foreign: RULED },
    expected: { class: "arbitrable-reverted", action: "backoff", done: false },
  },
  {
    name: "execute: confirmed, the state lags",
    call: "execute",
    outcome: confirmed,
    state: { foreign: RULED },
    expected: { class: "awaiting-state", action: "recheck" },
  },
  {
    name: "execute: RulingNotReceived, not ruled",
    call: "execute",
    outcome: simRevert(fg("RulingNotReceived")),
    state: { foreign: NOT_RULED },
    expected: { class: "not-ruled", action: "wait" },
  },
  {
    name: "execute: RulingNotReceived, the state ruled: the simulation lagged, read again counting nothing (R6, R8)",
    call: "execute",
    outcome: simRevert(fg("RulingNotReceived")),
    state: { foreign: RULED },
    expected: { class: "selector-contradicts-state", action: "recheck", done: false },
  },
  {
    name: "execute: RulingNotReceived from the executor's simulation, the state ruled: read again",
    call: "execute",
    outcome: failedRevert(fg("RulingNotReceived")),
    state: { foreign: RULED },
    expected: { class: "selector-contradicts-state", action: "recheck" },
  },
  {
    name: "execute: a mined RulingNotReceived, the state ruled: it spent gas, so it counts (R8)",
    call: "execute",
    outcome: reverted(`execution reverted revertData=${fg("RulingNotReceived")}`),
    state: { foreign: RULED },
    expected: { class: "arbitrable-reverted", action: "backoff" },
  },
  {
    name: "execute: over the soft cap",
    call: "execute",
    outcome: overCap,
    state: { foreign: RULED },
    expected: { class: "over-soft-cap", action: "skip" },
  },
  {
    name: "execute: aborted",
    call: "execute",
    outcome: failed(`${ABORTED} wait budget expired revertData=none`),
    state: { foreign: RULED },
    expected: { class: "aborted", action: "retry" },
  },
  {
    name: "execute: gas reserve",
    call: "execute",
    outcome: failed(`${GAS_RESERVE} short revertData=none`),
    state: { foreign: RULED },
    expected: { class: "gas-reserve", action: "retry" },
  },
  {
    name: "execute: gas cap",
    call: "execute",
    outcome: failed(`${GAS_CAP} above revertData=none`),
    state: { foreign: RULED },
    expected: { class: "gas-cap", action: "retry" },
  },
  {
    name: "execute: rate limited",
    call: "execute",
    outcome: simError("rate limited (429)"),
    state: { foreign: RULED },
    expected: { class: "rpc-error", action: "retry" },
  },
  {
    name: "execute: unproven",
    call: "execute",
    outcome: failed("signer unavailable revertData=none"),
    state: { foreign: RULED },
    expected: { class: "unproven-failure", action: "retry" },
  },
  {
    name: "execute: the arbitrable reverts",
    call: "execute",
    outcome: simRevert(errorString("lightbulb broken")),
    state: { foreign: RULED },
    expected: { class: "arbitrable-reverted", action: "backoff" },
  },
  {
    name: "execute: a mined revert without data",
    call: "execute",
    outcome: reverted(null),
    state: { foreign: RULED },
    expected: { class: "arbitrable-reverted", action: "backoff" },
  },

  // --- sendCreationFailure (plan §3.6 failure rows) ---
  {
    name: "failure: a passing simulation proves the deadline passed",
    call: "failure",
    outcome: simulated,
    state: { home: RECEIVED },
    expected: { class: "ready", action: "submit", deadline: "passed" },
  },
  {
    name: "failure: pending",
    call: "failure",
    outcome: pending,
    state: { home: RECEIVED },
    expected: { class: "pending", action: "resume" },
  },
  {
    name: "failure: replaced",
    call: "failure",
    outcome: replaced,
    state: { home: null },
    expected: { class: "attention", action: "attention", done: false },
  },
  {
    name: "failure: no state read",
    call: "failure",
    outcome: simulated,
    state: { home: null },
    expected: { class: "state-unread", action: "recheck", deadline: null },
  },
  {
    name: "failure: the bot's failure confirmed",
    call: "failure",
    outcome: confirmed,
    state: { home: FAILED },
    expected: { class: "confirmed", action: "done", done: true, deadline: "passed" },
  },
  {
    name: "failure: CreationFailureAlreadySent, the state failed",
    call: "failure",
    outcome: simRevert(hg("CreationFailureAlreadySent")),
    state: { home: FAILED },
    expected: { class: "done-elsewhere", action: "done", done: true },
  },
  {
    name: "failure: DisputeAlreadyCreated, the state created: moot",
    call: "failure",
    outcome: simRevert(hg("DisputeAlreadyCreated")),
    state: { home: CREATED },
    expected: { class: "moot", action: "done", done: true },
  },
  {
    name: "failure: confirmed, the state lags",
    call: "failure",
    outcome: confirmed,
    state: { home: RECEIVED },
    expected: { class: "awaiting-state", action: "recheck" },
  },
  {
    name: "failure: not delivered",
    call: "failure",
    outcome: simRevert(hg("DisputeDoesNotExist")),
    state: { home: NOT_DELIVERED },
    expected: { class: "not-delivered", action: "wait" },
  },
  {
    name: "failure: over the soft cap, after the deadline",
    call: "failure",
    outcome: overCap,
    state: { home: RECEIVED },
    expected: { class: "over-soft-cap", action: "skip", deadline: "passed" },
  },
  {
    name: "failure: aborted",
    call: "failure",
    outcome: failed(`${ABORTED} crash before signing revertData=none`),
    state: { home: RECEIVED },
    expected: { class: "aborted", action: "retry", deadline: null },
  },
  {
    name: "failure: gas reserve",
    call: "failure",
    outcome: failed(`${GAS_RESERVE} short revertData=none`),
    state: { home: RECEIVED },
    expected: { class: "gas-reserve", action: "retry" },
  },
  {
    name: "failure: gas cap",
    call: "failure",
    outcome: failed(`${GAS_CAP} above revertData=none`),
    state: { home: RECEIVED },
    expected: { class: "gas-cap", action: "retry" },
  },
  {
    name: "failure: an RPC error",
    call: "failure",
    outcome: simError("socket hang up"),
    state: { home: RECEIVED },
    expected: { class: "rpc-error", action: "retry", deadline: null },
  },
  {
    name: "failure: unproven",
    call: "failure",
    outcome: failed("execution reverted revertData=none"),
    state: { home: RECEIVED },
    expected: { class: "unproven-failure", action: "retry" },
  },
  {
    name: "failure: CreationTimeoutNotPassed: defer by chain time",
    call: "failure",
    outcome: simRevert(hg("CreationTimeoutNotPassed")),
    state: { home: RECEIVED },
    expected: { class: "timeout-not-passed", action: "wait", deadline: "not-passed" },
  },
  {
    name: "failure: DisputeAlreadyCreated, the state not created",
    call: "failure",
    outcome: simRevert(hg("DisputeAlreadyCreated")),
    state: { home: RECEIVED },
    expected: { class: "selector-contradicts-state", action: "recheck", done: false },
  },
  {
    name: "failure: CreationFailureAlreadySent, the state not failed",
    call: "failure",
    outcome: failedRevert(hg("CreationFailureAlreadySent")),
    state: { home: RECEIVED },
    expected: { class: "selector-contradicts-state", action: "recheck" },
  },
  {
    name: "failure: DisputeDoesNotExist, the state received",
    call: "failure",
    outcome: simRevert(hg("DisputeDoesNotExist")),
    state: { home: RECEIVED },
    expected: { class: "selector-contradicts-state", action: "recheck" },
  },
  {
    name: "failure: NestedDispatch",
    call: "failure",
    outcome: simRevert(hg("NestedDispatch")),
    state: { home: RECEIVED },
    expected: { class: "dispatch-reverted", action: "backoff", deadline: "passed" },
  },
  {
    name: "failure: UnexpectedMessageId",
    call: "failure",
    outcome: simRevert(hg("UnexpectedMessageId", [1n, 2n])),
    state: { home: RECEIVED },
    expected: { class: "dispatch-reverted", action: "backoff", deadline: "passed" },
  },
  {
    name: "failure: a reporter's custom error",
    call: "failure",
    outcome: simRevert(UNNAMED),
    state: { home: RECEIVED },
    expected: { class: "dispatch-reverted", action: "backoff", deadline: "passed" },
  },
  {
    name: "failure: a mined revert with a reporter's Error(string)",
    call: "failure",
    outcome: reverted(`execution reverted revertData=${errorString("NotVouched")}`),
    state: { home: RECEIVED },
    expected: { class: "dispatch-reverted", action: "backoff", deadline: "passed" },
  },
  {
    name: "failure: Panic(0x11), the deadline overflow: nothing proven about it",
    call: "failure",
    outcome: simRevert(panic(0x11n)),
    state: { home: RECEIVED },
    expected: { class: "dispatch-reverted", action: "backoff", deadline: null },
  },
  {
    name: "failure: a revert without data",
    call: "failure",
    outcome: simRevert("none"),
    state: { home: RECEIVED },
    expected: { class: "empty-revert", action: "backoff", deadline: null },
  },
  {
    name: "failure: malformed revert data",
    call: "failure",
    outcome: simRevert("0x12"),
    state: { home: RECEIVED },
    expected: { class: "malformed-revert", action: "backoff", deadline: null },
  },
];

const run = (c: Case) => classify(c.call, c.outcome, c.state as never);

describe("classify: plan §3.6 row by row", () => {
  it.each(cases.map((c) => [`${c.call}: ${c.name}`, c] as const))("%s", (_, c) => {
    const got = run(c);
    expect(got).toMatchObject({ call: c.call, ...c.expected });
    // Defaults the row leaves out.
    if (c.expected.done === undefined) expect(got.done).toBe(false);
    if (c.expected.qualifiesForFailure === undefined) expect(got.qualifiesForFailure).toBe(false);
    if (c.expected.funds === undefined) expect(got.funds).toBeNull();
    if (c.expected.deadline === undefined) expect(got.deadline).toBeNull();
    expect(
      got.detail.startsWith(
        `${{ create: "createReceivedDispute", execute: "executeRuling", failure: "sendCreationFailure" }[c.call]}: `
      )
    ).toBe(true);
  });

  it("covers every class of every call, and produces only classes of its call's table", () => {
    const seen = new Map<DisputeAction, Set<DisputeClass>>();
    for (const c of cases) {
      const cls = run(c).class;
      expect(CLASSES_BY_CALL[c.call]).toContain(cls);
      seen.set(c.call, (seen.get(c.call) ?? new Set()).add(cls));
    }
    for (const call of Object.keys(CLASSES_BY_CALL) as DisputeAction[]) {
      expect([...(seen.get(call) ?? [])].sort()).toEqual([...CLASSES_BY_CALL[call]].sort());
    }
    // Every class is described and used by some call.
    const used = new Set(Object.values(CLASSES_BY_CALL).flat());
    expect([...used].sort()).toEqual(Object.keys(DISPUTE_CLASSES).sort());
  });

  it("keeps the decoded revert and the funds demand", () => {
    expect(run(cases.find((c) => c.name.startsWith("InsufficientFunds: wait"))!).revert).toEqual({
      kind: "named",
      selector: hg("InsufficientFunds", [0n, 0n]).slice(0, 10),
      name: "InsufficientFunds",
      args: [3n * 10n ** 15n, 10n ** 15n],
    });
    expect(classify("create", simRevert(RULING_MODE_NOT_SET), create(RECEIVED)).revert).toEqual({
      kind: "unnamed",
      selector: RULING_MODE_NOT_SET,
    });
    expect(classify("create", simRevert("none"), create(RECEIVED)).revert).toBeNull();
    expect(classify("failure", simRevert(hg("CreationTimeoutNotPassed")), { home: RECEIVED }).detail).toBe(
      "sendCreationFailure: reverts CreationTimeoutNotPassed()"
    );
  });

  it("says in the UnexpectedMessage detail whether the R1 checks built the request", () => {
    const detail = (messageVerified: boolean) =>
      classify("create", simRevert(hg("UnexpectedMessage")), create(RECEIVED, { ...PAST, messageVerified })).detail;
    expect(detail(true)).toBe("createReceivedDispute: reverts UnexpectedMessage() for a checked message: a bot bug");
    expect(detail(false)).toBe(
      "createReceivedDispute: reverts UnexpectedMessage() for a request the R1 checks did not build: a bot bug, " +
        "never a creation failure"
    );
  });

  it("refuses a message outcome for a call other than the create", () => {
    expect(() => classify("execute", noMessage, { foreign: RULED })).toThrow(/createReceivedDispute only/);
    expect(() => classify("failure", messageFailed("message-hash"), { home: RECEIVED })).toThrow(
      /createReceivedDispute only/
    );
  });

  it("classifies a viem BaseError with the same short message alike", () => {
    const shaped = cases.filter((c) => c.outcome.kind === "simulation-error");
    expect(shaped.length).toBeGreaterThan(10);
    for (const c of shaped) {
      const { error } = c.outcome as Extract<CallOutcome, { kind: "simulation-error" }>;
      expect(error).toBeInstanceOf(Error);
      const viemShaped: CallOutcome = { kind: "simulation-error", error: new BaseError((error as Error).message) };
      expect(classify(c.call, viemShaped, c.state as never)).toEqual(run(c));
    }
  });

  it("never submits a create whose request the R1 checks did not build", () => {
    const outcomes: CallOutcome[] = [
      simulated,
      overCap,
      simRevert("none"),
      simRevert(UNNAMED),
      simRevert(hg("InsufficientFunds", [3n, 1n])),
      failedRevert(errorString("no juror")),
      reverted(null),
    ];
    for (const outcome of outcomes) {
      for (const pastDeadline of [false, true]) {
        const got = classify("create", outcome, create(RECEIVED, { messageVerified: false, pastDeadline }));
        expect(got.action).not.toBe("submit");
        expect(got.qualifiesForFailure).toBe(false);
      }
    }
  });

  it("counts every mined execute revert, whatever its selector (R8: it spent gas)", () => {
    const selectors: Array<Hex | "none"> = [
      fg("RulingNotReceived"),
      fg("RulingAlreadyExecuted"),
      errorString("lightbulb broken"),
      panic(0x01n),
      UNNAMED,
      "0x1234",
      "none",
    ];
    for (const data of selectors) {
      for (const outcome of [reverted(`execution reverted revertData=${data}`), reverted(null)]) {
        expect(classify("execute", outcome, { foreign: RULED })).toMatchObject({
          class: "arbitrable-reverted",
          action: "backoff",
          done: false,
        });
      }
    }
  });

  it("throws on an outcome it does not know, showing it", () => {
    const bogus = { kind: "bogus", gas: 1n } as unknown as CallOutcome;
    expect(() => classify("create", bogus, create(RECEIVED))).toThrow(
      'classify: unexpected outcome {"kind":"bogus","gas":"1"}'
    );
  });
});

describe("classify: R7, past the deadline with a verified message", () => {
  const qualifying: Array<[string, CallOutcome]> = [
    ["DisputeDoesNotExist with receivedAt != 0 (a ruler in automatic mode)", simRevert(hg("DisputeDoesNotExist"))],
    ["a custom error the HomeGateway ABI names (another contract's selector)", simRevert(hg("YaruOnly"))],
    ["a custom error no ABI names (RulingModeNotSet)", simRevert(RULING_MODE_NOT_SET)],
    ["Error(string)", simRevert(errorString("no juror"))],
    ["Panic", simRevert(panic(0x01n))],
    ["the executor's revert with bytes", failedRevert(errorString("no juror"))],
    ["a mined revert with bytes", reverted(`execution reverted revertData=${UNNAMED}`)],
  ];
  const neverQualifying: Array<[string, CallOutcome, HomeStateView?]> = [
    ["a passing simulation (the create goes ahead)", simulated],
    ["empty revert data", simRevert("none")],
    ["0x revert data", simRevert("0x")],
    [
      "a mined revert without bytes",
      reverted("reverted on chain; the replay at block 9 did not revert revertData=none"),
    ],
    ["a mined revert with no reason", reverted(null)],
    ["the executor's revertData=none", failed("execution reverted revertData=none")],
    ["a prefix-less executor failure", failed("chain 42161 is not configured revertData=none")],
    ["a transport error", simError("HTTP request failed. Status: 502")],
    ["a timeout", simError("The request took too long to respond.")],
    ["a rate limit", simError("Status: 429 Too Many Requests")],
    ["an error with no text", { kind: "simulation-error", error: undefined }],
    ["revert data the redactor changed", simError(`execution reverted revertData=0xdead[redacted]beef`)],
    ["odd revert data", simRevert("0xdeadbee" as Hex)],
    ["an aborted refusal", failed(`${ABORTED} shutdown revertData=none`)],
    ["a gas-reserve refusal", failed(`${GAS_RESERVE} short revertData=none`)],
    ["a gas-cap refusal", failed(`${GAS_CAP} above revertData=none`)],
    ["a soft-cap skip", overCap],
    ["a missing stored message", noMessage],
    ...(["undecodable", "not-canonical", "not-received", "message-hash", "dispute-hash"] as const).flatMap(
      (reason) =>
        [
          [`an R1 ${reason} failure`, messageFailed(reason)],
          [`an R1 ${reason} failure after the re-fetch`, messageFailed(reason, true)],
        ] as Array<[string, CallOutcome]>
    ),
    ["InsufficientFunds (D-B)", simRevert(hg("InsufficientFunds", [3n, 1n]))],
    ["UnexpectedMessage", simRevert(hg("UnexpectedMessage"))],
    ["DisputeAlreadyCreated with the state not created", simRevert(hg("DisputeAlreadyCreated"))],
    ["CreationFailureAlreadySent with the state not failed", simRevert(hg("CreationFailureAlreadySent"))],
    ["1-3 bytes of revert data", simRevert("0x1234")],
    [
      "a known selector whose arguments do not decode",
      simRevert(hg("InsufficientFunds", [1n, 0n]).slice(0, 12) as Hex),
    ],
    ["pending", pending],
    ["replaced", replaced],
    ["unknown", unknown],
    ["confirmed, the state lags", confirmed],
    ["a court revert on a dispute not received", simRevert(UNNAMED), NOT_DELIVERED],
    ["a court revert on a created dispute", simRevert(UNNAMED), CREATED],
    ["a court revert on a failed dispute", simRevert(UNNAMED), FAILED],
  ];

  it.each(qualifying)("qualifies: %s", (_, outcome) => {
    const got = classify("create", outcome, create(RECEIVED, PAST));
    expect(got.qualifiesForFailure).toBe(true);
    expect(got.action).toBe("backoff");
    expect(got.done).toBe(false);
    // Not before the deadline, and never for a calldata that did not pass the R1 checks.
    expect(classify("create", outcome, create(RECEIVED)).qualifiesForFailure).toBe(false);
    expect(classify("create", outcome, create(RECEIVED, { ...PAST, messageVerified: false })).qualifiesForFailure).toBe(
      false
    );
    // Nor with no state read.
    expect(classify("create", outcome, create(null, PAST)).qualifiesForFailure).toBe(false);
  });

  it.each(neverQualifying)("never qualifies: %s", (_, outcome, home = RECEIVED) => {
    expect(classify("create", outcome, create(home, PAST)).qualifiesForFailure).toBe(false);
  });

  it("pins the unnamed-selector policy: an unnamed court error qualifies", () => {
    // Flip UNNAMED_COURT_REVERT_QUALIFIES to make such reverts retry only; this test then has to change with it.
    expect(UNNAMED_COURT_REVERT_QUALIFIES).toBe(true);
    expect(classify("create", simRevert(RULING_MODE_NOT_SET), create(RECEIVED, PAST))).toMatchObject({
      class: "court-reverted-unnamed",
      qualifiesForFailure: true,
    });
  });

  it("never qualifies any call other than the create", () => {
    for (const outcome of qualifying.map(([, o]) => o)) {
      expect(classify("failure", outcome, { home: RECEIVED }).qualifiesForFailure).toBe(false);
      expect(classify("execute", outcome, { foreign: RULED }).qualifiesForFailure).toBe(false);
    }
  });
});

describe("classify: someone else did it, from the state only (R6)", () => {
  const anyOutcomes: CallOutcome[] = [
    simulated,
    overCap,
    simError("HTTP request failed"),
    simRevert("none"),
    simRevert(UNNAMED),
    simRevert(hg("DisputeAlreadyCreated")),
    simRevert(hg("CreationFailureAlreadySent")),
    failed(`${ABORTED} shutdown revertData=none`),
    reverted(null),
  ];

  it("closes a create on the state whatever the outcome, and never on a selector alone", () => {
    for (const outcome of [...anyOutcomes, noMessage, messageFailed("message-hash", true)]) {
      expect(classify("create", outcome, create(CREATED, PAST))).toMatchObject({ class: "done-elsewhere", done: true });
      expect(classify("create", outcome, create(FAILED, PAST))).toMatchObject({ class: "moot", done: true });
      const open = classify("create", outcome, create(RECEIVED, PAST));
      expect(open.done).toBe(false);
      expect(open.action).not.toBe("done");
    }
  });

  it("closes a failure and an execute on the state only", () => {
    for (const outcome of anyOutcomes) {
      expect(classify("failure", outcome, { home: FAILED })).toMatchObject({ class: "done-elsewhere", done: true });
      expect(classify("failure", outcome, { home: CREATED })).toMatchObject({ class: "moot", done: true });
      expect(classify("failure", outcome, { home: RECEIVED }).done).toBe(false);
      expect(classify("execute", outcome, { foreign: EXECUTED })).toMatchObject({
        class: "done-elsewhere",
        done: true,
      });
      expect(classify("execute", outcome, { foreign: RULED }).done).toBe(false);
    }
    const shared = simRevert(fg("RulingAlreadyExecuted"));
    expect(classify("execute", shared, { foreign: RULED })).toMatchObject({
      class: "arbitrable-reverted",
      done: false,
    });
  });

  it("concludes nothing without a state read", () => {
    for (const outcome of [...anyOutcomes, confirmed]) {
      expect(classify("create", outcome, create(null, PAST))).toMatchObject({ class: "state-unread", done: false });
      expect(classify("failure", outcome, { home: null })).toMatchObject({ class: "state-unread", done: false });
      expect(classify("execute", outcome, { foreign: null })).toMatchObject({ class: "state-unread", done: false });
    }
  });
});
