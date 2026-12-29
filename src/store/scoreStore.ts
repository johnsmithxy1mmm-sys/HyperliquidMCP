/**
 * Score snapshots + their forward outcomes.
 *
 * Every time a wallet is scored we record (address, score, time). Later a
 * resolver fills in the perp PnL that wallet earned over the forward
 * window. Those pairs are what `calibrate()` needs to answer whether the score
 * has any predictive value — the claim the product currently cannot make.
 *
 * Forward outcome is the change of the wallet's perp PnL history (realized and
 * unrealized) over [ts, ts+horizon], taken from its all-time PnL then and now, NOT equity change: equity moves with deposits and withdrawals, which have
 * nothing to do with trading skill.
 */
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { ScoredOutcome } from "../smartmoney/calibration.js";
import type { TraderProfile } from "../smartmoney/profile.js";
import { log } from "../logger.js";

export interface DueSnapshot {
  id: string;
  address: string;
  ts: number;
  horizonDays: number;
  /** The wallet's all-time perp PnL when scored; null when it could not be read. */
  allTimePnl: number | null;
}

/**
 * How an observation was measured. v1.17.0 started the record over: the score
 * now counts orders instead of partial fills, and the outcome comes from the
 * wallet's PnL history instead of its last 10,000 fills (hours, for an active
 * whale). Older rows ("main", "traded_dexes") stay in the table but are left out
 * of calibration, the daily dedupe, the resolver queue and the reported counts.
 */
export const EQUITY_BASIS = "perp_pnl_history";

/** `attempts` of a snapshot that was given up. */
const ABANDONED_ATTEMPTS = 5;

/**
 * Forward window over which a score's PnL outcome is measured.
 * Shared by the tool and the background sampler: if these ever diverged, the
 * two would write into different horizons and neither sample would fill up.
 */
export const SCORE_HORIZON_DAYS = 30;

