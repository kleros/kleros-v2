import type { Clock, Logger } from "../../ports";
import type { CoingeckoProviderConfig } from "../config";
import { errorDetail, type PriceProvider, type ProviderObservation } from "./types";

const DECIMAL = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/** A non-negative decimal (JSON number text, exponent allowed) scaled to 1e18, floored. */
export function decimalToE18(text: string): bigint {
  const match = DECIMAL.exec(text);
  if (!match) throw new Error(`not a non-negative decimal: ${text}`);
  const digits = `${match[1]}${match[2] ?? ""}`;
  const shift = 18 - (match[2]?.length ?? 0) + Number(match[3] ?? 0);
  return shift >= 0 ? BigInt(digits) * 10n ** BigInt(shift) : BigInt(digits) / 10n ** BigInt(-shift);
}

/** One request's outcome, shared by every caller that waited on it. */
type Fetched = { kind: "body"; body: unknown } | { kind: "error"; detail: string };

/**
 * CoinGecko `/api/v3/simple/price` through `ports.fetch`. The API key (optional) is read from the environment
 * variable named in the configuration and only ever placed in the request header: never logged or reported.
 *
 * Rate limits: every configured coin id is fetched in one request, concurrent callers share it, and the response is
 * served for `cacheSeconds`. After a failed request (any HTTP error, a body that is not JSON or names no configured
 * coin, a network failure) it sends nothing for `backoffSeconds`, doubling up to `maxBackoffSeconds` (a longer
 * `Retry-After` wins, a shorter one never shortens the wait), and serves the last good response meanwhile; each
 * coin's own `last_updated_at` still decides `stale`.
 */
export class CoingeckoProvider implements PriceProvider {
  readonly id = "coingecko";
  readonly family = "coingecko";
  private cached?: { fetchedAtMs: number; body: unknown };
  private inflight?: Promise<Fetched>;
  private backoffUntilMs = 0;
  private lastBackoffSeconds = 0;
  /** The cause of the current quiet period, repeated in every observation it answers. */
  private lastFailure = "";

  constructor(
    readonly source: string,
    private readonly config: Pick<CoingeckoProviderConfig, "baseUrl" | "coinIds" | "apiKeyEnv" | "apiKeyHeader"> &
      Partial<Pick<CoingeckoProviderConfig, "cacheSeconds" | "backoffSeconds" | "maxBackoffSeconds">>,
    private readonly freshnessSeconds: number,
    private readonly deps: { fetch: typeof globalThis.fetch; clock: Clock; logger: Logger; env: NodeJS.ProcessEnv }
  ) {}

  async observe(base: string): Promise<ProviderObservation> {
    const coinId = this.config.coinIds[base];
    if (!coinId) return { kind: "error", ...this.tag(base), detail: `no CoinGecko coin id for ${base}` };
    const now = this.deps.clock.now().getTime();
    const age = this.cached ? now - this.cached.fetchedAtMs : -1;
    // A clock that moved backwards (age < 0) expires the cache instead of extending it.
    if (this.cached && age >= 0 && age < (this.config.cacheSeconds ?? 60) * 1000) {
      return this.parse(base, coinId, this.cached.body);
    }
    const quiet = this.backoffUntilMs - now;
    if (quiet > 0 && quiet <= this.maxBackoffSeconds() * 1000) {
      return this.cachedOr(base, coinId, `${this.lastFailure}: next request in ${Math.ceil(quiet / 1000)}s`);
    }
    this.inflight ??= this.request().finally(() => {
      this.inflight = undefined;
    });
    const fetched = await this.inflight;
    if (fetched.kind === "body") return this.parse(base, coinId, fetched.body);
    return this.cachedOr(base, coinId, fetched.detail);
  }

  /** The cached response (freshness still applies to each coin) or, with none, an error with `detail`. */
  private cachedOr(base: string, coinId: string, detail: string): ProviderObservation {
    if (this.cached) return this.parse(base, coinId, this.cached.body);
    return { kind: "error", ...this.tag(base), detail };
  }

