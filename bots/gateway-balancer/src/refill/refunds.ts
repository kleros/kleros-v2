import type { PairConfig } from "../config/schema";
import type { Asset, Hex, JsonValue, Notification } from "../domain";
import type {
  CorePorts,
  ForeignGatewayBalance,
  OwedRefund,
  OwedRefundSet,
  RefundReading,
  RefundReserve,
} from "../ports";
import { arbitrationClaimKey } from "./planner";

/**
 * The refill's hold-back of owed refunds. Each tick it reads the refund reserve for every collected
 * asset at the block `balances()` stamped, then:
 *
 * - **ages** each owed refund: `owedSince` on its dispute row is the bot clock time the refill first saw it owed (set
 *   once, never reset by an update); `refund.holdDays` days later the refund is **released**, no longer held back from
 *   the sweep, with one info notification naming the dispute;
 * - raises the **underfunded** critical when the held (unreleased) refunds exceed the juror fees the ForeignGateway
 *   holds at that block (released refunds do not count), once a day while it lasts;
 * - says whether the sweep may go on: any reading that is not `owed` or `one-step` (the index behind, an unsupported or
 *   unreadable version, a read error) **blocks** it for the whole pair this tick. Only the refill's planning and its
 *   claim step act on that; open operations keep their withdrawal, transfer and deposit steps. A block that lasts is
 *   warned of once (an unsupported or unreadable version at once; the index lag or a read error after an hour).
 *
 * The notifications that fire once keep their state in the `refund:<pair>` and `refund:<pair>:<symbol>` observations,
 * so a restart repeats none of them.
 */

export const DAY_MS = 86_400_000;
/** With the pair's dispute lane on, the index may lag a new dispute by a tick; it warns only once behind this long. */
export const REFUND_INDEX_WARN_AFTER_MS = 3_600_000;
/** A reserve read that throws (an RPC error, a broken read) warns once it has failed every reading this long. */
export const REFUND_ERROR_WARN_AFTER_MS = 3_600_000;
/** The underfunded critical is raised again after this long while it lasts. */
export const REFUND_UNDERFUNDED_REMINDER_MS = DAY_MS;
/** Refunds listed in the `refund:<pair>:<symbol>` observation. */
const LIST_CAP = 20;

export interface HeldRefund extends OwedRefund {
  /** Null when the refund's dispute row is missing or holds another hash: such a refund is never released. */
  owedSince: Date | null;
  releasesAt: Date | null;
  released: boolean;
}

/** One collected asset's refunds at the block of this tick's balances. */
export interface AssetRefunds {
  asset: Asset;
  claimKey: string;
  status: "owed" | "one-step";
  /** Every owed refund, sets (i)-(iii). */
  owed: bigint;
  /** The owed refunds past `holdDays`. */
  released: bigint;
  /** `owed - released`: what the sweep leaves on the ForeignGateway. */
  held: bigint;
  /** `availableFees(token).jurorFees` at the same block; null for the one-step pair. */
  jurorFees: bigint | null;
  refunds: HeldRefund[];
}

/** Why the sweep is blocked this tick. */
export type RefundBlockCode = "index-behind" | "unsupported" | "unreadable" | "error";

export type RefundHold =
  | { kind: "ok"; assets: ReadonlyMap<string, AssetRefunds> }
  | { kind: "blocked"; code: RefundBlockCode; reason: string; assets: ReadonlyMap<string, AssetRefunds> };

interface PairMemory {
  status: string;
  reason: string | null;
  /**
   * The block code last warned about (an unsupported or unreadable version, a lasting index lag, a lasting read
   * error): one warning each until the reading is ok again.
   */
  warned: RefundBlockCode | null;
  behindSince: string | null;
  /** When the readings started to throw; cleared by any reading that does not. */
  errorSince: string | null;
}

