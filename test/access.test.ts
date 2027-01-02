/** Who may call a premium tool: trial calls without a key, and what each refusal says. */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../src/config.js";
import { collectAdminStats, currentPeriod } from "../src/admin/stats.js";
import { getDb, releaseIdleFreeKeys, upsertKey } from "../src/billing/db.js";
import { BillingService, type RequestAuth } from "../src/billing/service.js";
import { PRICING_URL } from "../src/billing/tiers.js";
import { ToolError } from "../src/core/errors.js";
import { buyPro } from "../src/tools/free/buyPro.js";
import { ALL_TOOLS, PREMIUM_TOOLS } from "../src/tools/index.js";
import { registerTool, type ToolContext, type ToolDef } from "../src/tools/registry.js";
import { AlertStore } from "../src/store/alertStore.js";

const dbPath = join(mkdtempSync(join(tmpdir(), "hypersignal-access-")), "test.db");
const configWith = (x402Enabled: boolean) =>
  ({
    dbPath,
    x402: {
      enabled: x402Enabled, payTo: "0x000000000000000000000000000000000000beef", network: "base", asset: "USDC",
      facilitatorUrl: undefined, pricePerCallUsdc: 0.01,
    },
  }) as unknown as Config;
const db = getDb(dbPath);

const premium = (run: ToolDef["run"] = async () => ({ summary: "the goods", data: {} })): ToolDef => ({
  name: "hl_test", tier: "premium", title: "t", description: "d", inputSchema: {}, annotations: { readOnlyHint: true }, run,
});

/** Registers `def` for one caller; returns a function that makes one call. */
function caller(auth: RequestAuth, def: ToolDef = premium(), { x402 = false, ctx = {}, args = {} }: { x402?: boolean; ctx?: Partial<ToolContext>; args?: object } = {}) {
  const config = configWith(x402);
  const billing = new BillingService(config);
  let handler!: (args: Record<string, unknown>) => Promise<any>;
  const server = { registerTool: (_n: string, _c: unknown, h: typeof handler) => { handler = h; } } as unknown as McpServer;
  registerTool(server, def, {
    mode: "http", config, billing, subject: billing.subjectFor(auth), authorize: billing.authorizerFor(auth), ...ctx,
  } as unknown as ToolContext);
  return () => handler({ ...args });
}

const callTimes = async (call: () => Promise<any>, n: number) => {
  const results: any[] = [];
  for (let i = 0; i < n; i++) results.push(await call());
  return results;
};
const reasonOf = (result: any) => result.structuredContent.reason;

test("without a key an IP gets five real premium answers a month, each saying what is left", async () => {
  const results = await callTimes(caller({ clientIp: "203.0.113.1" }), 6);

  results.slice(0, 5).forEach((r, i) => {
    assert.notEqual(r.isError, true);
    assert.match(r.content[0].text, /^the goods/);
    assert.match(r.content[0].text, new RegExp(`trial call ${i + 1} of 5`, "i"));
    assert.match(r.content[0].text, /hl_request_free_key/);
  });
  assert.equal(results[5].isError, true);
  assert.equal(reasonOf(results[5]), "no_api_key");
});

test("a new calendar month (UTC) brings five new trial calls", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2027, 0, 31, 23, 59) });
  try {
    const call = caller({ clientIp: "203.0.113.2" });
    const january = await callTimes(call, 6);
    mock.timers.setTime(Date.UTC(2027, 1, 1, 0, 1));
    const february = await callTimes(call, 6);

    for (const month of [january, february]) {
      assert.deepEqual(month.map((r) => r.isError === true), [false, false, false, false, false, true]);
    }
  } finally {
    mock.timers.reset();
  }
});

test("ten calls at once get exactly five trial answers", async () => {
  const slow = premium(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { summary: "ok", data: {} };
  });
  const auth = { clientIp: "203.0.113.3" };

  const results = await Promise.all(Array.from({ length: 10 }, () => caller(auth, slow)()));

  assert.equal(results.filter((r) => !r.isError).length, 5);
});

