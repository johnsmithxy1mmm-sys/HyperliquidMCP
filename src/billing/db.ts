/**
 * SQLite storage for billing: API keys, monthly usage counters, and consumed
 * x402 payment nonces (replay protection). Uses better-sqlite3 (synchronous).
 */
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { TierName } from "./tiers.js";
import { log } from "../logger.js";

export interface KeyRow {
  keyHash: string;
  tier: TierName;
  label: string | null;
  createdAt: number;
  disabled: number;
  /** End of a bought key's term (ms). null = never expires (operator-issued and free keys). */
  expiresAt: number | null;
}

let db: Database.Database | undefined;

export function getDb(path: string): Database.Database {
  if (db) return db;
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch {
    /* dir may already exist */
  }
  db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS api_keys (
      key_hash   TEXT PRIMARY KEY,
      tier       TEXT NOT NULL,
      label      TEXT,
      created_at INTEGER NOT NULL,
      disabled   INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS usage_counters (
      key_hash TEXT NOT NULL,
      period   TEXT NOT NULL,           -- 'YYYY-MM'
      tool     TEXT NOT NULL,
      count    INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (key_hash, period, tool)
    );
    CREATE TABLE IF NOT EXISTS x402_payments (
      payment_id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL
    );
    -- Self-serve free keys. Keyed by a HASHED client fingerprint (never the raw
    -- IP) so one requester holds at most one active free key at a time.
    CREATE TABLE IF NOT EXISTS free_key_grants (
      fingerprint TEXT PRIMARY KEY,
      key_hash    TEXT NOT NULL,
      granted_at  INTEGER NOT NULL,
      grants      INTEGER NOT NULL DEFAULT 1
    );
  `);
  migrateApiKeys(db);
  log.info("billing db ready", { path });
  return db;
}

/**
 * Columns and tables added after the first release, applied to any existing
 * database. Idempotent: it runs on every start.
 */
export function migrateApiKeys(database: Database.Database): void {
  const cols = database.prepare(`PRAGMA table_info(api_keys)`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "expires_at")) {
    database.exec(`ALTER TABLE api_keys ADD COLUMN expires_at INTEGER`);
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS pro_purchases (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      key_hash      TEXT NOT NULL,
      purchased_at  INTEGER NOT NULL,
      days          INTEGER NOT NULL,
      amount_atomic INTEGER NOT NULL,   -- USDC, 6 decimals
      renewed       INTEGER NOT NULL
    );
  `);
}

/** Insert a bought Pro key that runs until `expiresAt`. */
export function grantProKey(database: Database.Database, keyHash: string, expiresAt: number): void {
  database
    .prepare(
      `INSERT INTO api_keys (key_hash, tier, label, created_at, disabled, expires_at) VALUES (?, 'pro', 'pro-x402', ?, 0, ?)`,
    )
    .run(keyHash, Date.now(), expiresAt);
}

/** Remove a bought key whose payment never settled (its raw value was never handed out). */
export function discardProKey(database: Database.Database, keyHash: string): void {
  database.prepare(`DELETE FROM api_keys WHERE key_hash = ? AND label = 'pro-x402'`).run(keyHash);
}

/**
 * Add `termMs` to a key's end (counted from now when it has run out or has no
 * end yet) and make it Pro. Computed in SQL so two renewals that race both
 * count. A free key leaves its self-serve grant, so asking for a new free key
 * later cannot touch the bought one. Returns the new end.
 */
export function extendProKey(database: Database.Database, keyHash: string, termMs: number, now = Date.now()): number {
  const tx = database.transaction(() => {
    const changed = database
      .prepare(
        `UPDATE api_keys SET tier = 'pro', disabled = 0,
           label = CASE WHEN label LIKE '%-bootstrap' THEN label ELSE 'pro-x402' END,
           expires_at = MAX(?, COALESCE(expires_at, 0)) + ?
         WHERE key_hash = ?`,
      )
      .run(now, termMs, keyHash).changes;
    if (changed === 0) throw new Error("the api key no longer exists");
    database.prepare(`DELETE FROM free_key_grants WHERE key_hash = ?`).run(keyHash);
    return (database.prepare(`SELECT expires_at FROM api_keys WHERE key_hash = ?`).get(keyHash) as { expires_at: number }).expires_at;
  });
  return tx();
}