  private async request(): Promise<Fetched> {
    const url = new URL("/api/v3/simple/price", this.config.baseUrl);
    url.searchParams.set("ids", [...new Set(Object.values(this.config.coinIds))].join(","));
    url.searchParams.set("vs_currencies", "usd");
    url.searchParams.set("include_last_updated_at", "true");
    url.searchParams.set("precision", "full");
    const headers: Record<string, string> = { accept: "application/json" };
    const key = this.config.apiKeyEnv ? this.deps.env[this.config.apiKeyEnv] : undefined;
    if (key) headers[this.config.apiKeyHeader] = key;
    let response: Response;
    try {
      response = await this.deps.fetch(url.toString(), { headers });
    } catch (error) {
      // Redact before truncating, so a key cut at the truncation boundary cannot survive as a partial prefix.
      return this.fail(errorDetail(redact(error instanceof Error ? error.message : String(error), key)), undefined);
    }
    if (!response.ok) {
      const retryAfter = retryAfterSeconds(response.headers.get("retry-after"), this.deps.clock.now());
      return this.fail(`HTTP ${response.status} from CoinGecko`, retryAfter);
    }
    let body: unknown;
    try {
      body = JSON.parse(await response.text());
    } catch {
      return this.fail("malformed CoinGecko response: not JSON", undefined);
    }
    // A body without any configured coin (an error object, `{}`, a CDN page in JSON) never replaces a good one.
    const ids = Object.values(this.config.coinIds);
    if (!body || typeof body !== "object" || !ids.some((id) => id in (body as object))) {
      return this.fail("malformed CoinGecko response: no configured coin", undefined);
    }
    this.cached = { fetchedAtMs: this.deps.clock.now().getTime(), body };
    this.lastBackoffSeconds = 0;
    return { kind: "body", body };
  }

  /** Records a failed request: starts or doubles the quiet period, logs it, and returns the error with its wait. */
  private fail(detail: string, retryAfter: number | undefined): Fetched {
    const wait = this.backOff(retryAfter);
    this.lastFailure = detail;
    this.deps.logger.warn("coingecko request failed", { source: this.source, detail, nextRequestInSeconds: wait });
    return { kind: "error", detail: `${detail}: next request in ${wait}s` };
  }

  /**
   * Starts (or doubles) the quiet period and returns its length in seconds. A `Retry-After` can lengthen the wait,
   * never shorten it: a zero or past value still doubles.
   */
  private backOff(retryAfter: number | undefined): number {
    const max = this.maxBackoffSeconds();
    const first = Math.min(this.config.backoffSeconds ?? 60, max);
    const doubled = this.lastBackoffSeconds > 0 ? Math.min(this.lastBackoffSeconds * 2, max) : first;
    const wait = Math.min(Math.max(retryAfter ?? 0, doubled), max);
    this.lastBackoffSeconds = wait;
    this.backoffUntilMs = this.deps.clock.now().getTime() + wait * 1000;
    return wait;
  }

  private maxBackoffSeconds(): number {
    return this.config.maxBackoffSeconds ?? 600;
  }

  private tag(base: string): { source: string; family: string; base: string } {
    return { source: this.source, family: this.family, base };
  }

  private malformed(base: string, why: string): ProviderObservation {
    return { kind: "error", ...this.tag(base), detail: `malformed CoinGecko response: ${why}` };
  }

  private parse(base: string, coinId: string, body: unknown): ProviderObservation {
    const malformed = (why: string): ProviderObservation => this.malformed(base, why);
    const entry = (body as Record<string, unknown> | null)?.[coinId] as Record<string, unknown> | undefined;
    if (!entry || typeof entry !== "object") return malformed(`no entry for ${coinId}`);
    const usd = entry.usd;
    const updatedAt = entry.last_updated_at;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return malformed("usd is not a positive number");
    if (typeof updatedAt !== "number" || !Number.isInteger(updatedAt)) return malformed("no last_updated_at");
    const priceE18 = decimalToE18(String(usd));
    const observedAt = new Date(updatedAt * 1000);
    const ageSeconds = (this.deps.clock.now().getTime() - observedAt.getTime()) / 1000;
    if (ageSeconds > this.freshnessSeconds) {
      return {
        kind: "stale",
        ...this.tag(base),
        priceE18,
        observedAt,
        detail: `updated ${Math.round(ageSeconds)}s ago, freshness limit ${this.freshnessSeconds}s`,
      };
    }
    return { kind: "price", ...this.tag(base), priceE18, observedAt };
  }
}

/** `Retry-After` as seconds: a delta in seconds or an HTTP date; undefined when absent or unreadable. */
function retryAfterSeconds(header: string | null, now: Date): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now.getTime()) / 1000));
}

function redact(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}
