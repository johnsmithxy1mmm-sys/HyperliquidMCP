/**
 * Background position snapshots of the candidate wallets, and the whale cohort
 * picked from them: the wallets with the largest open positions of the last 24h.
 *
 * Peak over a day rather than the current size, so a whale that has just closed
 * everything stays in the cohort long enough for its exit to show.
 *
 * The rate limiter is one FIFO shared with paid calls, so wallets are read in
 * small chunks with pauses. Never throws: a missed pass is a gap, not an outage.
 */
import type { ToolContext } from "../tools/registry.js";
import { isAddress } from "../core/format.js";
import { log } from "../logger.js";
import { cohortStrategy, envNum, OPEN_POSITIONS } from "./cohortRefresh.js";
import { positionsOf } from "./whaleChange.js";
import { fetchCohortAccounts } from "./whales.js";

const CHUNK_SIZE = 5;
const CHUNK_PAUSE_MS = 2_000;
const PEAK_WINDOW_MS = 24 * 3_600_000;
/** The cohort changes hourly, not on every snapshot: each change resets the whale alerts. A minute of timer slack. */
const RANK_EVERY_MS = 59 * 60_000;
/** Below this share of loaded wallets the ranking would reflect the outage, not the positions. */
const MIN_LOADED_SHARE = 0.8;

export class WhaleTracker {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private lastRankedAt = -Infinity;

  /** ctx needs only `config`, `hl` and `store`. */
  constructor(
    private readonly ctx: ToolContext,
    private readonly pauseMs = CHUNK_PAUSE_MS,
  ) {}

  /** Snapshot now (once `ready`, the first leaderboard refresh, is done) and then periodically. */
  start(ready: Promise<void> = Promise.resolve()): void {
    // Runs without a wallet source too: on-call snapshots still need pruning.
    if (this.timer) return;
    // At most an hour apart: a 1h change needs a snapshot about that old.
    const periodMs = Math.min(60, Math.max(5, envNum("HL_WHALE_SNAPSHOT_MIN", 15))) * 60_000;
    void ready.then(() => this.runOnce());
    this.timer = setInterval(() => void this.runOnce(), periodMs);
    this.timer.unref?.();
    log.info("whale tracker started", { periodMs });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass over the pool. Exposed for tests. Returns how many wallets were recorded. */
  async runOnce(now = Date.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const { walletPositions } = this.ctx.store;
      const pool = this.pool();
      const startedAt = Date.now();
      let loaded = 0;
      for (let i = 0; i < pool.length; i += CHUNK_SIZE) {
        if (i > 0 && this.pauseMs > 0) await sleep(this.pauseMs);
        // Failed wallets are absent here, so they are never recorded as empty.
        for (const { address, account } of await fetchCohortAccounts(this.ctx, pool.slice(i, i + CHUNK_SIZE))) {
          // A pass takes minutes: date each wallet by its own load.
          walletPositions.record(address, "", positionsOf(account), now + (Date.now() - startedAt));
          loaded++;
        }
      }
      walletPositions.prune(now);
      if (loaded < pool.length) log.warn("whale snapshot incomplete", { loaded, pool: pool.length });
      if (loaded > 0 && loaded >= pool.length * MIN_LOADED_SHARE && now - this.lastRankedAt >= RANK_EVERY_MS) this.rank(pool, now);
      return loaded;
    } catch (err) {
      log.warn("whale snapshot failed", { err: err instanceof Error ? err.message : String(err) });
      return 0;
    } finally {
      this.running = false;
    }
  }

  private pool(): string[] {
    const { config, store } = this.ctx;
    const manual = config.whaleAddresses.filter(isAddress).map((a) => a.toLowerCase());
    if (!config.leaderboardUrl) return [...new Set(manual)];
    // The current cohort too: a whale that closed and withdrew leaves the
    // leaderboard pool, but must stay for the rest of its 24h.
    return [...new Set([...store.cohort.candidates(), ...manual, ...(store.cohort.get()?.addresses ?? [])])];
  }

  private rank(pool: string[], now: number): void {
    if (cohortStrategy() !== OPEN_POSITIONS) return; // CohortRefresher ranks by the leaderboard
    const ranked = [...this.ctx.store.walletPositions.peakGross(pool, now - PEAK_WINDOW_MS)]
      .filter(([, peak]) => peak > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.floor(envNum("HL_COHORT_SIZE", 60)))
      // Equity and PnL are leaderboard figures; this ranking uses neither.
      .map(([address, peak]) => ({ address, accountValue: 0, pnl: 0, rankBy: peak }));
    if (ranked.length === 0) return;
    this.ctx.store.cohort.replace(ranked, OPEN_POSITIONS, now);
    this.lastRankedAt = now;
    log.info("whale cohort ranked", { wallets: ranked.length, pool: pool.length });
  }
}

/** Unref'd: a pending pause must never hold a stdio process open. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}
