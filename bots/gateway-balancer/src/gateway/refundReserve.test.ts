import { describe, expect, it } from "vitest";
import { NATIVE, type Address, type Asset, type Hex } from "../domain";
import { acceptedGatewayVersions, disputeConfigSchema } from "../dispute/config";
import type { AcceptedGatewayVersions, ReadContractCall } from "../ports";
import {
  EXAMPLE_ADDRESSES,
  EXAMPLE_CHAINS,
  FakeChainClient,
  fakeHash,
  FakeForeignDisputeGateway,
  FakeHomeDisputeGateway,
  FakeJournal,
  exampleConfig,
  makeFakePorts,
} from "../testing";
import { createDisputeGateways, createRefundReserve } from "./index";
import { RefundReserveAdapter } from "./refundReserve";

const PAIR = "eth-home";
const AT = 900n;
const ETH: Asset = { chainId: EXAMPLE_CHAINS.foreignEth, address: NATIVE, symbol: "ETH", decimals: 18 };
const USDC: Asset = {
  chainId: EXAMPLE_CHAINS.foreignEth,
  address: EXAMPLE_ADDRESSES.usdcOnForeignEth,
  symbol: "USDC",
  decimals: 6,
};
const JUROR_FEES = 5n * 10n ** 17n;

/**
 * A two-chain pair (foreign 1002, home 1003): the dispute fakes, a chain client scripting `availableFees` per token and
 * recording each call's block, and a journal for the probe cursor.
 */
function setup(options: { sameChain?: boolean; supported?: AcceptedGatewayVersions; confirmations?: number } = {}) {
  const foreignChainId = EXAMPLE_CHAINS.foreignEth;
  const homeChainId = options.sameChain ? foreignChainId : EXAMPLE_CHAINS.home;
  const foreignAddress = EXAMPLE_ADDRESSES.foreignGatewayEth;
  const foreign = new FakeForeignDisputeGateway(PAIR, foreignChainId, foreignAddress);
  const home = new FakeHomeDisputeGateway(
    PAIR,
    homeChainId,
    EXAMPLE_ADDRESSES.homeGatewayEth,
    BigInt(foreignChainId),
    foreignAddress
  );
  const foreignChain = new FakeChainClient(foreignChainId);
  const homeChain = options.sameChain ? foreignChain : new FakeChainClient(homeChainId);
  homeChain.blockNumber = options.sameChain ? 1000n : 7000n;
  const feeReads: ReadContractCall[] = [];
  foreignChain.onRead(
    (call) => call.functionName === "availableFees",
    (call: ReadContractCall) => {
      feeReads.push(call);
      return [JUROR_FEES + 7n, JUROR_FEES, 7n] as const;
    }
  );
  const journal = new FakeJournal();
  const reserve = new RefundReserveAdapter({
    journal,
    pairs: new Map([
      [
        PAIR,
        {
          home,
          foreign,
          foreignChain,
          homeChain,
          foreignGateway: foreignAddress,
          ...(options.confirmations ? { confirmations: options.confirmations } : {}),
        },
      ],
    ]),
    supportedVersions: options.supported ?? acceptedGatewayVersions(disputeConfigSchema.parse({})),
  });
  /** A dispute created and relayed (in ETH unless `feeToken`), and delivered at home. */
  const dispute = (feesForJurors: bigint, feeToken?: Address) => {
    const created = foreign.createDispute({ feesForJurors, ...(feeToken ? { feeToken } : {}) });
    home.deliver(created.message);
    return created;
  };
  const indexed = (next: bigint) => journal.setDisputeCursor(PAIR, "probe", next);
  return { foreign, home, foreignChain, homeChain, feeReads, journal, reserve, dispute, indexed };
}