export class ScoreStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS score_snapshots (
        id            TEXT PRIMARY KEY,
        address       TEXT NOT NULL,
        score         REAL NOT NULL,
        account_value REAL NOT NULL,
        ts            INTEGER NOT NULL,
        horizon_days  INTEGER NOT NULL,
        resolved_at   INTEGER,
        forward_pnl   REAL
      );
      CREATE INDEX IF NOT EXISTS idx_score_unresolved ON score_snapshots(resolved_at, ts);
      CREATE INDEX IF NOT EXISTS idx_score_addr_ts ON score_snapshots(address, ts);
      CREATE TABLE IF NOT EXISTS trader_profiles (
        address       TEXT NOT NULL,
        lookback_days INTEGER NOT NULL,
        at            INTEGER NOT NULL,
        profile       TEXT NOT NULL,
        PRIMARY KEY (address, lookback_days)
      );
    `);
    // Added after v1.2.0; now only marks the rows that were given up.
    if (!this.hasColumn("attempts")) {
      db.exec(`ALTER TABLE score_snapshots ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`);
    }
    // Added in v1.14.0; existing rows keep "main".
    if (!this.hasColumn("equity_basis")) {
      db.exec(`ALTER TABLE score_snapshots ADD COLUMN equity_basis TEXT NOT NULL DEFAULT 'main'`);
    }
    // Added in v1.17.0: what makes the outcome readable long after the window has
    // ended, and when to ask again about a wallet whose request failed.
    if (!this.hasColumn("all_time_pnl")) db.exec(`ALTER TABLE score_snapshots ADD COLUMN all_time_pnl REAL`);
    if (!this.hasColumn("retry_at")) db.exec(`ALTER TABLE score_snapshots ADD COLUMN retry_at INTEGER`);
    // Enforce the per-(address, day, horizon, basis) dedupe in the schema, not just in
    // the read-then-write in record(): stdio and http can share one DB file.
    try {
      db.exec(`
        DROP INDEX IF EXISTS idx_score_dedupe; -- ignored the basis: an old row blocked today's new one
        CREATE UNIQUE INDEX IF NOT EXISTS idx_score_dedupe_basis
          ON score_snapshots(address, horizon_days, equity_basis, ts / 86400000);
      `);
    } catch {
      // A pre-existing DB may already hold duplicates from the read-then-write
      // path. Dedupe is then best-effort in record(); losing the constraint is
      // not worth refusing to start over.
      log.warn("score_snapshots: could not add dedupe index (existing duplicates)");
    }
  }

  private hasColumn(name: string): boolean {
    const cols = this.db.prepare(`PRAGMA table_info(score_snapshots)`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === name);
  }

  /**
   * Record a scoring observation. Deduped per (address, day, horizon) so
   * repeated tool calls on the same day don't inflate the sample and bias
   * calibration toward whoever gets queried most.
   */
  record(input: {
    address: string;
    score: number;
    accountValue: number;
    horizonDays: number;
    ts?: number;
    allTimePnl?: number | null;
  }): void {
    const ts = input.ts ?? Date.now();
    const dayStart = Math.floor(ts / 86_400_000) * 86_400_000;
    const existing = this.db
      .prepare(
        `SELECT 1 FROM score_snapshots
         WHERE address = ? AND horizon_days = ? AND equity_basis = ? AND ts >= ? AND ts < ?`,
      )
      .get(input.address, input.horizonDays, EQUITY_BASIS, dayStart, dayStart + 86_400_000);
    if (existing) return;

    this.db
      .prepare(
        `INSERT OR IGNORE INTO score_snapshots (id, address, score, account_value, ts, horizon_days, equity_basis, all_time_pnl)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), input.address, input.score, input.accountValue, ts, input.horizonDays, EQUITY_BASIS, input.allTimePnl ?? null);
  }

  /**
   * Snapshots whose horizon has elapsed and that still need an outcome.
   *
   * Rows never tried go first, then those deferred the longest ago: the queue
   * is drained with a small limit per tick, and in order of age alone one
   * address that keeps failing would hold its head and starve the others.
   */
  due(limit = 10, now = Date.now()): DueSnapshot[] {
    const rows = this.db
      .prepare(
        `SELECT id, address, ts, horizon_days, all_time_pnl FROM score_snapshots
         WHERE resolved_at IS NULL AND attempts < ? AND equity_basis = ? AND (ts + horizon_days * 86400000) <= ?
           AND (retry_at IS NULL OR retry_at <= ?)
         ORDER BY retry_at ASC, ts ASC LIMIT ?`,
      )
      .all(ABANDONED_ATTEMPTS, EQUITY_BASIS, now, now, limit) as Array<{
      id: string;
      address: string;
      ts: number;
      horizon_days: number;
      all_time_pnl: number | null;
    }>;
    return rows.map((r) => ({ id: r.id, address: r.address, ts: r.ts, horizonDays: r.horizon_days, allTimePnl: r.all_time_pnl }));
  }

  /** Leave a row whose outcome could not be read alone until `retryAt`. */
  defer(id: string, retryAt: number): void {
    this.db.prepare(`UPDATE score_snapshots SET retry_at = ? WHERE id = ?`).run(retryAt, id);
  }

  /** Give up on a row whose outcome can never be known. */
  abandon(id: string): void {
    this.db.prepare(`UPDATE score_snapshots SET attempts = ? WHERE id = ?`).run(ABANDONED_ATTEMPTS, id);
  }

  /** Keep a wallet's latest profile, so a paid call need not fetch its fills again. */
  saveProfile(profile: TraderProfile, lookbackDays: number, at = Date.now()): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO trader_profiles (address, lookback_days, at, profile) VALUES (?, ?, ?, ?)`)
      .run(profile.address, lookbackDays, at, JSON.stringify(profile));
  }

  /** Stored profile for exactly this lookback, taken at or after `since`. */
  getProfile(address: string, lookbackDays: number, since: number): { profile: TraderProfile; at: number } | undefined {
    const row = this.db
      .prepare(`SELECT at, profile FROM trader_profiles WHERE address = ? AND lookback_days = ? AND at >= ?`)
      .get(address, lookbackDays, since) as { at: number; profile: string } | undefined;
    return row && { profile: JSON.parse(row.profile) as TraderProfile, at: row.at };
  }

  /**
   * Whether a sample already exists for the given UTC day and horizon.
   *
   * Lets the background sampler be idempotent across restarts: a server that
   * reboots five times in a day must not re-walk the whole cohort five times
   * (the rows would be deduped anyway, but the API calls would not).
   */
  hasSampleForDay(horizonDays: number, ts = Date.now()): boolean {
    const dayStart = Math.floor(ts / 86_400_000) * 86_400_000;
    const row = this.db
      .prepare(
        `SELECT 1 FROM score_snapshots
         WHERE horizon_days = ? AND equity_basis = ? AND ts >= ? AND ts < ? LIMIT 1`,
      )
      .get(horizonDays, EQUITY_BASIS, dayStart, dayStart + 86_400_000);
    return row !== undefined;
  }

  /** Observations given up: their outcome can no longer be read. */
  abandoned(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM score_snapshots WHERE resolved_at IS NULL AND attempts >= ? AND equity_basis = ?`)
      .get(ABANDONED_ATTEMPTS, EQUITY_BASIS) as { n: number };
    return row.n;
  }

  setOutcome(id: string, forwardPnl: number, resolvedAt = Date.now()): void {
    this.db
      .prepare(`UPDATE score_snapshots SET forward_pnl = ?, resolved_at = ? WHERE id = ?`)
      .run(forwardPnl, resolvedAt, id);
  }

  /**
   * Resolved (score, outcome) pairs for calibration. The outcome is a return on
   * the account value at sampling time: the score rewards account size, so raw
   * USD PnL would correlate with it through size alone.
   */
  outcomes(limit = 5000): ScoredOutcome[] {
    const rows = this.db
      .prepare(
        `SELECT address, ts, horizon_days, score, forward_pnl, account_value FROM score_snapshots
         WHERE resolved_at IS NOT NULL AND forward_pnl IS NOT NULL AND account_value > 0 AND equity_basis = ?
         ORDER BY address, ts ASC`,
      )
      .all(EQUITY_BASIS) as Array<{ address: string; ts: number; horizon_days: number; score: number; forward_pnl: number; account_value: number }>;
    // The sampler scores the same wallets daily over a 30-day forward window,
    // so consecutive rows of one wallet share almost all of their outcome and
    // would inflate n (and shrink the p-value) without adding evidence. Keep,
    // per wallet, only rows whose forward windows do not overlap.
    const kept: typeof rows = [];
    let lastAddress = "";
    let windowEnd = -Infinity;
    for (const r of rows) {
      if (r.address !== lastAddress) {
        lastAddress = r.address;
        windowEnd = -Infinity;
      }
      if (r.ts < windowEnd) continue;
      kept.push(r);
      windowEnd = r.ts + r.horizon_days * 86_400_000;
    }
    return kept
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit)
      .map((r) => ({ score: r.score, forwardReturn: r.forward_pnl / r.account_value }));
  }

  counts(): { total: number; resolved: number; pending: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN resolved_at IS NOT NULL THEN 1 ELSE 0 END) AS resolved
         FROM score_snapshots WHERE equity_basis = ?`,
      )
      .get(EQUITY_BASIS) as { total: number; resolved: number | null };
    const resolved = row.resolved ?? 0;
    return { total: row.total, resolved, pending: row.total - resolved };
  }
}
