import type { ChainClient } from "../ports";

/** What `firstBlockAtOrAfter` found in its range. */
export type BlockAtTime =
  /** The first block of the range whose timestamp is at or after the time, with that timestamp. */
  | { status: "found"; block: bigint; timestamp: bigint }
  /** Every block of the range is before the time. */
  | { status: "none" }
  /** The node answered null for this block (it does not know it): nothing is concluded. */
  | { status: "unknown"; block: bigint };

/**
 * The first block of `low..high` (both inclusive) whose timestamp is at or after `time`, by binary search over the
 * block timestamps, which never decrease with the block number: at most log2(high - low + 2), rounded up, reads.
 * Where several blocks share one timestamp it finds the first of them. A read answering null ends the search as
 * `unknown` (never a guess); a read that throws rejects it. Throws on a negative or inverted range, before any read.
 */
export async function firstBlockAtOrAfter(
  chain: Pick<ChainClient, "getBlockTimestamp">,
  time: bigint,
  low: bigint,
  high: bigint
): Promise<BlockAtTime> {
  if (low < 0n || low > high) throw new Error(`firstBlockAtOrAfter: invalid block range ${low}..${high}`);
  // Every block before `lo` is before `time`; `hi` is at or after it (`high + 1` while none is known to be).
  let lo = low;
  let hi = high + 1n;
  let found: bigint | null = null;
  while (lo < hi) {
    const mid = lo + (hi - lo) / 2n;
    const timestamp = await chain.getBlockTimestamp(mid);
    if (timestamp === null) return { status: "unknown", block: mid };
    if (timestamp >= time) {
      hi = mid;
      found = timestamp;
    } else {
      lo = mid + 1n;
    }
  }
  return found === null ? { status: "none" } : { status: "found", block: lo, timestamp: found };
}
