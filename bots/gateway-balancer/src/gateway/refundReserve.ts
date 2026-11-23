import { foreignGatewayAbi } from "../contracts/abi";
import { isNative, type Address, type Asset, type Hex, type PairId } from "../domain";
import type {
  ChainClient,
  ForeignDisputeData,
  ForeignDisputeGateway,
  HomeDisputeGateway,
  Journal,
  OwedRefund,
  RefundReading,
  RefundReserve,
} from "../ports";
import { checkGatewayVersions } from "./versionGate";

/** The one-step gateways' `version()`: they have no `pendingRefunds` and no refund path, so nothing is owed (A9). */
export const ONE_STEP_GATEWAY_VERSION = "0.8.0";

const ZERO_HASH = /^0x0{64}$/;
/** `NATIVE_CURRENCY` in the contract: the `feeToken` of a dispute paid in the chain's native asset. */
const NATIVE_TOKEN_ARGUMENT: Address = "0x0000000000000000000000000000000000000000";

function feeTokenOf(asset: Asset): Address {
  return isNative(asset) ? NATIVE_TOKEN_ARGUMENT : (asset.address as Address);
}

/** One pair as the reserve reads it: both dispute gateways, and the chains for the fee balance and the home head. */
export interface RefundReservePair {
  home: HomeDisputeGateway;
  foreign: ForeignDisputeGateway;
  foreignChain: ChainClient;
  homeChain: ChainClient;
  foreignGateway: Address;
  /**
   * The depth the dispute lane's probe treats as final on the foreign chain (the head counts as one): the pair's
   * `dispute.pairs.<pair>.confirmations`, else the chain's. A fact the contract never undoes, read this deep, is not
   * read again (see `RefundReserveAdapter`). Default 1: the head.
   */
  confirmations?: number;
}

/**
 * What the reserve has confirmed about one indexed dispute, at the probe's depth. The contract never changes these
 * once they hold: `disputeIDtoHash(id)` and the dispute's `feeToken` and `feesForJurors` are written once, at
 * creation; `ruled` is never unset, `receivedRulings(id)` is written once on delivery and `executed` once, and
 * `pendingRefunds(id)` is set once by `executeRuling` and cleared once by `claimRefund`.
 */
interface Settled {
  hash: Hex;
  /** Lower case. */
  feeToken: string;
  /** The confirmed block the ID, hash and fee data were read at: they hold at every block from it, never before. */
  from: bigint;
  /**
   * The confirmed block from which the dispute can never owe a refund again: a ruling received (not a creation
   * failure), or its refund executed and claimed. Null while it may still owe one.
   */
  doneFrom: bigint | null;
}

export interface RefundReserveDeps {
  /** Only the dispute lane's `probe` cursor is read: the index is foreign IDs 1 to the cursor, with no gaps. */
  journal: Pick<Journal, "getDisputeCursor">;
  pairs: ReadonlyMap<PairId, RefundReservePair>;
  supportedVersions: readonly string[];
}

/**
 * The refund reserve over the two-step gateways (SPEC R9, A9), from chain reads only:
 *
 * 1. Both gateways' `version()` (at the head, as the dispute lane's gate reads it). Both `0.8.0`: `one-step`, nothing
 *    owed, with no other read. Any other version that is not supported, or none: `unsupported`. A read that fails:
 *    `unreadable`. It never answers 0 for a version it does not know.
 * 2. The index check at `atBlock`: `disputeIDtoHash(cursor) == 0`, where the cursor is the dispute lane's `probe`
 *    cursor (1 when the probe never ran). Otherwise a dispute exists that is not indexed: `index-behind`.
 * 3. `availableFees(token).jurorFees` and every indexed foreign ID (1 to the cursor) at `atBlock`: its hash, its
 *    dispute data (`feeToken`, `feesForJurors`, `ruled`), and, for a ruled dispute, `receivedRulings` and
 *    `pendingRefunds`. An ID that reads zero there (`hash-missing`) owes nothing by itself. Then, for each dispute of
 *    the asset not ruled at `atBlock`, `getReceivedDispute(hash).creationFailed` on the home chain at one block
 *    (`atBlock` on a one-chain pair, else the home head read after the foreign reads, so a failure sent before it is
 *    counted whether or not it has reached the foreign chain by `atBlock`).
 *
 * Set membership, amounts and fee tokens all come from these reads; the journal gives only the cursor. The dispute
 * rows (and their `owedSince`) are the refill's business.
 *
 * **Reads.** Every reading reads both versions, the index check and `availableFees` again. A dispute costs its hash
 * and data reads, and one more read of its hash at the probe's depth (`atBlock - confirmations + 1`), until that
 * depth confirms its ID, hash and fee data; from then on, at any block from that depth on, a dispute of another fee
 * token costs no read and a dispute of the asset costs its data read plus its ruling and refund reads (or one home
 * read while it is not ruled). Once a state that never owes a refund (a ruling, or its refund claimed) is confirmed at
 * that depth too (up to three reads there), the dispute costs no read at all. So a reading grows with the disputes
 * that may still owe a refund, not with every dispute ever created. What is confirmed is kept in memory as it is
 * learned, so a reading that fails midway still shortens the next; a restart reads every dispute again. Like the
 * dispute lane's probe, this assumes no reorg deeper than `confirmations`.
 */
