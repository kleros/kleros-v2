import { z } from "zod";
import type { AcceptedGatewayVersions } from "../ports";

/**
 * Owned by the dispute lane: which pairs it services and how. `"dispute": {}` parses to the defaults with
 * no pair enabled (no loop, no chain I/O). A pair is serviced only when listed under `pairs` with `enabled: true`.
 * The address regex is local: importing `config/schema` here would be a circular import.
 */

const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "expected a 0x-prefixed 20-byte hex address")
  .transform((value) => value as `0x${string}`);

const positiveInt = z.number().int().positive();
const positiveMs = positiveInt;
/** Gas units; a JSON number (every realistic limit is far below 2^53). */
const gasUnits = positiveInt.transform((value) => BigInt(value));

/**
 * The per-call gas caps: the lane skips a call whose estimate plus the executor's `gasLimitBufferPercent` is above
 * its cap (the soft cap, before any operation is recorded), and the executor refuses to sign above it (`maxGas`, the
 * hard cap), so the two agree. The defaults are generous: measured with KlerosCoreRuler on anvil (see
 * src/dispute/README.md); KlerosCore and a dispute kit cost more, and on Arbitrum gas units include the L1 calldata.
 */
const gasCapsSchema = z
  .object({
    createReceivedDispute: gasUnits.default(3_000_000),
    executeRuling: gasUnits.default(1_000_000),
    sendCreationFailure: gasUnits.default(3_000_000),
  })
  .strict()
  .default({});

const executeRulingSchema = z
  .object({
    /** Reverting attempts before the lane gives a ruling execution up with one warning. */
    maxAttempts: positiveInt.default(5),
    /**
     * `"any"` arbitrable of the pair, or only these (off by default). It covers every `executeRuling`, a received
     * creation failure's included; a row off the list stays `ruled` (`not-allowlisted`) with no notification.
     */
    arbitrables: z.union([z.literal("any"), z.array(address).min(1)]).default("any"),
    /**
     * How often a given-up execution (re-checked for `executed`: someone else may execute it), a parked or refund-owed
     * row (creation failures parked by guard b included), or a ruled row of an arbitrable off `arbitrables` is read
     * again.
     */
    recheckMs: positiveMs.default(21_600_000),
  })
  .strict()
  .default({});

const creationFailureSchema = z
  .object({
    /**
     * Oracle IDs with no home reporter by design (light clients): creation-failure guard b counts them towards the
     * dispute's threshold although `oracles(id).outboundReporter` is zero. Any other oracle with a zero reporter is
     * muted.
     */
    lightClientOracles: z.array(z.number().int().min(0)).default([]),
    /**
     * The bot-clock pre-filter of the deadline: the lane asks the chain (a read-only `sendCreationFailure` simulation)
     * whether `receivedAt + creationTimeout` has passed only from this many seconds before it, by the bot's clock.
     */
    marginSeconds: z.number().int().min(0).default(300),
  })
  .strict()
  .default({});

const backoffSchema = z
  .object({
    /** The wait after the first reverting attempt; doubles per attempt up to `maxMs`. */
    initialMs: positiveMs.default(60_000),
    maxMs: positiveMs.default(3_600_000),
    /**
     * Reverting `createReceivedDispute` or `sendCreationFailure` attempts of one dispute before one warning (never for
     * `executeRuling`, which `executeRuling.maxAttempts` bounds).
     */
    warnAfterAttempts: positiveInt.default(3),
  })
  .strict()
  .default({});

export const pairDisputeConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    /**
     * The first home block the `DisputeReceived` scan reads: the HomeGateway's deployment block. Required when
     * enabled; a later block loses the messages delivered before it (those disputes then wait as `no-message`).
     */
    homeStartBlock: z.number().int().min(0).optional(),
    /** Blocks per `getLogs` call (inclusive range length); providers cap the range. */
    logChunkBlocks: positiveInt.default(10_000),
    /**
     * The scan and the probe read only blocks this deep (the head counts as one, as the executor counts receipts);
     * absent: each chain's own `confirmations`.
     */
    confirmations: positiveInt.optional(),
    /** New foreign dispute IDs the probe reads per tick. */
    maxProbePerTick: positiveInt.default(25),
    /** Per tick and loop: dispute rows read, and `getLogs` chunks scanned. */
    maxReadsPerTick: positiveInt.default(50),
    /** New transactions per tick and loop: each may hold the process-wide tick for the executor's `waitMs`. */
    maxSubmitsPerTick: positiveInt.default(1),
    /**
     * How long a dispute may stay where the bot should move it before the pair's warning lists it, whatever the cause:
     * delivered on the home chain and neither created nor failed this long after `receivedAt`, or ruled on the foreign
     * chain and not executed this long after the lane first saw it ruled. The warning repeats once per notification
     * dedup window while any is listed, and health shows `attention`.
     */
    stallAlertMs: positiveMs.default(3_600_000),
    gasCaps: gasCapsSchema,
    executeRuling: executeRulingSchema,
    creationFailure: creationFailureSchema,
    backoff: backoffSchema,
  })
  .strict()
  .superRefine((pair, ctx) => {
    if (pair.enabled && pair.homeStartBlock === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["homeStartBlock"],
        message: "is required when the pair is enabled: the HomeGateway's deployment block",
      });
    }
    if (pair.backoff.maxMs < pair.backoff.initialMs) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["backoff", "maxMs"], message: "must be at least initialMs" });
    }
  });

export const disputeConfigSchema = z
  .object({
    /**
     * The version gate: both gateways of a pair must report one of these `version()`s (the HomeGateway may also report
     * one of `supportedHomeGatewayVersions`), or the pair's dispute lane stays off.
     */
    supportedGatewayVersions: z.array(z.string().min(1)).min(1).default(["0.9.0"]),
    /**
     * More `version()`s the version gate accepts from the HomeGateway only. The 0.9.3 HomeGateway differs from the
     * 0.9.0 one only in the events of a dispute creation (its `DisputeRequest` carries the external dispute ID hashed
     * with the foreign chain ID and the arbitrable): same storage, functions and messages, so it pairs with the 0.9.0
     * ForeignGateway. No ForeignGateway answers 0.9.3, and one that did would stay refused.
     */
    supportedHomeGatewayVersions: z.array(z.string().min(1)).default(["0.9.3"]),
    /**
     * How long a supported answer of the version gate holds before the lane reads both `version()`s again (a gateway
     * upgraded in place while the bot runs). The gate is also read again before every `sendCreationFailure` submit.
     */
    versionRecheckMs: positiveMs.default(3_600_000),
    /** Per topology pair id; checked against the topology by `createDisputeLoops`. */
    pairs: z.record(z.string().min(1), pairDisputeConfigSchema).default({}),
  })
  .strict()
  .default({});

export type DisputeConfig = z.infer<typeof disputeConfigSchema>;
export type PairDisputeConfig = z.infer<typeof pairDisputeConfigSchema>;

/**
 * What the version gate accepts from each gateway: `supportedGatewayVersions` from both, and
 * `supportedHomeGatewayVersions` from the HomeGateway too. The dispute lane and the refund reserve both read it.
 */
export function acceptedGatewayVersions(
  config: Pick<DisputeConfig, "supportedGatewayVersions" | "supportedHomeGatewayVersions">
): AcceptedGatewayVersions {
  return {
    home: [...new Set([...config.supportedGatewayVersions, ...config.supportedHomeGatewayVersions])],
    foreign: config.supportedGatewayVersions,
  };
}