interface AssetMemory {
  /**
   * The refunds (`<foreignId>:<hash>`) released at the last `owed` reading: a release not in it is new and notified.
   * Claimed refunds drop out with the next reading. A release brought forward by a lower `holdDays` is notified too.
   */
  releasedKeys: string[];
  underfundedAlertAt: string | null;
}

const SET_TEXT: Record<OwedRefundSet, string> = {
  executed: "executed after its creation failure, the refund not claimed",
  "failure-received": "its creation failure received on the foreign chain, not executed",
  "failure-sent": "its creation failure sent from the home chain, not yet received",
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const json = (value: unknown) => value as JsonValue;
const sameHash = (a: Hex, b: Hex) => a.toLowerCase() === b.toLowerCase();

export interface RefundHoldBackDeps {
  ports: Pick<CorePorts, "journal" | "notifier" | "logger" | "config">;
  pair: PairConfig;
  reserve: RefundReserve;
  /**
   * Whether the pair's refill can sweep at all (enabled, with `referenceCaseCostEth`): without it, nothing is held
   * back from anything, so the warnings that the sweep is held stay silent. Aging, the underfunded critical and the
   * observations go on.
   */
  sweeps: boolean;
}

export class RefundHoldBack {
  constructor(private readonly deps: RefundHoldBackDeps) {}

  private get pairId(): string {
    return this.deps.pair.id;
  }

  private get holdDays(): number {
    return this.deps.ports.config.refund.holdDays;
  }

  private get pairKey(): string {
    return `refund:${this.pairId}`;
  }

  private assetKey(asset: Asset): string {
    return `refund:${this.pairId}:${asset.symbol}`;
  }

  /** Never throws: anything unexpected blocks the sweep (`error`) and leaves open operations alone. */
  async read(balances: readonly ForeignGatewayBalance[], now: Date): Promise<RefundHold> {
    try {
      return await this.evaluate(balances, now);
    } catch (error) {
      this.deps.ports.logger.warn("refund hold-back failed", { pairId: this.pairId, error });
      return {
        kind: "blocked",
        code: "error",
        reason: `refund hold-back failed: ${message(error)}`,
        assets: new Map(),
      };
    }
  }

  private async evaluate(balances: readonly ForeignGatewayBalance[], now: Date): Promise<RefundHold> {
    const pairMemory = await this.pairMemory();
    const assets = new Map<string, AssetRefunds>();
    let block: { code: RefundBlockCode; reason: string } | null = null;
    for (const balance of balances) {
      const claimKey = arbitrationClaimKey(this.pairId, balance.asset);
      const memory = await this.assetMemory(balance.asset);
      let reading: RefundReading | null = null;
      let readError: string | null = null;
      try {
        reading = await this.deps.reserve.owed(this.pairId, balance.asset, balance.atBlock);
      } catch (error) {
        readError = message(error);
        this.deps.ports.logger.warn("refund reserve read failed; the sweep, claims and unsent withdrawals are held", {
          pairId: this.pairId,
          asset: balance.asset.symbol,
          atBlock: balance.atBlock,
          error,
        });
        block ??= { code: "error", reason: `the refund reserve could not be read: ${readError}` };
      }
      let entry: AssetRefunds | null = null;
      if (reading?.status === "owed") {
        entry = await this.age(balance.asset, claimKey, reading, now, memory);
        await this.checkFunding(entry, reading.atBlock, now, memory);
      } else if (reading?.status === "one-step") {
        entry = {
          asset: { ...balance.asset },
          claimKey,
          status: "one-step",
          owed: 0n,
          released: 0n,
          held: 0n,
          jurorFees: null,
          refunds: [],
        };
      } else if (reading) {
        block ??= blockOf(reading);
      }
      if (entry) assets.set(claimKey, entry);
      await this.recordAsset(balance, reading, readError, entry, memory, now);
    }
    await this.warnBlocked(block, pairMemory, now);
    await this.deps.ports.journal.recordObservation(
      this.pairKey,
      json({ ...pairMemory, holdDays: this.holdDays }),
      now
    );
    return block ? { kind: "blocked", ...block, assets } : { kind: "ok", assets };
  }

  /** `owedSince` per refund (set on first sight), released past `holdDays`, one notification per release. */
  private async age(
    asset: Asset,
    claimKey: string,
    reading: Extract<RefundReading, { status: "owed" }>,
    now: Date,
    memory: AssetMemory
  ): Promise<AssetRefunds> {
    const prior = new Set(memory.releasedKeys);
    const holdMs = this.holdDays * DAY_MS;
    const refunds: HeldRefund[] = [];
    const releasedNow: string[] = [];
    for (const refund of reading.refunds) {
      const owedSince = await this.owedSince(refund, now);
      const releasesAt = owedSince === null ? null : new Date(owedSince.getTime() + holdMs);
      const released = releasesAt !== null && now.getTime() >= releasesAt.getTime();
      const key = `${refund.foreignId}:${refund.hash.toLowerCase()}`;
      if (released) releasedNow.push(key);
      if (released && !prior.has(key)) {
        await this.notify({
          severity: "info",
          title: `Refund of dispute #${refund.foreignId} of ${this.pairId} released to the sweep`,
          body:
            `Dispute #${refund.foreignId} (${refund.hash}) owes a refund of ${refund.amount} ${asset.symbol} ` +
            `(smallest unit; ${SET_TEXT[refund.set]}), owed since ${owedSince!.toISOString()}. ` +
            `After ${this.holdDays} days it is ` +
            "no longer held back: the refill may sweep these juror fees, and a later claimRefund may then revert " +
            "InsufficientFees until new fees arrive.",
          dedupKey: `refund:${this.pairId}:${refund.foreignId}:released:${refund.hash}`,
          chainId: asset.chainId,
          action: "None, unless the refund must stay payable: then have the arbitrable claim it before the next sweep.",
        });
      }
      refunds.push({ ...refund, owedSince, releasesAt, released });
    }
    memory.releasedKeys = releasedNow;
    const released = refunds.filter((refund) => refund.released).reduce((sum, refund) => sum + refund.amount, 0n);
    return {
      asset: { ...asset },
      claimKey,
      status: "owed",
      owed: reading.total,
      released,
      held: reading.total - released,
      jurorFees: reading.jurorFees,
      refunds,
    };
  }

  /**
   * The row's `owedSince`, set now when the row has none. A refund whose row is missing or holds another hash (a reorg
   * the dispute lane has not handled yet) gets none: it stays held, never released on a guess.
   */
  private async owedSince(refund: OwedRefund, now: Date): Promise<Date | null> {
    const { journal, logger } = this.deps.ports;
    const row = await journal.getDispute(this.pairId, refund.foreignId);
    if (!row || !sameHash(row.hash, refund.hash)) {
      logger.warn("owed refund without its dispute row; held until the row matches", {
        pairId: this.pairId,
        foreignId: refund.foreignId,
        hash: refund.hash,
        rowHash: row?.hash ?? null,
      });
      return null;
    }
    if (row.owedSince) return row.owedSince;
    return (await journal.updateDispute(this.pairId, refund.foreignId, { owedSince: now })).owedSince;
  }

  /** The held, unreleased refunds above the juror fees: a critical, again daily while it lasts. */
  private async checkFunding(entry: AssetRefunds, atBlock: bigint, now: Date, memory: AssetMemory): Promise<void> {
    if (entry.jurorFees === null || entry.held <= entry.jurorFees) {
      memory.underfundedAlertAt = null;
      return;
    }
    const last = memory.underfundedAlertAt ? Date.parse(memory.underfundedAlertAt) : null;
    if (last !== null && now.getTime() - last < REFUND_UNDERFUNDED_REMINDER_MS) return;
    memory.underfundedAlertAt = now.toISOString();
    const held = entry.refunds.filter((refund) => !refund.released);
    await this.notify({
      severity: "critical",
      title: `Owed refunds of ${this.pairId} exceed its ${entry.asset.symbol} juror fees`,
      body:
        `The ForeignGateway owes ${entry.held} ${entry.asset.symbol} (smallest unit) in refunds held back ` +
        `(${held.length} dispute(s): ${held
          .slice(0, LIST_CAP)
          .map((refund) => `#${refund.foreignId}`)
          .join(", ")}; released refunds not counted) but holds only ${entry.jurorFees} in juror fees at block ` +
        `${atBlock}: claimRefund reverts InsufficientFees for some of them, and the refill sweeps none of these fees.`,
      dedupKey: `refund:${this.pairId}:${entry.asset.symbol}:underfunded`,
      chainId: entry.asset.chainId,
      action:
        "Add juror fees to the ForeignGateway: an overpaid dispute that is never relayed adds them " +
        "(contracts/scripts/veashi/seedJurorFees.ts); new disputes' fees do too. Raised again daily while it lasts.",
    });
  }

  /**
   * One warning per block code until the reading is ok again: at once for an unsupported or unreadable version;
   * for the index behind, at once when the pair's dispute lane (whose probe is the index) is off, else once it has been
   * behind for `REFUND_INDEX_WARN_AFTER_MS`; for a read error (the planning tick also fails, for the scheduler's
   * backoff) once every reading has thrown for `REFUND_ERROR_WARN_AFTER_MS`. A read error does not end a lag of the
   * index, nor the reverse: each keeps its own start.
   */
  private async warnBlocked(
    block: { code: RefundBlockCode; reason: string } | null,
    memory: PairMemory,
    now: Date
  ): Promise<void> {
    memory.status = block?.code ?? "ok";
    memory.reason = block?.reason ?? null;
    if (!block) {
      memory.warned = null;
      memory.behindSince = null;
      memory.errorSince = null;
      return;
    }
    if (block.code === "index-behind") memory.behindSince ??= now.toISOString();
    else if (block.code !== "error") memory.behindSince = null;
    if (block.code === "error") memory.errorSince ??= now.toISOString();
    else memory.errorSince = null;
    if (!this.deps.sweeps) return;
    const laneOn = this.deps.ports.config.dispute.pairs[this.pairId]?.enabled === true;
    const lasted = (since: string | null, bound: number) =>
      since !== null && now.getTime() - Date.parse(since) >= bound;
    const due =
      block.code === "index-behind"
        ? !laneOn || lasted(memory.behindSince, REFUND_INDEX_WARN_AFTER_MS)
        : block.code === "error"
          ? lasted(memory.errorSince, REFUND_ERROR_WARN_AFTER_MS)
          : true;
    if (!due || memory.warned === block.code) return;
    memory.warned = block.code;
    const what: Record<RefundBlockCode, { title: string; action: string }> = {
      unsupported: {
        title: "unsupported gateway version",
        action:
          "Point the pair at gateways of a version the dispute lane accepts (dispute.supportedGatewayVersions, and " +
          "dispute.supportedHomeGatewayVersions for the HomeGateway; fresh proxies), or at the one-step 0.8.0 pair, " +
          "whose reserve is 0.",
      },
      unreadable: {
        title: "gateway version unreadable",
        action: "Check the RPCs of the pair's chains; the version is read again every tick.",
      },
      "index-behind": {
        title: "the refund index is behind",
        action: laneOn
          ? `Check the dispute:${this.pairId}:foreign loop: its probe is the refund index and has been behind ` +
            "for over an hour."
          : `Enable dispute.pairs.${this.pairId} (with homeStartBlock): its probe is the refund index, and the ` +
            "lane is off.",
      },
      error: {
        title: "the refund reserve cannot be read",
        action:
          "Check the RPCs of the pair's chains: every reading has failed for over an hour (see the refund:" +
          `${this.pairId}:<symbol> observations and the logs). The reserve reads at a pinned block, so the RPC must ` +
          "answer block-tagged eth_call at the head and a few blocks back. It is read again every tick.",
      },
    };
    const { title, action } = what[block.code];
    await this.notify({
      severity: "warning",
      title: `Refill ${this.pairId} holds its sweep: ${title}`,
      body:
        `${block.reason}. The refund reserve cannot count the refunds the ForeignGateway owes, so the refill sweeps ` +
        "nothing for this pair while it lasts, and an open refill operation's claim step waits, as does its " +
        "withdrawal while nothing is submitted for it; submitted withdrawals, the transfers and the deposits go on.",
      dedupKey: `refund:${this.pairId}:blocked:${block.code}`,
      action,
    });
  }

  private async recordAsset(
    balance: ForeignGatewayBalance,
    reading: RefundReading | null,
    readError: string | null,
    entry: AssetRefunds | null,
    memory: AssetMemory,
    now: Date
  ): Promise<void> {
    const listed = (entry?.refunds ?? []).slice(0, LIST_CAP).map((refund) => ({
      foreignId: refund.foreignId,
      set: refund.set,
      amount: refund.amount,
      owedSince: refund.owedSince?.toISOString() ?? null,
      releasesAt: refund.releasesAt?.toISOString() ?? null,
      released: refund.released,
    }));
    await this.deps.ports.journal.recordObservation(
      this.assetKey(balance.asset),
      json({
        asset: balance.asset.address,
        chainId: balance.asset.chainId,
        status: reading?.status ?? "error",
        detail: reading && "detail" in reading ? reading.detail : readError,
        atBlock: balance.atBlock,
        homeBlock: reading?.status === "owed" ? reading.homeBlock : null,
        jurorFees: entry?.jurorFees ?? null,
        owed: entry?.owed ?? null,
        released: entry?.released ?? null,
        held: entry?.held ?? null,
        underfunded: entry !== null && entry.jurorFees !== null && entry.held > entry.jurorFees,
        holdDays: this.holdDays,
        count: entry?.refunds.length ?? null,
        refunds: listed,
        ...memory,
      }),
      now
    );
  }

  private async observation(key: string): Promise<Record<string, unknown>> {
    const found = (await this.deps.ports.journal.observations(key)).find((entry) => entry.key === key);
    const value = found?.value;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  }

  private async pairMemory(): Promise<PairMemory> {
    const value = await this.observation(this.pairKey);
    const codes: readonly string[] = ["index-behind", "unsupported", "unreadable", "error"];
    return {
      status: typeof value.status === "string" ? value.status : "ok",
      reason: typeof value.reason === "string" ? value.reason : null,
      warned:
        typeof value.warned === "string" && codes.includes(value.warned) ? (value.warned as RefundBlockCode) : null,
      behindSince: typeof value.behindSince === "string" ? value.behindSince : null,
      errorSince: typeof value.errorSince === "string" ? value.errorSince : null,
    };
  }

  private async assetMemory(asset: Asset): Promise<AssetMemory> {
    const value = await this.observation(this.assetKey(asset));
    return {
      releasedKeys: Array.isArray(value.releasedKeys)
        ? value.releasedKeys.filter((entry): entry is string => typeof entry === "string")
        : [],
      underfundedAlertAt: typeof value.underfundedAlertAt === "string" ? value.underfundedAlertAt : null,
    };
  }

  private notify(notification: Omit<Notification, "pairId">): Promise<void> {
    return this.deps.ports.notifier.notify({ ...notification, pairId: this.pairId });
  }
}

function blockOf(reading: Exclude<RefundReading, { status: "owed" | "one-step" }>): {
  code: RefundBlockCode;
  reason: string;
} {
  switch (reading.status) {
    case "index-behind":
      return { code: "index-behind", reason: `refund index behind: ${reading.detail}` };
    case "unsupported":
      return { code: "unsupported", reason: `unsupported gateway version: ${reading.detail}` };
    case "unreadable":
      return { code: "unreadable", reason: `gateway version unreadable: ${reading.detail}` };
  }
}
