// Test support (never imported by the app): a hand-built JSON-RPC chain, so the unit tests and the mainnet e2e specs
// answer the public RPCs from the ABIs and the recorded deploy fixture, and nothing ever leaves the machine.
// Reads are `eth_call`s answered per contract and function name; logs and receipts are plain data; every request is
// recorded in `calls`.
import {
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  numberToHex,
  type Abi,
  type Address,
  type Hex,
  type Transport,
} from "viem";

export type Handler = (args: readonly unknown[]) => unknown;

export interface RpcLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  transactionHash: Hex;
}

export interface RpcReceipt {
  blockNumber: bigint;
  logs: RpcLog[];
  from?: Address;
  to?: Address;
  status?: "success" | "reverted";
}

/** A JSON-RPC error answer (the reason is what a node says for a failed `eth_call`). */
export class RpcError extends Error {
  constructor(
    message: string,
    public code = -32000,
    public data?: Hex
  ) {
    super(message);
  }
}

const ZERO_HASH = `0x${"0".repeat(64)}` as Hex;
const hex = (n: bigint | number) => numberToHex(n);

export class FakeChain {
  calls: { method: string; params: unknown[] }[] = [];
  private contracts = new Map<string, { abi: Abi; fns: Record<string, Handler> }>();
  private logs: RpcLog[] = [];
  private receipts = new Map<string, RpcReceipt>();
  /** Block timestamps (seconds); a block not listed here gets `blockNumber`. */
  timestamps = new Map<bigint, bigint>();

  constructor(
    public chainId: number,
    public head: bigint
  ) {}

  /** Answers `eth_call`s to `address` for the functions of `abi` named in `fns`. */
  contract(address: Address, abi: Abi, fns: Record<string, Handler>) {
    this.contracts.set(address.toLowerCase(), { abi, fns });
    return this;
  }
  addLog(log: RpcLog) {
    this.logs.push(log);
    return this;
  }
  addReceipt(hash: Hex, receipt: RpcReceipt) {
    this.receipts.set(hash.toLowerCase(), receipt);
    return this;
  }
  callsOf(method: string) {
    return this.calls.filter((c) => c.method === method);
  }

  private rpcLog(l: RpcLog, index: number) {
    return {
      address: l.address,
      topics: l.topics,
      data: l.data,
      blockNumber: hex(l.blockNumber),
      transactionHash: l.transactionHash,
      transactionIndex: "0x0",
      blockHash: ZERO_HASH,
      logIndex: hex(index),
      removed: false,
    };
  }

  private blockNumberOf(tag: unknown): bigint {
    if (tag === undefined || tag === "latest" || tag === "pending" || tag === "safe" || tag === "finalized")
      return this.head;
    if (tag === "earliest") return 0n;
    return BigInt(tag as string);
  }