export class RefundReserveAdapter implements RefundReserve {
  /** Per pair and foreign ID: what is confirmed at the probe's depth. */
  private readonly settled = new Map<PairId, Map<bigint, Settled>>();

  constructor(private readonly deps: RefundReserveDeps) {}

  async owed(pairId: PairId, asset: Asset, atBlock: bigint): Promise<RefundReading> {
    const pair = this.deps.pairs.get(pairId);
    if (!pair) throw new Error(`refund reserve: unknown pair ${pairId}`);
    if (asset.chainId !== pair.foreign.chainId) {
      throw new Error(`refund reserve: ${asset.symbol} is on chain ${asset.chainId}, not on ${pairId}'s foreign chain`);
    }
    const gate = await checkGatewayVersions(pair.home, pair.foreign, this.deps.supportedVersions);
    if (gate.status === "unreadable") return { status: "unreadable", detail: gate.detail };
    // Before the supported list: 0.8.0 has no refund path even if an operator lists it there.
    if (gate.home === ONE_STEP_GATEWAY_VERSION && gate.foreign === ONE_STEP_GATEWAY_VERSION) {
      return {
        status: "one-step",
        detail: `both gateways are version ${ONE_STEP_GATEWAY_VERSION}, which has no refund path`,
      };
    }
    if (gate.status === "unsupported") return { status: "unsupported", detail: gate.detail };

    const nextId = (await this.deps.journal.getDisputeCursor(pairId, "probe")) ?? 1n;
    const nextHash = await pair.foreign.disputeHash(nextId, atBlock);
    if (!ZERO_HASH.test(nextHash)) {
      return {
        status: "index-behind",
        atBlock,
        nextId,
        detail: `disputeIDtoHash(${nextId}) is ${nextHash} at foreign block ${atBlock}, past the probe's index`,
      };
    }

    const token = feeTokenOf(asset);
    const [, jurorFees] = await pair.foreignChain.readContract<readonly [bigint, bigint, bigint]>({
      address: pair.foreignGateway,
      abi: foreignGatewayAbi,
      functionName: "availableFees",
      args: [token],
      blockNumber: atBlock,
    });
    const refunds: OwedRefund[] = [];
    const notRuled: Array<{ foreignId: bigint; hash: Hex; amount: bigint }> = [];
    const settled = this.settledOf(pairId);
    const confirmedAt = atBlock - BigInt(Math.max(1, pair.confirmations ?? 1)) + 1n;
    for (let foreignId = 1n; foreignId < nextId; foreignId++) {
      const known = settled.get(foreignId);
      const usable = known !== undefined && atBlock >= known.from ? known : null;
      if (usable && usable.doneFrom !== null && atBlock >= usable.doneFrom) continue; // never owes again
      if (usable && usable.feeToken !== token.toLowerCase()) continue; // another fee token, for good
      const hash = usable ? usable.hash : await pair.foreign.disputeHash(foreignId, atBlock);
      if (ZERO_HASH.test(hash)) continue;
      const data = await pair.foreign.disputeData(hash, atBlock);
      if (data.id !== foreignId) {
        throw new Error(
          `refund reserve: disputeIDtoHash(${foreignId}) is ${hash} at block ${atBlock}, whose dispute data has ` +
            `ID ${data.id}`
        );
      }
      if (!known) await this.settleIndex(pair, settled, foreignId, hash, data, atBlock, confirmedAt);
      if (data.feeToken.toLowerCase() !== token.toLowerCase()) continue;
      const amount = data.feesForJurors;
      if (!data.ruled) {
        notRuled.push({ foreignId, hash, amount });
        continue;
      }
      const ruling = await pair.foreign.receivedRuling(foreignId, atBlock);
      if (!ruling.creationFailed) {
        await this.settleDone(pair, settled, foreignId, atBlock, confirmedAt); // a ruling: nothing is refunded
        continue;
      }
      if (!ruling.executed) {
        refunds.push({ foreignId, hash, set: "failure-received", amount });
        continue;
      }
      if (await pair.foreign.refundPending(foreignId, atBlock)) {
        refunds.push({ foreignId, hash, set: "executed", amount });
      } else {
        await this.settleDone(pair, settled, foreignId, atBlock, confirmedAt); // refunded and claimed
      }
    }

    let homeBlock: bigint | null = null;
    if (notRuled.length > 0) {
      homeBlock = pair.home.chainId === pair.foreign.chainId ? atBlock : await pair.homeChain.getBlockNumber();
      for (const dispute of notRuled) {
        const received = await pair.home.receivedDispute(dispute.hash, homeBlock);
        if (received.creationFailed) refunds.push({ ...dispute, set: "failure-sent" });
      }
      refunds.sort((a, b) => (a.foreignId < b.foreignId ? -1 : a.foreignId > b.foreignId ? 1 : 0));
    }
    const total = refunds.reduce((sum, refund) => sum + refund.amount, 0n);
    return { status: "owed", atBlock, homeBlock, jurorFees, refunds, total };
  }

