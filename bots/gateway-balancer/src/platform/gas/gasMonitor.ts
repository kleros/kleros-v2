import type { ChainConfig, Topology } from "../../config/schema";
import type { Address, ChainId, Loop, TickContext, TickResult } from "../../domain";
import type { Journal, Liveness, Logger, Notifier } from "../../ports";
import { formatDuration } from "../health/liveness";
import { readGasReserve, type ReserveRpc } from "./reserve";

export const GAS_MONITOR_ID = "gas-monitor";

export interface GasMonitorDeps {
  topology: Topology;
  /** Block-pinned reads per chain: the executor's RPC, so the monitor and the executor's refusal agree. */
  reserveRpc: ReadonlyMap<ChainId, ReserveRpc>;
  journal: Journal;
  notifier: Notifier;
  logger: Logger;
  signer: Address;
  minimumFor(chainId: ChainId): bigint;
  /** Holds `head:<chainId>` while a chain's head is frozen, so `/healthz` answers 503. */
  liveness: Liveness;
  /** How long a chain's head may show no higher block before the chain counts as frozen. */
  frozenHeadAfterMs: number;
}

/** The highest block this instance read on a chain, and when it first read it. */
interface Head {
  block: bigint;
  since: number;
  /** Whether `frozenHeadAfterMs` passed (the critical was sent and `head:<chainId>` is held). */
  frozen: boolean;
}

/**
 * The EOA's transaction-gas reserve per chain, computed by `readGasReserve` exactly as the executor's pre-signing
 * check does: native balance minus the native `eoa` holdings the ledger assigns to scopes on that chain, minus the
 * maximum cost of unmined nonce-holding records. Records `gas:<chainId>` and warns (dedup per chain) below the
 * configured minimum. It only reads: the reserve is operator money and is never credited to the ledger.
 *
 * It also watches each chain's head (the block of that read): when the highest block read has not risen for
 * `frozenHeadAfterMs`, the node is stuck and every loop on the chain reads a frozen state, so it sends a critical
 * (dedup per chain and frozen block) and holds the liveness problem `head:<chainId>`; the first read of a higher
 * block clears it with an info. The heads live in memory: a restart starts the watch again. A read that fails leaves
 * the watch as it was (the scheduler alerts a monitor that keeps failing). Notifications go out before the
 * observation is written, so a journal that refuses writes cannot hide them.
 */
export function createGasMonitor(deps: GasMonitorDeps): Loop {
  const heads = new Map<ChainId, Head>();

  /** Records the head read at `now` and alerts or clears a frozen head. */
  async function watchHead(chain: ChainConfig, block: bigint, now: Date): Promise<Head> {
    const key = `head:${chain.id}`;
    const last = heads.get(chain.id);
    if (!last || block > last.block) {
      const head: Head = { block, since: now.getTime(), frozen: false };
      heads.set(chain.id, head);
      if (last?.frozen) {
        deps.liveness.clear(key);
        await deps.notifier.notify({
          severity: "info",
          title: `Chain head of ${chain.name} moves again`,
          body:
            `The ${chain.name} RPC answers block ${block}, past block ${last.block}, the highest it had answered ` +
            `for ${formatDuration(now.getTime() - last.since)} (since ${new Date(last.since).toISOString()}).`,
          dedupKey: `head-moving:${chain.id}:${last.since}`,
          chainId: chain.id,
        });
      }
      return head;
    }
    const frozenMs = now.getTime() - last.since;
    if (frozenMs < deps.frozenHeadAfterMs) return last;
    const since = new Date(last.since).toISOString();
    last.frozen = true;
    deps.liveness.report({
      key,
      summary: `${chain.name} (chain ${chain.id}): the head has stayed at block ${last.block} since ${since}`,
      since: new Date(last.since),
    });
    await deps.notifier.notify({
      severity: "critical",
      title: `Chain head of ${chain.name} stopped at block ${last.block}`,
      body:
        `Every read of the ${chain.name} RPC for ${formatDuration(frozenMs)} (since ${since}) answered block ` +
        `${last.block} or lower. The node is stuck or far behind: every loop on ${chain.name} reads a frozen ` +
        `state, sees no new event and confirms no transaction.`,
      dedupKey: `head-frozen:${chain.id}:${last.since}`,
      chainId: chain.id,
      action:
        `Compare the head with an explorer; when the node is stuck, point ${chain.rpcUrlEnv} at another endpoint ` +
        "and restart. An info follows when the head moves again.",
    });
    return last;
  }

  return {
    id: GAS_MONITOR_ID,
    async tick(ctx: TickContext): Promise<TickResult> {
      const low: string[] = [];
      const frozen: string[] = [];
      const errors: string[] = [];
      for (const chain of deps.topology.chains) {
        if (ctx.signal.aborted) break;
        const rpc = deps.reserveRpc.get(chain.id);
        if (!rpc) continue;
        try {
          const read = await readGasReserve({ rpc, journal: deps.journal, chainId: chain.id, signer: deps.signer });
          const { balanceWei: balance, ledgerHeldWei: held, inFlightWei: inFlight, reserveWei: reserve } = read;
          const minimum = deps.minimumFor(chain.id);
          const head = await watchHead(chain, read.blockNumber, ctx.now);
          if (head.frozen) frozen.push(chain.name);
          if (reserve < minimum) {
            low.push(chain.name);
            await deps.notifier.notify({
              severity: "warning",
              title: `Low gas reserve on ${chain.name}`,
              body:
                `The balancer EOA's gas reserve on ${chain.name} is ${reserve} wei (${chain.nativeSymbol}), ` +
                `below the minimum ${minimum}. Balance ${balance}, of which ${held} belongs to ledger scopes and ` +
                `${inFlight} is committed to unmined transactions.`,
              dedupKey: `gas-low:${chain.id}`,
              chainId: chain.id,
              action: `Send ${chain.nativeSymbol} for gas to ${deps.signer} on ${chain.name}.`,
            });
          }
          await deps.journal.recordObservation(
            `gas:${chain.id}`,
            {
              chain: chain.name,
              symbol: chain.nativeSymbol,
              blockNumber: read.blockNumber,
              balanceWei: balance,
              ledgerHeldWei: held,
              inFlightWei: inFlight,
              reserveWei: reserve,
              minimumWei: minimum,
              low: reserve < minimum,
              headMovedAt: new Date(head.since).toISOString(),
              headFrozen: head.frozen,
            },
            ctx.now
          );
        } catch (error) {
          errors.push(`${chain.name}: ${error instanceof Error ? error.message : String(error)}`);
          deps.logger.warn("gas reserve read failed", { chainId: chain.id, error });
        }
      }
      if (errors.length) return { status: "failed", summary: errors.join("; ") };
      const summary = [
        ...(low.length ? [`low gas on ${low.join(", ")}`] : []),
        ...(frozen.length ? [`head frozen on ${frozen.join(", ")}`] : []),
      ];
      return summary.length
        ? { status: "acted", summary: summary.join("; ") }
        : { status: "idle", summary: "gas reserves above minimum" };
    },
  };
}