test("a trial call that fails is given back", async () => {
  const auth = { clientIp: "203.0.113.4" };
  const failing = premium(async () => {
    throw new ToolError("upstream_error", "Hyperliquid is down.");
  });

  await callTimes(caller(auth, failing), 7);
  const after = await callTimes(caller(auth), 6);

  assert.deepEqual(after.map((r) => r.isError === true), [false, false, false, false, false, true]);
});

test("a refusal without a key leads to the free key, Pro and its price, with x402 on or off", async () => {
  for (const x402 of [false, true]) {
    const result = await caller({}, premium(), { x402 })();

    const { message, nextStep, reason, accepts } = result.structuredContent;
    assert.equal(reason, "no_api_key");
    for (const text of [message, nextStep]) {
      assert.match(text, /hl_request_free_key/);
      assert.match(text, /100 premium calls/);
    }
    assert.ok(message.includes("$29") && message.includes(PRICING_URL));
    assert.equal(Boolean(accepts), x402);
  }
});

test("a wrong, expired and used-up key are each called what they are, and never spend a trial call", async () => {
  const billing = new BillingService(configWith(false));
  const issue = (name: string) => {
    const { rawKey } = billing.issueFreeKey(name);
    return { rawKey, keyHash: db.prepare(`SELECT key_hash FROM free_key_grants WHERE fingerprint = ?`).pluck().get(name) as string };
  };
  const expired = issue("access-expired");
  db.prepare(`UPDATE api_keys SET tier='pro', label='pro-x402', expires_at=? WHERE key_hash=?`).run(Date.now() - 1000, expired.keyHash);
  const revoked = issue("access-revoked");
  db.prepare(`UPDATE api_keys SET disabled=1 WHERE key_hash=?`).run(revoked.keyHash);
  const usedUp = issue("access-used-up");
  db.prepare(`INSERT INTO usage_counters VALUES (?, ?, 'hl_test', 100)`).run(usedUp.keyHash, currentPeriod());
  const clientIp = "203.0.113.5";

  for (const x402 of [false, true]) {
    const messages = new Set<string>();
    for (const [apiKey, reason] of [
      ["no-such-key", "invalid_api_key"], [revoked.rawKey, "invalid_api_key"],
      [expired.rawKey, "key_expired"], [usedUp.rawKey, "quota_exhausted"],
    ]) {
      const result = await caller({ apiKey, clientIp }, premium(), { x402 })();
      assert.equal(reasonOf(result), reason);
      messages.add(result.structuredContent.message);
    }
    assert.equal(messages.size, 3, "each reason has its own text");
  }
  assert.deepEqual((await callTimes(caller({ clientIp }), 5)).map((r) => r.isError === true), Array(5).fill(false));
});

test("a wrong key is called wrong by tools that need an owner too", async () => {
  const createAlert = PREMIUM_TOOLS.find((t) => t.name === "hl_create_alert") as ToolDef;

  const wrong = await caller({ apiKey: "no-such-key" }, createAlert, { ctx: { keyRejected: true } })();
  const none = await caller({}, createAlert)();

  assert.equal(reasonOf(wrong), "invalid_api_key");
  assert.equal(none.structuredContent.error, "auth_required");
  assert.equal(reasonOf(none), "no_api_key");
  for (const { structuredContent } of [wrong, none]) {
    assert.match(structuredContent.message, /hl_request_free_key.*100 premium calls/);
    assert.match(structuredContent.nextStep, /hl_request_free_key.*100 premium calls/);
  }
  assert.notEqual(wrong.structuredContent.message, none.structuredContent.message);
});

