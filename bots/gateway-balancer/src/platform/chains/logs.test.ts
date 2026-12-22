import { encodeAbiParameters, encodeEventTopics, parseAbiItem, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { byChainOrder, checkLogRange, decodeChainLog } from "./logs";

const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const topics = encodeEventTopics({
  abi: [transfer],
  eventName: "Transfer",
  args: { from: "0x00000000000000000000000000000000000000a1", to: "0x00000000000000000000000000000000000000b2" },
}) as Hex[];
const data = encodeAbiParameters([{ type: "uint256" }], [5n]);
const tx: Hex = `0x${"33".repeat(32)}`;

describe("log helpers", () => {
  it("accepts inclusive ranges and refuses inverted or negative ones", () => {
    expect(() => checkLogRange(0n, 0n)).not.toThrow();
    expect(() => checkLogRange(5n, 9n)).not.toThrow();
    expect(() => checkLogRange(9n, 5n)).toThrow("getLogs: invalid block range 9..5");
    expect(() => checkLogRange(-1n, 5n)).toThrow("getLogs: invalid block range -1..5");
  });

  it("decodes a mined log with its locator and raw fields", () => {
    expect(decodeChainLog(transfer, { data, topics, blockNumber: 7n, logIndex: 2, transactionHash: tx })).toEqual({
      eventName: "Transfer",
      args: {
        from: "0x00000000000000000000000000000000000000A1",
        to: "0x00000000000000000000000000000000000000b2",
        value: 5n,
      },
      data,
      topics,
      blockNumber: 7n,
      logIndex: 2,
      transactionHash: tx,
    });
  });

  it("refuses a pending log and a log that does not decode", () => {
    expect(() =>
      decodeChainLog(transfer, { data, topics, blockNumber: null, logIndex: null, transactionHash: null })
    ).toThrow("getLogs: a pending Transfer log has no block, log index or transaction hash");
    expect(() =>
      decodeChainLog(transfer, { data, topics: topics.slice(0, 2), blockNumber: 7n, logIndex: 0, transactionHash: tx })
    ).toThrow(`getLogs: the log at block 7 index 0 (transaction ${tx}) does not decode as Transfer`);
  });

  it("refuses a log with another event's signature, a surplus topic or no topics, even when its shape fits", () => {
    const at = { blockNumber: 7n, logIndex: 1, transactionHash: tx };
    const refusal = `getLogs: the log at block 7 index 1 (transaction ${tx}) does not decode as Transfer`;
    // An ERC-20 Approval has Transfer's exact layout (two indexed addresses, one uint256 word): only topic0 tells them
    // apart, and viem does not compare it when the ABI holds a single event.
    const approval = parseAbiItem("event Approval(address indexed owner, address indexed spender, uint256 value)");
    const approvalTopics = encodeEventTopics({
      abi: [approval],
      eventName: "Approval",
      args: {
        owner: "0x00000000000000000000000000000000000000a1",
        spender: "0x00000000000000000000000000000000000000b2",
      },
    }) as Hex[];
    expect(() => decodeChainLog(transfer, { data, topics: approvalTopics, ...at })).toThrow(refusal);
    expect(() => decodeChainLog(transfer, { data, topics: approvalTopics, ...at })).toThrow(
      `topic0 ${approvalTopics[0]} is not the selector of Transfer`
    );
    // A fourth topic: the LOG opcode differs from Transfer's, whatever the extra topic holds.
    const surplus = [...topics, `0x${"00".repeat(31)}05` as Hex];
    expect(() => decodeChainLog(transfer, { data, topics: surplus, ...at })).toThrow(refusal);
    expect(() => decodeChainLog(transfer, { data, topics: surplus, ...at })).toThrow("4 topics, Transfer has 3");
    expect(() => decodeChainLog(transfer, { data, topics: [], ...at })).toThrow(refusal);
    expect(() => decodeChainLog(transfer, { data, topics: [], ...at })).toThrow("the log has no topics");
  });

  it("orders logs by block, then log index", () => {
    const at = (blockNumber: bigint, logIndex: number) =>
      decodeChainLog(transfer, { data, topics, blockNumber, logIndex, transactionHash: tx });
    const sorted = [at(9n, 0), at(8n, 3), at(8n, 1), at(10n, 0)].sort(byChainOrder);
    expect(sorted.map((log) => [log.blockNumber, log.logIndex])).toEqual([
      [8n, 1],
      [8n, 3],
      [9n, 0],
      [10n, 0],
    ]);
  });
});
