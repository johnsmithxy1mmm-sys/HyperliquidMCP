/**
 * Minimal Polymarket Gamma API client. Fetches active markets and normalizes
 * the fields we need (question, end date, Yes probability, liquidity). Cached
 * briefly; a page that fails is reported, never read as the end of the list.
 */
import type { Config } from "../config.js";
import { TtlLruCache, TTL } from "../core/cache.js";
import { num } from "../core/format.js";
import { abortError, currentCall } from "../core/callContext.js";
import { sourceUnavailable } from "../hl/upstream.js";

export interface PolymarketMarket {
  question: string;
  slug: string;
  endDate: string | undefined;
  yesProb: number | null; // implied probability of the "Yes"/first outcome
  volumeUsd: number;
  liquidityUsd: number;
}

interface RawMarket {
  question?: string;
  slug?: string;
  endDate?: string;
  active?: boolean;
  closed?: boolean;
  outcomes?: string | string[];
  outcomePrices?: string | string[];
  volume?: string | number;
  volumeNum?: number;
  liquidity?: string | number;
  liquidityNum?: number;
}

const cache = new TtlLruCache();
/** Gamma returns at most 100 markets whatever `limit` asks for. */
const GAMMA_PAGE_SIZE = 100;
const GAMMA_MAX_PAGES = 15;

export interface ActiveMarkets {
  markets: PolymarketMarket[];
  /** False when a page after the first one failed: the markets behind it are missing. */
  complete: boolean;
}

export class PolymarketClient {
  constructor(private readonly config: Config) {}

  /**
   * Active, non-closed markets sorted by liquidity (each page cached ~60s).
   *
   * Requested by 24h volume, several pages deep: without an order Gamma returns
   * an arbitrary first page, which need not contain the ladders worth scanning.
   * Throws `upstream_unavailable` when not even the first page loads.
   */
  async activeMarkets(maxMarkets = GAMMA_PAGE_SIZE * GAMMA_MAX_PAGES): Promise<ActiveMarkets> {
    const base = `${this.config.polymarket.gammaUrl.replace(/\/$/, "")}/markets?active=true&closed=false`;
    const raw: RawMarket[] = [];
    let complete = true;
    for (let offset = 0; offset < maxMarkets; offset += GAMMA_PAGE_SIZE) {
      const limit = Math.min(GAMMA_PAGE_SIZE, maxMarkets - offset);
      const url = `${base}&order=volume24hr&ascending=false&limit=${limit}&offset=${offset}`;
      try {
        const page = await cache.getOrLoad(url, TTL.heavyAggregation, () => this.getPage(url));
        raw.push(...page);
        if (page.length < limit) break;
      } catch (err) {
        const unavailable = sourceUnavailable("Polymarket did not answer, so there are no odds to compare with. Try again in a minute.", err);
        if (offset === 0) throw unavailable;
        complete = false;
        break;
      }
    }
    const markets = raw
      .filter((m) => m.closed !== true && m.question)
      .map((m) => this.normalize(m))
      .filter((m): m is PolymarketMarket => m !== null)
      .sort((a, b) => b.liquidityUsd - a.liquidityUsd);
    return { markets, complete };
  }

  private normalize(m: RawMarket): PolymarketMarket | null {
    const outcomes = parseArr(m.outcomes);
    const prices = parseArr(m.outcomePrices);
    // Yes/No binary: first price is the "Yes" implied probability.
    let yesProb: number | null = null;
    if (prices.length >= 1) {
      const idxYes = outcomes.findIndex((o) => /yes/i.test(o));
      const p = num(prices[idxYes >= 0 ? idxYes : 0]);
      yesProb = p > 0 && p <= 1 ? p : null;
    }
    return {
      question: m.question ?? "",
      slug: m.slug ?? "",
      endDate: m.endDate,
      yesProb,
      volumeUsd: num(m.volumeNum ?? m.volume),
      liquidityUsd: num(m.liquidityNum ?? m.liquidity),
    };
  }

  private async getPage(url: string): Promise<RawMarket[]> {
    const { signal } = currentCall();
    const timeout = AbortSignal.timeout(this.config.requestTimeoutMs);
    try {
      const res = await fetch(url, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { accept: "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const page: unknown = await res.json();
      if (!Array.isArray(page)) throw new Error("the answer is not a list of markets");
      return page as RawMarket[];
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      throw err;
    }
  }
}

function parseArr(v: string | string[] | undefined): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}
