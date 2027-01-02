/**
 * What hl_copy_wallet opened, so that it never touches a position the owner
 * opened: the exchange does not say which order a position came from.
 */
import Database from "better-sqlite3";

/** Sizes are whole lots; this only absorbs float noise. */
const EPSILON = 1e-9;

export class CopyLedger {
  constructor(private readonly db: Database.Database = new Database(":memory:")) {
    // A range, not a size: while an order is unconfirmed the position may be what it was or what was asked for.
    db.exec(`
      CREATE TABLE IF NOT EXISTS copied_positions (
        account TEXT NOT NULL,
        coin    TEXT NOT NULL,
        lo      REAL NOT NULL,
        hi      REAL NOT NULL,
        PRIMARY KEY (account, coin)
      );
    `);
  }

  /** Records that copying may hold any size from zero to the furthest of `sizes` (signed). All zero forgets the coin. */
  set(account: string, coin: string, ...sizes: number[]): void {
    const lo = Math.min(0, ...sizes);
    const hi = Math.max(0, ...sizes);
    if (lo === 0 && hi === 0) {
      this.db.prepare(`DELETE FROM copied_positions WHERE account = ? AND coin = ?`).run(account, coin);
      return;
    }
    this.db.prepare(`INSERT OR REPLACE INTO copied_positions (account, coin, lo, hi) VALUES (?, ?, ?, ?)`).run(account, coin, lo, hi);
  }

  /**
   * True when this position is copying's: one larger than it left, or on the other side, holds something of the owner's.
   * shortcut: a coin closed by hand and opened again smaller between two copies looks copied; tell them apart by fills if it matters.
   */
  owns(account: string, coin: string, szi: number): boolean {
    const row = this.db.prepare(`SELECT lo, hi FROM copied_positions WHERE account = ? AND coin = ?`).get(account, coin) as
      | { lo: number; hi: number }
      | undefined;
    return row !== undefined && szi >= row.lo - EPSILON && szi <= row.hi + EPSILON;
  }

  coins(account: string): string[] {
    return (this.db.prepare(`SELECT coin FROM copied_positions WHERE account = ?`).all(account) as Array<{ coin: string }>).map((r) => r.coin);
  }
}
