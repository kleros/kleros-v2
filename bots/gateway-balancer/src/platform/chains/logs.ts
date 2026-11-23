import { decodeEventLog, toEventSelector, type AbiEvent } from "viem";
import type { Hex } from "../../domain";
import type { ChainLog } from "../../ports";
import { shortMessage } from "./rpcError";

/** The raw fields of a log as viem formats an `eth_getLogs` result (the block fields are null only while pending). */
export interface RawLog {
  data: Hex;
  topics: readonly Hex[];
  blockNumber: bigint | null;
  logIndex: number | null;
  transactionHash: Hex | null;
}

/** The range check each `ChainClient.getLogs` runs before any request; inclusive bounds, so `from == to` is valid. */
export function checkLogRange(fromBlock: bigint, toBlock: bigint): void {
  if (fromBlock < 0n || fromBlock > toBlock) {
    throw new Error(`getLogs: invalid block range ${fromBlock}..${toBlock} (inclusive bounds, fromBlock <= toBlock)`);
  }
}

/**
 * Why `topics` cannot be a log of `event`, or undefined when they can: topic0 must be the event's selector (so an
 * anonymous event never matches) and there must be exactly one topic per indexed parameter after it. viem checks
 * neither when the ABI holds one event: it decodes another event of the same layout (an ERC-20 Approval as a Transfer)
 * and ignores surplus topics.
 */
function topicMismatch(event: AbiEvent, topics: readonly Hex[]): string | undefined {
  const selector = toEventSelector(event);
  const topic0 = topics[0];
  if (topic0 === undefined) return `the log has no topics, ${event.name} has its selector ${selector} as topic0`;
  if (topic0.toLowerCase() !== selector) return `topic0 ${topic0} is not the selector of ${event.name} (${selector})`;
  const expected = 1 + event.inputs.filter((input) => input.indexed).length;
  if (topics.length !== expected) return `the log has ${topics.length} topics, ${event.name} has ${expected}`;
  return undefined;
}

/**
 * `log` decoded strictly as `event`, with its locator. Throws, naming the log, when it has no block yet or is not a
 * log of `event`: another event's signature as topic0, too few or too many topics, or data too short or malformed for
 * the non-indexed parameters. Never a log with empty, partial or another event's args, which viem's non-strict
 * decoding (or its strict decoding against a one-event ABI) would return.
 */
export function decodeChainLog<TArgs = Record<string, unknown>>(event: AbiEvent, log: RawLog): ChainLog<TArgs> {
  const { blockNumber, logIndex, transactionHash } = log;
  if (blockNumber === null || logIndex === null || transactionHash === null) {
    throw new Error(`getLogs: a pending ${event.name} log has no block, log index or transaction hash`);
  }
  const refuse = (reason: string) =>
    new Error(
      `getLogs: the log at block ${blockNumber} index ${logIndex} (transaction ${transactionHash}) does not decode ` +
        `as ${event.name}: ${reason}`
    );
  const mismatch = topicMismatch(event, log.topics);
  if (mismatch !== undefined) throw refuse(mismatch);
  let args: unknown;
  try {
    args = decodeEventLog({
      abi: [event],
      data: log.data,
      topics: log.topics as [Hex, ...Hex[]],
      strict: true,
    }).args;
  } catch (error) {
    throw refuse(shortMessage(error));
  }
  return {
    eventName: event.name,
    args: args as TArgs,
    data: log.data,
    topics: [...log.topics],
    blockNumber,
    logIndex,
    transactionHash,
  };
}

/** Chain order: block, then log index. */
export function byChainOrder(a: ChainLog<unknown>, b: ChainLog<unknown>): number {
  if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
  return a.logIndex - b.logIndex;
}
