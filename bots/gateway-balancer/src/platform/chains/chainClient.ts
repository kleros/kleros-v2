import {
  BlockNotFoundError,
  createPublicClient,
  defineChain,
  erc20Abi,
  http,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type AbiEvent,
  type Chain,
  type PublicClient,
  type Transport,
} from "viem";
import type { Address, ChainId, Hex, TxRequest } from "../../domain";
import type { ChainClient, ChainLog, ReadContractCall, TransactionReceiptView, TransactionView } from "../../ports";
import type { Redact } from "../redact";
import { byChainOrder, checkLogRange, decodeChainLog } from "./logs";
import { plainRpcError } from "./rpcError";

/** The HTTP transport of one chain; retries are few so a dead RPC fails inside the tick budget. */
export function chainTransport(url: string, timeoutMs = 20_000): Transport {
  return http(url, { retryCount: 2, timeout: timeoutMs });
}

/** A minimal viem chain definition for a topology chain: the id is what matters; RPC URLs live in the transport. */
export function chainDefinition(chainId: ChainId, name = `chain-${chainId}`): Chain {
  return defineChain({
    id: chainId,
    name,
    nativeCurrency: { name: "native", symbol: "NATIVE", decimals: 18 },
    rpcUrls: { default: { http: [] } },
  });
}

/**
 * CCIP-read (EIP-3668) is off: with it on, viem answers an `OffchainLookup` revert by fetching the URLs the reverting
 * contract names, so any arbitrable whose call the bot simulates could make the keeper host download from an address
 * of its choosing, without a timeout or a size limit. Off, that revert is an ordinary revert.
 */
export function makePublicClient(chainId: ChainId, transport: Transport): PublicClient<Transport, Chain> {
  return createPublicClient({ chain: chainDefinition(chainId), transport, ccipRead: false });
}

/**
 * The read-only `ChainClient` over viem. Every error is caught and rethrown as a plain redacted `Error` carrying
 * viem's `shortMessage` (and `revertData=` when the node returned revert bytes): never the URL, the request body
 * or the viem error chain.
 */
export class ViemChainClient implements ChainClient {
  private readonly client: PublicClient<Transport, Chain>;

  constructor(
    readonly chainId: ChainId,
    transport: Transport,
    private readonly redact: Redact
  ) {
    this.client = makePublicClient(chainId, transport);
  }

  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw plainRpcError(error, this.redact);
    }
  }

  getBlockNumber(): Promise<bigint> {
    return this.guard(() => this.client.getBlockNumber({ cacheTime: 0 }));
  }

  getBlockTimestamp(blockNumber: bigint): Promise<bigint | null> {
    return this.guard(async () => {
      try {
        return (await this.client.getBlock({ blockNumber })).timestamp;
      } catch (error) {
        // The node answered null: it does not know that block.
        if (error instanceof BlockNotFoundError) return null;
        throw error;
      }
    });
  }

  getNativeBalance(address: Address): Promise<bigint> {
    return this.guard(() => this.client.getBalance({ address }));
  }

  getErc20Balance(token: Address, holder: Address): Promise<bigint> {
    return this.guard(() =>
      this.client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [holder] })
    );
  }

  getCode(address: Address): Promise<Hex> {
    return this.guard(async () => (await this.client.getCode({ address })) ?? "0x");
  }

  readContract<T = unknown>(call: ReadContractCall): Promise<T> {
    const { address, abi, functionName, args, blockNumber } = call;
    // viem 2.24 drops a falsy `blockNumber`, so `0n` would read the latest state; `earliest` is block 0.
    const at = blockNumber === undefined ? {} : blockNumber === 0n ? { blockTag: "earliest" } : { blockNumber };
    return this.guard(
      async () => (await this.client.readContract({ address, abi, functionName, args, ...at } as never)) as T
    );
  }

  getLogs<TArgs = Record<string, unknown>>(
    address: Address,
    event: AbiEvent,
    fromBlock: bigint,
    toBlock: bigint
  ): Promise<ChainLog<TArgs>[]> {
    return this.guard(async () => {
      checkLogRange(fromBlock, toBlock);
      // viem's own decoding is not strict (a log that does not match comes back with empty args), so each raw log is
      // decoded again, strictly, and a mismatch throws instead.
      const logs = await this.client.getLogs({ address, event, fromBlock, toBlock });
      return logs.map((log) => decodeChainLog<TArgs>(event, log)).sort(byChainOrder);
    });
  }

  estimateGas(request: TxRequest, from: Address): Promise<bigint> {
    return this.guard(() =>
      this.client.estimateGas({ account: from, to: request.to, data: request.data, value: request.value })
    );
  }

  getTransactionReceipt(hash: Hex): Promise<TransactionReceiptView | null> {
    return this.guard(async () => {
      try {
        const receipt = await this.client.getTransactionReceipt({ hash });
        return {
          hash: receipt.transactionHash,
          blockNumber: receipt.blockNumber,
          status: receipt.status,
          gasUsed: receipt.gasUsed,
          effectiveGasPrice: receipt.effectiveGasPrice,
          from: receipt.from,
          to: receipt.to,
        };
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
    });
  }

  getTransaction(hash: Hex): Promise<TransactionView | null> {
    return this.guard(async () => {
      try {
        const tx = await this.client.getTransaction({ hash });
        return { hash: tx.hash, nonce: tx.nonce, from: tx.from, blockNumber: tx.blockNumber ?? null };
      } catch (error) {
        if (error instanceof TransactionNotFoundError) return null;
        throw error;
      }
    });
  }

  getTransactionCount(address: Address, block: "latest" | "pending"): Promise<number> {
    return this.guard(() => this.client.getTransactionCount({ address, blockTag: block }));
  }
}