describe("refund reserve: the owed sets at one block", () => {
  it("counts (i) executed, unclaimed; (ii) failure received, unexecuted; (iii) failure sent, unreceived", async () => {
    const env = setup();
    const executed = env.dispute(100n);
    const received = env.dispute(200n);
    const sent = env.dispute(400n);
    const plain = env.dispute(800n); // relayed, nothing failed
    const ruled = env.dispute(1600n); // a ruling, executed: nothing refunded
    const claimed = env.dispute(3200n); // a refund already claimed
    env.home.update(executed.hash, { creationFailed: true });
    env.foreign.receive(executed.foreignId, { creationFailed: true });
    env.foreign.execute(executed.foreignId);
    env.home.update(received.hash, { creationFailed: true });
    env.foreign.receive(received.foreignId, { creationFailed: true });
    env.home.update(sent.hash, { creationFailed: true });
    env.foreign.receive(ruled.foreignId, { ruling: 1n });
    env.foreign.execute(ruled.foreignId);
    env.home.update(claimed.hash, { creationFailed: true });
    env.foreign.receive(claimed.foreignId, { creationFailed: true });
    env.foreign.execute(claimed.foreignId);
    env.foreign.disputes.get(claimed.foreignId)!.refundPending = false; // claimRefund cleared it
    await env.indexed(7n);

    const reading = await env.reserve.owed(PAIR, ETH, AT);
    expect(reading).toEqual({
      status: "owed",
      atBlock: AT,
      homeBlock: 7000n,
      jurorFees: JUROR_FEES,
      refunds: [
        { foreignId: 1n, hash: executed.hash, set: "executed", amount: 100n },
        { foreignId: 2n, hash: received.hash, set: "failure-received", amount: 200n },
        { foreignId: 3n, hash: sent.hash, set: "failure-sent", amount: 400n },
      ],
      total: 700n,
    });
    expect(plain.foreignId).toBe(4n);
  });

  it("makes every foreign read at the requested block and every home read at one home block", async () => {
    const env = setup();
    const a = env.dispute(100n);
    const b = env.dispute(200n);
    env.dispute(300n);
    env.home.update(a.hash, { creationFailed: true });
    env.home.update(b.hash, { creationFailed: true });
    env.foreign.receive(b.foreignId, { creationFailed: true });
    await env.indexed(4n);

    await env.reserve.owed(PAIR, ETH, AT);
    const foreignAt = env.foreign.reads.filter((read) => read.method !== "version");
    expect(foreignAt.length).toBeGreaterThan(0);
    expect(new Set(foreignAt.map((read) => read.blockNumber))).toEqual(new Set([AT]));
    expect(env.feeReads.map((call) => call.blockNumber)).toEqual([AT]);
    const homeAt = env.home.reads.filter((read) => read.method !== "version");
    expect(homeAt.map((read) => read.method)).toEqual(["receivedDispute", "receivedDispute"]);
    expect(new Set(homeAt.map((read) => read.blockNumber))).toEqual(new Set([7000n]));
  });

  it("reads home at the same block on a one-chain pair", async () => {
    const env = setup({ sameChain: true });
    const a = env.dispute(100n);
    env.home.update(a.hash, { creationFailed: true });
    await env.indexed(2n);
    const reading = await env.reserve.owed(PAIR, ETH, AT);
    expect(reading).toMatchObject({ status: "owed", homeBlock: AT, total: 100n });
    expect(env.home.reads.filter((read) => read.method === "receivedDispute").map((r) => r.blockNumber)).toEqual([AT]);
  });

  it("makes no home read when no dispute of the asset is unruled", async () => {
    const env = setup();
    const a = env.dispute(100n);
    env.foreign.receive(a.foreignId, { ruling: 1n });
    await env.indexed(2n);
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "owed", homeBlock: null, total: 0n });
    expect(env.home.reads.filter((read) => read.method !== "version")).toEqual([]);
  });

  it("counts only the disputes paid in the asset", async () => {
    const env = setup();
    const inEth = env.dispute(100n);
    const inUsdc = env.dispute(5_000_000n, USDC.address as Address);
    for (const d of [inEth, inUsdc]) {
      env.home.update(d.hash, { creationFailed: true });
      env.foreign.receive(d.foreignId, { creationFailed: true });
    }
    await env.indexed(3n);
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({ total: 100n, refunds: [{ foreignId: 1n }] });
    expect(await env.reserve.owed(PAIR, USDC, AT)).toMatchObject({ total: 5_000_000n, refunds: [{ foreignId: 2n }] });
    expect(env.feeReads.map((call) => call.args)).toEqual([
      ["0x0000000000000000000000000000000000000000"],
      [USDC.address],
    ]);
  });

  it("owes nothing for an indexed ID reading zero at the block, and is not blocked by it (hash-missing)", async () => {
    const env = setup();
    const a = env.dispute(100n);
    const b = env.dispute(200n);
    env.home.update(a.hash, { creationFailed: true });
    env.home.update(b.hash, { creationFailed: true });
    env.foreign.disputes.delete(a.foreignId); // reorged away at this block
    await env.indexed(3n);
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({
      status: "owed",
      total: 200n,
      refunds: [{ foreignId: 2n, set: "failure-sent" }],
    });
  });

  it("throws, never answers 0, when a dispute's data does not point back at its ID or a read fails", async () => {
    const env = setup();
    const a = env.dispute(100n);
    await env.indexed(2n);
    env.foreign.disputes.get(a.foreignId)!.data.id = 9n;
    await expect(env.reserve.owed(PAIR, ETH, AT)).rejects.toThrow("whose dispute data has ID 9");
    env.foreign.disputes.get(a.foreignId)!.data.id = 1n;
    env.home.receivedDispute = async () => {
      throw new Error("home rpc down");
    };
    await expect(env.reserve.owed(PAIR, ETH, AT)).rejects.toThrow("home rpc down");
    const failing = setup();
    failing.dispute(1n);
    await failing.indexed(2n);
    failing.foreignChain.reads.length = 0;
    await expect(failing.reserve.owed(PAIR, ETH, AT)).rejects.toThrow("no read scripted for availableFees");
  });
});