test("an expired Pro key and a used-up free key can still list, read and delete their own alerts, uncounted", async () => {
  const billing = new BillingService(configWith(false));
  const alerts = new AlertStore(db);
  const ctx = { store: { alerts } } as unknown as Partial<ToolContext>;
  const tool = (name: string) => PREMIUM_TOOLS.find((t) => t.name === name) as ToolDef;
  const calls = (keyHash: string) => db.prepare(`SELECT COALESCE(SUM(count), 0) FROM usage_counters WHERE key_hash = ?`).pluck().get(keyHash);
  upsertKey(db, "someone-else", "free", "self-serve");
  const foreign = alerts.create("someone-else", "price_move", { coin: "BTC" }, 60);
  const fire = (subject: string, message: string) => alerts.recordFired("alert", subject, Date.now(), message, {});

  for (const [name, reason] of [["manage-expired", "key_expired"], ["manage-used-up", "quota_exhausted"]]) {
    const { rawKey: apiKey } = billing.issueFreeKey(name);
    const keyHash = db.prepare(`SELECT key_hash FROM free_key_grants WHERE fingerprint = ?`).pluck().get(name) as string;
    if (reason === "key_expired") db.prepare(`UPDATE api_keys SET tier='pro', label='pro-x402', expires_at=? WHERE key_hash=?`).run(Date.now() - 1000, keyHash);
    else db.prepare(`INSERT INTO usage_counters VALUES (?, ?, 'hl_test', 100)`).run(keyHash, currentPeriod());
    const own = alerts.create(keyHash, "price_move", { coin: "BTC" }, 60);
    const before = calls(keyHash);
    const run = (toolName: string, args = {}) => caller({ apiKey }, tool(toolName), { ctx, args })();

    assert.equal((await run("hl_list_alerts")).structuredContent.count, 1);
    const poll = async (args = {}) => (await run("hl_poll_alerts", args)).structuredContent;
    const messages = (answer: any) => answer.events?.map((e: any) => e.message);
    fire(keyHash, "first");
    fire("someone-else", "foreign");
    assert.deepEqual(messages(await poll({ reliable: true })), ["first"]);
    const again = await poll({ reliable: true });
    assert.deepEqual(messages(again), ["first"], "unacknowledged events come again");
    assert.deepEqual(await poll({ reliable: true, ackThroughId: again.events[0].id + 1_000 }), { count: 0, acked: 1, events: [] });
    fire(keyHash, "second");
    assert.deepEqual(messages(await poll()), ["second"]);
    assert.deepEqual(messages(await poll()), [], "a plain read delivers once");
    await run("hl_delete_alert", { id: foreign.id });
    assert.equal(alerts.list("someone-else").length, 1, "another key's alert stays");
    assert.notEqual((await run("hl_delete_alert", { id: own.id })).isError, true);
    assert.equal(alerts.list(keyHash).length, 0);
    assert.equal(calls(keyHash), before, "nothing was counted");
    assert.equal(reasonOf(await run("hl_create_alert", { type: "price_move", coin: "BTC" })), reason);
  }
  assert.deepEqual(alerts.pollUnacked("someone-else", 50, false).map((e) => e.message), ["foreign", "foreign"], "another key's events stay unread");

  const [disabled, deleted] = ["manage-disabled", "manage-deleted"].map((name) => {
    const { rawKey } = billing.issueFreeKey(name);
    const keyHash = createHash("sha256").update(rawKey).digest("hex");
    fire(keyHash, "unreachable");
    return { rawKey, keyHash };
  });
  db.prepare(`UPDATE api_keys SET disabled = 1 WHERE key_hash = ?`).run(disabled.keyHash);
  db.prepare(`DELETE FROM api_keys WHERE key_hash = ?`).run(deleted.keyHash);
  for (const name of ["hl_list_alerts", "hl_delete_alert", "hl_poll_alerts"]) {
    for (const auth of [{}, { apiKey: disabled.rawKey }, { apiKey: deleted.rawKey }]) {
      assert.equal((await caller(auth, tool(name), { ctx, args: { id: foreign.id } })()).structuredContent.error, "auth_required");
    }
  }
});