export function recordProPurchase(
  database: Database.Database,
  keyHash: string,
  days: number,
  amountAtomic: number,
  renewed: boolean,
  now = Date.now(),
): void {
  database
    .prepare(`INSERT INTO pro_purchases (key_hash, purchased_at, days, amount_atomic, renewed) VALUES (?, ?, ?, ?, ?)`)
    .run(keyHash, now, days, amountAtomic, renewed ? 1 : 0);
}

export function upsertKey(database: Database.Database, keyHash: string, tier: TierName, label?: string): void {
  database
    .prepare(
      `INSERT INTO api_keys (key_hash, tier, label, created_at, disabled)
       VALUES (?, ?, ?, ?, 0)
       ON CONFLICT(key_hash) DO UPDATE SET tier=excluded.tier, label=excluded.label, disabled=0`,
    )
    .run(keyHash, tier, label ?? null, Date.now());
}

/**
 * Revoke env-provisioned keys that are no longer present in the environment.
 * Only touches rows labeled '%-bootstrap' (keys provisioned from env), so keys
 * added through other channels are never mass-disabled. Returns rows changed.
 */
export function disableMissingBootstrapKeys(database: Database.Database, presentHashes: string[]): number {
  if (presentHashes.length === 0) {
    return database.prepare(`UPDATE api_keys SET disabled=1 WHERE label LIKE '%-bootstrap' AND disabled=0`).run()
      .changes;
  }
  const placeholders = presentHashes.map(() => "?").join(",");
  return database
    .prepare(
      `UPDATE api_keys SET disabled=1
       WHERE label LIKE '%-bootstrap' AND disabled=0 AND key_hash NOT IN (${placeholders})`,
    )
    .run(...presentHashes).changes;
}

export function getKey(database: Database.Database, keyHash: string): KeyRow | undefined {
  const row = database.prepare(`SELECT * FROM api_keys WHERE key_hash = ?`).get(keyHash) as
    | { key_hash: string; tier: TierName; label: string | null; created_at: number; disabled: number; expires_at: number | null }
    | undefined;
  if (!row) return undefined;
  return {
    keyHash: row.key_hash,
    tier: row.tier,
    label: row.label,
    createdAt: row.created_at,
    disabled: row.disabled,
    expiresAt: row.expires_at ?? null,
  };
}

/** Atomically increment and return the new monthly count for (key, tool). */
export function incrementUsage(database: Database.Database, keyHash: string, period: string, tool: string): number {
  const tx = database.transaction(() => {
    database
      .prepare(
        `INSERT INTO usage_counters (key_hash, period, tool, count) VALUES (?, ?, ?, 1)
         ON CONFLICT(key_hash, period, tool) DO UPDATE SET count = count + 1`,
      )
      .run(keyHash, period, tool);
    const row = database
      .prepare(`SELECT COALESCE(SUM(count),0) AS total FROM usage_counters WHERE key_hash = ? AND period = ?`)
      .get(keyHash, period) as { total: number };
    return row.total;
  });
  return tx();
}

/** Undo one incrementUsage (a premium call that then failed); never below zero. */
export function decrementUsage(database: Database.Database, keyHash: string, period: string, tool: string): void {
  database
    .prepare(
      `UPDATE usage_counters SET count = count - 1
       WHERE key_hash = ? AND period = ? AND tool = ? AND count > 0`,
    )
    .run(keyHash, period, tool);
}

export function monthlyTotal(database: Database.Database, keyHash: string, period: string): number {
  const row = database
    .prepare(`SELECT COALESCE(SUM(count),0) AS total FROM usage_counters WHERE key_hash = ? AND period = ?`)
    .get(keyHash, period) as { total: number };
  return row.total;
}

/** Usage-counter ids of keyless trial callers: this prefix plus a hashed IP. Never rows in api_keys. */
export const TRIAL_PREFIX = "trial:";

