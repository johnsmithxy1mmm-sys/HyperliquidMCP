/** Replacing a free key: whose alerts, events, Telegram and webhook go where, and what one transaction covers. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.js";
import { getDb, incrementUsage, upsertKey } from "../src/billing/db.js";
import { BillingService } from "../src/billing/service.js";
import { currentPeriod } from "../src/admin/stats.js";
import Database from "better-sqlite3";
import { AlertStore } from "../src/store/alertStore.js";
import { TelegramStore } from "../src/telegram/store.js";
import { requestFreeKey } from "../src/tools/free/requestFreeKey.js";
import { createAlert } from "../src/tools/premium/alerts.js";
import type { ToolContext } from "../src/tools/registry.js";
import { WebhookSender, WebhookStore } from "../src/webhook/webhooks.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TelegramBot } from "../src/telegram/bot.js";
import { setWebhook } from "../src/tools/free/webhook.js";
import { linkTelegram } from "../src/tools/free/telegram.js";
import { registerTool, type ToolDef } from "../src/tools/registry.js";
import { z } from "zod";

const config = { dbPath: join(mkdtempSync(join(tmpdir(), "hypersignal-reissue-")), "test.db"), x402: { enabled: false } } as unknown as Config;
const db = getDb(config.dbPath);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("a key is replaced on a database that never had alerts, Telegram or webhooks", async () => {
  const { apiKey } = await request("203.0.113.1");
  anHourLater();

  const second = await request("203.0.113.1", apiKey);

  assert.equal(second.reissued, true);
  assert.deepEqual(second.carriedOver, { alerts: 0, events: 0, telegram: 0, webhooks: 0 });
});

// Created here, not above: the first test needs a database without these tables.
const later = {} as { alerts: AlertStore; telegram: TelegramStore; webhooks: WebhookStore };
test("(the stores appear)", () => {
  Object.assign(later, { alerts: new AlertStore(db), telegram: new TelegramStore(db), webhooks: new WebhookStore(db) });
});

/** hl_request_free_key as the HTTP server runs it, from `clientIp` with `apiKey` in the request. */
async function request(clientIp: string, apiKey?: string) {
  const billing = new BillingService(config);
  const { data, summary } = await requestFreeKey.run({}, { mode: "http", billing, clientIp, subject: billing.subjectFor({ apiKey }) } as unknown as ToolContext);
  assert.ok(z.object(requestFreeKey.outputSchema!).strict().safeParse(data).success, "the answer matches its schema");
  return { summary, ...(data as { apiKey: string; reissued: boolean; carriedOver: Record<string, number> | null; warning: string | null; usedThisMonth: number }) };
}

const anHourLater = () => db.prepare(`UPDATE free_key_grants SET granted_at = granted_at - 3700000`).run();

/** Everything a key can own: two alerts, one event, a chat, a pending code, a webhook, seven calls. */
function furnish(subject: string) {
  const alert = later.alerts.create(subject, "price_move", { coin: "BTC" }, 60);
  later.alerts.create(subject, "price_move", { coin: "ETH" }, 60);
  later.alerts.recordFired(alert.id, subject, Date.now(), "fired", {});
  later.telegram.link(subject, `chat-of-${subject}`);
  later.telegram.createLinkCode(subject);
  later.webhooks.set(subject, "https://hook.test/x");
  for (let i = 0; i < 7; i++) incrementUsage(db, subject, currentPeriod(), "hl_test");
}

const owned = (subject: string) =>
  ["alerts", "fired_events", "telegram_links", "telegram_codes", "webhooks"].map((t) => db.prepare(`SELECT COUNT(*) FROM ${t} WHERE subject = ?`).pluck().get(subject));
const ALL = [2, 1, 1, 1, 1];
const NONE = [0, 0, 0, 0, 0];
const keyExists = (hash: string) => db.prepare(`SELECT 1 FROM api_keys WHERE key_hash = ?`).get(hash) !== undefined;

