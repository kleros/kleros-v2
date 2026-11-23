import { foreignGatewayAbi, homeGatewayAbi } from "../contracts/abi";
import type { DisputeAction } from "../domain";
import { decodeRevert, describeRevert, errorText, readRevertSuffix, type DecodedRevert } from "../gateway/revert";
import { ABORTED, GAS_CAP, GAS_RESERVE, type MessageCheckFailure, type SubmitOutcome } from "../ports";

/**
 * What the dispute lane does after trying one of its three calls (SPEC R1, R4-R8; plan §3.5-3.6): pure functions of
 * the call, what came back, and the state read after it. "Someone else did it" is decided only from that state,
 * never from a revert selector (R6): `RulingAlreadyExecuted` is shared with KlerosCoreRuler and KlerosCoreBase, and
 * a court or an arbitrable can revert with any selector, an HomeGateway one included.
 *
 * The creation-failure rule (R7) is in `qualifiesForFailure`: only a create whose argument passed the R1 checks on
 * its exact calldata, on a dispute received and neither created nor failed, at or past its deadline, whose revert is
 * proven by the node's revert bytes and is a court-side reason, lets the bot send `sendCreationFailure`. Nothing else
 * does: no revert bytes, an RPC error, a refusal before signing, a soft-cap skip, a missing or failing message, a
 * funding shortfall (D-B), `UnexpectedMessage`, or a selector the state contradicts.
 */

/** What came back from trying a call. */
export type CallOutcome =
  /** The pre-simulation (`ChainClient.estimateGas` from the bot's EOA) passed with this estimate. */
  | { kind: "simulated"; gas: bigint }
  /**
   * The pre-simulation threw. `ChainClient` errors end `revertData=0x<hex>` or `revertData=none` only when the node
   * executed the call and it reverted; a transport, timeout or rate-limit error carries no such suffix.
   */
  | { kind: "simulation-error"; error: unknown }
  /** The lane did not submit: the estimate times the buffer is above the soft cap (R5). */
  | { kind: "over-soft-cap"; gas: bigint; cap: bigint }
  /** create: no stored message (the log scan is behind, or `homeStartBlock` is after the delivery). */
  | { kind: "no-message" }
  /** create: `HomeDisputeGateway.createTx` refused; `refetched` once the log was fetched again by its locator (R1). */
  | { kind: "message-check-failed"; reason: MessageCheckFailure; detail: string; refetched: boolean }
  /** What `TxExecutor.submit` or `resolve` returned. */
  | { kind: "submitted"; outcome: SubmitOutcome };

/** `HomeGateway.getReceivedDispute(hash)`, as far as the classifier needs it. */
export interface HomeStateView {
  receivedAt: bigint;
  created: boolean;
  creationFailed: boolean;
}

/** The ForeignGateway's `disputeHashtoDisputeData(hash).ruled` and `receivedRulings(id).executed`. */
export interface ForeignStateView {
  ruled: boolean;
  executed: boolean;
}

/** Each state is the read made after the outcome; null when that read failed, and then nothing is concluded. */
export interface CreateState {
  home: HomeStateView | null;
  /**
   * The request came from `HomeDisputeGateway.createTx`: the R1 checks passed on this exact calldata. When false, a
   * passing or over-cap pre-simulation is `message-unverified` (recheck), never `submit`, and no revert qualifies.
   */
  messageVerified: boolean;
  /** Chain time is at or past `receivedAt + creationTimeout`: this is the final attempt of R7. */
  pastDeadline: boolean;
}

export interface ExecuteState {
  foreign: ForeignStateView | null;
}

export interface FailureState {
  home: HomeStateView | null;
}

export interface ClassifyStates {
  create: CreateState;
  execute: ExecuteState;
  failure: FailureState;
}

/** What the lane does next for this dispute and call. */
export type ClassAction =
  /** The pre-simulation passed: submit under a new attempt key. */
  | "submit"
  /** The state shows the call's effect, or the other call made it moot: close the operation, move the row on. */
  | "done"
  /** Broadcast, not final: `resolve` the same key next tick. */
  | "resume"
  /**
   * Two reads disagree, there is no state read, or the create request did not come from the R1 checks: read (or build)
   * again next tick; submit nothing, count nothing.
   */
  | "recheck"
  /** Nothing to do until the chain or the log scan moves. */
  | "wait"
  /** Nothing was proven against the call: try again next tick under a new attempt key, counting no attempt. */
  | "retry"
  /** Over the soft cap: not submitted (warn once). */
  | "skip"
  /** The call reverts: count an attempt and back off (execute gives up after `executeRuling.maxAttempts`, R8). */
  | "backoff"
  /** `InsufficientFunds`: waiting-funds, publish the demand, try again every tick; never a creation failure (D-B). */
  | "wait-funds"
  /** An R1 check failed: fetch the log again by its locator once, then check again. */
  | "refetch"
  /** Stop servicing it, with a critical notification: a bot bug (R1, R7). */
  | "park"
  /** `replaced` or `unknown` (R4): the lane marks the operation attention; it may still close the row by state. */
  | "attention";

