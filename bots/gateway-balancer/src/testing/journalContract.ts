import { beforeEach, describe, expect, it } from "vitest";
import type {
  AccountingScope,
  DisputeMessageRecord,
  DisputeRecord,
  DisputeStage,
  Hex,
  NewDisputeRecord,
} from "../domain";
import {
  DuplicateDispute,
  DuplicateTransaction,
  InsufficientClaimable,
  InsufficientHolding,
  RefusedDisputeReset,
  UnknownRecord,
  type Journal,
} from "../ports";

const PAIR = "usdc-home";
const OTHER_PAIR = "eth-home";

function hashOf(n: bigint): Hex {
  return `0x${n.toString(16).padStart(64, "0")}`;
}

/** What the probe reads for foreign dispute `foreignId` of `PAIR`. */
function probe(foreignId: bigint, overrides: Partial<NewDisputeRecord> = {}): NewDisputeRecord {
  return {
    pairId: PAIR,
    foreignId,
    hash: hashOf(foreignId),
    arbitrable: "0x00000000000000000000000000000000000000c0",
    feeToken: "0x0000000000000000000000000000000000000000",
    feesForJurors: 10n ** 20n + 7n,
    relayed: true,
    stage: "awaiting-delivery",
    ...overrides,
  };
}

const ZERO_GAS = { gasUsed: 0n, spentWei: 0n };

/** The row `recordDispute(input)` makes: nothing received, no message, no attempt, no gas. */
function fresh(input: NewDisputeRecord): DisputeRecord {
  return {
    ...input,
    receivedAt: 0n,
    homeCreated: false,
    homeCreationFailed: false,
    message: null,
    ruled: false,
    foreignCreationFailed: false,
    executed: false,
    refundPending: false,
    owedSince: null,
    attempts: { create: 0, execute: 0, failure: 0 },
    nextCheckAt: null,
    lastClass: null,
    lastError: null,
    openOperationId: null,
    parkedReason: null,
    gas: { create: ZERO_GAS, execute: ZERO_GAS, failure: ZERO_GAS },
    createdAt: expect.any(Date) as Date,
    updatedAt: expect.any(Date) as Date,
  };
}

/** Mixed-case hex on purpose: the bytes come back exactly as given, never re-cased. */
const MESSAGE: DisputeMessageRecord = {
  data: "0x00000000000000000000000000000000000000000000000000000000000000200001AbCdEf",
  blockNumber: 2n ** 40n + 3n,
  transactionHash: hashOf(0xabcn),
  logIndex: 7,
};

/**
 * The journal and ledger semantics every implementation must satisfy. `fakeJournal.test.ts` runs it against
 * `FakeJournal`; the platform runs it against the SQLite journal
 * (`describeJournalContract("SqliteJournal", (now) => ...)`).
 * `make` must give the journal `now` as its clock: it reads the real time unless a test sets it.
 */