describe("refund reserve: the probe-caught-up gate", () => {
  it("is index-behind when disputeIDtoHash(cursor) is not zero at the block, reading nothing more", async () => {
    const env = setup();
    env.dispute(100n);
    env.dispute(200n);
    await env.indexed(2n);
    const reading = await env.reserve.owed(PAIR, ETH, AT);
    expect(reading).toMatchObject({ status: "index-behind", atBlock: AT, nextId: 2n });
    expect(env.foreign.reads.filter((read) => read.method !== "version")).toEqual([
      { method: "disputeHash", blockNumber: AT },
    ]);
    expect(env.feeReads).toEqual([]);
    expect(env.home.reads.filter((read) => read.method !== "version")).toEqual([]);
  });

  it("starts at ID 1 when the probe never ran: behind as soon as dispute 1 exists, owed (nothing) before", async () => {
    const env = setup();
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "owed", total: 0n, refunds: [] });
    env.dispute(100n);
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "index-behind", nextId: 1n });
  });
});

describe("refund reserve: the version gate", () => {
  it("is 0 (one-step) only when both gateways are 0.8.0, with no read past version()", async () => {
    const env = setup();
    env.dispute(100n);
    env.foreign.versionValue = "0.8.0";
    env.home.versionValue = "0.8.0";
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "one-step" });
    expect(env.foreign.reads.map((read) => read.method)).toEqual(["version"]);
    expect(env.feeReads).toEqual([]);
  });

  it("counts what is owed with the 0.9.0 ForeignGateway and a 0.9.3 or 0.9.0 HomeGateway", async () => {
    for (const homeVersion of ["0.9.3", "0.9.0"]) {
      const env = setup();
      env.home.versionValue = homeVersion;
      expect(await env.reserve.owed(PAIR, ETH, AT), homeVersion).toMatchObject({ status: "owed", total: 0n });
    }
  });

  it("is unsupported for any other version, a mixed pair or none, and unreadable when version() fails", async () => {
    const cases: Array<[string | null, string | null]> = [
      ["0.8.0", "0.9.0"],
      ["0.9.0", "0.8.0"],
      ["0.9.3", "0.8.0"],
      ["0.9.0", "0.9.3"],
      ["0.9.3", "0.9.3"],
      ["1.0.0", "1.0.0"],
      [null, null],
    ];
    for (const [homeVersion, foreignVersion] of cases) {
      const env = setup();
      env.home.versionValue = homeVersion;
      env.foreign.versionValue = foreignVersion;
      expect(await env.reserve.owed(PAIR, ETH, AT), `${homeVersion}/${foreignVersion}`).toMatchObject({
        status: "unsupported",
      });
      expect(env.feeReads).toEqual([]);
    }
    const env = setup();
    env.foreign.failReads = new Error("rpc down");
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "unreadable" });
  });

  it("reads the versions on every call, not once per process", async () => {
    const env = setup();
    await env.reserve.owed(PAIR, ETH, AT);
    env.foreign.versionValue = "0.9.1";
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "unsupported" });
    env.foreign.versionValue = "0.9.0";
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "owed" });
    expect(env.foreign.reads.filter((read) => read.method === "version")).toHaveLength(3);
  });

  it("follows the versions the configuration accepts from each gateway", async () => {
    const env = setup({ supported: { home: ["0.9.1"], foreign: ["0.9.1"] } });
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "unsupported" });
    // The HomeGateway answers 0.9.3: accepted from it only through the HomeGateway's own list.
    const homeOnly = setup({ supported: { home: ["0.9.0"], foreign: ["0.9.0"] } });
    expect(await homeOnly.reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "unsupported" });
  });

  it("is one-step for the 0.8.0 pair even when 0.8.0 is listed as supported", async () => {
    const env = setup({ supported: { home: ["0.8.0", "0.9.0"], foreign: ["0.8.0", "0.9.0"] } });
    env.dispute(100n);
    env.foreign.versionValue = "0.8.0";
    env.home.versionValue = "0.8.0";
    expect(await env.reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "one-step" });
    expect(env.foreign.reads.map((read) => read.method)).toEqual(["version"]);
  });

  it("is unsupported, reading nothing past version(), for a 0.8.0 gateway paired with another version", async () => {
    // Lists that name 0.8.0 accept each answer on its own; a mixed pair still has no two-step reads to make.
    const listed = acceptedGatewayVersions(disputeConfigSchema.parse({ supportedGatewayVersions: ["0.8.0", "0.9.0"] }));
    const cases: Array<[string, string]> = [
      ["0.9.3", "0.8.0"],
      ["0.9.0", "0.8.0"],
      ["0.8.0", "0.9.0"],
    ];
    for (const [homeVersion, foreignVersion] of cases) {
      const env = setup({ supported: listed });
      env.dispute(100n);
      env.home.versionValue = homeVersion;
      env.foreign.versionValue = foreignVersion;
      expect(await env.reserve.owed(PAIR, ETH, AT), `${homeVersion}/${foreignVersion}`).toMatchObject({
        status: "unsupported",
      });
      expect(env.foreign.reads.map((read) => read.method)).toEqual(["version"]);
      expect(env.feeReads).toEqual([]);
    }
  });
});

