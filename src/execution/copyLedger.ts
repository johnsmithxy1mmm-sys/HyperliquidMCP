/**
 * What hl_copy_wallet opened, so that it never touches a position the owner
 * opened: the exchange does not say which order a position came from.
 */
import Database from "better-sqlite3";

/** Sizes are whole lots; this only absorbs float noise. */
const EPSILON = 1e-9;

/** How long an order nobody confirmed may still turn up before its coin is traded again. */
const UNCONFIRMED_MS = 60_000;

export class CopyLedger {
  constructor(private readonly db: Database.Database = new Database(":memory:")) {
    // A range, not a size: while an order is unconfirmed the position may be what it was or what was asked for.
    db.exec(`
      CREATE TABLE IF NOT EXISTS copied_positions (
        account TEXT NOT NULL,
        coin    TEXT NOT NULL,
        lo      REAL NOT NULL,
        hi      REAL NOT NULL,
        -- After an unconfirmed order: the position before it, and until when to wait for it.
        before_szi REAL,
        wait_until INTEGER,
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

  /** The last order for this coin was not confirmed: nothing more is sent until it shows, or is surely gone. */
  awaitOrder(account: string, coin: string, before: number): void {
    this.db
      .prepare(`UPDATE copied_positions SET before_szi = ?, wait_until = ? WHERE account = ? AND coin = ?`)
      .run(before, Date.now() + UNCONFIRMED_MS, account, coin);
  }

  /** True while the unconfirmed order may still change the position from `szi`. */
  awaitsOrder(account: string, coin: string, szi: number): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM copied_positions WHERE account = ? AND coin = ? AND wait_until > ? AND abs(before_szi - ?) <= ?`)
        .get(account, coin, Date.now(), szi, EPSILON) !== undefined
    );
  }

  coins(account: string): string[] {
    return (this.db.prepare(`SELECT coin FROM copied_positions WHERE account = ?`).all(account) as Array<{ coin: string }>).map((r) => r.coin);
  }
}