  /** One JSON-RPC call; throws `RpcError` for a node-side failure. */
  handle(method: string, params: unknown[] = []): unknown {
    this.calls.push({ method, params });
    switch (method) {
      case "eth_chainId":
        return hex(this.chainId);
      case "eth_blockNumber":
        return hex(this.head);
      case "eth_call": {
        const { to, data } = params[0] as { to: Address; data: Hex };
        const entry = this.contracts.get((to ?? "").toLowerCase());
        if (!entry) throw new RpcError(`execution reverted: no contract at ${to}`);
        const decoded = decodeFunctionData({ abi: entry.abi, data });
        const fn = entry.fns[decoded.functionName];
        if (!fn) throw new RpcError(`execution reverted: ${decoded.functionName} is not answered`);
        const result = fn(decoded.args ?? []);
        return encodeFunctionResult({ abi: entry.abi, functionName: decoded.functionName, result } as never);
      }
      case "eth_getLogs": {
        const filter = params[0] as {
          address?: Address | Address[];
          topics?: (Hex | Hex[] | null)[];
          fromBlock?: string;
          toBlock?: string;
        };
        const from = this.blockNumberOf(filter.fromBlock ?? "0x0");
        const to = this.blockNumberOf(filter.toBlock);
        const addresses = filter.address === undefined ? null : [filter.address].flat().map((a) => a.toLowerCase());
        return this.logs
          .map((l, i) => ({ l, i }))
          .filter(({ l }) => l.blockNumber >= from && l.blockNumber <= to)
          .filter(({ l }) => !addresses || addresses.includes(l.address.toLowerCase()))
          .filter(({ l }) =>
            (filter.topics ?? []).every((t, k) => {
              if (t === null || t === undefined) return true;
              return [t].flat().some((want) => want.toLowerCase() === (l.topics[k] ?? "").toLowerCase());
            })
          )
          .map(({ l, i }) => this.rpcLog(l, i));
      }
      case "eth_getTransactionReceipt": {
        const r = this.receipts.get(String(params[0]).toLowerCase());
        if (!r) return null;
        return {
          blockHash: ZERO_HASH,
          blockNumber: hex(r.blockNumber),
          contractAddress: null,
          cumulativeGasUsed: "0x5208",
          effectiveGasPrice: "0x1",
          from: r.from ?? "0x0000000000000000000000000000000000000001",
          gasUsed: "0x5208",
          logs: r.logs.map((l, i) => this.rpcLog(l, i)),
          logsBloom: `0x${"0".repeat(512)}`,
          status: r.status === "reverted" ? "0x0" : "0x1",
          to: r.to ?? null,
          transactionHash: params[0],
          transactionIndex: "0x0",
          type: "0x2",
        };
      }
      case "eth_getTransactionByHash": {
        const r = this.receipts.get(String(params[0]).toLowerCase());
        if (!r) return null;
        return {
          blockHash: ZERO_HASH,
          blockNumber: hex(r.blockNumber),
          chainId: hex(this.chainId),
          from: r.from ?? "0x0000000000000000000000000000000000000001",
          gas: "0x5208",
          gasPrice: "0x1",
          maxFeePerGas: "0x1",
          maxPriorityFeePerGas: "0x1",
          hash: params[0],
          input: "0x",
          nonce: "0x0",
          to: r.to ?? null,
          transactionIndex: "0x0",
          value: "0x0",
          type: "0x2",
          accessList: [],
          v: "0x0",
          r: ZERO_HASH,
          s: ZERO_HASH,
          yParity: "0x0",
        };
      }
      case "eth_getBlockByNumber": {
        const number = this.blockNumberOf(params[0]);
        return {
          number: hex(number),
          hash: ZERO_HASH,
          parentHash: ZERO_HASH,
          nonce: "0x0000000000000000",
          sha3Uncles: ZERO_HASH,
          logsBloom: `0x${"0".repeat(512)}`,
          transactionsRoot: ZERO_HASH,
          stateRoot: ZERO_HASH,
          receiptsRoot: ZERO_HASH,
          miner: "0x0000000000000000000000000000000000000000",
          difficulty: "0x0",
          totalDifficulty: "0x0",
          extraData: "0x",
          size: "0x0",
          gasLimit: "0x1c9c380",
          gasUsed: "0x0",
          timestamp: hex(this.timestamps.get(number) ?? number),
          transactions: [],
          uncles: [],
          baseFeePerGas: "0x1",
        };
      }
      default:
        throw new RpcError(`the method ${method} is not answered`, -32601);
    }
  }

  /** A JSON-RPC HTTP body (one request or a batch) answered as the node would. */
  reply(body: unknown): unknown {
    const one = (req: { id: number; method: string; params?: unknown[] }) => {
      try {
        return { jsonrpc: "2.0", id: req.id, result: this.handle(req.method, req.params) };
      } catch (e) {
        const err = e as RpcError;
        return {
          jsonrpc: "2.0",
          id: req.id,
          error: { code: err.code ?? -32000, message: err.message, data: err.data },
        };
      }
    };
    return Array.isArray(body) ? body.map(one) : one(body as never);
  }

  /** A viem transport that answers from this chain (the unit tests inject it instead of HTTP). */
  transport(): Transport {
    return custom({
      request: async ({ method, params }: { method: string; params?: unknown }) => {
        const answer = this.reply({ id: 1, method, params: params as unknown[] }) as {
          result?: unknown;
          error?: { code: number; message: string; data?: Hex };
        };
        if (answer.error) throw new RpcError(answer.error.message, answer.error.code, answer.error.data);
        return answer.result;
      },
    });
  }
}
