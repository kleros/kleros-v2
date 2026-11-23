import type { Asset, Hex, PairId } from "../domain";

/**
 * The refund reserve (SPEC R9, A9): the juror fees the ForeignGateway owes back as refunds of disputes the home chain
 * could not create, which the refill must not sweep. Its own port, apart from `ForeignGatewayTreasury.balances()`, so
 * the reporter lane, which reads `balances()`, never pays for these reads nor stops when they fail.
 */

/**
 * The owed sets of R9 (never (iv), a dispute only past its creation timeout: the refill funds those disputes' creation
 * from the same juror fees, so holding them back could deadlock an empty HomeGateway):
 * - `executed`: (i) executed after a creation failure, the refund not claimed (`pendingRefunds(id) != 0`);
 * - `failure-received`: (ii) the creation failure received on the foreign chain (`receivedRulings(id).creationFailed`)
 *   and not executed;
 * - `failure-sent`: (iii) the failure sent at home (`getReceivedDispute(hash).creationFailed`) and not yet received on
 *   the foreign chain (`disputeHashtoDisputeData(hash).ruled` false).
 */
export type OwedRefundSet = "executed" | "failure-received" | "failure-sent";

export interface OwedRefund {
  foreignId: bigint;
  /** `disputeIDtoHash(foreignId)` at the read block. */
  hash: Hex;
  set: OwedRefundSet;
  /** The dispute's `feesForJurors`: what `claimRefund` pays, in the asset's smallest unit. */
  amount: bigint;
}

export type RefundReading =
  /**
   * The probe has indexed every foreign dispute at `atBlock`, so `refunds` is every owed refund of the asset there.
   * The foreign reads (the index check, `availableFees`, each dispute) are all at `atBlock`; the home reads of set
   * (iii) at `homeBlock`: `atBlock` when both gateways are on one chain, else one home head read after the foreign
   * reads (null when no dispute needed a home read). `jurorFees` is `availableFees(token).jurorFees` at `atBlock`.
   */
  | {
      status: "owed";
      atBlock: bigint;
      homeBlock: bigint | null;
      jurorFees: bigint;
      refunds: OwedRefund[];
      /** The sum of the refunds' amounts. */
      total: bigint;
    }
  /** Both gateways are the one-step `0.8.0`: they have no refund path, so nothing is owed, exactly (A9). */
  | { status: "one-step"; detail: string }
  /**
   * `disputeIDtoHash(nextId)` is not zero at `atBlock`: a dispute exists there that the dispute lane's probe has not
   * indexed (`nextId` is its `probe` cursor), so what is owed cannot be known.
   */
  | { status: "index-behind"; atBlock: bigint; nextId: bigint; detail: string }
  /** A gateway version that is neither supported (`dispute.supportedGatewayVersions`) nor the one-step pair (A9). */
  | { status: "unsupported"; detail: string }
  /** `version()` could not be read (an RPC error). */
  | { status: "unreadable"; detail: string };

export interface RefundReserve {
  /**
   * What the pair's ForeignGateway owes in refunds of `asset` at foreign block `atBlock`, from chain reads over the
   * dispute index. Throws on an RPC error of the index, fee or dispute reads; never answers 0 for a gateway it cannot
   * read.
   */
  owed(pairId: PairId, asset: Asset, atBlock: bigint): Promise<RefundReading>;
}