/** Every class, with what it means. The class is the row's `lastClass`. */
export const DISPUTE_CLASSES = {
  ready: "the pre-simulation passed",
  pending: "the transaction is broadcast and not final",
  attention: "the transaction was replaced, or its state is unknown (R4)",
  "state-unread": "the state could not be read after the outcome",
  confirmed: "the bot's transaction confirmed and the state shows its effect",
  "done-elsewhere": "the state shows the call's effect, which the bot's transaction did not bring (R6)",
  moot: "the state shows the other call won: create after a creation failure, or a failure after a create (R6)",
  "awaiting-state": "the outcome or the message check says otherwise than the state read: it lags",
  "not-delivered": "the HomeGateway has not received the dispute",
  "not-ruled": "the ForeignGateway has not received the ruling or the creation failure",
  "no-message": "no stored DisputeReceived message for the dispute",
  "message-mismatch": "the stored message fails the R1 checks",
  "message-unverified": "the create request did not come from the R1 checks on its calldata: never submitted (R1)",
  "over-soft-cap": "the estimate is above the soft gas cap (R5)",
  aborted: "the executor refused before signing: shutdown, wait budget, crash or RPC failure",
  "gas-reserve": "the executor refused before signing: the gas reserve is short",
  "gas-cap": "the executor refused before signing: the gas limit is above maxGas",
  "rpc-error": "the pre-simulation failed without revert data: transport, timeout or rate limit",
  "unproven-failure": "the executor failed with no revert bytes and no refusal prefix: no revert is proven",
  "insufficient-funds": "the HomeGateway's balance is below the arbitration cost (D-B)",
  "unexpected-message": "the HomeGateway rejects the message as not the delivered one: a bot bug (R7)",
  "selector-contradicts-state":
    "the revert says done, not delivered or not ruled, the state does not: never trusted (R6)",
  "court-reverted": "the court reverts the creation with a decoded reason (R7 qualifies)",
  "court-reverted-unnamed": "the court reverts the creation with a custom error not in the HomeGateway ABI",
  "arbitrable-reverted": "executeRuling reverts: the arbitrable, or a shared selector with executed false (R8)",
  "timeout-not-passed": "the creation timeout has not passed on chain time",
  "dispatch-reverted": "the failure's dispatch reverts: Yaho, a reporter or the vouching",
  "empty-revert": "the call reverts without revert data (R7: never qualifies)",
  "malformed-revert": "the revert data is shorter than a selector or does not decode as its error",
} as const;

export type DisputeClass = keyof typeof DISPUTE_CLASSES;

/** The classes each call can produce: the table the tests cover row by row. */
export const CLASSES_BY_CALL: Readonly<Record<DisputeAction, readonly DisputeClass[]>> = {
  create: [
    "ready",
    "pending",
    "attention",
    "state-unread",
    "confirmed",
    "done-elsewhere",
    "moot",
    "awaiting-state",
    "not-delivered",
    "no-message",
    "message-mismatch",
    "message-unverified",
    "over-soft-cap",
    "aborted",
    "gas-reserve",
    "gas-cap",
    "rpc-error",
    "unproven-failure",
    "insufficient-funds",
    "unexpected-message",
    "selector-contradicts-state",
    "court-reverted",
    "court-reverted-unnamed",
    "empty-revert",
    "malformed-revert",
  ],
  execute: [
    "ready",
    "pending",
    "attention",
    "state-unread",
    "confirmed",
    "done-elsewhere",
    "awaiting-state",
    "not-ruled",
    "over-soft-cap",
    "aborted",
    "gas-reserve",
    "gas-cap",
    "rpc-error",
    "unproven-failure",
    "selector-contradicts-state",
    "arbitrable-reverted",
  ],
  failure: [
    "ready",
    "pending",
    "attention",
    "state-unread",
    "confirmed",
    "done-elsewhere",
    "moot",
    "awaiting-state",
    "not-delivered",
    "over-soft-cap",
    "aborted",
    "gas-reserve",
    "gas-cap",
    "rpc-error",
    "unproven-failure",
    "timeout-not-passed",
    "selector-contradicts-state",
    "dispatch-reverted",
    "empty-revert",
    "malformed-revert",
  ],
};

