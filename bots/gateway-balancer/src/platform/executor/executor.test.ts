import { parseTransaction, type LocalAccount } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import type { Address, Hex, TxRequest } from "../../domain";
import * as ports from "../../ports";
import { FakeClock } from "../../testing/fakeClock";
import { FakeJournal } from "../../testing/fakeJournal";
import { FakeLogger } from "../../testing/fakeLogger";
import { FakeNotifier } from "../../testing/fakeNotifier";
import { ANVIL_ACCOUNTS } from "../testkit/anvil";
import { ABORTED, GAS_CAP, GAS_RESERVE, PlatformExecutor } from "./executor";
import { RpcFailure, type ExecutorRpc } from "./rpc";

const CHAIN_ID = 1;
const RECIPIENT: Address = "0x00000000000000000000000000000000000000cc";
const REVERT_DATA: Hex = "0x12345678";

/**
 * A chain that simulates, estimates `estimate` and mines every broadcast at once; it records each method called.
 * `overrides` replace single methods (they record nothing themselves).
 */
function stubRpc(
  estimate: bigint,
  simulation: "ok" | "revert" = "ok",
  overrides: Partial<ExecutorRpc> = {}
): { rpc: ExecutorRpc; calls: string[] } {
  const calls: string[] = [];
  const rpc: ExecutorRpc = {
    call: async () => {
      calls.push("call");
      if (simulation === "revert") throw new RpcFailure("execution reverted", REVERT_DATA, true);
    },
    estimateGas: async () => {
      calls.push("estimateGas");
      return estimate;
    },
    feeData: async () => {
      calls.push("feeData");
      return { type: "eip1559", maxFeePerGas: 2n, maxPriorityFeePerGas: 1n };
    },
    getBlockNumber: async () => {
      calls.push("getBlockNumber");
      return 10n;
    },
    getBalance: async () => {
      calls.push("getBalance");
      return 10n ** 18n;
    },
    getNonce: async () => {
      calls.push("getNonce");
      return 0;
    },
    getReceipt: async () => {
      calls.push("getReceipt");
      return { blockNumber: 10n, status: "success", gasUsed: estimate };
    },
    getTransaction: async () => {
      calls.push("getTransaction");
      return { blockNumber: 10n };
    },
    getTransactionAt: async () => {
      calls.push("getTransactionAt");
      return null;
    },
    sendRawTransaction: async () => {
      calls.push("sendRawTransaction");
    },
  };
  return { rpc: { ...rpc, ...overrides }, calls };
}

function harness(rpc: ExecutorRpc, input: { account?: LocalAccount; chainId?: number } = {}) {
  const chainId = input.chainId ?? CHAIN_ID;
  const clock = new FakeClock();
  // The journal stamps records on the same clock, so advancing it ages them.
  const journal = new FakeJournal(() => clock.now());
  const notifier = new FakeNotifier();
  const logger = new FakeLogger();
  const executor = new PlatformExecutor({
    account: input.account ?? privateKeyToAccount(ANVIL_ACCOUNTS[0]!.privateKey),
    chains: new Map([[chainId, { chainId, name: "one", confirmations: 1, rpc }]]),
    journal,
    clock,
    logger,
    notifier,
    redact: (text) => text,
    signal: new AbortController().signal,
    options: {
      // A positive budget: a zero one aborts the submit before its simulation.
      waitMs: 5_000,
      pollIntervalMs: 10,
      stuckAfterMs: 3_600_000,
      baseFeeMultiplier: 2,
      gasLimitBufferPercent: 20,
      replayMaxAttempts: 5,
      replayMaxAgeMs: 600_000,
    },
  });
  return { executor, journal, notifier, logger, clock };
}

let opId = 0;
function key(): { idempotencyKey: string; operationId: string } {
  opId += 1;
  return { idempotencyKey: `op:op-${opId}:step:send:a1`, operationId: `op-${opId}` };
}

const transfer = (gas?: bigint): TxRequest => ({
  chainId: CHAIN_ID,
  to: RECIPIENT,
  value: 1n,
  ...(gas === undefined ? {} : { gas }),
});

/** Everything the executor reads or sends once it is past the cap: fees, the reserve, the nonce, the broadcast. */
const PAST_THE_CAP = ["feeData", "getBlockNumber", "getBalance", "getNonce", "sendRawTransaction"];

describe("executor refusal prefixes", () => {
  it("are the fixed literals, defined once in the port and re-exported by the executor", () => {
    expect(ports.ABORTED).toBe("aborted:");
    expect(ports.GAS_RESERVE).toBe("gas-reserve:");
    expect(ports.GAS_CAP).toBe("gas-cap:");
    expect([ABORTED, GAS_RESERVE, GAS_CAP]).toEqual([ports.ABORTED, ports.GAS_RESERVE, ports.GAS_CAP]);
    // No prefix is a prefix of another, so a loop's `startsWith` matcher never mistakes one refusal for another.
    const all = [ABORTED, GAS_RESERVE, GAS_CAP];
    for (const a of all) for (const b of all) if (a !== b) expect(a.startsWith(b)).toBe(false);
  });
});

