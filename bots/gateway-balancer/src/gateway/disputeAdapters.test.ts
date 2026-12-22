import { concat, custom, decodeFunctionData, encodeAbiParameters, keccak256, toHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { foreignGatewayAbi, homeGatewayAbi } from "../contracts/abi";
import type { Address } from "../domain";
import { ViemChainClient } from "../platform/chains/chainClient";
import type { DisputeMessage } from "../ports";
import { EXAMPLE_ADDRESSES, EXAMPLE_CHAINS, FakeChainClient, makeFakePorts, type ReadCall } from "../testing";
import { describeDisputeGatewayContract } from "../testing/disputeGatewayContract";
import { acceptedGatewayVersions, disputeConfigSchema } from "../dispute/config";
import { createDisputeGateways } from ".";
import {
  CREATE_RECEIVED_DISPUTE_SELECTOR,
  DISPUTE_RECEIVED_EVENT,
  computeDisputeHash,
  encodeDisputeMessage,
} from "./disputeMessage";
import { ForeignDisputeGatewayAdapter } from "./foreignDisputes";
import { HomeDisputeGatewayAdapter } from "./homeDisputes";
import { checkGatewayVersions, readGatewayVersion } from "./versionGate";

const ZERO_HASH: Hex = `0x${"0".repeat(64)}`;
const HOME = EXAMPLE_ADDRESSES.homeGatewayEth;
const FOREIGN = EXAMPLE_ADDRESSES.foreignGatewayEth;
const ARBITRABLE: Address = "0x00000000000000000000000000000000000a5b1E";

const MESSAGE: DisputeMessage = {
  foreignArbitrable: ARBITRABLE,
  foreignDisputeID: 1n,
  choices: 2n,
  extraData: "0x",
  externalDisputeID: 1n,
  templateId: 0n,
  templateUri: "https://example.org/t.json",
  oracleIDs: [0n, 1n],
  threshold: 2n,
};
const HASH = computeDisputeHash(MESSAGE, EXAMPLE_CHAINS.foreignEth, FOREIGN);

/** A FakeChainClient that records every read. */
function recorded(chainId: number) {
  const chain = new FakeChainClient(chainId);
  const reads: ReadCall[] = [];
  const original = chain.readContract.bind(chain);
  chain.readContract = (async (call: ReadCall) => {
    reads.push(call);
    return original(call);
  }) as typeof chain.readContract;
  return { chain, reads };
}

const fn = (name: string) => (call: ReadCall) => call.functionName === name;

describe("createDisputeGateways", () => {
  it("builds both adapters of every pair on its chains, with no chain I/O", () => {
    const ports = makeFakePorts();
    let io = 0;
    for (const chain of ports.chains.values()) {
      chain.readContract = (async () => {
        io += 1;
      }) as typeof chain.readContract;
      chain.getBlockNumber = async () => {
        io += 1;
        return 0n;
      };
    }
    const gateways = createDisputeGateways(ports);
    expect([...gateways.home.keys()]).toEqual(["usdc-home", "eth-home"]);
    expect([...gateways.foreign.keys()]).toEqual(["usdc-home", "eth-home"]);
    expect(gateways.home.get("eth-home")).toMatchObject({ chainId: EXAMPLE_CHAINS.home, address: HOME });
    expect(gateways.foreign.get("eth-home")).toMatchObject({ chainId: EXAMPLE_CHAINS.foreignEth, address: FOREIGN });
    expect(gateways.foreign.get("usdc-home")).toMatchObject({
      chainId: EXAMPLE_CHAINS.foreignUsdc,
      address: EXAMPLE_ADDRESSES.foreignGatewayUsdc,
    });
    expect(io).toBe(0);
  });

  it("refuses a pair whose chain has no client", () => {
    const ports = makeFakePorts();
    ports.chains.delete(EXAMPLE_CHAINS.home);
    expect(() => createDisputeGateways(ports)).toThrow(/no chain client/);
  });
});

describe("HomeDisputeGatewayAdapter", () => {
  function setup() {
    const { chain, reads } = recorded(EXAMPLE_CHAINS.home);
    const adapter = new HomeDisputeGatewayAdapter("eth-home", chain, HOME);
    return { chain, reads, adapter };
  }

  it("reads getReceivedDispute, creationTimeout and an oracle's reporter, at a block when asked", async () => {
    const { chain, reads, adapter } = setup();
    chain.onRead(fn("getReceivedDispute"), {
      created: false,
      threshold: 2n,
      oracleIDs: [0n, 1n],
      creationFailed: false,
      receivedAt: 1_700_000_000,
      messageHash: keccak256("0x01"),
    });
    chain.onRead(fn("creationTimeout"), 604_800n);
    chain.onRead(fn("oracles"), [ARBITRABLE, FOREIGN, HOME]);
    expect(await adapter.receivedDispute(HASH, 900n)).toEqual({
      created: false,
      threshold: 2n,
      oracleIDs: [0n, 1n],
      creationFailed: false,
      receivedAt: 1_700_000_000n,
      messageHash: keccak256("0x01"),
    });
    expect(await adapter.creationTimeout()).toBe(604_800n);
    expect(await adapter.outboundReporter(1n, 901n)).toBe(ARBITRABLE);
    expect(reads.map((r) => [r.functionName, r.args, r.blockNumber])).toEqual([
      ["getReceivedDispute", [HASH], 900n],
      ["creationTimeout", [], undefined],
      ["oracles", [1n], 901n],
    ]);
    expect(reads.every((r) => r.abi === homeGatewayAbi && r.address === HOME)).toBe(true);
    await expect(adapter.receivedDispute("0x1234")).rejects.toThrow(/not a dispute hash/);
  });

  it("maps DisputeReceived logs to the hash, the exact bytes and the locator, and finds one again", async () => {
    const { chain, adapter } = setup();
    const data = encodeDisputeMessage(MESSAGE);
    const stored = chain.emitLog(
      HOME,
      DISPUTE_RECEIVED_EVENT,
      { _disputeHash: HASH, _message: MESSAGE },
      { blockNumber: 900n }
    );
    chain.emitLog(
      HOME,
      DISPUTE_RECEIVED_EVENT,
      { _disputeHash: keccak256("0x02"), _message: MESSAGE },
      { blockNumber: 900n }
    );
    expect(stored.data).toBe(data);
    const logs = await adapter.disputeReceivedLogs(800n, 950n);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toEqual({
      hash: HASH,
      message: { data, blockNumber: 900n, transactionHash: stored.transactionHash, logIndex: 0 },
    });
    expect(chain.logQueries).toEqual([{ address: HOME, eventName: "DisputeReceived", fromBlock: 800n, toBlock: 950n }]);

    const locator = { blockNumber: 900n, transactionHash: stored.transactionHash, logIndex: 0 };
    expect(await adapter.disputeReceivedLogAt(HASH, locator)).toEqual(logs[0]);
    // Another log index, transaction or hash at that block is not this log (a reorg moved it).
    expect(await adapter.disputeReceivedLogAt(HASH, { ...locator, logIndex: 1 })).toBeNull();
    expect(await adapter.disputeReceivedLogAt(HASH, { ...locator, transactionHash: keccak256("0x03") })).toBeNull();
    expect(await adapter.disputeReceivedLogAt(keccak256("0x02"), locator)).toBeNull();
    expect(chain.logQueries.at(-1)).toMatchObject({ fromBlock: 900n, toBlock: 900n });
  });

  it("builds the create with the HomeGateway's own foreign chain and gateway, not the configuration's", async () => {
    const { chain, reads, adapter } = setup();
    const data = encodeDisputeMessage(MESSAGE);
    let foreignGateway: Address = FOREIGN;
    chain.onRead(fn("getReceivedDispute"), () => ({
      created: false,
      threshold: 2n,
      oracleIDs: [0n, 1n],
      creationFailed: false,
      receivedAt: 1_700_000_000,
      messageHash: keccak256(data),
    }));
    chain.onRead(fn("foreignChainID"), BigInt(EXAMPLE_CHAINS.foreignEth));
    chain.onRead(fn("foreignGateway"), () => foreignGateway);

    const check = await adapter.createTx(HASH, data);
    if (!check.ok) throw new Error(check.detail);
    expect(check.request).toEqual({
      chainId: EXAMPLE_CHAINS.home,
      to: HOME,
      value: 0n,
      data: concat([CREATE_RECEIVED_DISPUTE_SELECTOR, data]),
    });
    expect(reads.map((r) => r.functionName)).toEqual(["getReceivedDispute", "foreignChainID", "foreignGateway"]);

    // A HomeGateway pointed at another ForeignGateway hashes the message to another dispute.
    foreignGateway = EXAMPLE_ADDRESSES.foreignGatewayUsdc;
    expect(await adapter.createTx(HASH, data)).toMatchObject({ ok: false, reason: "dispute-hash" });
  });

  it("builds sendCreationFailure(hash) with value 0", () => {
    const { adapter } = setup();
    const request = adapter.sendCreationFailureTx(HASH);
    expect(request).toMatchObject({ chainId: EXAMPLE_CHAINS.home, to: HOME, value: 0n });
    expect(decodeFunctionData({ abi: homeGatewayAbi, data: request.data! })).toEqual({
      functionName: "sendCreationFailure",
      args: [HASH],
    });
    expect(() => adapter.sendCreationFailureTx("0x12")).toThrow(/not a dispute hash/);
  });
});

describe("ForeignDisputeGatewayAdapter", () => {
  function setup() {
    const { chain, reads } = recorded(EXAMPLE_CHAINS.foreignEth);
    chain.blockNumber = 5000n;
    const adapter = new ForeignDisputeGatewayAdapter("eth-home", chain, FOREIGN);
    const hashes = new Map<bigint, Hex>([[1n, HASH]]);
    chain.onRead(fn("disputeIDtoHash"), (call: ReadCall) => hashes.get(call.args![0] as bigint) ?? ZERO_HASH);
    chain.onRead(fn("disputeHashtoDisputeData"), [1n, true, ARBITRABLE, true, ARBITRABLE, 30n, 4n]);
    chain.onRead(fn("receivedRulings"), [0n, true, true]);
    chain.onRead(fn("pendingRefunds"), HASH);
    return { chain, reads, adapter, hashes };
  }

  it("reads one dispute at one block: the head first when none is given", async () => {
    const { reads, adapter } = setup();
    const state = await adapter.readDispute(1n);
    expect(state).toEqual({
      foreignId: 1n,
      hash: HASH,
      data: {
        id: 1n,
        ruled: true,
        arbitrable: ARBITRABLE,
        relayed: true,
        feeToken: ARBITRABLE,
        feesForJurors: 30n,
        feesForBridging: 4n,
      },
      ruling: { ruling: 0n, creationFailed: true, executed: true },
      refundPending: true,
      blockNumber: 5000n,
    });
    expect(reads.map((r) => [r.functionName, r.args, r.blockNumber])).toEqual([
      ["disputeIDtoHash", [1n], 5000n],
      ["disputeHashtoDisputeData", [HASH], 5000n],
      ["receivedRulings", [1n], 5000n],
      ["pendingRefunds", [1n], 5000n],
    ]);
    expect(reads.every((r) => r.abi === foreignGatewayAbi && r.address === FOREIGN)).toBe(true);

    reads.length = 0;
    await adapter.readDispute(1n, 4990n);
    expect(reads.every((r) => r.blockNumber === 4990n)).toBe(true);
  });

  it("ends the probe at an ID with no dispute, and refuses ID 0", async () => {
    const { reads, adapter } = setup();
    expect(await adapter.readDispute(2n, 4000n)).toBeNull();
    expect(reads.map((r) => r.functionName)).toEqual(["disputeIDtoHash"]);
    await expect(adapter.readDispute(0n)).rejects.toThrow(/start at 1/);
  });

  it("throws when the dispute data does not point back at the ID", async () => {
    const { adapter, hashes } = setup();
    hashes.set(2n, HASH);
    await expect(adapter.readDispute(2n)).rejects.toThrow(/whose dispute data has ID 1/);
  });

  it("reads no refund for a zero pendingRefunds", async () => {
    const { chain, adapter } = setup();
    chain.reads.splice(0, chain.reads.length);
    chain.onRead(fn("pendingRefunds"), ZERO_HASH);
    expect(await adapter.refundPending(3n)).toBe(false);
  });

  it("builds executeRuling(id) with value 0", () => {
    const { adapter } = setup();
    const request = adapter.executeRulingTx(4n);
    expect(request).toMatchObject({ chainId: EXAMPLE_CHAINS.foreignEth, to: FOREIGN, value: 0n });
    expect(decodeFunctionData({ abi: foreignGatewayAbi, data: request.data! })).toEqual({
      functionName: "executeRuling",
      args: [4n],
    });
    expect(() => adapter.executeRulingTx(0n)).toThrow(/start at 1/);
  });
});

describeDisputeGatewayContract("the adapters over FakeChainClient", () => {
  const home = recorded(EXAMPLE_CHAINS.home);
  const foreign = recorded(EXAMPLE_CHAINS.foreignEth);
  const hashes = new Map<bigint, Hex>();
  const dataIds = new Map<string, bigint>();
  foreign.chain.onRead(fn("disputeIDtoHash"), (call: ReadCall) => hashes.get(call.args![0] as bigint) ?? ZERO_HASH);
  foreign.chain.onRead(fn("disputeHashtoDisputeData"), (call: ReadCall) => [
    dataIds.get((call.args![0] as Hex).toLowerCase()) ?? 0n,
    true,
    ARBITRABLE,
    true,
    ARBITRABLE,
    30n,
    4n,
  ]);
  foreign.chain.onRead(fn("receivedRulings"), [0n, false, false]);
  foreign.chain.onRead(fn("pendingRefunds"), ZERO_HASH);
  home.chain.onRead(fn("getReceivedDispute"), {
    created: false,
    threshold: 0n,
    oracleIDs: [],
    creationFailed: false,
    receivedAt: 0,
    messageHash: ZERO_HASH,
  });
  home.chain.onRead(fn("creationTimeout"), 604_800n);
  home.chain.onRead(fn("oracles"), [ARBITRABLE, FOREIGN, HOME]);
  return {
    home: new HomeDisputeGatewayAdapter("eth-home", home.chain, HOME),
    foreign: new ForeignDisputeGatewayAdapter("eth-home", foreign.chain, FOREIGN),
    foreignHead: foreign.chain.blockNumber,
    homeReads: () => home.reads.map((read) => read.blockNumber),
    foreignReads: () => foreign.reads.map((read) => read.blockNumber),
    seedForeign(foreignId, hash, dataId = foreignId) {
      hashes.set(foreignId, hash);
      dataIds.set(hash.toLowerCase(), dataId);
    },
  };
});

describe("the version gate", () => {
  const versionOf = (value: string | null | Error) => ({
    version: async () => {
      if (value instanceof Error) throw value;
      return value;
    },
  });
  /** One list for both gateways, as a configuration with no HomeGateway-only version. */
  const both = (versions: string[]) => ({ home: versions, foreign: versions });
  /** What the default configuration accepts. */
  const DEFAULTS = acceptedGatewayVersions(disputeConfigSchema.parse({}));

  it("reads version(); a revert or no contract is no version, an RPC error is thrown", async () => {
    const chain = new FakeChainClient(EXAMPLE_CHAINS.home);
    chain.setCode(HOME);
    let answer: () => unknown = () => "0.9.0";
    chain.onRead(fn("version"), () => answer());
    expect(await readGatewayVersion(chain, HOME, homeGatewayAbi)).toBe("0.9.0");

    answer = () => {
      throw new Error("execution reverted revertData=none");
    };
    expect(await readGatewayVersion(chain, HOME, homeGatewayAbi)).toBeNull();
    answer = () => {
      throw new Error("execution reverted revertData=0xdeadbeef");
    };
    expect(await readGatewayVersion(chain, HOME, homeGatewayAbi)).toBeNull();

    answer = () => {
      throw new Error("HTTP request failed");
    };
    await expect(readGatewayVersion(chain, HOME, homeGatewayAbi)).rejects.toThrow("HTTP request failed");
    // The same answer from an address with no code: there is no gateway there.
    expect(await readGatewayVersion(chain, FOREIGN, homeGatewayAbi)).toBeNull();

    answer = () => 7n;
    await expect(readGatewayVersion(chain, HOME, homeGatewayAbi)).rejects.toThrow(/returned bigint/);
  });

  it("reads no version from a node answering version() with no data or no string (real ChainClient)", async () => {
    // viem's own errors, as ViemChainClient passes them on: a node answering eth_call over an in-process transport.
    let callResult: () => unknown = () => "0x";
    let code: Hex = "0x6080";
    const transport = custom(
      {
        async request({ method }: { method: string }) {
          if (method === "eth_call") return callResult();
          if (method === "eth_getCode") return code;
          if (method === "eth_chainId") return toHex(EXAMPLE_CHAINS.home);
          throw new Error(`unexpected ${method}`);
        },
      },
      { retryCount: 0 }
    );
    const chain = new ViemChainClient(EXAMPLE_CHAINS.home, transport, (text) => text);
    const read = () => readGatewayVersion(chain, HOME, homeGatewayAbi);

    callResult = () => encodeAbiParameters([{ type: "string" }], ["0.9.0"]);
    expect(await read()).toBe("0.9.0");
    // A contract whose fallback does not revert (a proxy with no handler set): no data, the same on every read.
    callResult = () => "0x";
    await expect(chain.readContract({ address: HOME, abi: homeGatewayAbi, functionName: "version" })).rejects.toThrow(
      'The contract function "version" returned no data ("0x").'
    );
    expect(await read()).toBeNull();
    // Data that is no ABI string: a uint, a bytes32, a word cut short.
    for (const data of [
      encodeAbiParameters([{ type: "uint256" }], [7n]),
      `0x${"30".repeat(32)}`,
      `0x${"ff".repeat(64)}`,
      "0x12345678",
      `0x${"11".repeat(31)}`,
    ]) {
      callResult = () => data;
      expect(await read()).toBeNull();
    }
    expect(
      await checkGatewayVersions(new HomeDisputeGatewayAdapter("eth-home", chain, HOME), versionOf("0.9.0"), DEFAULTS)
    ).toMatchObject({ status: "unsupported", home: null, detail: expect.stringContaining("HomeGateway version none") });

    // A node error that is no answer stays thrown: unreadable, never unsupported.
    callResult = () => {
      throw new Error("connection reset by peer");
    };
    await expect(read()).rejects.toThrow();
    expect(
      (await checkGatewayVersions(new HomeDisputeGatewayAdapter("eth-home", chain, HOME), versionOf("0.9.0"), DEFAULTS))
        .status
    ).toBe("unreadable");
    // The same failure where there is no contract is no version, as before.
    code = "0x";
    expect(await read()).toBeNull();
  });

  it("supports a pair only when each version is accepted from its gateway", async () => {
    expect(await checkGatewayVersions(versionOf("0.9.0"), versionOf("0.9.0"), both(["0.9.0"]))).toEqual({
      status: "supported",
      home: "0.9.0",
      foreign: "0.9.0",
    });
    expect(await checkGatewayVersions(versionOf("0.9.1"), versionOf("0.9.0"), both(["0.9.0", "0.9.1"]))).toMatchObject({
      status: "supported",
    });
    expect(await checkGatewayVersions(versionOf("0.8.0"), versionOf("0.9.0"), both(["0.9.0"]))).toEqual({
      status: "unsupported",
      home: "0.8.0",
      foreign: "0.9.0",
      detail:
        'HomeGateway version "0.8.0", ForeignGateway version "0.9.0"; supported: HomeGateway "0.9.0", ' +
        'ForeignGateway "0.9.0"',
    });
    expect(await checkGatewayVersions(versionOf("0.9.0"), versionOf(null), both(["0.9.0"]))).toMatchObject({
      status: "unsupported",
      foreign: null,
      detail: expect.stringContaining("ForeignGateway version none"),
    });
    expect(await checkGatewayVersions(versionOf("0.9.0"), versionOf("0.9.0"), both([]))).toMatchObject({
      status: "unsupported",
      detail: expect.stringContaining("supported: HomeGateway none, ForeignGateway none"),
    });
  });

  it("accepts by default the 0.9.3 or 0.9.0 HomeGateway with the 0.9.0 ForeignGateway, and no other pair", async () => {
    expect(DEFAULTS).toEqual({ home: ["0.9.0", "0.9.3"], foreign: ["0.9.0"] });
    expect(await checkGatewayVersions(versionOf("0.9.3"), versionOf("0.9.0"), DEFAULTS)).toEqual({
      status: "supported",
      home: "0.9.3",
      foreign: "0.9.0",
    });
    expect(await checkGatewayVersions(versionOf("0.9.0"), versionOf("0.9.0"), DEFAULTS)).toMatchObject({
      status: "supported",
    });
    // 0.9.3 is accepted from the HomeGateway only.
    expect(await checkGatewayVersions(versionOf("0.9.0"), versionOf("0.9.3"), DEFAULTS)).toEqual({
      status: "unsupported",
      home: "0.9.0",
      foreign: "0.9.3",
      detail:
        'HomeGateway version "0.9.0", ForeignGateway version "0.9.3"; supported: HomeGateway "0.9.0" or "0.9.3", ' +
        'ForeignGateway "0.9.0"',
    });
    const refused: Array<[string | null, string | null]> = [
      ["0.9.3", "0.9.3"],
      ["0.9.2", "0.9.0"],
      ["0.8.0", "0.8.0"],
      ["0.9.3", "0.8.0"],
      ["0.8.0", "0.9.0"],
      ["0.9.3", null],
    ];
    for (const [home, foreign] of refused) {
      expect(
        (await checkGatewayVersions(versionOf(home), versionOf(foreign), DEFAULTS)).status,
        `${home}/${foreign}`
      ).toBe("unsupported");
    }
  });

  it("never pairs a one-step 0.8.0 gateway with a gateway of another version, whatever the lists accept", async () => {
    // A file listing 0.8.0 alone still gains the HomeGateway-only 0.9.3 by default.
    const listed = acceptedGatewayVersions(disputeConfigSchema.parse({ supportedGatewayVersions: ["0.8.0"] }));
    expect(listed).toEqual({ home: ["0.8.0", "0.9.3"], foreign: ["0.8.0"] });
    expect(await checkGatewayVersions(versionOf("0.9.3"), versionOf("0.8.0"), listed)).toEqual({
      status: "unsupported",
      home: "0.9.3",
      foreign: "0.8.0",
      detail:
        'HomeGateway version "0.9.3", ForeignGateway version "0.8.0"; supported: HomeGateway "0.8.0" or "0.9.3", ' +
        'ForeignGateway "0.8.0"; a "0.8.0" gateway pairs only with another "0.8.0" one',
    });
    const both08And09 = both(["0.8.0", "0.9.0"]);
    for (const [home, foreign] of [
      ["0.8.0", "0.9.0"],
      ["0.9.0", "0.8.0"],
    ]) {
      expect(
        (await checkGatewayVersions(versionOf(home), versionOf(foreign), both08And09)).status,
        `${home}/${foreign}`
      ).toBe("unsupported");
    }
    // The two-step pair of those lists still passes.
    expect((await checkGatewayVersions(versionOf("0.9.0"), versionOf("0.9.0"), both08And09)).status).toBe("supported");
  });

  it("calls a failed read unreadable, never unsupported", async () => {
    const gate = await checkGatewayVersions(versionOf(new Error("HTTP request failed")), versionOf("0.8.0"), DEFAULTS);
    expect(gate).toEqual({ status: "unreadable", detail: "version() could not be read: HTTP request failed" });
    expect((await checkGatewayVersions(versionOf("0.9.0"), versionOf(new Error("timeout")), DEFAULTS)).status).toBe(
      "unreadable"
    );
  });
});
