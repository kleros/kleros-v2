// The mainnet SwitchData against hand-built JSON-RPC chains (src/data/fakeRpc.ts): nothing leaves the process.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createPublicClient, custom, formatEther, type Address, type Hex, type Transport } from "viem";
import { arbitrum, base } from "viem/chains";
import { describe, expect, it, vi } from "vitest";
import {
  chainsOf,
  createChainSwitchData,
  explorerTxUrl,
  MAINNET_ORACLE_NAMES,
  MAINNET_POLL_MS,
  MAINNET_READ_BACK_TRIES,
  MAINNET_WATCH_INTERVAL_MS,
  mainnetHttp,
  readBack,
  runApprove,
  runMainnetRule,
  type ApproveDeps,
  type MainnetRuleDeps,
} from "./chain";
import {
  addRequest,
  adapterOf,
  BRIDGING_COST,
  costFor,
  createMainnetWorld,
  FEE_FOR_JUROR,
  JURORS,
  reporterOf,
  toUsdc,
} from "./fakeMainnet";
import { MAINNET_BASE_LOGS } from "./env";
import { createWagmiConfig } from "./index";
import { amountPaid } from "./quote";
import { mainnetEnv } from "./testingMainnet";

const env = mainnetEnv();
const OWNER = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const RULER = "0x9d3f6a1e2B7c4850D1e6F93A7B2c04E58f1a6d3B" as Address;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;
const CHUNK = 10_000n;

// Heads a few chunks past each chain's deployment, so a scan is a handful of ranges.
const heads = { foreign: env.deployBlock.foreign + 25_000n, home: env.deployBlock.home + 25_000n };

function setup() {
  const world = createMainnetWorld(env, heads);
  const data = createChainSwitchData(env, createWagmiConfig(env), {
    transport: (key) => world[key].transport(),
    cacheTime: 0, // the test moves the head between two reads
  });
  return { world, data };
}

const rangesOf = (chain: { callsOf: (m: string) => { params: unknown[] }[] }) =>
  chain.callsOf("eth_getLogs").map((c) => {
    const f = c.params[0] as { fromBlock: string; toBlock: string };
    return { from: BigInt(f.fromBlock), to: BigInt(f.toBlock), raw: f };
  });

describe("mainnet chains, oracles and quotes", () => {
  it("are viem's base and arbitrum, with Basescan and Arbiscan transaction links", () => {
    expect(chainsOf(env)).toEqual({ foreign: base, home: arbitrum });
    const { data } = setup();
    const { foreign, home } = data.chains();
    expect([foreign.id, foreign.name, foreign.rpcUrl]).toEqual([8453, "Base", "https://mainnet.base.org"]);
    expect([home.id, home.name, home.rpcUrl]).toEqual([42161, "Arbitrum One", "https://arb1.arbitrum.io/rpc"]);
    expect(foreign.explorerTxUrl?.(hash(1))).toBe(`https://basescan.org/tx/${hash(1)}`);
    expect(home.explorerTxUrl?.(hash(2))).toBe(`https://arbiscan.io/tx/${hash(2)}`);
    expect(explorerTxUrl({ ...base, blockExplorers: undefined })).toBeNull();
  });

  it("polls no faster than every 4 s on the public RPCs", () => {
    expect(MAINNET_POLL_MS).toBeGreaterThanOrEqual(4000);
    expect(MAINNET_WATCH_INTERVAL_MS).toBeGreaterThanOrEqual(4000);
  });

  it("names the oracles statically by id (0 CCIP, 1 LayerZero, 2 Axelar): the reporters have no name()", async () => {
    const { world, data } = setup();
    const oracles = await data.oracles();
    expect(oracles.map((o) => [o.id, o.name, o.enabled, o.bridgingCostWei])).toEqual([
      [0, "CCIP", true, BRIDGING_COST[0]],
      [1, "LayerZero", true, BRIDGING_COST[1]],
      [2, "Axelar", true, BRIDGING_COST[2]],
    ]);
    expect(MAINNET_ORACLE_NAMES).toEqual(["CCIP", "LayerZero", "Axelar"]);
    const reporters = [0, 1, 2].map((id) => reporterOf("foreign", id).toLowerCase());
    const touched = world.foreign.callsOf("eth_call").map((c) => (c.params[0] as { to: string }).to.toLowerCase());
    expect(touched.some((to) => reporters.includes(to))).toBe(false);
  });

  it("quotes in ETH and in USDC from the gateway, with the default and a custom selection", async () => {
    const { data } = setup();
    expect(await data.defaultSelection()).toEqual({ oracleIds: [0, 1, 2], threshold: 2 });
    const eth = await data.quote(null, "native");
    expect(eth.total).toBe(costFor([0n, 1n, 2n]));
    expect(eth.symbol).toBe("ETH");
    expect(formatEther(eth.total)).toBe("0.00057039");
    const usdc = await data.quote({ oracleIds: [0, 2], threshold: 1 }, "usdc");
    expect([usdc.symbol, usdc.decimals]).toEqual(["USDC", 6]);
    expect(usdc.total).toBe(toUsdc(costFor([0n, 2n])));
  });

  it("never reads a log without a deploy-block lower bound while quoting", async () => {
    const { world, data } = setup();
    await data.quote(null, "native");
    expect(world.foreign.callsOf("eth_getLogs")).toHaveLength(0);
  });
});