/**
 * Whether a create reverting with a selector the HomeGateway ABI does not name qualifies for the creation failure.
 * R7 qualifies "any other decoded revert reason (custom error, `Error(string)`, `Panic`)", and the reverts of a real
 * court (KlerosCore, a dispute kit) are custom errors of contracts whose ABI the bot does not carry: their selector
 * is proven by the node's revert bytes, only the name is unknown. Set false to make them retry only.
 */
export const UNNAMED_COURT_REVERT_QUALIFIES = true;

export interface Classification {
  call: DisputeAction;
  class: DisputeClass;
  action: ClassAction;
  /** The state read shows the call's effect, or the other call's: the row may close, even under attention (R4). */
  done: boolean;
  /** create only: this outcome lets the bot send the creation failure (R7); the guards still apply. */
  qualifiesForFailure: boolean;
  /** failure only: what the outcome proves about `receivedAt + creationTimeout` on chain time; null: nothing. */
  deadline: "passed" | "not-passed" | null;
  /** The decoded revert of a proven revert that carried bytes. */
  revert: DecodedRevert | null;
  /** `InsufficientFunds(_required, _available)`: the HomeGateway's demand (R9, D-B). */
  funds: { required: bigint; available: bigint } | null;
  /** A short text for logs and the row's `lastError` (which the journal redacts). */
  detail: string;
}

const FUNCTION_NAMES: Readonly<Record<DisputeAction, string>> = {
  create: "createReceivedDispute",
  execute: "executeRuling",
  failure: "sendCreationFailure",
};

/** What an error text proves. */
type Evidence =
  | { kind: "revert"; data: DecodedRevert | null }
  | { kind: "refusal"; class: "aborted" | "gas-reserve" | "gas-cap" }
  | { kind: "rpc-error" }
  | { kind: "unproven" };

const REFUSALS: ReadonlyArray<readonly [string, "aborted" | "gas-reserve" | "gas-cap"]> = [
  [ABORTED, "aborted"],
  [GAS_RESERVE, "gas-reserve"],
  [GAS_CAP, "gas-cap"],
];

function refusalOf(text: string): "aborted" | "gas-reserve" | "gas-cap" | null {
  return REFUSALS.find(([prefix]) => text.startsWith(prefix))?.[1] ?? null;
}

function evidenceOf(call: DisputeAction, outcome: CallOutcome): { evidence: Evidence; text: string } | null {
  const abi = call === "execute" ? foreignGatewayAbi : homeGatewayAbi;
  const decode = (data: `0x${string}`) => decodeRevert(abi, data);
  if (outcome.kind === "simulation-error") {
    const text = errorText(outcome.error);
    const refusal = refusalOf(text);
    if (refusal) return { evidence: { kind: "refusal", class: refusal }, text };
    const suffix = readRevertSuffix(text);
    // Only an execution revert carries the suffix on a ChainClient error, `none` included.
    if (suffix === null) return { evidence: { kind: "rpc-error" }, text };
    return { evidence: { kind: "revert", data: suffix.kind === "data" ? decode(suffix.data) : null }, text };
  }
  if (outcome.kind !== "submitted") return null;
  const submitted = outcome.outcome;
  if (submitted.status === "failed") {
    const text = submitted.error;
    const refusal = refusalOf(text);
    if (refusal) return { evidence: { kind: "refusal", class: refusal }, text };
    const suffix = readRevertSuffix(text);
    // A prefix-less `revertData=none` may be an empty revert or a failure that is no revert (ports/executor.ts).
    if (suffix?.kind !== "data") return { evidence: { kind: "unproven" }, text };
    return { evidence: { kind: "revert", data: decode(suffix.data) }, text };
  }
  if (submitted.status === "reverted") {
    const text = submitted.reason ?? "reverted on chain";
    const suffix = readRevertSuffix(text);
    // Mined and reverted: a revert even when the replay could not recover its bytes.
    return { evidence: { kind: "revert", data: suffix?.kind === "data" ? decode(suffix.data) : null }, text };
  }
  return null;
}

/** done: the call's own effect; moot: the other call's. */
function stateOf(
  call: DisputeAction,
  state: CreateState | ExecuteState | FailureState
): { done: boolean; moot: boolean } | null {
  if (call === "execute") {
    const foreign = (state as ExecuteState).foreign;
    return foreign && { done: foreign.executed, moot: false };
  }
  const home = (state as CreateState | FailureState).home;
  if (!home) return null;
  return call === "create"
    ? { done: home.created, moot: home.creationFailed }
    : { done: home.creationFailed, moot: home.created };
}