  private settledOf(pairId: PairId): Map<bigint, Settled> {
    let settled = this.settled.get(pairId);
    if (!settled) {
      settled = new Map();
      this.settled.set(pairId, settled);
    }
    return settled;
  }

  /**
   * Keeps the ID's hash and fee data once `disputeIDtoHash(id)` reads the same hash at the probe's depth (at once when
   * that depth is the head). The fee data read at `atBlock` is that hash's, which never changes.
   */
  private async settleIndex(
    pair: RefundReservePair,
    settled: Map<bigint, Settled>,
    foreignId: bigint,
    hash: Hex,
    data: ForeignDisputeData,
    atBlock: bigint,
    confirmedAt: bigint
  ): Promise<void> {
    if (confirmedAt < 1n) return;
    if (confirmedAt < atBlock) {
      const deep = await pair.foreign.disputeHash(foreignId, confirmedAt);
      if (deep.toLowerCase() !== hash.toLowerCase()) return; // not that deep yet: read again next time
    }
    settled.set(foreignId, { hash, feeToken: data.feeToken.toLowerCase(), from: confirmedAt, doneFrom: null });
  }

  /**
   * Marks a dispute that can never owe a refund again (read so at `atBlock`) once its state reads the same at the
   * probe's depth: a ruling received, or a creation failure executed and its refund claimed.
   */
  private async settleDone(
    pair: RefundReservePair,
    settled: Map<bigint, Settled>,
    foreignId: bigint,
    atBlock: bigint,
    confirmedAt: bigint
  ): Promise<void> {
    const known = settled.get(foreignId);
    if (!known || known.doneFrom !== null || confirmedAt < known.from) return;
    if (confirmedAt < atBlock) {
      const data = await pair.foreign.disputeData(known.hash, confirmedAt);
      if (!data.ruled) return;
      const ruling = await pair.foreign.receivedRuling(foreignId, confirmedAt);
      if (ruling.creationFailed) {
        if (!ruling.executed) return;
        if (await pair.foreign.refundPending(foreignId, confirmedAt)) return;
      }
    }
    known.doneFrom = confirmedAt;
  }
}