describe("mainnet log queries", () => {
  const request = {
    disputeId: 5n,
    owner: OWNER,
    oracleIds: [0, 1, 2],
    threshold: 2,
    requestTx: hash(0xa11ce),
    requestBlock: heads.foreign - 12_345n,
    messageId: 99n,
    disputeHash: hash(0xd15),
    reported: [0],
    feesForJurors: FEE_FOR_JUROR * JURORS,
    feesForBridging: costFor([0n, 1n, 2n]) - FEE_FOR_JUROR * JURORS,
  };

  it("start at the deploy block, never at block 0, and never ask for more than the chunk per call", async () => {
    const { world, data } = setup();
    addRequest(world, request);
    const found = await data.request(5n);
    expect(found?.disputeId).toBe(5n);
    for (const [key, start] of [
      ["foreign", env.deployBlock.foreign],
      ["home", env.deployBlock.home],
    ] as const) {
      const ranges = rangesOf(world[key]);
      expect(ranges.length).toBeGreaterThan(0);
      expect(Math.min(...ranges.map((r) => Number(r.from)))).toBe(Number(start));
      for (const r of ranges) {
        expect(r.from).toBeGreaterThanOrEqual(start);
        expect(r.to - r.from + 1n).toBeLessThanOrEqual(CHUNK);
        expect(r.raw.fromBlock).not.toBe("0x0");
        expect(r.to).toBeLessThanOrEqual(world[key].head);
      }
    }
    // 25,001 blocks from the deploy block to the head: three ranges per query
    const foreignFrom = rangesOf(world.foreign).map((r) => r.from);
    expect(foreignFrom.filter((f) => f === env.deployBlock.foreign)).toHaveLength(1);
  });

  it("a second request(id) issues no eth_getLogs for a range already scanned, then only the new blocks", async () => {
    const { world, data } = setup();
    addRequest(world, request);
    const first = await data.request(5n);
    const callsAfterFirst = { foreign: rangesOf(world.foreign).length, home: rangesOf(world.home).length };
    const second = await data.request(5n);
    expect(rangesOf(world.foreign)).toHaveLength(callsAfterFirst.foreign);
    expect(rangesOf(world.home)).toHaveLength(callsAfterFirst.home);
    expect(second?.reports).toEqual(first?.reports);

    const oldForeignHead = world.foreign.head;
    world.foreign.head += 7n;
    world.home.head += 3n;
    await data.request(5n);
    const added = rangesOf(world.foreign).slice(callsAfterFirst.foreign);
    expect(added.length).toBeGreaterThan(0);
    for (const r of added) expect([r.from, r.to]).toEqual([oldForeignHead + 1n, oldForeignHead + 7n]);
    for (const r of rangesOf(world.home).slice(callsAfterFirst.home)) expect(r.to - r.from).toBeLessThanOrEqual(2n);
  });

  it("reads the request: the oracles that reported on the home chain, and the dispute leg still relaying", async () => {
    const { world, data } = setup();
    addRequest(world, request);
    const found = await data.request(5n);
    expect(found?.stage).toBe("dispute-relaying");
    expect(found?.selection).toEqual({ oracleIds: [0, 1, 2], threshold: 2 });
    expect(found?.reports.filter((r) => r.leg === "dispute").map((r) => [r.oracleId, r.status])).toEqual([
      [0, "reported"],
      [1, "pending"],
      [2, "pending"],
    ]);
    expect(found?.owner).toBe(OWNER);
    // the adapters asked are the dispute-leg ones, on the home chain
    const asked = rangesOf(world.home);
    expect(asked.length).toBeGreaterThan(0);
    expect(
      world.home
        .callsOf("eth_getLogs")
        .some((c) => JSON.stringify(c.params).toLowerCase().includes(adapterOf("home", 1).toLowerCase()))
    ).toBe(true);
  });

  it("the amount paid of a request is feesForJurors + feesForBridging", async () => {
    expect(amountPaid({ feesForJurors: 390_000_000_000n, feesForBridging: 570_000_000_000_000n })).toBe(
      570_390_000_000_000n
    );
    const { world, data } = setup();
    addRequest(world, request);
    const found = await data.request(5n);
    expect(found?.paid).toEqual({ token: "native", amount: costFor([0n, 1n, 2n]) });
    const other = createMainnetWorld(env, heads);
    const usdcData = createChainSwitchData(env, createWagmiConfig(env), {
      transport: (k) => other[k].transport(),
      cacheTime: 0,
    });
    addRequest(other, {
      ...request,
      feeToken: env.addresses.foreign.USDC,
      feesForJurors: 1n,
      feesForBridging: 1_000_000n,
    });
    expect((await usdcData.request(5n))?.paid).toEqual({ token: "usdc", amount: 1_000_001n });
  });

  it("reads a request the court received: the dispute leg executed, HomeGateway holds it as its dispute, no ruling yet", async () => {
    const { world, data } = setup();
    addRequest(world, { ...request, reported: [0, 1], received: { homeDisputeId: 17n, executedTx: hash(0xe1) } });
    const found = await data.request(5n);
    expect(found?.stage).toBe("dispute-received");
    expect(found?.homeDisputeId).toBe(17n);
    expect(found?.ruling).toBe(0);
    expect(found?.txs.map((t) => t.stage)).toContain("dispute-received");
  });

  it("returns null for a request that does not exist, after scanning the same bounded ranges", async () => {
    const { world, data } = setup();
    expect(await data.request(404n)).toBeNull();
    expect(rangesOf(world.foreign).every((r) => r.from >= env.deployBlock.foreign && r.to - r.from + 1n <= CHUNK)).toBe(
      true
    );
  });

  it("Base's eth_getLogs go to Tenderly in ranges of at most 1,000 blocks; every other Base read stays on mainnet.base.org", async () => {
    expect(MAINNET_BASE_LOGS).toEqual({ rpcUrl: "https://base.gateway.tenderly.co", chunk: 1_000n });
    const world = createMainnetWorld(env, heads);
    const via: { chain: "foreign" | "home"; use: "logs" | "reads"; method: string }[] = [];
    const tagged = (chain: "foreign" | "home", use: "logs" | "reads"): Transport =>
      custom({
        request: ({ method, params }) => {
          via.push({ chain, use, method });
          return world[chain].transport()({ retryCount: 0 }).request({ method, params });
        },
      });
    const data = createChainSwitchData(env, createWagmiConfig(env), {
      transport: (chain, use) => tagged(chain, use ?? "reads"),
      cacheTime: 0,
    });
    addRequest(world, request);
    expect((await data.request(5n))?.disputeId).toBe(5n);

    const baseLogs = via.filter((v) => v.chain === "foreign" && v.method === "eth_getLogs");
    expect(baseLogs.length).toBeGreaterThan(0);
    expect(baseLogs.every((v) => v.use === "logs")).toBe(true);
    expect(
      via.filter((v) => v.use === "logs").every((v) => ["eth_getLogs", "eth_blockNumber"].includes(v.method))
    ).toBe(true);
    expect(
      via.some((v) => v.chain === "foreign" && v.use === "reads" && v.method === "eth_getTransactionReceipt")
    ).toBe(true);
    // 25,001 blocks from Base's deploy block to the head: 26 ranges of at most 1,000 blocks
    const base = rangesOf(world.foreign);
    expect(base).toHaveLength(26);
    for (const r of base) expect(r.to - r.from + 1n).toBeLessThanOrEqual(1_000n);
    expect(base[0].from).toBe(env.deployBlock.foreign);
    // Arbitrum keeps its own RPC and 10,000-block ranges
    expect(via.filter((v) => v.chain === "home").every((v) => v.use === "reads")).toBe(true);
    expect(rangesOf(world.home).some((r) => r.to - r.from + 1n === CHUNK)).toBe(true);
  });

  it("a public RPC that answers 429 is asked once per read: no automatic retries on mainnet", async () => {
    const bodies: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        bodies.push(body.replace(/"id":\d+,?/, ""));
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32011, message: "request limit reached" } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const local = { ...env, foreign: { ...env.foreign, rpcUrl: url }, home: { ...env.home, rpcUrl: url } };
      const data = createChainSwitchData(local, createWagmiConfig(env));
      await expect(data.quote(null, "native")).rejects.toThrow();
      await expect(data.ruling!.ruler()).rejects.toThrow();
      // the Base log client is built on the same transport
      await expect(createPublicClient({ transport: mainnetHttp(url) }).getBlockNumber()).rejects.toThrow();
      expect(bodies.length).toBeGreaterThanOrEqual(3);
      expect(new Set(bodies).size).toBe(bodies.length);
    } finally {
      server.close();
    }
  });

  it("a just-mined request is read back once the Base log node catches up, after a few polls at most", async () => {
    let calls = 0;
    expect(await readBack(async () => (++calls >= 3 ? "found" : null), MAINNET_READ_BACK_TRIES, 1)).toBe("found");
    expect(calls).toBe(3);
    let never = 0;
    expect(await readBack(async () => (never++, null), MAINNET_READ_BACK_TRIES, 1)).toBeNull();
    expect(never).toBe(MAINNET_READ_BACK_TRIES + 1);
  });

  it("requests(owner) scans from the deploy block too, and never `fromBlock: 0`", async () => {
    const { world, data } = setup();
    addRequest(world, request);
    const mine = await data.requests(OWNER);
    expect(mine.map((r) => r.disputeId)).toEqual([5n]);
    expect(
      world.foreign.callsOf("eth_getLogs").every((c) => (c.params[0] as { fromBlock: string }).fromBlock !== "0x0")
    ).toBe(true);
  });
});

