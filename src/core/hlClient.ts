/**
 * Typed Hyperliquid Info API client. Every method maps 1:1 to a verified Info
 * request type (docs/PHASE0.md). Caching + rate limiting are applied here so
 * tools stay thin. No invented endpoints (hard rule #6).
 */
import type { Config } from "../config.js";
import { TtlLruCache, TTL } from "./cache.js";
import { RateLimiter } from "./rateLimiter.js";
import { postJson } from "./http.js";
import { currentCall, runInCall } from "./callContext.js";
import type {
  MetaAndAssetCtxs,
  PerpMeta,
  L2Book,
  Candle,
  FundingHistoryEntry,
  ClearinghouseState,
  SpotClearinghouseState,
  SpotMetaAndAssetCtxs,
  OpenOrder,
  OrderStatus,
  UserFill,
  Portfolio,
  PredictedFundings,
  PerpDexEntry,
} from "../hl/types.js";

/** Max rows userFillsByTime returns per call (Hyperliquid Info API). */
/**
 * Info request weights from Hyperliquid's rate-limit docs: 2 for a few light
 * requests, 20 for every other one, plus 1 per N items the paged endpoints return.
 */
const WEIGHT_LIGHT = 2;
const WEIGHT_INFO = 20;
const WEIGHT_USER_ROLE = 60;
const ITEMS_PER_WEIGHT = 20;
const CANDLES_PER_WEIGHT = 60;
const MAX_CANDLES = 5_000;

/** One read, all attempts together: a hung Hyperliquid must not keep an agent waiting. */
const READ_DEADLINE_MS = 20_000;

/** An endpoint that charges for what it returns: 1 per `itemsPerWeight` items, of which it returns at most `maxItems`. */
interface Surcharge {
  itemsPerWeight: number;
  maxItems: number;
}

/** Hyperliquid promises only a user's 10,000 most recent fills, however they are paged; it may serve more. */
export const MAX_AVAILABLE_FILLS = 10_000;
const TIME_RANGE_PAGE_LIMIT = 500;
/** Hours of funding one call returns: the newest ones when the window holds more. */
export const MAX_FUNDING_HOURS = 5_000;
/** One more than MAX_FUNDING_HOURS need, to see that nothing follows a full last page. */
const FUNDING_MAX_PAGES = MAX_FUNDING_HOURS / TIME_RANGE_PAGE_LIMIT + 1;
const HOUR_MS = 3_600_000;
export const FILLS_PAGE_LIMIT = 2000;
const FILLS_SURCHARGE: Surcharge = { itemsPerWeight: ITEMS_PER_WEIGHT, maxItems: FILLS_PAGE_LIMIT };
/**
 * Hard bound on paging so one wallet can never monopolize the weight budget.
 * One more than 10,000 / 2,000 pages need: pages overlap by at least one fill.
 */
const FILLS_MAX_PAGES = 11;

/** Oldest first; `truncated` when the window holds older hours than these. */
export interface FundingHistory {
  entries: FundingHistoryEntry[];
  truncated: boolean;
}

export class HyperliquidClient {
  private readonly cache = new TtlLruCache();
  private readonly limiter: RateLimiter;

  constructor(private readonly config: Config) {
    this.limiter = new RateLimiter(config.rateWeightPerMin);
  }

  private async info<T>(body: Record<string, unknown>, weight = WEIGHT_INFO, surcharge?: Surcharge): Promise<T> {
    const call = currentCall();
    // The surcharge is only known once the response is in. Its maximum is held until then: fifty
    // such requests let through together would leave every other client a debt of minutes to wait out.
    const held = surcharge ? Math.floor(surcharge.maxItems / surcharge.itemsPerWeight) : 0;
    await this.limiter.acquire(weight, held);
    let actual = 0;
    try {
      const res = await postJson<T>(this.config.infoBaseUrl, body, {
        timeoutMs: this.config.requestTimeoutMs,
        maxRetries: this.config.maxRetries,
        signal: call.signal,
        deadlineMs: READ_DEADLINE_MS,
        // Hyperliquid weighs every HTTP request, retries included.
        onRetry: (signal) => runInCall({ ...call, signal }, () => this.limiter.acquire(weight)),
      });
      if (surcharge && Array.isArray(res)) actual = Math.floor(res.length / surcharge.itemsPerWeight);
      return res;
    } finally {
      if (actual !== held) this.limiter.charge(actual - held);
    }
  }