test("with the old key in the request everything moves to the new one, and the answer says how much", async () => {
  const old = await request("203.0.113.2");
  furnish(sha(old.apiKey));
  anHourLater();

  const fresh = await request("203.0.113.2", old.apiKey);

  assert.deepEqual(owned(sha(fresh.apiKey)), ALL);
  assert.deepEqual(owned(sha(old.apiKey)), NONE);
  assert.deepEqual(fresh.carriedOver, { alerts: 2, events: 1, telegram: 1, webhooks: 1 });
  assert.match(fresh.summary, /2 alert/);
  assert.equal(fresh.warning, null);
  assert.equal(fresh.usedThisMonth, 7);
  assert.equal(keyExists(sha(old.apiKey)), false);
});

test("the limit of twenty alerts is not reset by a new key", async () => {
  const old = await request("203.0.113.3");
  for (let i = 0; i < 20; i++) later.alerts.create(sha(old.apiKey), "price_move", { coin: "BTC" }, 60);
  anHourLater();
  const fresh = await request("203.0.113.3", old.apiKey);
  const hl = { metaAndAssetCtxs: async () => [{ universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] }, [{ markPx: "1" }]] };

  await assert.rejects(
    createAlert.run({ type: "price_move", coin: "BTC", cooldownMinutes: 60 }, { hl, store: { alerts: later.alerts }, subject: sha(fresh.apiKey) } as unknown as ToolContext),
    { code: "too_many_alerts" },
  );
});

for (const [who, present] of [
  ["no key", async () => undefined],
  ["somebody else's key", async () => (await request("203.0.113.99")).apiKey],
  ["a made-up key", async () => "hs_free_made_up"],
] as const) {
  test(`with ${who} in the request nobody gets the old key's data: it is deleted, and the answer warns`, async () => {
    const ip = `198.51.100.${who.length}`;
    const old = await request(ip);
    furnish(sha(old.apiKey));
    const presented = await present();
    const isKey = presented !== undefined && keyExists(sha(presented));
    if (isKey) furnish(sha(presented));
    anHourLater();

    const fresh = await request(ip, presented);

    assert.deepEqual(owned(sha(old.apiKey)), NONE);
    assert.deepEqual(owned(sha(fresh.apiKey)), NONE);
    if (isKey) assert.deepEqual(owned(sha(presented)), ALL, "the key that was presented keeps its own");
    assert.equal(fresh.carriedOver, null);
    assert.match(String(fresh.warning), /deleted/);
    assert.ok(fresh.summary.includes(String(fresh.warning)));
    assert.equal(fresh.usedThisMonth, 7, "a new key is not a new quota");
  });
}

test("a disabled key moves nothing, even presented by its owner", async () => {
  const old = await request("203.0.113.5");
  furnish(sha(old.apiKey));
  db.prepare(`UPDATE api_keys SET disabled = 1 WHERE key_hash = ?`).run(sha(old.apiKey));
  anHourLater();

  const fresh = await request("203.0.113.5", old.apiKey);

  assert.deepEqual(owned(sha(old.apiKey)), NONE);
  assert.deepEqual(owned(sha(fresh.apiKey)), NONE);
  // And past the tool: the hash alone is not enough either.
  furnish(sha(fresh.apiKey));
  db.prepare(`UPDATE api_keys SET disabled = 1 WHERE key_hash = ?`).run(sha(fresh.apiKey));
  anHourLater();
  const direct = new BillingService(config).issueFreeKey(sha("203.0.113.5"), Date.now(), { presentedKeyHash: sha(fresh.apiKey) });
  assert.deepEqual(owned(sha(direct.rawKey)), NONE);
});

test("a first key says nothing about old data", async () => {
  const first = await request("203.0.113.6");

  assert.deepEqual([first.reissued, first.carriedOver, first.warning], [false, null, null]);
});