test("a free key that only reads its alerts is in use: it is not released as idle", async () => {
  const billing = new BillingService(configWith(false));
  const alerts = new AlertStore(db);
  const ctx = { store: { alerts } } as unknown as Partial<ToolContext>;
  const keys = ["hl_poll_alerts", "hl_list_alerts", "idle"].map((name) => {
    const { rawKey } = billing.issueFreeKey(`reads-${name}`, Date.now() - 90 * 86_400_000);
    return { name, rawKey, keyHash: createHash("sha256").update(rawKey).digest("hex") };
  });
  for (const { name, rawKey } of keys.slice(0, 2)) {
    const def = PREMIUM_TOOLS.find((t) => t.name === name) as ToolDef;
    assert.notEqual((await caller({ apiKey: rawKey }, def, { ctx })()).isError, true);
  }

  releaseIdleFreeKeys(db);

  const known = keys.map((k) => db.prepare(`SELECT 1 FROM api_keys WHERE key_hash = ?`).get(k.keyHash) !== undefined);
  assert.deepEqual(known, [true, true, false]);
  assert.equal(billing.freeKeyUsage("reads-hl_poll_alerts"), 0);
});

test("trial calls cover read-only premium tools without an owner; alerts and buying Pro are out", async () => {
  const eligible: string[] = [];
  for (const def of ALL_TOOLS) {
    await caller({}, def, {
      ctx: {
        subject: "someone",
        authorize: async (name, opts) => {
          if (opts?.trialEligible) eligible.push(name);
          throw new ToolError("stop", "stop");
        },
      },
    })();
  }

  const alerts = ["hl_create_alert", "hl_list_alerts", "hl_delete_alert", "hl_poll_alerts"];
  assert.deepEqual(eligible, PREMIUM_TOOLS.map((t) => t.name).filter((n) => !alerts.includes(n)));
  assert.equal((await caller({ clientIp: "203.0.113.6" }, buyPro, { x402: true })()).structuredContent.error, "payment_required");
});

test("no client IP means no trial, and an IP is kept only as a hash of its /64", async () => {
  assert.equal(reasonOf(await caller({})()), "no_api_key");

  await callTimes(caller({ clientIp: "2001:db8:1:2::1" }), 5);
  const neighbour = await caller({ clientIp: "2001:db8:1:2:ffff::9" })();

  assert.equal(neighbour.isError, true, "one /64 is one requester");
  const ids = db.prepare(`SELECT DISTINCT key_hash FROM usage_counters WHERE key_hash LIKE 'trial:%'`).pluck().all() as string[];
  assert.ok(ids.length > 0 && ids.every((id) => /^trial:[0-9a-f]{64}$/.test(id)));
});

test("HL_TRIAL_CALLS sets the allowance, 0 switches it off, nonsense stops the start", async () => {
  const before = process.env.HL_TRIAL_CALLS;
  const served = async (value: string, clientIp: string) => {
    process.env.HL_TRIAL_CALLS = value;
    return (await callTimes(caller({ clientIp }), 7)).filter((r) => !r.isError).length;
  };
  try {
    assert.equal(await served("2", "203.0.113.20"), 2);
    assert.equal(await served("0", "203.0.113.21"), 0);
    for (const nonsense of ["many", "-1", "2.5"]) {
      await assert.rejects(served(nonsense, "203.0.113.22"), /HL_TRIAL_CALLS/);
    }
    assert.equal(await served("", "203.0.113.23"), 5);
  } finally {
    if (before === undefined) delete process.env.HL_TRIAL_CALLS;
    else process.env.HL_TRIAL_CALLS = before;
  }
});

test("admin stats report trial calls apart from keys and their calls", () => {
  const period = "2031-01";
  upsertKey(db, "real-key", "free", "self-serve");
  const add = db.prepare(`INSERT INTO usage_counters VALUES (?, ?, ?, ?)`);
  add.run("real-key", period, "hl_whale_positions", 3);
  add.run("trial:aa", period, "hl_whale_positions", 5);
  add.run("trial:aa", period, "hl_vault_screener", 1);
  add.run("trial:bb", period, "hl_whale_positions", 0); // given back
  const keysOnFile = db.prepare(`SELECT COUNT(*) FROM api_keys`).pluck().get();

  const stats = collectAdminStats(db, period);

  assert.equal(stats.totalKeys, keysOnFile);
  assert.ok(!stats.keys.some((k) => k.keyHashPrefix.startsWith("trial")));
  assert.equal(stats.totalCallsThisPeriod, 3);
  assert.deepEqual(stats.toolTotalsThisPeriod, [{ tool: "hl_whale_positions", count: 3 }]);
  assert.deepEqual([stats.trialCallsThisPeriod, stats.trialClientsThisPeriod], [6, 1]);
});