describe("PlatformExecutor maxGas (unit)", () => {
  it("refuses a buffered estimate above maxGas after simulating and estimating, before any other read", async () => {
    const { rpc, calls } = stubRpc(100_000n);
    const h = harness(rpc);
    const k = key();
    // 100_000 plus the 20% buffer is 120_000: one above the cap.
    const outcome = await h.executor.submit(transfer(), { ...k, maxGas: 119_999n });
    expect(outcome).toEqual({
      status: "failed",
      error:
        "gas-cap: the gas limit 120000 (estimate 100000 plus 20%) on one is above the submit's maxGas 119999 " +
        "revertData=none",
    });
    expect(calls).toEqual(["call", "estimateGas"]);
    expect(await h.journal.getTransaction(k.idempotencyKey)).toMatchObject({
      status: "failed",
      nonce: null,
      hash: null,
      signedRaw: null,
      error: (outcome as { error: string }).error,
    });
    // The executor does not notify: the loop that set the cap reports it. It only logs.
    expect(h.notifier.sent).toEqual([]);
    expect(h.logger.entries.filter((e) => e.level === "warn").map((e) => e.fields.key)).toEqual([k.idempotencyKey]);
  });

  it("returns the stored gas-cap failure for the same key without reading the chain again", async () => {
    const { rpc, calls } = stubRpc(100_000n);
    const h = harness(rpc);
    const k = key();
    const first = await h.executor.submit(transfer(), { ...k, maxGas: 1n });
    expect(first.status === "failed" && first.error.startsWith(GAS_CAP)).toBe(true);
    const seen = calls.length;
    const again = await h.executor.submit(transfer(), { ...k, maxGas: 10n ** 9n });
    expect(again).toEqual(first);
    expect(calls.length).toBe(seen);
    // A new attempt key with a large enough cap is signed and sent.
    const retry = key();
    expect((await h.executor.submit(transfer(), { ...retry, maxGas: 120_000n })).status).toBe("confirmed");
    expect(calls).toContain("sendRawTransaction");
  });

  it("signs a gas limit equal to maxGas, and caps nothing without maxGas", async () => {
    const { rpc, calls } = stubRpc(100_000n);
    const h = harness(rpc);
    const atCap = key();
    expect((await h.executor.submit(transfer(), { ...atCap, maxGas: 120_000n })).status).toBe("confirmed");
    const signed = (await h.journal.getTransaction(atCap.idempotencyKey))!.signedRaw!;
    expect(parseTransaction(signed).gas).toBe(120_000n);
    for (const step of PAST_THE_CAP) expect(calls).toContain(step);

    const big = stubRpc(30_000_000n);
    const uncapped = harness(big.rpc);
    const free = key();
    expect((await uncapped.executor.submit(transfer(), free)).status).toBe("confirmed");
    expect(parseTransaction((await uncapped.journal.getTransaction(free.idempotencyKey))!.signedRaw!).gas).toBe(
      36_000_000n
    );
  });

  it("caps a request's own gas, which skips the simulation, by the same rule", async () => {
    const { rpc, calls } = stubRpc(100_000n);
    const h = harness(rpc);
    const over = await h.executor.submit(transfer(50_000n), { ...key(), maxGas: 49_999n });
    expect(over).toEqual({
      status: "failed",
      error:
        "gas-cap: the gas limit 50000 (the request's own gas) on one is above the submit's maxGas 49999 " +
        "revertData=none",
    });
    expect(calls).toEqual([]);
    const equal = key();
    expect((await h.executor.submit(transfer(50_000n), { ...equal, maxGas: 50_000n })).status).toBe("confirmed");
    expect(parseTransaction((await h.journal.getTransaction(equal.idempotencyKey))!.signedRaw!).gas).toBe(50_000n);
    expect(calls).not.toContain("call");
    expect(calls).not.toContain("estimateGas");
  });

  it("keeps a simulation revert's own error under any cap: the revert is reported, not the cap", async () => {
    const { rpc, calls } = stubRpc(100_000n, "revert");
    const h = harness(rpc);
    const outcome = await h.executor.submit(transfer(), { ...key(), maxGas: 1n });
    expect(outcome).toEqual({ status: "failed", error: `execution reverted revertData=${REVERT_DATA}` });
    expect(calls).toEqual(["call"]);
  });
});

