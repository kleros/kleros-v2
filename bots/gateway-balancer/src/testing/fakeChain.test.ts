import { encodeAbiParameters, getAbiItem, getAddress, parseAbi, parseAbiItem, type AbiEvent } from "viem";
import { describe, expect, it } from "vitest";
import { homeGatewayAbi } from "../contracts/abi";
import type { Address, Hex } from "../domain";
import { FakeChainClient, type ReadCall } from "./fakeChain";

const TOKEN: Address = "0x00000000000000000000000000000000000000aa";
const OTHER_TOKEN: Address = "0x00000000000000000000000000000000000000bb";
const ALICE: Address = "0x00000000000000000000000000000000000a11ce";
const BOB: Address = "0x0000000000000000000000000000000000000b0b";
const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const approval = parseAbiItem("event Approval(address indexed owner, address indexed spender, uint256 value)");
const disputeReceived = getAbiItem({ abi: homeGatewayAbi, name: "DisputeReceived" }) as AbiEvent;

describe("FakeChainClient.getLogs", () => {
  it("serves emitted logs decoded, in chain order, filtered by address, event and the inclusive range", async () => {
    const chain = new FakeChainClient(1);
    chain.blockNumber = 20n;
    chain.emitLog(TOKEN, transfer, { from: ALICE, to: BOB, value: 3n }, { blockNumber: 12n });
    chain.emitLog(TOKEN, transfer, { from: BOB, to: ALICE, value: 1n }, { blockNumber: 10n });
    chain.emitLog(TOKEN, approval, { owner: ALICE, spender: BOB, value: 9n }, { blockNumber: 10n });
    chain.emitLog(TOKEN, transfer, { from: ALICE, to: ALICE, value: 2n }, { blockNumber: 10n });
    chain.emitLog(OTHER_TOKEN, transfer, { from: ALICE, to: BOB, value: 7n }, { blockNumber: 11n });
    chain.emitLog(TOKEN, transfer, { from: ALICE, to: BOB, value: 5n }, { blockNumber: 13n });

    const logs = await chain.getLogs<{ from: Address; to: Address; value: bigint }>(
      getAddress(TOKEN),
      transfer,
      10n,
      12n
    );
    expect(logs.map((log) => [log.blockNumber, log.logIndex, log.args.value])).toEqual([
      [10n, 0, 1n],
      [10n, 2, 2n],
      [12n, 0, 3n],
    ]);
    // Decoded as a node and viem would: checksummed addresses, bigints, the event's name.
    expect(logs[0]).toMatchObject({ eventName: "Transfer", args: { from: getAddress(BOB), to: getAddress(ALICE) } });
    expect(logs[0]!.topics).toHaveLength(3);
    expect(logs[0]!.data).toBe(encodeAbiParameters([{ type: "uint256" }], [1n]));
    expect(logs[0]!.transactionHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(new Set(logs.map((log) => log.transactionHash)).size).toBe(3);

    // Both bounds are inclusive; a one-block range is valid.
    expect((await chain.getLogs(TOKEN, transfer, 13n, 13n)).map((log) => log.args.value)).toEqual([5n]);
    expect(await chain.getLogs(TOKEN, transfer, 14n, 20n)).toEqual([]);
    expect((await chain.getLogs(TOKEN, approval, 0n, 20n)).map((log) => log.args.value)).toEqual([9n]);
    expect((await chain.getLogs(OTHER_TOKEN, transfer, 0n, 20n)).map((log) => log.args.value)).toEqual([7n]);
  });

  it("records each query, refuses an inverted range before it and a range past the head after it", async () => {
    const chain = new FakeChainClient(1);
    chain.blockNumber = 100n;
    await chain.getLogs(TOKEN, transfer, 0n, 49n);
    await chain.getLogs(TOKEN, transfer, 50n, 99n);
    await expect(chain.getLogs(TOKEN, transfer, 60n, 59n)).rejects.toThrow(/invalid block range 60\.\.59/);
    await expect(chain.getLogs(TOKEN, transfer, -1n, 5n)).rejects.toThrow(/invalid block range -1\.\.5/);
    await expect(chain.getLogs(TOKEN, transfer, 90n, 101n)).rejects.toThrow(/block 101 is beyond the head 100/);
    expect(chain.logQueries).toEqual([
      { address: TOKEN, eventName: "Transfer", fromBlock: 0n, toBlock: 49n },
      { address: TOKEN, eventName: "Transfer", fromBlock: 50n, toBlock: 99n },
      { address: TOKEN, eventName: "Transfer", fromBlock: 90n, toBlock: 101n },
    ]);
  });

  it("can serve a range past the head truncated with no error, as a lagging provider backend may", async () => {
    const chain = new FakeChainClient(1);
    chain.blockNumber = 100n;
    chain.emitLog(TOKEN, transfer, { from: ALICE, to: BOB, value: 1n }, { blockNumber: 85n });
    chain.emitLog(TOKEN, transfer, { from: ALICE, to: BOB, value: 2n }, { blockNumber: 95n });
    // The backend that answers getLogs is at 90 while getBlockNumber reports 100.
    chain.logsHead = 90n;
    expect(await chain.getBlockNumber()).toBe(100n);
    await expect(chain.getLogs(TOKEN, transfer, 80n, 99n)).rejects.toThrow(/block 99 is beyond the head 90/);
    chain.pastHead = "truncate";
    // Short by the block-95 log, with no error: only the caller's own cap and cursor rules can catch this.
    expect((await chain.getLogs(TOKEN, transfer, 80n, 99n)).map((log) => log.blockNumber)).toEqual([85n]);
    expect(await chain.getLogs(TOKEN, transfer, 91n, 99n)).toEqual([]);
    // Once the backend catches up the same range is complete.
    chain.logsHead = undefined;
    expect((await chain.getLogs(TOKEN, transfer, 80n, 99n)).map((log) => log.blockNumber)).toEqual([85n, 95n]);
    // Truncation stops at the head even for logs stored above it.
    chain.emitLog(TOKEN, transfer, { from: ALICE, to: BOB, value: 3n }, { blockNumber: 105n });
    expect((await chain.getLogs(TOKEN, transfer, 80n, 120n)).map((log) => log.blockNumber)).toEqual([85n, 95n]);
    expect(chain.logQueries.map((query) => query.toBlock)).toEqual([99n, 99n, 99n, 99n, 120n]);
  });

  it("lets a test script a node error, such as a provider's range cap", async () => {
    const chain = new FakeChainClient(1);
    chain.blockNumber = 10_000n;
    chain.emitLog(TOKEN, transfer, { from: ALICE, to: BOB, value: 1n }, { blockNumber: 1_500n });
    chain.beforeGetLogs = ({ fromBlock, toBlock }) => {
      if (toBlock - fromBlock + 1n > 1_000n) throw new Error("query exceeds max block range 1000");
    };
    await expect(chain.getLogs(TOKEN, transfer, 0n, 9_999n)).rejects.toThrow("query exceeds max block range 1000");
    expect(await chain.getLogs(TOKEN, transfer, 0n, 999n)).toEqual([]);
    expect((await chain.getLogs(TOKEN, transfer, 1_000n, 1_999n)).map((log) => log.blockNumber)).toEqual([1_500n]);
  });

  it("throws on a stored log that does not decode as the event, naming it, instead of dropping it", async () => {
    const chain = new FakeChainClient(1);
    const ok = chain.emitLog(TOKEN, transfer, { from: ALICE, to: BOB, value: 1n }, { blockNumber: 5n });
    // The same signature with all three parameters indexed (ERC-721 style): one topic more, no data.
    const allIndexed = parseAbiItem(
      "event Transfer(address indexed from, address indexed to, uint256 indexed value)"
    ) as AbiEvent;
    await expect(chain.getLogs(TOKEN, allIndexed, 0n, 10n)).rejects.toThrow(
      new RegExp(`the log at block 5 index 0 \\(transaction ${ok.transactionHash}\\) does not decode as Transfer`)
    );
    // Data too short for the uint256.
    chain.addRawLog(OTHER_TOKEN, { data: "0x01", topics: ok.topics, blockNumber: 6n });
    await expect(chain.getLogs(OTHER_TOKEN, transfer, 0n, 10n)).rejects.toThrow(
      /the log at block 6 index 0 .* does not decode as Transfer/
    );
  });

  it("round-trips a struct event with an https templateUri verbatim, its data the struct's abi.encode", async () => {
    const chain = new FakeChainClient(42161);
    const message = {
      foreignArbitrable: getAddress("0x000000000000000000000000000000000000c0de"),
      foreignDisputeID: 7n,
      choices: 2n,
      extraData: "0x0102" as Hex,
      externalDisputeID: 11n,
      templateId: 3n,
      templateUri: "https://example.org/templates/3.json?key=FAKEKEY",
      oracleIDs: [0n, 1n, 2n],
      threshold: 2n,
    };
    const hash: Hex = `0x${"ab".repeat(32)}`;
    chain.emitLog(TOKEN, disputeReceived, { _disputeHash: hash, _message: message }, { blockNumber: 900n });
    const [log] = await chain.getLogs<{ _disputeHash: Hex; _message: typeof message }>(
      TOKEN,
      disputeReceived,
      900n,
      900n
    );
    expect(log!.args).toEqual({ _disputeHash: hash, _message: message });
    const tuple = disputeReceived.inputs.find((input) => input.name === "_message")!;
    expect(log!.data).toBe(encodeAbiParameters([tuple], [message]));
    expect(log!.topics[1]).toBe(hash);
  });

  it("refuses to emit a log with a parameter missing", () => {
    const chain = new FakeChainClient(1);
    expect(() => chain.emitLog(TOKEN, transfer, { from: ALICE, value: 1n })).toThrow(/missing to/);
  });
});

describe("FakeChainClient.readContract at a block", () => {
  const abi = parseAbi(["function balanceOf(address) view returns (uint256)"]);

  it("passes the block to the scripted read and refuses a block past the head", async () => {
    const chain = new FakeChainClient(1);
    chain.blockNumber = 50n;
    chain.onRead(
      (call) => call.functionName === "balanceOf",
      (call: ReadCall) => (call.blockNumber === undefined ? 100n : call.blockNumber)
    );
    expect(await chain.readContract({ address: TOKEN, abi, functionName: "balanceOf", args: [ALICE] })).toBe(100n);
    expect(
      await chain.readContract({ address: TOKEN, abi, functionName: "balanceOf", args: [ALICE], blockNumber: 50n })
    ).toBe(50n);
    await expect(
      chain.readContract({ address: TOKEN, abi, functionName: "balanceOf", args: [ALICE], blockNumber: 51n })
    ).rejects.toThrow(/block 51 is beyond the head 50/);
  });
});

describe("FakeChainClient.getBlockTimestamp", () => {
  it("knows no block unless scripted, never one past its head, and records each read", async () => {
    const chain = new FakeChainClient(1);
    chain.blockNumber = 50n;
    expect(await chain.getBlockTimestamp(10n)).toBeNull();
    chain.timestampOf = (blockNumber) => 1_000n + blockNumber * 2n;
    expect(await chain.getBlockTimestamp(0n)).toBe(1_000n);
    expect(await chain.getBlockTimestamp(50n)).toBe(1_100n);
    expect(await chain.getBlockTimestamp(51n)).toBeNull();
    expect(chain.timestampQueries).toEqual([10n, 0n, 50n, 51n]);
  });
});
