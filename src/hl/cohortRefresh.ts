/**
 * Background leaderboard refresher: the pool of candidate wallets, and the
 * cohort itself when the operator picked a leaderboard strategy. By default
 * WhaleTracker picks the cohort from the pool by open positions.
 *
 * IMPORTANT — source honesty: Hyperliquid's documented Info API has no
 * leaderboard endpoint (see docs/PHASE0.md). The only practical source is the
 * public stats endpoint the web app uses, which is UNDOCUMENTED and may change
 * or disappear. It is therefore opt-in via HL_LEADERBOARD_URL, and every
 * failure degrades to the manually configured HL_WHALE_ADDRESSES rather than
 * inventing data.
 */
import type { Config } from "../config.js";
import type { CohortStore } from "../store/cohortStore.js";
import { candidatePool, rankCohort, type CohortStrategy, type RawLeaderboardRow } from "./cohortRank.js";
import { log } from "../logger.js";

const LEADERBOARD_STRATEGIES = ["accountValue", "pnlMonth", "pnlAllTime"] as const;
/** Default strategy: the wallets with the largest open positions (ranked by WhaleTracker). */
export const OPEN_POSITIONS = "openPositions";

/** HL_COHORT_STRATEGY. An unknown value falls back to the default, loudly. */
export function cohortStrategy(): CohortStrategy | typeof OPEN_POSITIONS {
  const raw = (process.env.HL_COHORT_STRATEGY ?? "").trim();
  const known = LEADERBOARD_STRATEGIES.find((s) => s === raw);
  if (!known && raw && raw !== OPEN_POSITIONS) log.warn(`invalid HL_COHORT_STRATEGY; using ${OPEN_POSITIONS}`, { raw });
  return known ?? OPEN_POSITIONS;
}

export function envNum(name: string, def: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
}

/** HL_WHALE_SNAPSHOT_MIN. At most an hour apart: a 1h change needs a snapshot about that old. */
export function snapshotPeriodMin(): number {
  return Math.min(60, Math.max(5, envNum("HL_WHALE_SNAPSHOT_MIN", 15)));
}

/** The leaderboard is about 40 MB: far more than HL_REQUEST_TIMEOUT_MS allows for. */
const DOWNLOAD_TIMEOUT_MS = 60_000;
/** After a failure, doubling up to the cap. Without a first download there is no cohort at all, so not an hour. */
const RETRY_MS = 2 * 60_000;
const MAX_RETRY_MS = 15 * 60_000;
/** Failures in a row after which waiting for the leaderboard stops making sense. */
const DOWN_AFTER_FAILURES = 3;

export class CohortRefresher {
  private timer: NodeJS.Timeout | undefined;
  private started = false;
  private running = false;
  private failures = 0;
  private onLateLoad: (() => void) | undefined;

  constructor(
    private readonly config: Config,
    private readonly store: CohortStore,
    private readonly retryMs = RETRY_MS,
  ) {}

  /**
   * Start periodic refresh; resolves after the first attempt. `onLateLoad` runs when that one failed and a
   * retry has loaded the leaderboard. No-op when no leaderboard URL is configured.
   */
  async start(onLateLoad?: () => void): Promise<void> {
    if (this.started || !this.config.leaderboardUrl) return;
    this.started = true;
    // Hourly by default: the leaderboard moves slowly and the endpoint is
    // unofficial — no reason to hammer it.
    const periodMs = Math.max(15 * 60_000, envNum("HL_COHORT_REFRESH_MIN", 60) * 60_000);
    log.info("cohort refresher started", { periodMs, url: this.config.leaderboardUrl });
    if (!(await this.cycle(periodMs))) this.onLateLoad = onLateLoad;
  }

  /** Refresh, then schedule the next one: a period away, or soon after a failure. */
  private async cycle(periodMs: number): Promise<boolean> {
    const loaded = (await this.refresh()) > 0;
    if (this.started) {
      this.timer = setTimeout(() => void this.cycle(periodMs), loaded ? periodMs : Math.min(MAX_RETRY_MS, this.retryMs * 2 ** (this.failures - 1)));
      this.timer.unref?.();
    }
    if (loaded) {
      this.onLateLoad?.();
      this.onLateLoad = undefined;
    }
    return loaded;
  }

  stop(): void {
    this.started = false;
    clearTimeout(this.timer);
  }

  /** One refresh pass. Returns how many wallets were stored (0 on failure). */
  async refresh(): Promise<number> {
    if (this.running || !this.config.leaderboardUrl) return 0;
    this.running = true;
    const stored = await this.download(this.config.leaderboardUrl);
    this.running = false;
    this.failures = stored > 0 ? 0 : this.failures + 1;
    this.store.leaderboardDown = this.failures >= DOWN_AFTER_FAILURES;
    return stored;
  }

  private async download(url: string): Promise<number> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      if (!res.ok) {
        log.warn("cohort refresh: bad status", { status: res.status });
        return 0;
      }
      const body = (await res.json()) as { leaderboardRows?: RawLeaderboardRow[] } | RawLeaderboardRow[];
      const rows: RawLeaderboardRow[] = Array.isArray(body) ? body : (body.leaderboardRows ?? []);
      if (rows.length === 0) {
        log.warn("cohort refresh: empty leaderboard payload");
        return 0;
      }

      const minAccountValue = envNum("HL_COHORT_MIN_EQUITY", 50_000);
      const pool = candidatePool(rows, minAccountValue);
      if (pool.length === 0) {
        log.warn("cohort refresh: nothing passed filters", { rows: rows.length });
        return 0;
      }
      this.store.replaceCandidates(pool);

      const strategy = cohortStrategy();
      if (strategy === OPEN_POSITIONS) {
        log.info("whale candidates refreshed", { wallets: pool.length, fromRows: rows.length });
        return pool.length;
      }
      const ranked = rankCohort(rows, { strategy, topN: envNum("HL_COHORT_SIZE", 60), minAccountValue });
      this.store.replace(ranked, strategy);
      log.info("cohort refreshed", { wallets: ranked.length, strategy, fromRows: rows.length });
      return ranked.length;
    } catch (err) {
      // Never throw: a stale or manual cohort is better than a broken tool.
      log.warn("cohort refresh failed", { err: err instanceof Error ? err.message : String(err) });
      return 0;
    } finally {
      clearTimeout(timer);
    }
  }
}