export function describeJournalContract(name: string, make: (now: () => Date) => Journal | Promise<Journal>): void {
  const arbitration: AccountingScope = { kind: "arbitration", pairId: "usdc-home" };
  const bridging: AccountingScope = { kind: "bridging", routeId: "home->usdc-home" };
  const gas: AccountingScope = { kind: "gas", chainId: 1003 };

  describe(`journal contract: ${name}`, () => {
    let journal: Journal;
    /** The journal's clock while set; the real time otherwise. */
    let clock: Date | undefined;
    const now = (): Date => (clock === undefined ? new Date() : new Date(clock.getTime()));

    beforeEach(async () => {
      clock = undefined;
      journal = await make(now);
    });

    it("records an operation intent as open before anything else happens", async () => {
      const op = await journal.createOperation({
        kind: "refill",
        description: "refill usdc-home",
        scopes: [arbitration],
        pairId: "usdc-home",
        payload: { amount: 10n },
      });
      expect(op.status).toBe("open");
      expect(op.step).toBe("created");
      expect(op.attempts).toBe(0);
      expect(op.payload).toEqual({ amount: 10n });
      const open = await journal.listOperations({ status: "open" });
      expect(open.map((o) => o.id)).toEqual([op.id]);
    });

    it("returns copies, never the stored object", async () => {
      const op = await journal.createOperation({
        kind: "transfer",
        description: "t",
        scopes: [],
        payload: { a: [1n] },
      });
      (op.payload as { a: bigint[] }).a.push(2n);
      op.scopes.push(gas);
      const again = await journal.getOperation(op.id);
      expect(again?.payload).toEqual({ a: [1n] });
      expect(again?.scopes).toEqual([]);
    });

    it("updates step, payload, status and attempts; unknown ids throw", async () => {
      const op = await journal.createOperation({ kind: "rate-update", description: "r", scopes: [], payload: null });
      const updated = await journal.updateOperation(op.id, {
        step: "sent",
        stepPayload: { hash: "0xab" },
        incrementAttempts: true,
        lastError: "boom",
      });
      expect(updated.step).toBe("sent");
      expect(updated.stepPayload).toEqual({ hash: "0xab" });
      expect(updated.attempts).toBe(1);
      expect(updated.lastError).toBe("boom");
      const done = await journal.updateOperation(op.id, { status: "completed", lastError: null });
      expect(done.status).toBe("completed");
      expect(done.lastError).toBeNull();
      expect(await journal.listOperations({ status: ["open", "attention"] })).toEqual([]);
      await expect(journal.updateOperation("nope", { step: "x" })).rejects.toBeInstanceOf(UnknownRecord);
    });

    it("filters operations by kind, pair, route and parent", async () => {
      const parent = await journal.createOperation({
        kind: "refill",
        description: "p",
        scopes: [],
        pairId: "eth-home",
        payload: null,
      });
      const child = await journal.createOperation({
        kind: "transfer",
        description: "c",
        scopes: [],
        pairId: "eth-home",
        parentId: parent.id,
        payload: null,
      });
      await journal.createOperation({
        kind: "reporter-funding",
        description: "r",
        scopes: [],
        routeId: "eth-home->home",
        payload: null,
      });
      expect((await journal.listOperations({ parentId: parent.id })).map((o) => o.id)).toEqual([child.id]);
      expect((await journal.listOperations({ kind: "refill" })).map((o) => o.id)).toEqual([parent.id]);
      expect((await journal.listOperations({ routeId: "eth-home->home" })).length).toBe(1);
      expect((await journal.listOperations({ pairId: "eth-home" })).length).toBe(2);
    });

    it("records a transaction once per idempotency key and updates it", async () => {
      const op = await journal.createOperation({ kind: "refill", description: "p", scopes: [], payload: null });
      const record = {
        idempotencyKey: `op:${op.id}:step:withdraw`,
        operationId: op.id,
        chainId: 1001,
        from: "0x1000000000000000000000000000000000000001" as const,
        to: "0x00000000000000000000000000000000000000a1" as const,
        value: 0n,
        data: "0xfa5e" as const,
        nonce: null,
        hash: null,
        signedRaw: null,
        status: "prepared" as const,
        error: null,
        replacedByHash: null,
        blockNumber: null,
      };
      await journal.recordTransaction(record);
      await expect(journal.recordTransaction(record)).rejects.toBeInstanceOf(DuplicateTransaction);
      const signed = await journal.updateTransaction(record.idempotencyKey, {
        nonce: 7,
        hash: "0x01",
        signedRaw: "0x02",
        status: "signed",
      });
      expect(signed.nonce).toBe(7);
      expect(signed.status).toBe("signed");
      expect((await journal.listTransactions({ status: ["signed", "broadcast"] })).length).toBe(1);
      expect((await journal.listTransactions({ operationId: op.id, chainId: 1002 })).length).toBe(0);
      expect(await journal.getTransaction("missing")).toBeUndefined();
      await expect(journal.updateTransaction("missing", { status: "failed" })).rejects.toBeInstanceOf(UnknownRecord);
    });

    it("claims never exceed the on-chain balance minus open claims; release and settle free the key", async () => {
      const key = "fg:usdc-home:bridging:1001:native";
      const first = await journal.ledger.claim({ key, amount: 60n, operationId: "op-a", onchainAvailable: 100n });
      await expect(
        journal.ledger.claim({ key, amount: 50n, operationId: "op-b", onchainAvailable: 100n })
      ).rejects.toBeInstanceOf(InsufficientClaimable);
      const second = await journal.ledger.claim({ key, amount: 40n, operationId: "op-b", onchainAvailable: 100n });
      expect((await journal.ledger.openClaims(key)).map((c) => c.id)).toEqual([first.id, second.id]);
      await journal.ledger.releaseClaim(first.id);
      await journal.ledger.settleClaim(second.id, 40n);
      expect(await journal.ledger.openClaims(key)).toEqual([]);
      await journal.ledger.claim({ key, amount: 100n, operationId: "op-c", onchainAvailable: 100n });
      await expect(journal.ledger.releaseClaim("nope")).rejects.toBeInstanceOf(UnknownRecord);
    });

    it("lists an operation's open claims on every key, never a released or settled one", async () => {
      const usdc = "fg:usdc-home:bridging:1001:native";
      const eth = "fg:eth-home:arbitration:1002:native";
      const a = await journal.ledger.claim({ key: usdc, amount: 10n, operationId: "op-x", onchainAvailable: 100n });
      const b = await journal.ledger.claim({ key: eth, amount: 20n, operationId: "op-x", onchainAvailable: 100n });
      const c = await journal.ledger.claim({ key: eth, amount: 30n, operationId: "op-x", onchainAvailable: 100n });
      await journal.ledger.claim({ key: usdc, amount: 5n, operationId: "op-y", onchainAvailable: 100n });
      await journal.ledger.settleClaim(c.id, 30n);
      expect((await journal.ledger.openClaimsOf("op-x")).map((claim) => [claim.id, claim.key, claim.amount])).toEqual([
        [a.id, usdc, 10n],
        [b.id, eth, 20n],
      ]);
      await journal.ledger.releaseClaim(a.id);
      expect((await journal.ledger.openClaimsOf("op-x")).map((claim) => claim.id)).toEqual([b.id]);
      expect(await journal.ledger.openClaimsOf("op-none")).toEqual([]);
    });

    it("keeps holdings apart by scope, chain, asset and location; a debit never crosses scopes", async () => {
      const base = { chainId: 1003, asset: "native" as const, operationId: "op-a" };
      await journal.ledger.credit({ ...base, scope: arbitration, location: "eoa", amount: 100n, reason: "received" });
      await journal.ledger.credit({ ...base, scope: bridging, location: "eoa", amount: 30n, reason: "received" });
      await journal.ledger.credit({ ...base, scope: gas, location: "eoa", amount: 5n, reason: "operator" });
      await expect(
        journal.ledger.debit({ ...base, scope: bridging, location: "eoa", amount: 31n, reason: "reporter" })
      ).rejects.toBeInstanceOf(InsufficientHolding);
      await journal.ledger.debit({ ...base, scope: arbitration, location: "eoa", amount: 60n, reason: "deposit" });
      await journal.ledger.debit({ ...base, scope: arbitration, location: "eoa", amount: 40n, reason: "in-transit" });
      await journal.ledger.credit({
        ...base,
        scope: arbitration,
        location: "in-transit",
        amount: 40n,
        reason: "bridge",
      });
      const all = await journal.ledger.holdings();
      expect(all).toHaveLength(3);
      expect(await journal.ledger.holdings({ scope: arbitration, location: "eoa" })).toEqual([]);
      expect(await journal.ledger.holdings({ scope: arbitration })).toEqual([
        { scope: arbitration, chainId: 1003, asset: "native", location: "in-transit", amount: 40n },
      ]);
      expect((await journal.ledger.holdings({ scope: gas }))[0]?.amount).toBe(5n);
      expect((await journal.ledger.holdings({ chainId: 1001 })).length).toBe(0);
    });

    it("sums spends since a time, by chain, asset and category", async () => {
      const t0 = new Date("2026-01-01T00:00:00Z");
      const t1 = new Date("2026-01-02T00:00:00Z");
      await journal.ledger.recordSpend({
        chainId: 1003,
        asset: "native",
        category: "transfer",
        amount: 10n,
        operationId: "a",
        at: t0,
      });
      await journal.ledger.recordSpend({
        chainId: 1003,
        asset: "native",
        category: "transfer",
        amount: 7n,
        operationId: "b",
        at: t1,
      });
      await journal.ledger.recordSpend({
        chainId: 1003,
        asset: "native",
        category: "gas",
        amount: 1n,
        operationId: "b",
        at: t1,
      });
      expect(await journal.ledger.spentSince({ since: t0 })).toBe(18n);
      expect(await journal.ledger.spentSince({ since: t1, category: "transfer" })).toBe(7n);
      expect(await journal.ledger.spentSince({ since: t0, chainId: 1001 })).toBe(0n);
    });

    it("keeps the latest observation per key and lists by prefix", async () => {
      await journal.recordObservation(
        "capacity:home-gateway:usdc-home",
        { cases: 50n },
        new Date("2026-01-01T00:00:00Z")
      );
      await journal.recordObservation(
        "capacity:home-gateway:usdc-home",
        { cases: 42n },
        new Date("2026-01-01T01:00:00Z")
      );
      await journal.recordObservation("gas:1003", { wei: 1n }, new Date("2026-01-01T01:00:00Z"));
      const capacity = await journal.observations("capacity:");
      expect(capacity).toHaveLength(1);
      expect(capacity[0]?.value).toEqual({ cases: 42n });
      expect((await journal.observations()).map((o) => o.key)).toEqual(["capacity:home-gateway:usdc-home", "gas:1003"]);
    });

    it("deduplicates notifications per key within a window and logs every attempt", async () => {
      const t0 = new Date("2026-01-01T00:00:00Z");
      expect(await journal.shouldNotify("low:usdc-home", 3600, t0)).toBe(true);
      expect(await journal.shouldNotify("low:usdc-home", 3600, new Date(t0.getTime() + 60_000))).toBe(false);
      expect(await journal.shouldNotify("low:eth-home", 3600, t0)).toBe(true);
      expect(await journal.shouldNotify("low:usdc-home", 3600, new Date(t0.getTime() + 3_600_000))).toBe(true);
      const notification = { severity: "warning" as const, title: "t", body: "b", dedupKey: "low:usdc-home" };
      await journal.recordNotification({
        notification,
        at: t0,
        delivered: false,
        providers: [],
        suppressed: "deduplicated",
      });
      await journal.recordNotification({
        notification,
        at: t0,
        delivered: true,
        providers: ["slack"],
        suppressed: null,
      });
      const log = await journal.listNotifications(1);
      expect(log).toHaveLength(1);
      expect(log[0]?.delivered).toBe(true);
    });

    it("records a new dispute with nothing serviced yet, once per pair and foreign ID", async () => {
      const record = await journal.recordDispute(probe(1n));
      expect(record).toEqual(fresh(probe(1n)));
      expect(record.updatedAt.getTime()).toBe(record.createdAt.getTime());
      expect(await journal.getDispute(PAIR, 1n)).toEqual(record);
      await expect(journal.recordDispute(probe(1n, { hash: hashOf(99n) }))).rejects.toBeInstanceOf(DuplicateDispute);
      expect((await journal.getDispute(PAIR, 1n))?.hash).toBe(hashOf(1n));
      // The same ID on another pair is another dispute.
      await journal.recordDispute(probe(1n, { pairId: OTHER_PAIR, relayed: false, stage: "not-relayed" }));
      expect(await journal.getDispute(OTHER_PAIR, 1n)).toEqual(
        fresh(probe(1n, { pairId: OTHER_PAIR, relayed: false, stage: "not-relayed" }))
      );
      expect(await journal.getDispute(PAIR, 2n)).toBeUndefined();
      await expect(journal.updateDispute(PAIR, 2n, { stage: "done" })).rejects.toBeInstanceOf(UnknownRecord);
      await expect(journal.resetDispute(probe(2n))).rejects.toBeInstanceOf(UnknownRecord);
    });

    it("round-trips every field of a dispute exactly, set and then cleared; a field left out stays", async () => {
      const t1 = new Date("2026-01-10T00:00:00.001Z");
      const t2 = new Date("2026-01-10T00:05:00Z");
      const t3 = new Date("2026-01-10T00:10:00Z");
      const t4 = new Date("2026-01-10T00:15:00Z");
      // Recorded not relayed, so the update's `relayed: true` is a change.
      const input = probe(3n, { relayed: false, stage: "not-relayed" });
      clock = t1;
      const created = await journal.recordDispute(input);
      expect(created).toEqual({ ...fresh(input), createdAt: t1, updatedAt: t1 });
      clock = t2;
      const owed = new Date("2026-02-01T00:00:00.123Z");
      const next = new Date("2026-02-02T00:00:00Z");
      const expected: DisputeRecord = {
        ...fresh(input),
        createdAt: t1,
        updatedAt: t2,
        relayed: true,
        receivedAt: 1_767_225_600n,
        homeCreated: true,
        homeCreationFailed: true,
        message: MESSAGE,
        ruled: true,
        foreignCreationFailed: true,
        executed: true,
        refundPending: true,
        owedSince: owed,
        stage: "refund-owed",
        nextCheckAt: next,
        lastClass: "arbitrable-revert",
        lastError: "execution reverted revertData=0x1234",
        openOperationId: "op-1",
        parkedReason: "arbitrable reverts",
        attempts: { create: 2, execute: 5, failure: 1 },
        gas: { create: ZERO_GAS, execute: { gasUsed: 21_000n, spentWei: 21_000n * 10n ** 12n }, failure: ZERO_GAS },
      };
      const updated = await journal.updateDispute(PAIR, 3n, {
        relayed: true,
        receivedAt: 1_767_225_600n,
        homeCreated: true,
        homeCreationFailed: true,
        message: MESSAGE,
        ruled: true,
        foreignCreationFailed: true,
        executed: true,
        refundPending: true,
        owedSince: owed,
        stage: "refund-owed",
        nextCheckAt: next,
        lastClass: "arbitrable-revert",
        lastError: "execution reverted revertData=0x1234",
        openOperationId: "op-1",
        parkedReason: "arbitrable reverts",
        attempts: { create: 2, execute: 5, failure: 1 },
        addGas: { action: "execute", gasUsed: 21_000n, effectiveGasPrice: 10n ** 12n },
      });
      expect(updated).toEqual(expected);
      expect(updated.message?.data).toBe(MESSAGE.data);
      expect(await journal.getDispute(PAIR, 3n)).toEqual(expected);
      expect(updated.createdAt.getTime()).toBe(created.createdAt.getTime());

      clock = t3;
      const cleared = await journal.updateDispute(PAIR, 3n, {
        message: null,
        nextCheckAt: null,
        lastClass: null,
        lastError: null,
        openOperationId: null,
        parkedReason: null,
      });
      const expectedCleared: DisputeRecord = {
        ...expected,
        message: null,
        nextCheckAt: null,
        lastClass: null,
        lastError: null,
        openOperationId: null,
        parkedReason: null,
        updatedAt: t3,
      };
      expect(cleared).toEqual(expectedCleared);
      expect(await journal.getDispute(PAIR, 3n)).toEqual(expectedCleared);
      expect(await journal.updateDispute(PAIR, 3n, { stage: "done" })).toEqual({ ...expectedCleared, stage: "done" });

      // Every flag back to false, and receivedAt back to 0.
      clock = t4;
      const unflagged = await journal.updateDispute(PAIR, 3n, {
        relayed: false,
        receivedAt: 0n,
        homeCreated: false,
        homeCreationFailed: false,
        ruled: false,
        foreignCreationFailed: false,
        executed: false,
        refundPending: false,
      });
      const expectedUnflagged: DisputeRecord = {
        ...expectedCleared,
        stage: "done",
        relayed: false,
        receivedAt: 0n,
        homeCreated: false,
        homeCreationFailed: false,
        ruled: false,
        foreignCreationFailed: false,
        executed: false,
        refundPending: false,
        updatedAt: t4,
      };
      expect(unflagged).toEqual(expectedUnflagged);
      expect(await journal.getDispute(PAIR, 3n)).toEqual(expectedUnflagged);
    });

    it("returns dispute copies, and copies what it is given", async () => {
      await journal.recordDispute(probe(4n));
      const owed = new Date("2026-02-01T00:00:00Z");
      const next = new Date("2026-02-02T00:00:00Z");
      const input = { ...MESSAGE };
      const returned = await journal.updateDispute(PAIR, 4n, {
        message: input,
        owedSince: owed,
        nextCheckAt: next,
        addGas: { action: "execute", gasUsed: 1n, effectiveGasPrice: 1n },
      });
      input.logIndex = 99;
      returned.message!.data = "0xff";
      returned.attempts.create = 99;
      returned.gas.execute.gasUsed = 5n;
      returned.owedSince!.setTime(0);
      returned.nextCheckAt!.setTime(0);
      const [listed] = await journal.listDisputes({ pairId: PAIR });
      listed!.attempts.execute = 7;
      listed!.message!.logIndex = 1;
      const again = await journal.getDispute(PAIR, 4n);
      expect(again?.message).toEqual(MESSAGE);
      expect(again?.attempts).toEqual({ create: 0, execute: 0, failure: 0 });
      expect(again?.gas.execute).toEqual({ gasUsed: 1n, spentWei: 1n });
      expect(again?.owedSince).toEqual(new Date("2026-02-01T00:00:00Z"));
      expect(again?.nextCheckAt).toEqual(new Date("2026-02-02T00:00:00Z"));
    });

    it("counts attempts and adds gas per action inside the journal's write", async () => {
      await journal.recordDispute(probe(5n));
      await journal.updateDispute(PAIR, 5n, { incrementAttempts: "execute" });
      await journal.updateDispute(PAIR, 5n, { incrementAttempts: "execute" });
      await journal.updateDispute(PAIR, 5n, {
        incrementAttempts: "create",
        addGas: { action: "create", gasUsed: 100n, effectiveGasPrice: 3n },
      });
      await journal.updateDispute(PAIR, 5n, {
        addGas: { action: "create", gasUsed: 2n ** 40n, effectiveGasPrice: 10n ** 12n },
      });
      await journal.updateDispute(PAIR, 5n, { addGas: { action: "failure", gasUsed: 7n, effectiveGasPrice: 0n } });
      const row = await journal.getDispute(PAIR, 5n);
      expect(row?.attempts).toEqual({ create: 1, execute: 2, failure: 0 });
      expect(row?.gas).toEqual({
        create: { gasUsed: 100n + 2n ** 40n, spentWei: 300n + 2n ** 40n * 10n ** 12n },
        execute: ZERO_GAS,
        failure: { gasUsed: 7n, spentWei: 0n },
      });
      // Setting a counter comes before the increment of the same update.
      const reset = await journal.updateDispute(PAIR, 5n, { attempts: { execute: 0 }, incrementAttempts: "execute" });
      expect(reset.attempts).toEqual({ create: 1, execute: 1, failure: 0 });
      // A refused update changes nothing.
      await expect(journal.updateDispute(PAIR, 5n, { attempts: { create: -1 }, stage: "done" })).rejects.toThrow(
        /invalid dispute record: attempts\.create -1/
      );
      await expect(
        journal.updateDispute(PAIR, 5n, { addGas: { action: "failure", gasUsed: -1n, effectiveGasPrice: 1n } })
      ).rejects.toThrow(/invalid dispute record: addGas\.gasUsed/);
      await expect(journal.updateDispute(PAIR, 5n, { incrementAttempts: "relay" as never })).rejects.toThrow(
        /invalid dispute record: incrementAttempts relay/
      );
      await expect(
        journal.updateDispute(PAIR, 5n, { addGas: { action: "relay" as never, gasUsed: 1n, effectiveGasPrice: 1n } })
      ).rejects.toThrow(/invalid dispute record: addGas\.action relay/);
      expect(await journal.getDispute(PAIR, 5n)).toEqual(reset);
    });

    it("sets owedSince once and no update changes it; a reset to another hash starts the row over", async () => {
      await journal.recordDispute(probe(6n));
      const first = new Date("2026-03-01T00:00:00Z");
      await journal.updateDispute(PAIR, 6n, {
        owedSince: first,
        refundPending: true,
        stage: "refund-owed",
        incrementAttempts: "execute",
        message: MESSAGE,
      });
      await journal.updateDispute(PAIR, 6n, { owedSince: new Date("2026-04-01T00:00:00Z"), stage: "refund-owed" });
      expect((await journal.getDispute(PAIR, 6n))?.owedSince).toEqual(first);
      // The same dispute is never reset, whatever the hash's case.
      await expect(journal.resetDispute(probe(6n))).rejects.toBeInstanceOf(RefusedDisputeReset);
      await expect(
        journal.resetDispute(probe(6n, { hash: hashOf(6n).toUpperCase().replace("0X", "0x") as Hex }))
      ).rejects.toBeInstanceOf(RefusedDisputeReset);
      expect((await journal.getDispute(PAIR, 6n))?.owedSince).toEqual(first);

      // A reorg moved ID 6 to another dispute: the row starts over, owedSince included.
      const moved = probe(6n, { hash: hashOf(0x6006n), relayed: false, stage: "not-relayed", feesForJurors: 1n });
      const reset = await journal.resetDispute(moved);
      expect(reset).toEqual(fresh(moved));
      expect(await journal.getDispute(PAIR, 6n)).toEqual(reset);
      expect(await journal.listDisputes({ hash: hashOf(6n) })).toEqual([]);
      expect((await journal.listDisputes({ hash: hashOf(0x6006n) })).map((r) => r.foreignId)).toEqual([6n]);
    });

    it("refuses a reset with an open operation or to the zero hash; a returning dispute starts over", async () => {
      const zero: Hex = `0x${"0".repeat(64)}`;
      await journal.recordDispute(probe(7n));
      const held = await journal.updateDispute(PAIR, 7n, {
        openOperationId: "op-7",
        owedSince: new Date("2026-03-01T00:00:00Z"),
        incrementAttempts: "create",
        addGas: { action: "create", gasUsed: 100n, effectiveGasPrice: 2n },
        message: MESSAGE,
        stage: "received",
      });
      const other = probe(7n, { hash: hashOf(0x7007n), relayed: false, stage: "not-relayed" });
      const refusal = await journal.resetDispute(other).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(refusal).toBeInstanceOf(RefusedDisputeReset);
      expect(refusal).toMatchObject({
        pairId: PAIR,
        foreignId: 7n,
        hash: hashOf(7n),
        reason: "open-operation",
        openOperationId: "op-7",
      });
      expect(String(refusal)).toMatch(/operation op-7 is still open/);
      expect(await journal.getDispute(PAIR, 7n)).toEqual(held);
      // The hash the row holds is the same dispute, operation or not.
      await expect(journal.resetDispute(probe(7n))).rejects.toMatchObject({
        reason: "same-hash",
        openOperationId: null,
      });
      // The zero hash is no dispute (an ID the ForeignGateway does not have): refused as a value, row or not.
      for (const id of [7n, 8n]) {
        await expect(journal.resetDispute(probe(id, { hash: zero })), `reset #${id}`).rejects.toThrow(
          /invalid dispute record: hash 0x0{64}/
        );
      }
      await expect(journal.recordDispute(probe(8n, { hash: zero }))).rejects.toThrow(/invalid dispute record: hash/);
      expect(await journal.getDispute(PAIR, 7n)).toEqual(held);
      expect(await journal.getDispute(PAIR, 8n)).toBeUndefined();

      // Once the lane has cleared the operation the reset goes through, stamped with the time of the reset.
      await journal.updateDispute(PAIR, 7n, { openOperationId: null });
      const t1 = new Date("2026-03-02T00:00:00Z");
      clock = t1;
      expect(await journal.resetDispute(other)).toEqual({ ...fresh(other), createdAt: t1, updatedAt: t1 });
      // The first dispute coming back (A, then B, then A) is not recognised: it starts over too.
      const t2 = new Date("2026-03-02T00:01:00Z");
      clock = t2;
      const back = await journal.resetDispute(probe(7n));
      expect(back).toEqual({ ...fresh(probe(7n)), createdAt: t2, updatedAt: t2 });
      expect(await journal.getDispute(PAIR, 7n)).toEqual(back);
    });

    it("checks dispute values before looking at the row, so every journal throws the same error", async () => {
      const recorded = await journal.recordDispute(probe(9n));
      // An ID the pair has, with a bad value: the value's error, not DuplicateDispute.
      await expect(journal.recordDispute(probe(9n, { hash: "0x12" }))).rejects.toThrow(
        /invalid dispute record: hash 0x12/
      );
      await expect(journal.recordDispute(probe(9n, { feeToken: "0x1" }))).rejects.toThrow(
        /invalid dispute record: feeToken 0x1/
      );
      // resetDispute checks what recordDispute checks. An unknown row: the value's error, not UnknownRecord.
      await expect(journal.resetDispute(probe(10n, { hash: "0xnothex" as Hex }))).rejects.toThrow(
        /invalid dispute record: hash 0xnothex/
      );
      await expect(journal.resetDispute(probe(10n, { arbitrable: "0x1234" }))).rejects.toThrow(
        /invalid dispute record: arbitrable 0x1234/
      );
      // A known row, with another hash or the one it holds: the value's error, not RefusedDisputeReset.
      await expect(journal.resetDispute(probe(9n, { hash: "0x12" }))).rejects.toThrow(
        /invalid dispute record: hash 0x12/
      );
      await expect(journal.resetDispute(probe(9n, { hash: hashOf(0x9009n), feesForJurors: -1n }))).rejects.toThrow(
        /invalid dispute record: feesForJurors -1/
      );
      await expect(journal.resetDispute(probe(9n, { stage: "whatever" as DisputeStage }))).rejects.toThrow(
        /invalid dispute record: stage whatever/
      );
      expect(await journal.getDispute(PAIR, 9n)).toEqual(recorded);
      expect(await journal.getDispute(PAIR, 10n)).toBeUndefined();
    });

    it("lists disputes by pair, stage, hash, due time and foreign ID, in numeric ID order", async () => {
      const big = 2n ** 53n + 1n;
      for (const id of [10n, big, 2n]) await journal.recordDispute(probe(id));
      await journal.recordDispute(probe(1n, { pairId: OTHER_PAIR, stage: "ruled" }));
      const key = (r: DisputeRecord) => [r.pairId, r.foreignId];
      const ids = (rows: DisputeRecord[]) => rows.map((r) => r.foreignId);
      expect((await journal.listDisputes()).map(key)).toEqual([
        [OTHER_PAIR, 1n],
        [PAIR, 2n],
        [PAIR, 10n],
        [PAIR, big],
      ]);
      expect(ids(await journal.listDisputes({ pairId: PAIR, afterForeignId: 2n }))).toEqual([10n, big]);
      expect(ids(await journal.listDisputes({ pairId: PAIR, afterForeignId: 10n }))).toEqual([big]);
      expect(ids(await journal.listDisputes({ pairId: PAIR, limit: 2 }))).toEqual([2n, 10n]);
      expect(await journal.listDisputes({ limit: 0 })).toEqual([]);
      await expect(journal.listDisputes({ limit: -1 })).rejects.toThrow(/invalid dispute filter: limit -1/);
      await expect(journal.listDisputes({ limit: 1.5 })).rejects.toThrow(/invalid dispute filter/);

      await journal.updateDispute(PAIR, 10n, { stage: "ruled" });
      expect((await journal.listDisputes({ stage: "ruled" })).map(key)).toEqual([
        [OTHER_PAIR, 1n],
        [PAIR, 10n],
      ]);
      const stages: DisputeStage[] = ["ruled", "awaiting-delivery"];
      expect(ids(await journal.listDisputes({ pairId: PAIR, stage: stages }))).toEqual([2n, 10n, big]);
      expect(await journal.listDisputes({ stage: [] })).toEqual([]);
      expect(await journal.listDisputes({ pairId: "none" })).toEqual([]);

      // Hashes match ignoring case; the same hash on another pair is another dispute.
      await journal.recordDispute(probe(10n, { pairId: OTHER_PAIR }));
      const upper = hashOf(10n).replace("0x", "").toUpperCase();
      expect((await journal.listDisputes({ hash: `0x${upper}` })).map(key)).toEqual([
        [OTHER_PAIR, 10n],
        [PAIR, 10n],
      ]);
      expect((await journal.listDisputes({ hash: hashOf(10n), pairId: PAIR })).map(key)).toEqual([[PAIR, 10n]]);

      // Due: no nextCheckAt, or one at or before the time.
      const t0 = new Date("2026-01-01T00:00:00Z");
      const later = new Date(t0.getTime() + 60_000);
      await journal.updateDispute(PAIR, 2n, { nextCheckAt: later });
      await journal.updateDispute(PAIR, big, { nextCheckAt: t0 });
      expect(ids(await journal.listDisputes({ pairId: PAIR, dueBy: t0 }))).toEqual([10n, big]);
      expect(ids(await journal.listDisputes({ pairId: PAIR, dueBy: new Date(t0.getTime() - 1) }))).toEqual([10n]);
      expect(ids(await journal.listDisputes({ pairId: PAIR, dueBy: later }))).toEqual([2n, 10n, big]);
      expect(ids(await journal.listDisputes({ pairId: PAIR, dueBy: t0, stage: "ruled", limit: 5 }))).toEqual([10n]);
    });

    it("refuses dispute values that are not what they claim, so the raw columns never carry free text", async () => {
      const refused: Array<[string, Partial<NewDisputeRecord>, RegExp]> = [
        ["hash", { hash: "0xnothex" as Hex }, /invalid dispute record: hash 0xnothex/],
        ["short hash", { hash: "0x1234" }, /hash/],
        ["arbitrable", { arbitrable: "0x1234" }, /arbitrable/],
        ["feeToken", { feeToken: "https://x.example" as Hex }, /feeToken/],
        ["feesForJurors", { feesForJurors: -1n }, /feesForJurors/],
        ["stage", { stage: "whatever" as DisputeStage }, /stage whatever/],
        ["foreign ID 0", { foreignId: 0n, hash: hashOf(1n) }, /foreignId 0/],
        ["foreign ID 2^63", { foreignId: 2n ** 63n, hash: hashOf(1n) }, /foreignId/],
      ];
      for (const [name, overrides, error] of refused) {
        await expect(journal.recordDispute(probe(1n, overrides)), name).rejects.toThrow(error);
      }
      expect(await journal.listDisputes()).toEqual([]);
      await journal.recordDispute(probe(1n));
      const badMessages: Array<[string, DisputeMessageRecord, RegExp]> = [
        ["text", { ...MESSAGE, data: "0xhttps://x.example" as Hex }, /message\.data/],
        ["odd length", { ...MESSAGE, data: "0xabc" }, /message\.data/],
        ["no prefix", { ...MESSAGE, data: "abcd" as Hex }, /message\.data/],
        ["transaction hash", { ...MESSAGE, transactionHash: "0x12" }, /message\.transactionHash/],
        ["log index", { ...MESSAGE, logIndex: -1 }, /message\.logIndex/],
        ["block", { ...MESSAGE, blockNumber: -1n }, /message\.blockNumber/],
      ];
      for (const [name, message, error] of badMessages) {
        await expect(journal.updateDispute(PAIR, 1n, { message }), name).rejects.toThrow(error);
      }
      await expect(journal.updateDispute(PAIR, 1n, { receivedAt: -1n })).rejects.toThrow(/receivedAt/);
      await expect(journal.updateDispute(PAIR, 1n, { stage: "nope" as DisputeStage })).rejects.toThrow(/stage/);
      expect(await journal.getDispute(PAIR, 1n)).toEqual(fresh(probe(1n)));
      // An empty message is still bytes.
      expect((await journal.updateDispute(PAIR, 1n, { message: { ...MESSAGE, data: "0x" } })).message?.data).toBe("0x");
    });

    it("keeps dispute cursors per pair and name; an unset one reads undefined and a cursor may move back", async () => {
      expect(await journal.getDisputeCursor(PAIR, "probe")).toBeUndefined();
      await journal.setDisputeCursor(PAIR, "probe", 1n);
      await journal.setDisputeCursor(PAIR, "home-log", 2n ** 40n);
      await journal.setDisputeCursor(OTHER_PAIR, "probe", 7n);
      await journal.setDisputeCursor(PAIR, "probe", 5n);
      expect(await journal.getDisputeCursor(PAIR, "probe")).toBe(5n);
      expect(await journal.getDisputeCursor(PAIR, "home-log")).toBe(2n ** 40n);
      expect(await journal.getDisputeCursor(OTHER_PAIR, "probe")).toBe(7n);
      expect(await journal.getDisputeCursor(OTHER_PAIR, "home-log")).toBeUndefined();
      // A reorg may rewind the log cursor.
      await journal.setDisputeCursor(PAIR, "home-log", 0n);
      expect(await journal.getDisputeCursor(PAIR, "home-log")).toBe(0n);
      await expect(journal.setDisputeCursor(PAIR, "probe", -1n)).rejects.toThrow(/invalid dispute cursor probe: -1/);
      expect(await journal.getDisputeCursor(PAIR, "probe")).toBe(5n);
    });
  });
}