/** The foreign reads past the version gate, as `[method, block]`. */
const foreignReads = (env: ReturnType<typeof setup>) =>
  env.foreign.reads.filter((read) => read.method !== "version").map((read) => [read.method, read.blockNumber]);

describe("refund reserve: what the probe's depth confirms is not read again", () => {
  it("reads a dispute that never owes again, or one of another fee token, once; one that may owe, always", async () => {
    const env = setup();
    const ruled = env.dispute(100n); // a ruling, executed: never owes
    const claimed = env.dispute(200n); // its refund executed and claimed: never owes again
    env.dispute(5_000_000n, USDC.address as Address); // another fee token: its token never changes
    const owed = env.dispute(400n); // failure received, not executed: owed
    env.dispute(800n); // not ruled yet
    env.foreign.receive(ruled.foreignId, { ruling: 1n });
    env.foreign.execute(ruled.foreignId);
    env.foreign.receive(claimed.foreignId, { creationFailed: true });
    env.foreign.execute(claimed.foreignId);
    env.foreign.disputes.get(claimed.foreignId)!.refundPending = false; // claimRefund cleared it
    env.foreign.receive(owed.foreignId, { creationFailed: true });
    await env.indexed(6n);
    const first = await env.reserve.owed(PAIR, ETH, AT);
    expect(first).toMatchObject({ total: 400n, refunds: [{ foreignId: 4n, set: "failure-received" }] });

    env.foreign.reads.length = 0;
    env.home.reads.length = 0;
    const later = AT + 1n;
    expect(await env.reserve.owed(PAIR, ETH, later)).toEqual({ ...first, atBlock: later });
    expect(foreignReads(env)).toEqual([
      ["disputeHash", later], // the index check, every reading
      ["disputeData", later], // #4: its hash is known, its state is not
      ["receivedRuling", later],
      ["disputeData", later], // #5: not ruled
    ]);
    expect(env.home.reads.filter((read) => read.method !== "version").map((read) => read.method)).toEqual([
      "receivedDispute", // #5
    ]);

    env.foreign.reads.length = 0;
    expect(await env.reserve.owed(PAIR, USDC, later)).toMatchObject({ status: "owed", total: 0n });
    expect(foreignReads(env)).toEqual([
      ["disputeHash", later],
      ["disputeData", later], // #3, the only USDC dispute; the ETH ones are known to be ETH
    ]);
  });

  it("confirms at atBlock - confirmations + 1, and uses it from that block on, never before", async () => {
    const env = setup({ confirmations: 3 });
    const ruled = env.dispute(100n);
    env.foreign.receive(ruled.foreignId, { ruling: 1n });
    await env.indexed(2n);
    await env.reserve.owed(PAIR, ETH, AT);
    const deep = AT - 2n;
    expect(foreignReads(env)).toEqual([
      ["disputeHash", AT], // the index check
      ["disputeHash", AT],
      ["disputeData", AT],
      ["disputeHash", deep], // the ID's hash, confirmed
      ["receivedRuling", AT],
      ["disputeData", deep], // the ruling, confirmed
      ["receivedRuling", deep],
    ]);

    env.foreign.reads.length = 0;
    await env.reserve.owed(PAIR, ETH, deep);
    expect(foreignReads(env)).toEqual([["disputeHash", deep]]);

    env.foreign.reads.length = 0;
    const before = deep - 1n;
    await env.reserve.owed(PAIR, ETH, before);
    expect(foreignReads(env)).toEqual([
      ["disputeHash", before],
      ["disputeHash", before],
      ["disputeData", before],
      ["receivedRuling", before],
    ]);
  });

  it("confirms nothing the probe's depth does not show yet", async () => {
    const env = setup({ confirmations: 3 });
    const fresh = env.dispute(100n); // created after the depth
    const ruling = env.dispute(200n); // ruled after the depth
    env.foreign.receive(ruling.foreignId, { ruling: 1n });
    await env.indexed(3n);
    const disputeHash = env.foreign.disputeHash.bind(env.foreign);
    env.foreign.disputeHash = async (id: bigint, block?: bigint): Promise<Hex> => {
      const hash = await disputeHash(id, block);
      return id === fresh.foreignId && block !== undefined && block < AT ? `0x${"0".repeat(64)}` : hash;
    };
    const disputeData = env.foreign.disputeData.bind(env.foreign);
    env.foreign.disputeData = async (hash: Hex, block?: bigint) => {
      const data = await disputeData(hash, block);
      return hash === ruling.hash && block !== undefined && block < AT ? { ...data, ruled: false } : data;
    };
    await env.reserve.owed(PAIR, ETH, AT);

    env.foreign.reads.length = 0;
    const later = AT + 1n;
    await env.reserve.owed(PAIR, ETH, later);
    expect(foreignReads(env)).toEqual([
      ["disputeHash", later],
      ["disputeHash", later], // #1: its hash again, and its confirmation tried again
      ["disputeData", later],
      ["disputeHash", later - 2n],
      ["disputeData", later], // #2: its hash is confirmed, its ruling not yet
      ["receivedRuling", later],
      ["disputeData", later - 2n],
    ]);
  });

  it("keeps what a reading confirmed before it failed, so the next reading is shorter", async () => {
    const env = setup();
    const ruled = env.dispute(100n);
    const broken = env.dispute(200n);
    env.foreign.receive(ruled.foreignId, { ruling: 1n });
    await env.indexed(3n);
    env.foreign.disputes.get(broken.foreignId)!.data.id = 9n;
    await expect(env.reserve.owed(PAIR, ETH, AT)).rejects.toThrow("whose dispute data has ID 9");
    env.foreign.disputes.get(broken.foreignId)!.data.id = broken.foreignId;
    env.foreign.reads.length = 0;
    await env.reserve.owed(PAIR, ETH, AT + 1n);
    expect(foreignReads(env)).toEqual([
      ["disputeHash", AT + 1n],
      ["disputeHash", AT + 1n], // #2 only: #1 is confirmed done
      ["disputeData", AT + 1n],
    ]);
  });
});