for (const [kind, tier, label] of [["a Pro key", "pro", "pro-x402"], ["a key from the server's settings", "free", "free-bootstrap"]] as const) {
  test(`${kind} that began as this requester's free key keeps its row, its data and its calls`, async () => {
    const ip = `192.0.2.${kind.length}`;
    const old = await request(ip);
    furnish(sha(old.apiKey));
    db.prepare(`UPDATE api_keys SET tier = ?, label = ? WHERE key_hash = ?`).run(tier, label, sha(old.apiKey));
    anHourLater();

    const fresh = await request(ip, old.apiKey);

    assert.equal(keyExists(sha(old.apiKey)), true);
    assert.deepEqual(owned(sha(old.apiKey)), ALL);
    assert.equal(db.prepare(`SELECT SUM(count) FROM usage_counters WHERE key_hash = ?`).pluck().get(sha(old.apiKey)), 7);
    assert.deepEqual([fresh.reissued, fresh.warning], [false, null], "nothing was replaced");
  });
}

test("a failure in the middle of the move undoes the new key too", async () => {
  const old = await request("203.0.113.8");
  furnish(sha(old.apiKey));
  anHourLater();
  const keys = db.prepare(`SELECT COUNT(*) FROM api_keys`).pluck();
  const before = keys.get();
  db.exec(`CREATE TRIGGER broken BEFORE UPDATE ON webhooks BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
  try {
    await assert.rejects(request("203.0.113.8", old.apiKey), /disk I\/O error/);
  } finally {
    db.exec(`DROP TRIGGER broken`);
  }

  assert.equal(keys.get(), before);
  assert.deepEqual(owned(sha(old.apiKey)), ALL);
  assert.equal(new BillingService(config).subjectFor({ apiKey: old.apiKey }), sha(old.apiKey), "the old key still works");
});

test("orphan alerts are switched off, not deleted; the server's, local and configured keys' alerts are not", async () => {
  const { disableOrphanAlerts } = await import("../src/billing/keyData.js");
  db.exec(`DELETE FROM alerts`);
  upsertKey(db, "configured", "pro", "pro-bootstrap");
  upsertKey(db, "removed-from-settings", "pro", "pro-bootstrap");
  upsertKey(db, "gone", "free", "self-serve");
  const subjects = ["gone", "house", "local", "configured", "removed-from-settings"];
  for (const s of subjects) later.alerts.create(s, "price_move", { coin: "BTC" }, 60);
  db.prepare(`UPDATE api_keys SET disabled = 1 WHERE key_hash = 'removed-from-settings'`).run();
  db.prepare(`DELETE FROM api_keys WHERE key_hash = 'gone'`).run();

  // Not evaluated from that moment on, restart or not.
  assert.deepEqual(later.alerts.listActive().map((a) => a.subject).sort(), ["configured", "house", "local"]);
  assert.equal(disableOrphanAlerts(db), 1);

  const enabled = db.prepare(`SELECT subject FROM alerts WHERE enabled = 1 ORDER BY subject`).pluck().all();
  assert.deepEqual(enabled, ["configured", "house", "local", "removed-from-settings"]);
  assert.equal(db.prepare(`SELECT COUNT(*) FROM alerts`).pluck().get(), 5);
});

test("a starting server does that after its configured keys are in the database", { timeout: 20_000 }, async () => {
  const path = join(mkdtempSync(join(tmpdir(), "hypersignal-orphans-")), "test.db");
  const own = new Database(path);
  const store = new AlertStore(own);
  for (const s of ["gone", "local", sha("made-up-pro-key")]) store.create(s, "price_move", { coin: "BTC" }, 60);
  // PORT=0 is raised to 1, which Linux refuses to an ordinary user: take a free port instead.
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(`globalThis.fetch = async () => { throw new Error("no network"); };`)}`, "src/server-http.ts"],
    { env: { PATH: process.env.PATH, PORT: String(port), HYPERSIGNAL_DB_PATH: path, HYPERSIGNAL_PRO_KEYS: "made-up-pro-key" }, stdio: ["ignore", "ignore", "pipe"] },
  );
  const exited = once(child, "exit");
  let output = "";
  child.stderr.on("data", (chunk) => { output += chunk; });
  try {
    while (!output.includes("http ready")) {
      assert.equal(child.exitCode, null, output);
      await Promise.race([once(child.stderr, "data"), exited]);
    }
    const enabled = own.prepare(`SELECT subject FROM alerts WHERE enabled = 1 AND subject <> 'house' ORDER BY subject`).pluck().all();
    assert.deepEqual(enabled, ["local", sha("made-up-pro-key")].sort());
    assert.equal(own.prepare(`SELECT COUNT(*) FROM alerts WHERE subject = 'gone'`).pluck().get(), 1);
  } finally {
    child.kill("SIGKILL");
    await exited;
    own.close();
  }
});