describe("the exact USDC approval", () => {
  const LIGHTBULB = env.addresses.foreign.GatewayLightbulb;
  const make = (cost: bigint) => {
    const deps = {
      lightbulb: LIGHTBULB,
      liveCost: vi.fn(async () => cost),
      account: vi.fn(async () => OWNER),
      simulate: vi.fn(async () => undefined),
      write: vi.fn(async () => hash(0xabc)),
      waitForReceipt: vi.fn(async () => ({ status: "success" })),
      fail: vi.fn(async (error: unknown) => {
        throw error;
      }),
    } satisfies ApproveDeps;
    return deps;
  };

  it("approves the Lightbulb for exactly the quoted cost", async () => {
    const deps = make(1_234_567n);
    await expect(runApprove(deps, 1_234_567n, null)).resolves.toBe(hash(0xabc));
    expect(deps.write).toHaveBeenCalledTimes(1);
    expect(deps.write).toHaveBeenCalledWith([LIGHTBULB, 1_234_567n]);
    expect(deps.simulate).toHaveBeenCalledWith([LIGHTBULB, 1_234_567n], OWNER);
  });

  it("rejects a larger allowance (nothing is simulated or sent), and a stale smaller one", async () => {
    for (const asked of [1_234_568n, 2_469_134n, 2n ** 256n - 1n, 1_234_566n]) {
      const deps = make(1_234_567n);
      await expect(runApprove(deps, asked, null)).rejects.toThrow(
        /Cancelled before sending\. The approval must equal the request fee exactly/
      );
      expect(deps.simulate).not.toHaveBeenCalled();
      expect(deps.write).not.toHaveBeenCalled();
    }
  });

  it("reads the gateway's cost for the selection it is approving for", async () => {
    const deps = make(5n);
    await runApprove(deps, 5n, { oracleIds: [1], threshold: 1 });
    expect(deps.liveCost).toHaveBeenCalledWith({ oracleIds: [1], threshold: 1 });
  });

  it("through the data module with no connected wallet it sends nothing", async () => {
    const { world, data } = setup();
    await expect(data.approveUsdc(1n, null)).rejects.toThrow(/^Cancelled before sending\. Connect a wallet first\./);
    expect(
      world.foreign.calls.some((c) => c.method === "eth_sendTransaction" || c.method === "eth_sendRawTransaction")
    ).toBe(false);
  });
});