describe("createRefundReserve", () => {
  it("builds one reserve over every pair's dispute gateways with no chain I/O; refuses an unknown pair", async () => {
    const ports = makeFakePorts(exampleConfig());
    const reserve = createRefundReserve(ports, { gateways: createDisputeGateways(ports) });
    await expect(reserve.owed("no-such-pair", ETH, AT)).rejects.toThrow("unknown pair no-such-pair");
    await expect(reserve.owed(PAIR, { ...ETH, chainId: EXAMPLE_CHAINS.home }, AT)).rejects.toThrow(
      "not on eth-home's foreign chain"
    );
  });

  it("confirms at the dispute lane's depth: the pair's dispute confirmations, else the foreign chain's", async () => {
    const hash = fakeHash("dispute-1");
    for (const [dispute, depth] of [
      [{}, 3], // the example chain's default confirmations
      [{ pairs: { [PAIR]: { confirmations: 5 } } }, 5],
    ] as const) {
      const ports = makeFakePorts(exampleConfig({ dispute }));
      const hashReads: Array<bigint | undefined> = [];
      for (const chain of ports.chains.values()) chain.onRead((call) => call.functionName === "version", "0.9.0");
      ports.chains
        .get(EXAMPLE_CHAINS.foreignEth)!
        .onRead(
          (call) => call.functionName === "disputeIDtoHash",
          (call: ReadContractCall) => {
            hashReads.push(call.blockNumber);
            return call.args?.[0] === 1n ? hash : `0x${"0".repeat(64)}`;
          }
        )
        .onRead((call) => call.functionName === "disputeHashtoDisputeData", [
          1n,
          false,
          "0x00000000000000000000000000000000000a5b1E",
          true,
          USDC.address,
          1n,
          0n,
        ] as const)
        .onRead((call) => call.functionName === "availableFees", [0n, 0n, 0n] as const);
      await ports.journal.setDisputeCursor(PAIR, "probe", 2n);
      const reserve = createRefundReserve(ports, { gateways: createDisputeGateways(ports) });
      expect(await reserve.owed(PAIR, ETH, AT)).toMatchObject({ status: "owed", total: 0n });
      expect(hashReads).toEqual([AT, AT, AT - BigInt(depth) + 1n]);
    }
  });
});