test("the server gives away at most 5,000 trial calls a month in all", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2030, 5, 15) });
  try {
    db.prepare(`INSERT INTO usage_counters VALUES ('trial:others', '2030-06', 'hl_test', 4998)`).run();

    const results = await callTimes(caller({ clientIp: "203.0.113.30" }), 3);

    assert.deepEqual(results.map((r) => r.isError === true), [false, false, true]);
    assert.match(results[2].structuredContent.message, /hl_request_free_key/);
  } finally {
    mock.timers.reset();
  }
});

/** One caller whose every call carries the same x402 payment, and a facilitator that accepts it. */
async function withPayment(nonceByte: string, apiKey: string | undefined, body: (pay: () => Promise<any>, settled: () => number) => Promise<void>) {
  const payTo = "0x000000000000000000000000000000000000beef";
  const authorization = { from: `0x${"11".repeat(20)}`, to: payTo, value: "10000", validAfter: "0", validBefore: "9999999999", nonce: `0x${nonceByte.repeat(32)}` };
  const xPayment = Buffer.from(
    JSON.stringify({ x402Version: 1, scheme: "exact", network: "base", payload: { signature: "0xsig", authorization } }),
  ).toString("base64");
  const config = configWith(true);
  const paid = { ...config, x402: { ...config.x402, facilitatorUrl: "http://facilitator.test" } } as Config;
  const billing = new BillingService(paid);
  const auth = { xPayment, apiKey };
  const pay = caller(auth, premium(), { ctx: { config: paid, billing, authorize: billing.authorizerFor(auth) } });
  let settled = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    if (!String(url).endsWith("/settle")) return new Response(JSON.stringify({ isValid: true }));
    settled++;
    return new Response(JSON.stringify({ success: true, transaction: "0xtx", network: "base", payer: "0xpayer" }));
  }) as typeof fetch;
  try {
    await body(pay, () => settled);
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("a database failure while reserving a payment is not called a replay, settles nothing, and the payment works later", async () => {
  await withPayment("22", undefined, async (pay, settled) => {
    db.exec(`CREATE TRIGGER broken BEFORE INSERT ON x402_payments BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    let failed: any;
    try {
      failed = await pay();
    } finally {
      db.exec(`DROP TRIGGER broken`);
    }
    assert.equal(reasonOf(failed), "server_storage_error");
    assert.equal(settled(), 0);

    assert.notEqual((await pay()).isError, true);
    assert.equal(reasonOf(await pay()), "payment_replayed");
    assert.equal(settled(), 1);
  });
});

test("a key whose calls are paid for one by one is in use: it is not released as idle, and its quota stays whole", async () => {
  const DAY = 86_400_000;
  const billing = new BillingService(configWith(false));
  const [payer, idle] = ["paying-key", "idle-key"].map((name) => {
    const { rawKey } = billing.issueFreeKey(name, Date.now() - 90 * DAY);
    return { rawKey, keyHash: createHash("sha256").update(rawKey).digest("hex") };
  });
  await withPayment("33", payer.rawKey, async (pay) => assert.notEqual((await pay()).isError, true));

  releaseIdleFreeKeys(db);

  const known = (k: { keyHash: string }) => db.prepare(`SELECT 1 FROM api_keys WHERE key_hash = ?`).get(k.keyHash) !== undefined;
  assert.deepEqual([known(payer), known(idle)], [true, false]);
  assert.equal(billing.freeKeyUsage("paying-key"), 0);
  releaseIdleFreeKeys(db, Date.now() + 70 * DAY);
  assert.equal(known(payer), false, "two months later it is idle too");
});