const named = (revert: DecodedRevert | null, ...names: string[]) =>
  revert?.kind === "named" && names.includes(revert.name);

export function classify<C extends DisputeAction>(
  call: C,
  outcome: CallOutcome,
  state: ClassifyStates[C]
): Classification {
  if ((outcome.kind === "no-message" || outcome.kind === "message-check-failed") && call !== "create") {
    throw new Error(
      `classify: a ${outcome.kind} outcome is for createReceivedDispute only, not ${FUNCTION_NAMES[call]}`
    );
  }
  const fn = FUNCTION_NAMES[call];
  const view = stateOf(call, state);
  const result = (
    cls: DisputeClass,
    action: ClassAction,
    detail: string,
    extra: Partial<Pick<Classification, "qualifiesForFailure" | "deadline" | "revert" | "funds" | "done">> = {}
  ): Classification => ({
    call,
    class: cls,
    action,
    done: extra.done ?? false,
    qualifiesForFailure: extra.qualifiesForFailure ?? false,
    deadline: extra.deadline ?? null,
    revert: extra.revert ?? null,
    funds: extra.funds ?? null,
    detail: `${fn}: ${detail}`,
  });
  const reached = view !== null && (view.done || view.moot);

  // 1. A broadcast transaction is settled first, whatever the state shows (R4).
  if (outcome.kind === "submitted") {
    const submitted = outcome.outcome;
    if (submitted.status === "pending") {
      return result("pending", "resume", `${submitted.hash} is not final yet`, { done: reached });
    }
    if (submitted.status === "replaced" || submitted.status === "unknown") {
      const detail =
        submitted.status === "replaced"
          ? `${submitted.hash} replaced by ${submitted.replacedByHash ?? "an unknown transaction"}`
          : submitted.detail;
      return result("attention", "attention", detail, { done: reached });
    }
  }

  // 2. With no state read, nothing is concluded.
  if (view === null) return result("state-unread", "recheck", "the state could not be read after the outcome");

  // 3. Done, or moot, by state only (R6).
  const confirmed = outcome.kind === "submitted" && outcome.outcome.status === "confirmed";
  if (view.done) {
    return confirmed
      ? result("confirmed", "done", "confirmed", { done: true, deadline: call === "failure" ? "passed" : null })
      : result("done-elsewhere", "done", "the state shows it done by another transaction", { done: true });
  }
  if (view.moot) {
    const other = call === "create" ? "the creation failure was sent" : "the dispute was created";
    return result("moot", "done", other, { done: true });
  }
  if (confirmed) return result("awaiting-state", "recheck", "confirmed, but the state does not show it yet");

  // 4. Preconditions on the state.
  const home = call === "execute" ? null : (state as CreateState | FailureState).home!;
  if (home && home.receivedAt === 0n) return result("not-delivered", "wait", "the HomeGateway has not received it");
  if (call === "execute" && !(state as ExecuteState).foreign!.ruled) {
    return result("not-ruled", "wait", "the ForeignGateway has not received the ruling or the failure");
  }

  // 5. The outcome. A create submits only a request the R1 checks built (R1: "before any create").
  if (
    call === "create" &&
    (outcome.kind === "simulated" || outcome.kind === "over-soft-cap") &&
    !(state as CreateState).messageVerified
  ) {
    return result(
      "message-unverified",
      "recheck",
      "the request did not come from the R1 checks on its calldata: build it again with createTx"
    );
  }
  switch (outcome.kind) {
    case "simulated":
      return result("ready", "submit", `the pre-simulation passed (gas ${outcome.gas})`, {
        deadline: call === "failure" ? "passed" : null,
      });
    case "over-soft-cap":
      return result("over-soft-cap", "skip", `estimate ${outcome.gas} is above the soft cap ${outcome.cap}`, {
        deadline: call === "failure" ? "passed" : null,
      });
    case "no-message":
      return result("no-message", "wait", "no stored DisputeReceived message yet");
    case "message-check-failed":
      if (outcome.reason === "not-received") return result("awaiting-state", "recheck", outcome.detail);
      return outcome.refetched
        ? result("message-mismatch", "park", `still failing after the re-fetch: ${outcome.detail}`)
        : result("message-mismatch", "refetch", outcome.detail);
    default:
      break;
  }

  const found = evidenceOf(call, outcome);
  if (!found) {
    const shown = JSON.stringify(outcome, (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
    throw new Error(`classify: unexpected outcome ${shown}`);
  }
  const { evidence, text } = found;
  switch (evidence.kind) {
    case "refusal":
      return result(evidence.class, "retry", `refused before signing: ${text}`);
    case "rpc-error":
      return result("rpc-error", "retry", `no revert proven: ${text}`);
    case "unproven":
      return result("unproven-failure", "retry", `no revert proven: ${text}`);
    case "revert":
      break;
  }

  const revert = evidence.data;
  const reason = describeRevert(revert);
  if (call === "execute") {
    // The ForeignGateway's own guard, which no other contract in the tree declares (unlike `RulingAlreadyExecuted`),
    // from a simulation (the lane's, or the executor's before signing) while the state read after it says ruled: the
    // simulation read an older state (a lagging backend). Read again, counting no attempt, so a lag never uses up
    // `executeRuling.maxAttempts` (R8). It costs simulations only: an arbitrable reverting with this same selector
    // rechecks every tick without counting and without the R8 warning, so the lane has to bound the rechecks of a row
    // (as for create and failure) and warn. A mined revert spent gas and always counts (below), whatever its selector:
    // the simulation before it passed, so `ruled` was already true and the selector is the arbitrable's.
    const simulatedOnly =
      outcome.kind === "simulation-error" || (outcome.kind === "submitted" && outcome.outcome.status === "failed");
    if (simulatedOnly && named(revert, "RulingNotReceived")) {
      return result("selector-contradicts-state", "recheck", `reverts ${reason}, which the state contradicts`, {
        revert,
      });
    }
    // Any other revert, `RulingAlreadyExecuted` included: the state says executed is false (R8, plan §3.6).
    return result("arbitrable-reverted", "backoff", `reverts ${reason}`, { revert });
  }

  if (call === "failure") {
    if (named(revert, "CreationTimeoutNotPassed")) {
      return result("timeout-not-passed", "wait", `reverts ${reason}`, { revert, deadline: "not-passed" });
    }
    if (named(revert, "DisputeAlreadyCreated", "CreationFailureAlreadySent", "DisputeDoesNotExist")) {
      return result("selector-contradicts-state", "recheck", `reverts ${reason}, which the state contradicts`, {
        revert,
      });
    }
    if (revert === null) return result("empty-revert", "backoff", `reverts ${reason}`);
    if (revert.kind === "malformed") return result("malformed-revert", "backoff", `reverts ${reason}`, { revert });
    // Only `_pendingDispute` and the timeout check revert before the deadline is checked, apart from an overflow
    // of `receivedAt + creationTimeout` (Panic 0x11): any other reason comes from the dispatch, after the check.
    return result("dispatch-reverted", "backoff", `reverts ${reason}`, {
      revert,
      deadline: revert.kind === "panic" ? null : "passed",
    });
  }

  // create
  const createState = state as CreateState;
  if (named(revert, "InsufficientFunds")) {
    const [required, available] = (revert as Extract<DecodedRevert, { kind: "named" }>).args as [bigint, bigint];
    return result("insufficient-funds", "wait-funds", `reverts ${reason}`, { revert, funds: { required, available } });
  }
  if (named(revert, "UnexpectedMessage")) {
    // A bot bug either way: the lane only builds a create from the R1 checks (createTx), so an unchecked request
    // reaching here is a bug too. The detail says which one; neither ever qualifies.
    const which = createState.messageVerified
      ? "for a checked message: a bot bug"
      : "for a request the R1 checks did not build: a bot bug, never a creation failure";
    return result("unexpected-message", "park", `reverts ${reason} ${which}`, { revert });
  }
  if (named(revert, "DisputeAlreadyCreated", "CreationFailureAlreadySent")) {
    return result("selector-contradicts-state", "recheck", `reverts ${reason}, which the state contradicts`, {
      revert,
    });
  }
  if (revert === null) return result("empty-revert", "backoff", `reverts ${reason}`);
  if (revert.kind === "malformed") return result("malformed-revert", "backoff", `reverts ${reason}`, { revert });
  // `DisputeDoesNotExist` here has receivedAt != 0: the court called `rule` inside `createDispute` (ruler automatic
  // mode), a real court-side revert. So does every other reason.
  const unnamed = revert.kind === "unnamed";
  const qualifies =
    createState.pastDeadline && createState.messageVerified && (!unnamed || UNNAMED_COURT_REVERT_QUALIFIES);
  return result(unnamed ? "court-reverted-unnamed" : "court-reverted", "backoff", `reverts ${reason}`, {
    revert,
    qualifiesForFailure: qualifies,
  });
}