  // ---- Metadata / markets ----------------------------------------------------

  metaAndAssetCtxs(): Promise<MetaAndAssetCtxs> {
    return this.cache.getOrLoad("metaAndAssetCtxs", TTL.markets, () =>
      this.info<MetaAndAssetCtxs>({ type: "metaAndAssetCtxs" }),
    );
  }

  perpMeta(): Promise<PerpMeta> {
    return this.cache.getOrLoad("meta", TTL.metadata, () => this.info<PerpMeta>({ type: "meta" }));
  }

  spotMetaAndAssetCtxs(): Promise<SpotMetaAndAssetCtxs> {
    return this.cache.getOrLoad("spotMetaAndAssetCtxs", TTL.markets, () =>
      this.info<SpotMetaAndAssetCtxs>({ type: "spotMetaAndAssetCtxs" }),
    );
  }

  /** Builder-deployed perp dex list (HIP-3). First entry is null (default dex). */
  perpDexs(): Promise<PerpDexEntry[]> {
    return this.cache.getOrLoad("perpDexs", TTL.metadata, () => this.info<PerpDexEntry[]>({ type: "perpDexs" }));
  }

  /** metaAndAssetCtxs scoped to a builder dex. Callers must try/catch — coverage varies. */
  metaAndAssetCtxsForDex(dex: string): Promise<MetaAndAssetCtxs> {
    return this.cache.getOrLoad(`metaAndAssetCtxs:${dex}`, TTL.markets, () =>
      this.info<MetaAndAssetCtxs>({ type: "metaAndAssetCtxs", dex }),
    );
  }

  /** Spot token index of the collateral of the main dex, or of one builder dex (0 = USDC). */
  collateralToken(dex?: string): Promise<number> {
    return this.cache.getOrLoad(`collateral:${dex ?? ""}`, TTL.metadata, async () => {
      // Not through metaAndAssetCtxs(): a load inside a load would queue only in the lane of whoever came first.
      const [meta] = await this.info<MetaAndAssetCtxs>({ type: "metaAndAssetCtxs", ...(dex ? { dex } : {}) });
      return meta.collateralToken ?? 0;
    });
  }

  predictedFundings(): Promise<PredictedFundings> {
    return this.cache.getOrLoad("predictedFundings", TTL.markets, () =>
      this.info<PredictedFundings>({ type: "predictedFundings" }),
    );
  }

  // ---- Per-coin market data --------------------------------------------------

  l2Book(coin: string): Promise<L2Book> {
    return this.cache.getOrLoad(`l2:${coin}`, TTL.orderbook, () =>
      this.info<L2Book>({ type: "l2Book", coin }, WEIGHT_LIGHT),
    );
  }

