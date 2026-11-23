import type { Asset, PairId } from "../domain";
import type { OwedRefund, RefundReading, RefundReserve } from "../ports";

type Scripted = RefundReading | Error | ((atBlock: bigint) => RefundReading);

/**
 * A scripted refund reserve. Unscripted, a pair owes nothing and holds `defaultJurorFees` (an `owed` reading with no
 * refunds at the requested block), so lanes that do not care about refunds see the reserve as clear.
 */
export class FakeRefundReserve implements RefundReserve {
  readonly calls: Array<{ pairId: PairId; symbol: string; atBlock: bigint }> = [];
  private readonly scripted = new Map<string, Scripted>();
  defaultJurorFees = 10n ** 30n;

  private key(pairId: PairId, symbol: string): string {
    return `${pairId}:${symbol}`;
  }

  /** Scripts the reading of one pair and asset symbol until scripted again. */
  set(pairId: PairId, symbol: string, reading: Scripted): void {
    this.scripted.set(this.key(pairId, symbol), reading);
  }

  /** An `owed` reading of these refunds, with `jurorFees` at the requested block. */
  owe(pairId: PairId, symbol: string, refunds: OwedRefund[], jurorFees = this.defaultJurorFees): void {
    const total = refunds.reduce((sum, refund) => sum + refund.amount, 0n);
    this.set(pairId, symbol, (atBlock) => ({
      status: "owed",
      atBlock,
      homeBlock: null,
      jurorFees,
      refunds: refunds.map((refund) => ({ ...refund })),
      total,
    }));
  }

  clear(pairId: PairId, symbol: string): void {
    this.scripted.delete(this.key(pairId, symbol));
  }

  async owed(pairId: PairId, asset: Asset, atBlock: bigint): Promise<RefundReading> {
    this.calls.push({ pairId, symbol: asset.symbol, atBlock });
    const scripted = this.scripted.get(this.key(pairId, asset.symbol));
    if (scripted instanceof Error) throw scripted;
    if (typeof scripted === "function") return scripted(atBlock);
    if (scripted) return structuredClone(scripted);
    return { status: "owed", atBlock, homeBlock: null, jurorFees: this.defaultJurorFees, refunds: [], total: 0n };
  }
}
