// Log queries for the mainnet mode. Public RPCs refuse unbounded `eth_getLogs`, so every query starts at the
// deployment block (never block 0), walks bounded ranges and is incremental: the matches and the last block scanned
// are cached per query, and a later call requests only the blocks added since.
import type { Abi, ContractEventName, GetContractEventsParameters, Log, PublicClient } from "viem";

/** The most blocks one `eth_getLogs` covers (Base and Arbitrum public RPCs accept ranges of this size). */
export const LOG_CHUNK = 10_000n;

type Events = Pick<PublicClient, "getBlockNumber" | "getContractEvents">;

export type EventQuery = Pick<GetContractEventsParameters, "address" | "abi" | "eventName" | "args">;

export interface LogScanner {
  /** Every match from the start block to the chain head, scanning only what earlier calls did not. */
  events(query: EventQuery): Promise<Log[]>;
}

// bigint arguments (message ids, dispute ids) are part of the cache key
const keyOf = (query: EventQuery) =>
  JSON.stringify([query.address, query.eventName, query.args], (_, v) => (typeof v === "bigint" ? `${v}n` : v));

export function createLogScanner(client: Events, startBlock: bigint, chunk: bigint = LOG_CHUNK): LogScanner {
  if (startBlock < 0n || chunk <= 0n) throw new Error("A log scan needs a start block and a positive chunk size.");
  const cache = new Map<string, { logs: Log[]; scannedTo: bigint }>();
  const tails = new Map<string, Promise<unknown>>(); // one scan at a time per query, so none is requested twice

  async function scan(key: string, query: EventQuery): Promise<Log[]> {
    const entry = cache.get(key) ?? { logs: [], scannedTo: startBlock - 1n };
    cache.set(key, entry);
    const head = await client.getBlockNumber();
    for (let from = entry.scannedTo + 1n; from <= head; from += chunk) {
      const to = from + chunk - 1n < head ? from + chunk - 1n : head;
      const logs = (await client.getContractEvents({
        address: query.address,
        abi: query.abi as Abi,
        eventName: query.eventName as ContractEventName<Abi>,
        args: query.args,
        fromBlock: from,
        toBlock: to,
      } as GetContractEventsParameters)) as Log[];
      entry.logs.push(...logs);
      entry.scannedTo = to; // a failed chunk keeps the progress made before it
    }
    return [...entry.logs];
  }

  return {
    events(query) {
      const key = keyOf(query);
      const run = (tails.get(key) ?? Promise.resolve()).then(
        () => scan(key, query),
        () => scan(key, query)
      );
      tails.set(
        key,
        run.catch(() => undefined)
      );
      return run;
    },
  };
}
