import { describe, expect, it } from "vitest";
import { FakeChainClient } from "../testing";
import { firstBlockAtOrAfter } from "./blockSearch";

/** A chain whose head is `head`, with block `n` at `timestampOf(n)`. */
function chainOf(head: bigint, timestampOf: (blockNumber: bigint) => bigint | null): FakeChainClient {
  const chain = new FakeChainClient(1);
  chain.blockNumber = head;
  chain.timestampOf = timestampOf;
  return chain;
}

/** Twelve-second blocks from time 1,000 at block 0. */
const steady = (blockNumber: bigint) => 1_000n + blockNumber * 12n;
/** Four blocks a second from time 1,000 at block 0 (several blocks share one timestamp, as on Arbitrum). */
const quarter = (blockNumber: bigint) => 1_000n + blockNumber / 4n;

describe("firstBlockAtOrAfter", () => {
  it("finds the block of a time, and the next block for a time between two blocks", async () => {
    const chain = chainOf(10_000n, steady);
    expect(await firstBlockAtOrAfter(chain, steady(4_321n), 0n, 9_999n)).toEqual({
      status: "found",
      block: 4_321n,
      timestamp: steady(4_321n),
    });
    expect(await firstBlockAtOrAfter(chain, steady(4_321n) + 5n, 0n, 9_999n)).toEqual({
      status: "found",
      block: 4_322n,
      timestamp: steady(4_322n),
    });
  });

  it("finds the first of the blocks that share a timestamp", async () => {
    const chain = chainOf(10_000n, quarter);
    for (const target of [1n, 2n, 3n]) {
      // Blocks 3_212 to 3_215 all have time 1_803.
      expect(await firstBlockAtOrAfter(chain, quarter(3_212n + target), 100n, 9_999n)).toEqual({
        status: "found",
        block: 3_212n,
        timestamp: 1_803n,
      });
    }
  });

  it("answers the range's first block, with its own later timestamp, for a time before the range", async () => {
    const chain = chainOf(10_000n, steady);
    expect(await firstBlockAtOrAfter(chain, steady(10n), 500n, 9_999n)).toEqual({
      status: "found",
      block: 500n,
      timestamp: steady(500n),
    });
  });

  it("answers none for a time after every block of the range", async () => {
    const chain = chainOf(10_000n, steady);
    expect(await firstBlockAtOrAfter(chain, steady(9_000n), 0n, 8_999n)).toEqual({ status: "none" });
  });

  it("searches a one-block range", async () => {
    const chain = chainOf(10_000n, steady);
    expect(await firstBlockAtOrAfter(chain, steady(7n), 7n, 7n)).toMatchObject({ status: "found", block: 7n });
    expect(await firstBlockAtOrAfter(chain, steady(8n), 7n, 7n)).toEqual({ status: "none" });
    expect(chain.timestampQueries).toEqual([7n, 7n]);
  });

  it("reads at most log2 of the range, rounded up", async () => {
    const chain = chainOf(2n ** 40n, steady);
    await firstBlockAtOrAfter(chain, steady(123_456_789n), 0n, 2n ** 40n - 2n);
    expect(chain.timestampQueries.length).toBeLessThanOrEqual(40);
    expect(chain.timestampQueries.length).toBeGreaterThan(30);
  });

  it("concludes nothing when the node does not know a block it reads", async () => {
    // A backend behind the range: it knows blocks up to 4_000 only.
    const lagging = chainOf(4_000n, steady);
    const result = await firstBlockAtOrAfter(lagging, steady(4_100n), 0n, 4_199n);
    expect(result).toMatchObject({ status: "unknown" });
    expect((result as { block: bigint }).block).toBeGreaterThan(4_000n);
    // A node with a hole in what it serves: a search that reads the hole concludes nothing either; one that never
    // reads it is not affected. The search for block 3_333 of 0..9_999 reads 5_000, 2_500, 3_750, 3_125, ...
    const holed = (hole: bigint) => chainOf(10_000n, (n) => (n === hole ? null : steady(n)));
    const read = holed(3_125n);
    expect(await firstBlockAtOrAfter(read, steady(3_333n), 0n, 9_999n)).toEqual({ status: "unknown", block: 3_125n });
    expect(read.timestampQueries).toEqual([5_000n, 2_500n, 3_750n, 3_125n]);
    const unread = holed(3_330n);
    expect(await firstBlockAtOrAfter(unread, steady(3_333n), 0n, 9_999n)).toEqual({
      status: "found",
      block: 3_333n,
      timestamp: steady(3_333n),
    });
    expect(unread.timestampQueries).not.toContain(3_330n);
  });

  it("rejects when a read fails, and refuses a range that is inverted or negative before any read", async () => {
    const chain = chainOf(10_000n, steady);
    chain.getBlockTimestamp = async () => {
      throw new Error("HTTP request failed.");
    };
    await expect(firstBlockAtOrAfter(chain, steady(5n), 0n, 9n)).rejects.toThrow("HTTP request failed.");
    const fresh = chainOf(10_000n, steady);
    await expect(firstBlockAtOrAfter(fresh, 0n, 5n, 4n)).rejects.toThrow("invalid block range 5..4");
    await expect(firstBlockAtOrAfter(fresh, 0n, -1n, 4n)).rejects.toThrow("invalid block range -1..4");
    expect(fresh.timestampQueries).toEqual([]);
  });
});