describe("PlatformExecutor failed errors before signing (unit)", () => {
  const PREFIXES = [ABORTED, GAS_RESERVE, GAS_CAP];
  const prefixed = (error: string) => PREFIXES.some((prefix) => error.startsWith(prefix));

  async function failedError(outcome: Promise<ports.SubmitOutcome>): Promise<string> {
    const result = await outcome;
    if (result.status !== "failed") throw new Error(`expected failed, got ${result.status}`);
    return result.error;
  }

  it("ends revertData=0x<hex> only for a contract revert with bytes; no prefix does not mean a revert", async () => {
    // A contract revert of the simulation with bytes: the only form that ends revertData=0x<hex>.
    const withBytes = await failedError(harness(stubRpc(100_000n, "revert").rpc).executor.submit(transfer(), key()));
    expect(withBytes).toBe(`execution reverted revertData=${REVERT_DATA}`);

    // A contract revert without data: plain, no prefix, revertData=none.
    const empty = stubRpc(100_000n, "ok", {
      call: async () => {
        throw new RpcFailure("execution reverted", null, true);
      },
    });
    const emptyRevert = await failedError(harness(empty.rpc).executor.submit(transfer(), key()));
    expect(emptyRevert).toBe("execution reverted revertData=none");

    // An RPC failure that is not a revert loses any hex it carried and is aborted:.
    const limited = stubRpc(100_000n, "ok", {
      call: async () => {
        throw new RpcFailure("rate limited", "0xdeadbeef", false);
      },
    });
    const notRevert = await failedError(harness(limited.rpc).executor.submit(transfer(), key()));
    expect(notRevert).toBe(`${ABORTED} rate limited revertData=none`);

    // Not a revert and not a refusal, each plain with revertData=none:
    // a chain missing from the topology;
    const unconfigured = stubRpc(100_000n);
    const notConfigured = await failedError(
      harness(unconfigured.rpc).executor.submit({ ...transfer(), chainId: 2 }, key())
    );
    expect(notConfigured).toBe("chain 2 is not configured revertData=none");
    expect(unconfigured.calls).toEqual([]);

    // an unexpected error in the reserve read (an OP-stack chain whose RPC has no getL1Fee);
    const op = stubRpc(100_000n);
    const opKey = key();
    const reserveError = await failedError(
      harness(op.rpc, { chainId: 10 }).executor.submit({ ...transfer(), chainId: 10 }, opKey)
    );
    expect(reserveError).toBe(
      "chain 10 charges an L1 data fee and its RPC cannot read GasPriceOracle.getL1Fee revertData=none"
    );
    expect(op.calls).not.toContain("sendRawTransaction");

    // a signing error: nothing signed, no nonce, nothing sent.
    const signing = stubRpc(100_000n);
    const account = privateKeyToAccount(ANVIL_ACCOUNTS[0]!.privateKey);
    const failingSigner = {
      ...account,
      signTransaction: async () => {
        throw new Error("signer unavailable");
      },
    } as LocalAccount;
    const h = harness(signing.rpc, { account: failingSigner });
    const signKey = key();
    const signError = await failedError(h.executor.submit(transfer(), signKey));
    expect(signError).toBe("signer unavailable revertData=none");
    expect(signing.calls).not.toContain("sendRawTransaction");
    expect(await h.journal.getTransaction(signKey.idempotencyKey)).toMatchObject({
      status: "failed",
      nonce: null,
      hash: null,
      signedRaw: null,
    });

    for (const error of [emptyRevert, notConfigured, reserveError, signError]) {
      expect(prefixed(error)).toBe(false);
      expect(error).toMatch(/ revertData=none$/);
    }
    for (const error of [emptyRevert, notRevert, notConfigured, reserveError, signError]) {
      expect(error).not.toMatch(/revertData=0x/);
    }
    expect(prefixed(withBytes)).toBe(false);
  });
});

describe("PlatformExecutor stuck warning (unit)", () => {
  it("warns once of an old transaction whose chain reads keep failing, as of one waiting in the mempool", async () => {
    let failing = false;
    const { rpc } = stubRpc(100_000n, "ok", {
      // In the mempool, not mined; then every receipt read fails in transport.
      getReceipt: async () => {
        if (failing) throw new RpcFailure("HTTP request failed. Status: 503", null, false);
        return null;
      },
      getTransaction: async () => ({ blockNumber: null }),
    });
    const h = harness(rpc);
    const k = key();
    expect((await h.executor.submit(transfer(), k)).status).toBe("pending");
    failing = true;
    expect((await h.executor.resolve(k.idempotencyKey))?.status).toBe("pending");
    expect(h.notifier.sent).toEqual([]);

    h.clock.advance(3_600_000); // the harness's stuckAfterMs
    expect((await h.executor.resolve(k.idempotencyKey))?.status).toBe("pending");
    await h.executor.resolve(k.idempotencyKey);
    const warnings = h.notifier.sent.filter((sent) => sent.dedupKey === `tx-stuck:${k.idempotencyKey}`);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ severity: "warning", chainId: CHAIN_ID, operationId: k.operationId });
    expect(warnings[0]!.body).toContain("Its state cannot be read: HTTP request failed. Status: 503.");
    expect(warnings[0]!.action).toMatch(/^Check the one RPC first/);
  });
});
