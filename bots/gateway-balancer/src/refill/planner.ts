import { assetKey, foreignGatewayClaimKey, type Asset, type PairId } from "../domain";
import type { ForeignGatewayBalance } from "../ports";
import { economicMinimum, type PairRefillSettings } from "./config";

/**
 * The refill planner (specification 3, SPEC R9): trigger strictly below `max(lowWaterCases * referenceCaseCost,
 * demandWei)` of available native ETH, where `demandWei` is the HomeGateway's demand the dispute lane publishes
 * (D-B); sweep every collected asset's withdrawable arbitration balance (never above the juror fees the refund reserve
 * read at its block) less the refunds held back for it (never the bridging category, which belongs to the reporter
 * lane); defer amounts under the economic minimum; sweep nothing while the refund reserve cannot be read. Pure: the
 * loop reads, this decides.
 */

export interface Capacity {
  availableNative: bigint;
  /** `lowWaterCases * referenceCaseCost`, as configured. */
  lowWater: bigint;
  /** The HomeGateway's demand (D-B): what its waiting disputes need to be created; 0 when none. */
  demandWei: bigint;
  /** `max(lowWater, demandWei)`: the refill triggers strictly below it. */
  trigger: bigint;
  /**
   * `targetCases * referenceCaseCost`, raised to `demandWei + (that - lowWater)` when the demand needs more: at least
   * the demand plus the margin a normal refill keeps above its trigger.
   */
  target: bigint;
  referenceCaseCost: bigint;
  /** Available capacity in reference cases, two decimals. */
  cases: number;
}

export interface SweepItem {
  asset: Asset;
  amount: bigint;
  claimKey: string;
}

export interface DeferredItem {
  asset: Asset;
  amount: bigint;
  reason: string;
}

/** Refunds held back from an asset's sweep (R9): the amount left on the ForeignGateway. */
export interface HeldBackItem {
  asset: Asset;
  amount: bigint;
}

export type RefillPlan =
  | { kind: "not-configured"; reason: string }
  | { kind: "above-trigger"; capacity: Capacity }
  /** Below the trigger, but the refund reserve could not be read: no sweep this tick (R9 fails closed here). */
  | { kind: "sweep-blocked"; capacity: Capacity; reason: string }
  | { kind: "nothing-to-sweep"; capacity: Capacity; deferred: DeferredItem[]; heldBack: HeldBackItem[] }
  | {
      kind: "sweep";
      capacity: Capacity;
      sweep: SweepItem[];
      deferred: DeferredItem[];
      heldBack: HeldBackItem[];
      /** Estimated ETH the sweep brings (oracle prices, before losses); null when an asset could not be priced. */
      expectedEth: bigint | null;
      /** True when available plus the expected sweep stays under the target; null when unknown. */
      partial: boolean | null;
    };

const max = (a: bigint, b: bigint) => (a > b ? a : b);

/**
 * Null until `referenceCaseCostEth` is configured: the demand raises the trigger of a configured refill, it never
 * stands in for the launch gate.
 */
export function capacityOf(availableNative: bigint, settings: PairRefillSettings, demandWei = 0n): Capacity | null {
  const cost = settings.referenceCaseCostWei;
  if (cost === null || cost <= 0n) return null;
  const lowWater = cost * BigInt(settings.lowWaterCases);
  const normalTarget = cost * BigInt(settings.targetCases);
  const demand = max(demandWei, 0n);
  const margin = max(normalTarget - lowWater, 0n);
  return {
    availableNative,
    lowWater,
    demandWei: demand,
    trigger: max(lowWater, demand),
    target: max(normalTarget, demand + margin),
    referenceCaseCost: cost,
    cases: Number((availableNative * 100n) / cost) / 100,
  };
}

/** Strictly below the trigger: the low-water mark, or the HomeGateway's demand when it is higher. */
export function shouldTrigger(capacity: Capacity): boolean {
  return capacity.availableNative < capacity.trigger;
}