describe("the ruling action", () => {
  const baseDeps = (over: Partial<MainnetRuleDeps> = {}) => {
    const deps = {
      request: vi.fn(async () => ({ homeDisputeId: 17n, ruling: 0 })),
      ruler: vi.fn(async () => RULER),
      account: vi.fn(() => ({ status: "connected", address: RULER, chainId: 42161, connectorType: "injected" })),
      switchChain: vi.fn(async () => undefined),
      homeChainId: 42161,
      simulate: vi.fn(async () => undefined),
      write: vi.fn(async () => hash(0xfee)),
      waitForReceipt: vi.fn(async () => ({ status: "success" })),
      fail: vi.fn(async (error: unknown) => {
        throw error;
      }),
      ...over,
    } satisfies MainnetRuleDeps;
    return deps;
  };
  const refusedWith = async (deps: MainnetRuleDeps, message: RegExp) => {
    await expect(runMainnetRule(deps, 5n, 1)).rejects.toThrow(message);
    expect(deps.write).not.toHaveBeenCalled();
    expect(deps.simulate).not.toHaveBeenCalled();
  };

  it("is exposed in mainnet mode as the mainnet ruling action, reading rulers(HomeGateway) on the home chain", async () => {
    const { world, data } = setup();
    expect(data.ruling?.kind).toBe("mainnet");
    await expect(data.ruling!.ruler()).resolves.toBe(RULER);
    const call = world.home.callsOf("eth_call").at(-1)!.params[0] as { to: string; data: string };
    expect(call.to.toLowerCase()).toBe(env.addresses.home.KlerosCoreRuler.toLowerCase());
    // rulers(address) with HomeGateway as the argument
    expect(call.data.toLowerCase()).toContain(env.addresses.home.HomeGateway.slice(2).toLowerCase());
    expect(world.foreign.callsOf("eth_call")).toHaveLength(0);
  });

  it("a failed ruler lookup leaves no ruler to match (it rejects), and nothing is sent", async () => {
    const world = createMainnetWorld(env, heads);
    world.home.contract(env.addresses.home.KlerosCoreRuler, (await import("./abi")).rulerAbi, {
      rulers: () => {
        throw new Error("rate limited");
      },
    });
    const data = createChainSwitchData(env, createWagmiConfig(env), { transport: (k) => world[k].transport() });
    await expect(data.ruling!.ruler()).rejects.toThrow();
  });

  it("calls executeRuling on the ruler contract with the exact arguments, on chain 42161 only", async () => {
    const deps = baseDeps();
    await expect(runMainnetRule(deps, 5n, 2)).resolves.toBe(hash(0xfee));
    expect(deps.simulate).toHaveBeenCalledWith([17n, 2n, false, false], RULER);
    expect(deps.write).toHaveBeenCalledTimes(1);
    expect(deps.write).toHaveBeenCalledWith([17n, 2n, false, false]);
    expect(deps.switchChain).not.toHaveBeenCalled(); // already on Arbitrum One
    await runMainnetRule(baseDeps(), 5n, 1);
  });

  it("switches the wallet to 42161 on this explicit action, then checks the chain again before sending", async () => {
    let chainId = 8453;
    const deps = baseDeps({
      account: vi.fn(() => ({ status: "connected", address: RULER, chainId, connectorType: "injected" })),
      switchChain: vi.fn(async (id: number) => {
        chainId = id;
      }),
    });
    await runMainnetRule(deps, 5n, 1);
    expect(deps.switchChain).toHaveBeenCalledWith(42161);
    expect(deps.write).toHaveBeenCalledWith([17n, 1n, false, false]);
  });

  it("refuses to send on any chain other than 42161 (the switch did not take, or went elsewhere)", async () => {
    await refusedWith(
      baseDeps({
        account: vi.fn(() => ({ status: "connected", address: RULER, chainId: 8453, connectorType: "injected" })),
      }),
      /Switch your wallet/
    );
    const deps = baseDeps({
      account: vi.fn(() => ({ status: "connected", address: RULER, chainId: 1, connectorType: "injected" })),
      switchChain: vi.fn(async () => undefined),
    });
    await refusedWith(deps, /Switch your wallet/);
    expect(deps.switchChain).toHaveBeenCalledWith(42161);
  });

  it("refuses an account that is not the ruler, a disconnected account, and a failed ruler lookup", async () => {
    await refusedWith(
      baseDeps({
        account: vi.fn(() => ({ status: "connected", address: OWNER, chainId: 42161, connectorType: "injected" })),
      }),
      /Only the court's ruler account/
    );
    await refusedWith(
      baseDeps({ account: vi.fn(() => ({ status: "disconnected" })) }),
      /Connect the court ruler's wallet/
    );
    await refusedWith(
      baseDeps({ ruler: vi.fn(async () => Promise.reject(new Error("rate limited"))) }),
      /rate limited/
    );
  });

  it("refuses a test wallet or a mock connector, even for the ruler's address", async () => {
    for (const connectorType of ["mock", "test", undefined]) {
      await refusedWith(
        baseDeps({ account: vi.fn(() => ({ status: "connected", address: RULER, chainId: 42161, connectorType })) }),
        /Only a browser wallet can give the ruling/
      );
    }
  });

  it("refuses a request that is unknown, not at the court yet, or already ruled", async () => {
    await refusedWith(baseDeps({ request: vi.fn(async () => null) }), /does not exist/);
    await refusedWith(
      baseDeps({ request: vi.fn(async () => ({ homeDisputeId: null, ruling: 0 })) }),
      /has not reached Kleros Court/
    );
    await refusedWith(
      baseDeps({ request: vi.fn(async () => ({ homeDisputeId: 17n, ruling: 1 })) }),
      /already has a ruling/
    );
  });

  it("the mainnet configuration offers no mock connector for any account to use", () => {
    expect(createWagmiConfig(env).connectors.every((c) => c.type === "injected")).toBe(true);
  });
});
