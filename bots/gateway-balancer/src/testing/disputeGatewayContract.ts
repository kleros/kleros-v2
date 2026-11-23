import { describe, expect, it } from "vitest";
import type { Hex } from "../domain";
import type { ForeignDisputeGateway, HomeDisputeGateway } from "../ports";

/**
 * One implementation of the dispute gateway ports under test: the adapters over `FakeChainClient`, or the fakes. Both
 * chains' heads are at `head` or later, so every block the cases read at is served.
 */
export interface DisputeGatewaySubject {
  home: HomeDisputeGateway;
  foreign: ForeignDisputeGateway;
  /** The head the foreign side reads at when `readDispute` is given no block. */
  foreignHead: bigint;
  /** Every home read so far (log scans aside), in order, with the block it asked for; undefined: the latest. */
  homeReads(): ReadonlyArray<bigint | undefined>;
  /** Every foreign read so far, in order, with the block it asked for. */
  foreignReads(): ReadonlyArray<bigint | undefined>;
  /** Makes foreign dispute `foreignId` exist under `hash`, its dispute data pointing at `dataId` (a broken read). */
  seedForeign(foreignId: bigint, hash: Hex, dataId?: bigint): void;
}

const HASH_A: Hex = `0x${"a1".repeat(32)}`;
const HASH_B: Hex = `0x${"b2".repeat(32)}`;
const LOCATOR = { blockNumber: 900n, logIndex: 0, transactionHash: `0x${"cd".repeat(32)}` as Hex };

/**
 * What the fakes must refuse and record exactly as the adapters do, so a lane test on the fakes fails where the lane
 * would fail in production (a probe from ID 0, a wrong hash, home reads not pinned to a block).
 */
export function describeDisputeGatewayContract(name: string, make: () => DisputeGatewaySubject): void {
  describe(`dispute gateway contract: ${name}`, () => {
    it("refuses foreign dispute ID 0 in the probe and in executeRuling", async () => {
      const { foreign } = make();
      await expect(foreign.readDispute(0n)).rejects.toThrow(/start at 1/);
      await expect(foreign.readDispute(0n, 950n)).rejects.toThrow(/start at 1/);
      expect(() => foreign.executeRulingTx(0n)).toThrow(/start at 1/);
      expect(foreign.executeRulingTx(1n).value).toBe(0n);
    });

    it("refuses a dispute hash that is no bytes32 on both sides", async () => {
      const { home, foreign } = make();
      for (const bad of ["0x1234", `0x${"g".repeat(64)}`, `${HASH_A}00`] as Hex[]) {
        await expect(home.receivedDispute(bad)).rejects.toThrow(/not a dispute hash/);
        await expect(home.createTx(bad, "0x")).rejects.toThrow(/not a dispute hash/);
        await expect(home.disputeReceivedLogAt(bad, LOCATOR)).rejects.toThrow(/not a dispute hash/);
        expect(() => home.sendCreationFailureTx(bad)).toThrow(/not a dispute hash/);
        await expect(foreign.disputeData(bad)).rejects.toThrow(/not a dispute hash/);
      }
      expect(home.sendCreationFailureTx(HASH_A).value).toBe(0n);
    });

    it("ends the probe at an ID with no dispute, reading only at the block asked for", async () => {
      const subject = make();
      const before = subject.foreignReads().length;
      expect(await subject.foreign.readDispute(7n, 950n)).toBeNull();
      expect(subject.foreignReads().slice(before)).toEqual([950n]);
    });

    it("reads every field of a dispute at one block: the one asked for, else the head", async () => {
      const subject = make();
      subject.seedForeign(1n, HASH_A);
      let before = subject.foreignReads().length;
      const pinned = await subject.foreign.readDispute(1n, 950n);
      expect(pinned).toMatchObject({ foreignId: 1n, hash: HASH_A, data: { id: 1n }, blockNumber: 950n });
      const atPinned = subject.foreignReads().slice(before);
      expect(atPinned.length).toBeGreaterThanOrEqual(4);
      expect(atPinned.every((block) => block === 950n)).toBe(true);

      before = subject.foreignReads().length;
      expect(await subject.foreign.readDispute(1n)).toMatchObject({ blockNumber: subject.foreignHead });
      expect(
        subject
          .foreignReads()
          .slice(before)
          .every((block) => block === subject.foreignHead)
      ).toBe(true);
    });

    it("throws when the dispute data does not point back at the ID", async () => {
      const subject = make();
      subject.seedForeign(2n, HASH_B, 1n);
      await expect(subject.foreign.readDispute(2n)).rejects.toThrow(/whose dispute data has ID 1/);
    });

    it("passes the block each home read asks for", async () => {
      const subject = make();
      const before = subject.homeReads().length;
      await subject.home.receivedDispute(HASH_A, 900n);
      await subject.home.creationTimeout(901n);
      await subject.home.outboundReporter(1n, 902n);
      await subject.home.receivedDispute(HASH_A);
      await subject.home.creationTimeout();
      await subject.home.outboundReporter(0n);
      expect(subject.homeReads().slice(before)).toEqual([900n, 901n, 902n, undefined, undefined, undefined]);
    });
  });
}