/**
 * Count one trial call if both the caller's and the server-wide monthly
 * allowance have room. One transaction, so parallel calls cannot overshoot.
 * Returns the caller's new total, or undefined when nothing is left.
 */
export function takeTrialCall(
  database: Database.Database,
  trialId: string,
  period: string,
  tool: string,
  limits: { perCaller: number; total: number },
): number | undefined {
  const tx = database.transaction(() => {
    if (monthlyTotal(database, trialId, period) >= limits.perCaller) return undefined;
    // A key range, not LIKE: it can use the primary key.
    const all = database
      .prepare(
        `SELECT COALESCE(SUM(count),0) AS total FROM usage_counters
         WHERE key_hash >= 'trial:' AND key_hash < 'trial;' AND period = ?`,
      )
      .get(period) as { total: number };
    if (all.total >= limits.total) return undefined;
    return incrementUsage(database, trialId, period, tool);
  });
  return tx.immediate();
}

export function hasPaymentId(database: Database.Database, paymentId: string): boolean {
  return database.prepare(`SELECT 1 FROM x402_payments WHERE payment_id = ?`).get(paymentId) !== undefined;
}

/** Returns true if the payment id is new (and records it); false if already consumed. */
export function consumePaymentId(database: Database.Database, paymentId: string): boolean {
  try {
    database.prepare(`INSERT INTO x402_payments (payment_id, created_at) VALUES (?, ?)`).run(paymentId, Date.now());
    return true;
  } catch {
    return false; // primary-key conflict => replay
  }
}

/**
 * Undo a reservation made by consumePaymentId when the payment turned out not
 * to settle. Only call this when settlement is KNOWN to have failed — releasing
 * on an unknown outcome would re-open the id to a double charge.
 */
export function releasePaymentId(database: Database.Database, paymentId: string): void {
  database.prepare(`DELETE FROM x402_payments WHERE payment_id = ?`).run(paymentId);
}

export interface FreeKeyGrant {
  fingerprint: string;
  keyHash: string;
  grantedAt: number;
  grants: number;
}

export function getFreeKeyGrant(database: Database.Database, fingerprint: string): FreeKeyGrant | undefined {
  const row = database.prepare(`SELECT * FROM free_key_grants WHERE fingerprint = ?`).get(fingerprint) as
    | { fingerprint: string; key_hash: string; granted_at: number; grants: number }
    | undefined;
  return row
    ? { fingerprint: row.fingerprint, keyHash: row.key_hash, grantedAt: row.granted_at, grants: row.grants }
    : undefined;
}

export function countFreeKeyGrants(database: Database.Database): number {
  return (database.prepare(`SELECT COUNT(*) AS c FROM free_key_grants`).get() as { c: number }).c;
}

/**
 * Record a self-serve free key for a fingerprint, replacing any previous one.
 *
 * Re-issuing revokes the old key AND moves its usage counters onto the new
 * hash. Without the transfer, "lose the key, ask again" would be a free quota
 * reset — one requester could mint an unlimited number of 100-call allowances.
 * Atomic so a crash can never leave a live old key beside a fresh counter.
 */
export function recordFreeKeyGrant(
  database: Database.Database,
  fingerprint: string,
  newKeyHash: string,
  now = Date.now(),
): void {
  const tx = database.transaction(() => {
    const prior = getFreeKeyGrant(database, fingerprint);
    if (prior) {
      // Deleted, not disabled: its usage moves to the new key below, so a dead
      // row per re-issue would only grow the table.
      database.prepare(`DELETE FROM api_keys WHERE key_hash = ? AND tier = 'free'`).run(prior.keyHash);
      database.prepare(`UPDATE usage_counters SET key_hash = ? WHERE key_hash = ?`).run(newKeyHash, prior.keyHash);
    }
    database
      .prepare(
        `INSERT INTO free_key_grants (fingerprint, key_hash, granted_at, grants)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(fingerprint) DO UPDATE SET
           key_hash = excluded.key_hash,
           granted_at = excluded.granted_at,
           grants = grants + 1`,
      )
      .run(fingerprint, newKeyHash, now);
  });
  tx();
}
