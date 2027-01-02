/** Free keys do not run out for good: idle ones are released at the ceiling, and one network cannot take them all. */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { Config } from "../src/config.js";
import { getDb } from "../src/billing/db.js";
import { BillingService } from "../src/billing/service.js";
import { AlertStore } from "../src/store/alertStore.js";
import { TelegramStore } from "../src/telegram/store.js";
import { requestFreeKey } from "../src/tools/free/requestFreeKey.js";
import type { ToolContext } from "../src/tools/registry.js";
import { WebhookStore } from "../src/webhook/webhooks.js";

const dbPath = join(mkdtempSync(join(tmpdir(), "hypersignal-ceiling-")), "test.db");
// A database from 1.17: the grants table without the network column.
const old = new Database(dbPath);
old.exec(`CREATE TABLE free_key_grants (fingerprint TEXT PRIMARY KEY, key_hash TEXT NOT NULL, granted_at INTEGER NOT NULL, grants INTEGER NOT NULL DEFAULT 1);
          INSERT INTO free_key_grants VALUES ('from-1.17', 'key-1.17', 1, 3);`);
old.close();
const config = { dbPath, x402: { enabled: false } } as unknown as Config;
const db = getDb(dbPath);
const kept117 = db.prepare(`SELECT grants FROM free_key_grants WHERE fingerprint = 'from-1.17'`).pluck().get();
const alerts = new AlertStore(db);
const telegram = new TelegramStore(db);
const webhooks = new WebhookStore(db);
const billing = new BillingService(config);
const FIRST_OF_MARCH = Date.UTC(2027, 2, 1, 0, 5);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("a grants table from 1.17 opens and keeps its rows", () => {
  assert.equal(kept117, 3);
});

function grant(name: string, grantedAt: number, label = "self-serve", tier = "free") {
  db.prepare(`INSERT INTO api_keys (key_hash, tier, label, created_at) VALUES (?, ?, ?, ?)`).run(name, tier, label, grantedAt);
  db.prepare(`INSERT INTO free_key_grants (fingerprint, key_hash, granted_at) VALUES (?, ?, ?)`).run(`fp-${name}`, name, grantedAt);
}
const called = (name: string, period: string, count = 1) => db.prepare(`INSERT INTO usage_counters VALUES (?, ?, 'hl_test', ?)`).run(name, period, count);
const left = () => db.prepare(`SELECT key_hash FROM free_key_grants WHERE key_hash NOT LIKE 'busy-%' ORDER BY key_hash`).pluck().all();
const code = (expected: string) => (err: any) => err.code === expected;

/** 5,000 grants: `special` ones, the rest used this month. */
function full(special: number) {
  db.transaction(() => {
    for (let i = 0; i < 5_000 - special; i++) {
      grant(`busy-${i}`, Date.UTC(2026, 11, 1));
      called(`busy-${i}`, "2027-03");
    }
  })();
}

beforeEach(() => {
  for (const t of ["api_keys", "free_key_grants", "usage_counters", "alerts", "fired_events", "telegram_links", "webhooks"]) db.exec(`DELETE FROM ${t}`);
});

test("at the ceiling only keys idle since the month before last are released, with their data", () => {
  const long = Date.UTC(2026, 11, 1);
  grant("idle", long);
  alerts.create("idle", "price_move", { coin: "BTC" }, 60);
  grant("refunded", long);
  called("refunded", "2027-02", 0); // every call failed and was given back
  grant("last-january", Date.UTC(2027, 0, 31, 23, 59));
  grant("this-february", Date.UTC(2027, 1, 1));
  grant("used-in-february", long);
  called("used-in-february", "2027-02");
  grant("used-in-january", long);
  called("used-in-january", "2027-01");
  grant("has-telegram", long);
  telegram.link("has-telegram", "42");
  grant("has-webhook", long);
  webhooks.set("has-webhook", "https://hook.test/x");
  grant("bought-pro", long, "pro-x402", "pro");
  grant("configured", long, "free-bootstrap");
  full(10);

  const { rawKey } = billing.issueFreeKey("newcomer", FIRST_OF_MARCH);

  const kept = ["bought-pro", "configured", "has-telegram", "has-webhook", "this-february", "used-in-february"];
  assert.deepEqual(left(), [...kept, sha(rawKey)].sort());
  assert.deepEqual(alerts.list("idle"), []);
  assert.equal(db.prepare(`SELECT COUNT(*) FROM api_keys WHERE key_hash IN ('idle', 'refunded')`).pluck().get(), 0);
});

test("below the ceiling nothing is released, and at a ceiling of live keys the refusal says so", () => {
  grant("idle", Date.UTC(2026, 11, 1));
  billing.issueFreeKey("newcomer", FIRST_OF_MARCH);
  assert.ok(left().includes("idle"));

  db.exec(`DELETE FROM free_key_grants; DELETE FROM api_keys;`);
  full(0);
  assert.throws(() => billing.issueFreeKey("another", FIRST_OF_MARCH), code("free_keys_exhausted"));
});

test("one IPv6 /48 gets twenty keys, the 21st is refused; replacing one and other networks still work", async () => {
  const request = (clientIp: string) => requestFreeKey.run({}, { mode: "http", billing, clientIp, subject: "anon" } as unknown as ToolContext);
  for (let i = 1; i <= 20; i++) await request(`2001:db8:7:${i.toString(16)}::1`);

  await assert.rejects(request("2001:db8:7:ffff::1"), code("free_key_network_limit"));
  await request("2001:db8:8:1::1");
  db.prepare(`UPDATE free_key_grants SET granted_at = granted_at - 3700000`).run();
  await request("2001:db8:7:1::9");
  for (let i = 1; i <= 21; i++) await request(i % 2 ? `198.51.100.${i}` : `::ffff:198.51.100.${i}`);

  const stored = JSON.stringify(db.prepare(`SELECT * FROM free_key_grants`).all());
  assert.ok(!stored.includes("2001:") && !stored.includes("198.51."), "no address is stored");
});

test("a database failure while issuing a key is not called a shortage of keys", async () => {
  db.exec(`CREATE TRIGGER broken BEFORE INSERT ON free_key_grants BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
  try {
    await assert.rejects(
      requestFreeKey.run({}, { mode: "http", billing, clientIp: "203.0.113.1", subject: "anon" } as unknown as ToolContext),
      (err: any) => err.code !== "free_keys_exhausted" && /disk I\/O error/.test(err.message),
    );
  } finally {
    db.exec(`DROP TRIGGER broken`);
  }
});
