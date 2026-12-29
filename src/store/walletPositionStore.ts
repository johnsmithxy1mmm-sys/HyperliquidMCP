/**
 * Open positions per wallet over time: what makes 1h/24h whale changes
 * comparable wallet by wallet, and the cohort rankable by position size.
 */
import type Database from "better-sqlite3";
import type { WalletPositions } from "../hl/whaleChange.js";

const DAY_MS = 86_400_000;
/** Every snapshot is kept this long (a 24h change needs a dense day), then one per wallet per day. */
const DENSE_MS = 26 * 3_600_000;
const KEEP_MS = 90 * DAY_MS;

export class WalletPositionStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS wallet_positions (
        address   TEXT NOT NULL,
        dex       TEXT NOT NULL,
        at        INTEGER NOT NULL,
        gross_usd REAL NOT NULL,
        positions TEXT NOT NULL,
        PRIMARY KEY (address, dex, at)
      );
      CREATE INDEX IF NOT EXISTS idx_wallet_positions_at ON wallet_positions(at);
    `);
    const columns = db.prepare(`PRAGMA table_info(wallet_positions)`).all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "in_pool")) {
      db.exec(`ALTER TABLE wallet_positions ADD COLUMN in_pool INTEGER NOT NULL DEFAULT 1`);
    }
  }

  /**
   * `dex`: "" for the main dex. An empty `positions` means the wallet holds nothing; never record a failed load.
   * `inPool`: false for a wallet only a caller asked about, whose snapshots are not kept past the dense window.
   */
  record(address: string, dex: string, positions: WalletPositions, at: number, inPool = true): void {
    const gross = Object.values(positions).reduce((sum, p) => sum + p.ntlUsd, 0);
    this.db
      .prepare(`INSERT OR REPLACE INTO wallet_positions (address, dex, at, gross_usd, positions, in_pool) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(address, dex, at, gross, JSON.stringify(positions), inPool ? 1 : 0);
  }

  nearest(address: string, dex: string, targetAt: number, toleranceMs: number): { at: number; positions: WalletPositions } | undefined {
    const row = this.db
      .prepare(
        `SELECT at, positions FROM wallet_positions
         WHERE address = ? AND dex = ? AND at BETWEEN ? AND ?
         ORDER BY ABS(at - ?) ASC LIMIT 1`,
      )
      .get(address, dex, targetAt - toleranceMs, targetAt + toleranceMs, targetAt) as { at: number; positions: string } | undefined;
    return row && { at: row.at, positions: JSON.parse(row.positions) as WalletPositions };
  }

  /** Largest total open notional per wallet on the main dex since `sinceMs`; wallets with no snapshot are absent. */
  peakGross(addresses: string[], sinceMs: number): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT address, MAX(gross_usd) AS peak FROM wallet_positions
         WHERE dex = '' AND at >= ? AND address IN (SELECT value FROM json_each(?))
         GROUP BY address`,
      )
      .all(sinceMs, JSON.stringify(addresses)) as Array<{ address: string; peak: number }>;
    return new Map(rows.map((r) => [r.address, r.peak]));
  }

  /** Past the dense window: thin the pool's snapshots to the first of each UTC day, drop callers' ones and those past retention. */
  prune(now: number): void {
    this.db.prepare(`DELETE FROM wallet_positions WHERE at < ? OR (in_pool = 0 AND at < ?)`).run(now - KEEP_MS, now - DENSE_MS);
    this.db
      .prepare(
        `DELETE FROM wallet_positions WHERE at < ? AND EXISTS (
           SELECT 1 FROM wallet_positions p
           WHERE p.address = wallet_positions.address AND p.dex = wallet_positions.dex
             AND p.at >= wallet_positions.at / ${DAY_MS} * ${DAY_MS} AND p.at < wallet_positions.at)`,
      )
      .run(now - DENSE_MS);
  }
}
