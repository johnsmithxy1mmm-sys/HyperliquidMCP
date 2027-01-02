/** Who may call a premium tool: trial calls without a key, and what each refusal says. */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../src/config.js";
import { collectAdminStats, currentPeriod } from "../src/admin/stats.js";
import { getDb, upsertKey } from "../src/billing/db.js";
import { BillingService, type RequestAuth } from "../src/billing/service.js";
import { PRICING_URL } from "../src/billing/tiers.js";
import { ToolError } from "../src/core/errors.js";
import { buyPro } from "../src/tools/free/buyPro.js";
import { ALL_TOOLS, PREMIUM_TOOLS } from "../src/tools/index.js";
import { registerTool, type ToolContext, type ToolDef } from "../src/tools/registry.js";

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
function caller(auth: RequestAuth, def: ToolDef = premium(), { x402 = false, ctx = {} }: { x402?: boolean; ctx?: Partial<ToolContext> } = {}) {
  const config = configWith(x402);
  const billing = new BillingService(config);
  let handler!: (args: Record<string, unknown>) => Promise<any>;
  const server = { registerTool: (_n: string, _c: unknown, h: typeof handler) => { handler = h; } } as unknown as McpServer;
  registerTool(server, def, {
    mode: "http", config, billing, subject: billing.subjectFor(auth), authorize: billing.authorizerFor(auth), ...ctx,
  } as unknown as ToolContext);
  return () => handler({});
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
