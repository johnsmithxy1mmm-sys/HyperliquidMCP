/**
 * What a key owns outside the billing tables, and its fate when the key is
 * replaced or removed. Call these inside the transaction that changes the key.
 */
import type Database from "better-sqlite3";
import { HOUSE_SUBJECT } from "../alerts/house.js";
import { ToolError } from "../core/errors.js";
import { FREE_KEY_STEP } from "./tiers.js";

/** Every table with a `subject` column. Each appears with the feature that uses it, so any may be missing. */
const KEY_TABLES = ["alerts", "fired_events", "telegram_links", "telegram_codes", "webhooks"] as const;
type KeyTable = (typeof KEY_TABLES)[number];

/** Rows moved or deleted, per table. */
export type KeyDataCounts = Record<KeyTable, number>;

export function hasTable(db: Database.Database, name: string): boolean {
  return db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) !== undefined;
}

/** SQL condition: the subject in `column` is a working key, or the server's own or local one, which have no key. */
export function liveOwnerSql(column: string): string {
  return `(${column} IN ('${HOUSE_SUBJECT}', 'local') OR EXISTS (SELECT 1 FROM api_keys k WHERE k.key_hash = ${column} AND k.disabled = 0))`;
}

/**
 * Call right before storing something for `subject`: its key may have been
 * replaced while the call waited for the network, and nobody could reach the
 * row then. A database without billing has no keys to check.
 */
export function assertLiveOwner(db: Database.Database, subject: string): void {
  if (!hasTable(db, "api_keys") || db.prepare(`SELECT 1 WHERE ${liveOwnerSql("@subject")}`).get({ subject })) return;
  const nextStep = `repeat the call with your current key, or ${FREE_KEY_STEP}`;
  throw new ToolError(
    "auth_required",
    `Nothing was saved: the API key of this call was replaced or revoked while it ran. Next step: ${nextStep}.`,
    { reason: "invalid_api_key", nextStep },
  );
}

function forEachTable(db: Database.Database, change: (table: KeyTable) => number): KeyDataCounts {
  return Object.fromEntries(KEY_TABLES.map((t) => [t, hasTable(db, t) ? change(t) : 0])) as KeyDataCounts;
}

export function moveKeyData(db: Database.Database, fromHash: string, toHash: string): KeyDataCounts {
  return forEachTable(db, (t) => db.prepare(`UPDATE ${t} SET subject = ? WHERE subject = ?`).run(toHash, fromHash).changes);
}

export function deleteKeyData(db: Database.Database, keyHash: string): KeyDataCounts {
  return forEachTable(db, (t) => db.prepare(`DELETE FROM ${t} WHERE subject = ?`).run(keyHash).changes);
}

/**
 * Switch off (not delete) alerts whose key no longer exists: nobody can read or
 * remove them. The server's own and local (stdio) alerts have no key by design.
 * Run it once the keys from the settings are in the database.
 */
export function disableOrphanAlerts(db: Database.Database): number {
  if (!hasTable(db, "alerts")) return 0;
  return db
    .prepare(
      `UPDATE alerts SET enabled = 0
       WHERE enabled = 1 AND subject NOT IN (?, 'local')
         AND NOT EXISTS (SELECT 1 FROM api_keys k WHERE k.key_hash = alerts.subject)`,
    )
    .run(HOUSE_SUBJECT).changes;
}