/** Calls that have read their owner and are waiting (for the market, DNS, Telegram) when `meanwhile` runs. */
async function callsDuring(apiKey: string, meanwhile: () => Promise<unknown>) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const billing = new BillingService(config);
  const auth = { apiKey };
  const bot = new TelegramBot("TEST-TOKEN", later.telegram);
  bot.botUsername = async () => { await gate; return "test_bot"; };
  const ctx = {
    mode: "http", config, billing, subject: billing.subjectFor(auth), authorize: billing.authorizerFor(auth),
    store: { alerts: later.alerts }, telegram: bot,
    webhooks: new WebhookSender(later.webhooks, async () => { await gate; return [{ address: "93.184.216.34", family: 4 }]; }),
    hl: { metaAndAssetCtxs: async () => { await gate; return [{ universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] }, [{ markPx: "1" }]]; } },
  } as unknown as ToolContext;
  const call = (def: ToolDef, args: object): Promise<any> => {
    let handler!: (args: object) => Promise<any>;
    registerTool({ registerTool: (_n: string, _c: unknown, h: typeof handler) => { handler = h; } } as unknown as McpServer, def, ctx);
    return handler(args);
  };
  const calls = [
    ...Array.from({ length: 25 }, () => call(createAlert, { type: "price_move", coin: "BTC", cooldownMinutes: 60 })),
    call(setWebhook, { url: "https://hook.test/x" }),
    call(linkTelegram, {}),
  ];
  await new Promise((resolve) => setImmediate(resolve));
  await meanwhile();
  release();
  return Promise.all(calls);
}
const callsCounted = (subject: string) => db.prepare(`SELECT COALESCE(SUM(count), 0) FROM usage_counters WHERE key_hash = ?`).pluck().get(subject);

test("what was asked with a key replaced meanwhile is refused, stored nowhere and not counted", async () => {
  const old = await request("203.0.113.20");
  anHourLater();
  let fresh = { apiKey: "" };

  const results = await callsDuring(old.apiKey, async () => { fresh = await request("203.0.113.20", old.apiKey); });

  assert.deepEqual([...new Set(results.map((r) => r.structuredContent.error))], ["auth_required"]);
  for (const { apiKey } of [old, fresh]) {
    assert.deepEqual(owned(sha(apiKey)), NONE);
    assert.equal(callsCounted(sha(apiKey)), 0);
  }
});

test("the same goes for a key disabled meanwhile; a configured key and the local user are let through", async () => {
  const { apiKey } = await request("203.0.113.21");
  const refused = await callsDuring(apiKey, async () => db.prepare(`UPDATE api_keys SET disabled = 1 WHERE key_hash = ?`).run(sha(apiKey)));
  assert.deepEqual([...new Set(refused.map((r) => r.structuredContent.error))], ["auth_required"]);
  assert.deepEqual(owned(sha(apiKey)), NONE);
  assert.equal(callsCounted(sha(apiKey)), 0);

  upsertKey(db, sha("made-up-configured-key"), "pro", "pro-bootstrap");
  await callsDuring("made-up-configured-key", async () => {});
  assert.deepEqual(owned(sha("made-up-configured-key")), [20, 0, 0, 1, 1]);
  for (const s of ["house", "local"]) assert.ok(later.alerts.create(s, "price_move", { coin: "BTC" }, 60).id);
});