export interface PlanInput {
  pairId: PairId;
  settings: PairRefillSettings;
  availableNative: bigint;
  /** The pair's own ForeignGateway balances; nothing of another pair is ever passed in. */
  balances: readonly ForeignGatewayBalance[];
  /** Open claims per claim key (e.g. an operation in attention whose withdrawal is unresolved). */
  openClaims: ReadonlyMap<string, bigint>;
  /** ETH value of an amount of a collected asset at oracle prices; null when unavailable. */
  ethValue: (asset: Asset, amount: bigint) => bigint | null;
  /** The refunds held back per claim key (R9): owed and not yet released; never swept. */
  refundsHeld?: ReadonlyMap<string, bigint>;
  /**
   * The juror fees the refund reserve read per claim key, at the block its refunds were read (R9). The sweep base is
   * the lower of it and `arbitration`, which `balances()` reads at the latest block: an RPC answering `latest` from a
   * node behind that block cannot then sweep a refund the reserve no longer counts. Absent: `arbitration`.
   */
  reserveJurorFees?: ReadonlyMap<string, bigint>;
  /** The HomeGateway's demand published by the dispute lane (D-B); 0 when none. */
  demandWei?: bigint;
  /** Set when the refund reserve could not be read this tick: below the trigger, nothing is swept. */
  sweepBlocked?: string | null;
}

export function arbitrationClaimKey(pairId: PairId, asset: Pick<Asset, "chainId" | "address">): string {
  return foreignGatewayClaimKey(pairId, "arbitration", assetKey(asset));
}

/**
 * What the refunds are held back from (R9): `arbitration` as `balances()` read it, or the refund reserve's
 * `jurorFees` at its own block when that is lower (null for the one-step pair, which reads no juror fees).
 */
export function sweepBase(arbitration: bigint, reserveJurorFees: bigint | null | undefined): bigint {
  return reserveJurorFees !== null && reserveJurorFees !== undefined && reserveJurorFees < arbitration
    ? reserveJurorFees
    : arbitration;
}

export function planRefill(input: PlanInput): RefillPlan {
  if (!input.settings.enabled) return { kind: "not-configured", reason: "refill disabled for this pair" };
  const capacity = capacityOf(input.availableNative, input.settings, input.demandWei ?? 0n);
  if (!capacity) return { kind: "not-configured", reason: "referenceCaseCostEth is not configured" };
  if (!shouldTrigger(capacity)) return { kind: "above-trigger", capacity };
  if (input.sweepBlocked) return { kind: "sweep-blocked", capacity, reason: input.sweepBlocked };
  const sweep: SweepItem[] = [];
  const deferred: DeferredItem[] = [];
  const heldBack: HeldBackItem[] = [];
  for (const balance of input.balances) {
    const claimKey = arbitrationClaimKey(input.pairId, balance.asset);
    const held = input.refundsHeld?.get(claimKey) ?? 0n;
    if (held > 0n) heldBack.push({ asset: { ...balance.asset }, amount: held });
    const base = sweepBase(balance.arbitration, input.reserveJurorFees?.get(claimKey));
    const claimable = base - held - (input.openClaims.get(claimKey) ?? 0n);
    if (claimable <= 0n) continue;
    const minimum = economicMinimum(input.settings, balance.asset.symbol, balance.asset.decimals);
    if (claimable < minimum) {
      deferred.push({ asset: balance.asset, amount: claimable, reason: `under the economic minimum ${minimum}` });
      continue;
    }
    sweep.push({ asset: { ...balance.asset }, amount: claimable, claimKey });
  }
  if (sweep.length === 0) return { kind: "nothing-to-sweep", capacity, deferred, heldBack };
  let expectedEth: bigint | null = 0n;
  for (const item of sweep) {
    const value = input.ethValue(item.asset, item.amount);
    expectedEth = value === null || expectedEth === null ? null : expectedEth + value;
  }
  const partial = expectedEth === null ? null : capacity.availableNative + expectedEth < capacity.target;
  return { kind: "sweep", capacity, sweep, deferred, heldBack, expectedEth, partial };
}