  candles(coin: string, interval: string, startTime: number, endTime: number): Promise<Candle[]> {
    const key = `candles:${coin}:${interval}:${startTime}:${endTime}`;
    return this.cache.getOrLoad(key, TTL.candles, () =>
      this.info<Candle[]>({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } }, WEIGHT_INFO, {
        itemsPerWeight: CANDLES_PER_WEIGHT,
        maxItems: MAX_CANDLES,
      }),
    );
  }

  fundingHistory(coin: string, startTime: number, endTime?: number): Promise<FundingHistory> {
    const key = `funding:${coin}:${startTime}:${endTime ?? "now"}`;
    return this.cache.getOrLoad(key, TTL.candles, () => this.fetchAllFunding(coin, startTime, endTime));
  }

  /**
   * The newest MAX_FUNDING_HOURS of the window. The endpoint serves the oldest
   * 500 entries after a time, so the first page tells whether older hours exist
   * and the walk then starts where the newest ones begin.
   */
  private async fetchAllFunding(coin: string, startTime: number, endTime?: number): Promise<FundingHistory> {
    const first = await this.fundingPage(coin, startTime, endTime);
    if (first.length < TIME_RANGE_PAGE_LIMIT) return { entries: first, truncated: false };

    const firstEnd = lastTime(first);
    const span = MAX_FUNDING_HOURS * HOUR_MS;
    // More than one step back only for a coin that stopped trading long before the window ends.
    for (let from = (endTime ?? Date.now()) - span; from > firstEnd; from -= span) {
      const newest = await this.walkFunding(coin, from, endTime);
      if (newest.length > 0) return { entries: newest.slice(-MAX_FUNDING_HOURS), truncated: true };
    }
    const all = [...first, ...(await this.walkFunding(coin, firstEnd + 1, endTime))];
    return { entries: all.slice(-MAX_FUNDING_HOURS), truncated: all.length > MAX_FUNDING_HOURS };
  }

  private async walkFunding(coin: string, startTime: number, endTime?: number): Promise<FundingHistoryEntry[]> {
    const all: FundingHistoryEntry[] = [];
    let cursor = startTime;
    for (let page = 0; page < FUNDING_MAX_PAGES; page++) {
      const batch = await this.fundingPage(coin, cursor, endTime);
      all.push(...batch);
      if (batch.length < TIME_RANGE_PAGE_LIMIT) break;
      const last = lastTime(batch);
      if (last < cursor) break;
      cursor = last + 1;
    }
    return all;
  }

  private async fundingPage(coin: string, startTime: number, endTime?: number): Promise<FundingHistoryEntry[]> {
    const body: Record<string, unknown> = { type: "fundingHistory", coin, startTime };
    if (endTime !== undefined) body.endTime = endTime;
    const batch = await this.info<FundingHistoryEntry[]>(body, WEIGHT_INFO, {
      itemsPerWeight: ITEMS_PER_WEIGHT,
      maxItems: TIME_RANGE_PAGE_LIMIT,
    });
    return Array.isArray(batch) ? batch : [];
  }

  // ---- Account state ---------------------------------------------------------

  /** Perp account on the main dex, or on one HIP-3 builder dex. */
  clearinghouseState(user: string, dex?: string): Promise<ClearinghouseState> {
    return this.cache.getOrLoad(`chs:${user.toLowerCase()}:${dex ?? ""}`, TTL.account, () =>
      this.info<ClearinghouseState>({ type: "clearinghouseState", user, ...(dex ? { dex } : {}) }, WEIGHT_LIGHT),
    );
  }

  /** Makes the next reads of this account go to the exchange: an order must not be sized from what it held a few seconds ago. */
  forgetAccount(user: string): void {
    for (const read of ["chs", "spot", "mode", "oo", "fills"]) this.cache.drop(`${read}:${user.toLowerCase()}`);
  }

  /** What became of an order, by its client id. Never cached. */
  orderStatus(user: string, cloid: string): Promise<OrderStatus> {
    return this.info<OrderStatus>({ type: "orderStatus", user, oid: cloid }, WEIGHT_LIGHT);
  }

  /** What kind of account an address is: "user", "agent", "vault", "subAccount" or "missing". */
  userRole(user: string): Promise<{ role?: string } | null> {
    return this.cache.getOrLoad(`role:${user.toLowerCase()}`, TTL.metadata, () =>
      this.info<{ role?: string } | null>({ type: "userRole", user }, WEIGHT_USER_ROLE),
    );
  }

  /** "unifiedAccount", "portfolioMargin", or a mode with separate spot and perp balances. */
  userAbstraction(user: string): Promise<string> {
    return this.cache.getOrLoad(`mode:${user.toLowerCase()}`, TTL.accountMode, () =>
      this.info<string>({ type: "userAbstraction", user }),
    );
  }

  spotClearinghouseState(user: string): Promise<SpotClearinghouseState> {
    return this.cache.getOrLoad(`spot:${user.toLowerCase()}`, TTL.account, () =>
      this.info<SpotClearinghouseState>({ type: "spotClearinghouseState", user }, WEIGHT_LIGHT),
    );
  }

  openOrders(user: string, dex?: string): Promise<OpenOrder[]> {
    return this.cache.getOrLoad(`oo:${user.toLowerCase()}:${dex ?? ""}`, TTL.account, () =>
      this.info<OpenOrder[]>({ type: "frontendOpenOrders", user, ...(dex ? { dex } : {}) }),
    );
  }

  userFills(user: string): Promise<UserFill[]> {
    return this.cache.getOrLoad(`fills:${user.toLowerCase()}`, TTL.account, () =>
      this.info<UserFill[]>({ type: "userFills", user }, WEIGHT_INFO, FILLS_SURCHARGE),
    );
  }

  /**
   * Fills in [startTime, endTime]. The endpoint returns at most
   * FILLS_PAGE_LIMIT rows per call, so an active wallet over a long window is
   * silently truncated unless the window is walked forward — which would make
   * realized-PnL totals (trader stats, score calibration) quietly wrong.
   * Pages until exhausted, bounded by FILLS_MAX_PAGES.
   */
  userFillsByTime(user: string, startTime: number, endTime?: number): Promise<UserFill[]> {
    return this.cache.getOrLoad(`fillsT:${user.toLowerCase()}:${startTime}:${endTime ?? "now"}`, TTL.account, () =>
      this.fetchAllFills(user, startTime, endTime),
    );
  }

  private async fetchAllFills(user: string, startTime: number, endTime?: number): Promise<UserFill[]> {
    const all: UserFill[] = [];
    const seen = new Set<string>();
    let cursor = startTime;

    for (let page = 0; page < FILLS_MAX_PAGES; page++) {
      const body: Record<string, unknown> = { type: "userFillsByTime", user, startTime: cursor, aggregateByTime: false };
      if (endTime !== undefined) body.endTime = endTime;
      const batch = await this.info<UserFill[]>(body, WEIGHT_INFO, FILLS_SURCHARGE);
      if (!Array.isArray(batch) || batch.length === 0) break;

      // Pages overlap on `time`, so dedupe by the fill's unique id.
      for (const f of batch) {
        const id = `${f.tid ?? ""}:${f.hash ?? ""}:${f.time}:${f.coin}:${f.px}:${f.sz}`;
        if (seen.has(id)) continue;
        seen.add(id);
        all.push(f);
      }
      if (batch.length < FILLS_PAGE_LIMIT) break;

      const maxTime = batch.reduce((m, f) => Math.max(m, Number(f.time) || 0), 0);
      // No forward progress (a single millisecond holds a full page) — stop
      // rather than loop on the same window.
      if (maxTime <= cursor) break;
      cursor = maxTime;
    }
    return all;
  }

  /** Account value and PnL history per period; the perp* periods cover perps on every dex. */
  portfolio(user: string): Promise<Portfolio> {
    return this.info<Portfolio>({ type: "portfolio", user });
  }

  /** Raw escape hatch for aggregation tools that need an uncached, custom Info request. */
  rawInfo<T>(body: Record<string, unknown>, weight = WEIGHT_INFO): Promise<T> {
    return this.info<T>(body, weight);
  }
}

function lastTime(entries: FundingHistoryEntry[]): number {
  return entries.reduce((m, e) => Math.max(m, Number(e.time) || 0), 0);
}
