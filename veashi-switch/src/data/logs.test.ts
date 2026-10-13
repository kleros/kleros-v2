import { describe, expect, it } from "vitest";
import { parseAbi } from "viem";
import { createLogScanner, LOG_CHUNK } from "./logs";

const abi = parseAbi(["event Ping(uint256 indexed id)"]);
const query = {
  address: "0x0000000000000000000000000000000000000001" as const,
  abi,
  eventName: "Ping" as const,
  args: { id: 7n },
};

function chain(head: bigint) {
  const ranges: [bigint, bigint][] = [];
  let failAt: bigint | null = null;
  const client = {
    getBlockNumber: async () => head,
    getContractEvents: async (p: { fromBlock?: bigint; toBlock?: bigint }) => {
      if (failAt !== null && p.fromBlock === failAt) throw new Error("429");
      ranges.push([p.fromBlock!, p.toBlock!]);
      return p.fromBlock! <= 150n && 150n <= p.toBlock! ? [{ blockNumber: 150n }] : [];
    },
  };
  return {
    client: client as never,
    ranges,
    setHead: (h: bigint) => (head = h),
    failAt: (b: bigint | null) => (failAt = b),
  };
}

describe("the log scanner", () => {
  it("starts at the start block, never at 0, in ranges of at most the chunk", async () => {
    const c = chain(1_000n);
    const scanner = createLogScanner(c.client, 100n, 300n);
    const logs = await scanner.events(query);
    expect(c.ranges).toEqual([
      [100n, 399n],
      [400n, 699n],
      [700n, 999n],
      [1000n, 1000n],
    ]);
    expect(logs).toHaveLength(1);
  });

  it("a second call requests nothing for a range already scanned, then only the new blocks", async () => {
    const c = chain(500n);
    const scanner = createLogScanner(c.client, 100n, 300n);
    await scanner.events(query);
    const before = c.ranges.length;
    expect(await scanner.events(query)).toHaveLength(1); // the cached match
    expect(c.ranges).toHaveLength(before);
    c.setHead(520n);
    await scanner.events(query);
    expect(c.ranges.slice(before)).toEqual([[501n, 520n]]);
  });

  it("caches per query: another query scans from the start block again", async () => {
    const c = chain(300n);
    const scanner = createLogScanner(c.client, 100n, 300n);
    await scanner.events(query);
    await scanner.events({ ...query, args: { id: 8n } });
    expect(c.ranges.map((r) => r[0])).toEqual([100n, 100n]);
  });

  it("keeps the progress of the chunks scanned before a failing one", async () => {
    const c = chain(1_000n);
    const scanner = createLogScanner(c.client, 100n, 300n);
    c.failAt(400n);
    await expect(scanner.events(query)).rejects.toThrow("429");
    expect(c.ranges).toEqual([[100n, 399n]]);
    c.failAt(null);
    await scanner.events(query);
    expect(c.ranges.slice(1)).toEqual([
      [400n, 699n],
      [700n, 999n],
      [1000n, 1000n],
    ]);
  });

  it("serialises concurrent calls of one query, so no range is requested twice", async () => {
    const c = chain(700n);
    const scanner = createLogScanner(c.client, 100n, 300n);
    await Promise.all([scanner.events(query), scanner.events(query), scanner.events(query)]);
    expect(c.ranges).toEqual([
      [100n, 399n],
      [400n, 699n],
      [700n, 700n],
    ]);
  });

  it("scans nothing while the head is before the start block, and the default chunk is 10,000 blocks", async () => {
    const c = chain(50n);
    expect(await createLogScanner(c.client, 100n).events(query)).toEqual([]);
    expect(c.ranges).toEqual([]);
    expect(LOG_CHUNK).toBe(10_000n);
    expect(() => createLogScanner(c.client, 100n, 0n)).toThrow();
  });
});
