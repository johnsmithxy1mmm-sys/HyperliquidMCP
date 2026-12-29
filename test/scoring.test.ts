/** Trades counted by order, the fast trader report, and the restarted score calibration. */
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import BetterSqlite3 from "better-sqlite3";
import { z } from "zod";
import { AlertEngine } from "../src/alerts/engine.js";
import type { Config } from "../src/config.js";
import { HyperliquidClient } from "../src/core/hlClient.js";
import type { SignalSigner } from "../src/signals/signer.js";
import { analyzeAddress } from "../src/smartmoney/analyze.js";
import { ScoreSampler } from "../src/smartmoney/scoreSampler.js";
import { SCORE_HORIZON_DAYS, ScoreStore } from "../src/store/scoreStore.js";
import type { Warehouse } from "../src/store/warehouse.js";
import type { ToolContext, ToolDef } from "../src/tools/registry.js";
import { smartMoneyScore } from "../src/tools/premium/smartMoney.js";
import { traderReport } from "../src/tools/premium/traderReport.js";

const DAY = 86_400_000;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

const fill = (oid: number, closedPnl: number, time: number) => ({
  coin: "BTC", px: "100", sz: "1", side: "A", time, startPosition: "5", dir: "Close Long",
  closedPnl: String(closedPnl), hash: "0x", oid, crossed: true, fee: "0.1", tid: time,
});
const margin = { accountValue: "250000", totalNtlPos: "0", totalRawUsd: "0", totalMarginUsed: "0" };
const EMPTY_ACCOUNT = {
  marginSummary: margin, crossMarginSummary: margin, crossMaintenanceMarginUsed: "0", withdrawable: "0", assetPositions: [],
};

/** hl that counts requests per method. */
function countingHl(recent: unknown[], byTime: unknown[] = recent) {
  const calls = { userFills: 0, userFillsByTime: 0, clearinghouseState: 0 };
  return {
    calls,
    userFills: async () => { calls.userFills++; return recent; },
    userFillsByTime: async () => { calls.userFillsByTime++; return byTime; },
    clearinghouseState: async () => { calls.clearinghouseState++; return EMPTY_ACCOUNT; },
  };
}

async function answer(tool: ToolDef, args: Record<string, unknown>, ctx: unknown): Promise<any> {
  const { data, summary } = await tool.run(args, ctx as ToolContext);
  return { ...(z.strictObject(tool.outputSchema!).parse(data) as object), summary };
}

test("an order filled in three parts is one trade, in the report and in the score", async () => {
  const now = Date.now();
  // Order 1 wins 30 in three fills, order 2 loses 10 in one: 1 win of 2, not 3 of 4.
  const fills = [fill(2, -10, now - 1000), fill(1, 5, now - 2000), fill(1, 15, now - 3000), fill(1, 10, now - 4000)];
  const hl = countingHl(fills);

  const report = await answer(traderReport, { address: addr(1) }, { hl });
  const profile = await analyzeAddress({ hl } as unknown as ToolContext, addr(1), 30);

  assert.equal(report.closedTrades, 2);
  assert.equal(report.winratePct, 50);
  assert.equal(report.avgWinUsd, 30);
  assert.equal(report.avgR, 3);
  assert.equal(report.totalRealizedPnl, 20);
  assert.equal(report.pnlCurve.length, 2);
  for (const key of ["closedTrades", "winratePct", "avgR", "pnlSharpe"] as const) assert.equal(profile[key], report[key], key);
  assert.equal(profile.tradeCount, 2);
});

test("fills of the same millisecond keep the order they happened in", async () => {
  const at = Date.now() - 3_600_000;
  // Newest first, as Hyperliquid serves them: opened from zero, then closed, within one millisecond.
  const hl = countingHl([fill(2, 5, at), { ...fill(1, 0, at), startPosition: "0" }]);

  assert.equal((await answer(traderReport, { address: addr(1) }, { hl })).avgHoldMinutes, 0);
});

test("the report reads the latest 2,000 fills in one request and says when that cuts the window", async () => {
  const now = Date.now();
  const recent = Array.from({ length: 2_000 }, (_, i) => fill(i, 1, now - i * 1000)); // newest first
  const hl = countingHl(recent, [...recent, fill(9_999, -1, now - 20 * DAY)]);

  const fast = await answer(traderReport, { address: addr(1), lookbackDays: 30 }, { hl });
  assert.deepEqual(hl.calls, { userFills: 1, userFillsByTime: 0, clearinghouseState: 0 });
  assert.equal(fast.historyTruncated, true);
  assert.equal(fast.periodStart, now - 1_999_000);
  assert.match(fast.summary, /fullHistory/);

  const full = await answer(traderReport, { address: addr(1), lookbackDays: 30, fullHistory: true }, { hl });
  assert.equal(hl.calls.userFillsByTime, 1);
  assert.equal(full.fillsAnalyzed, 2_001);
  assert.equal(full.historyTruncated, false);
});

test("fills older than the lookback are left out, and an uncut window is not called truncated", async () => {
  const now = Date.now();
  const hl = countingHl([fill(2, 5, now - DAY), fill(1, 5, now - 40 * DAY)]);

  const report = await answer(traderReport, { address: addr(1), lookbackDays: 30 }, { hl });

  assert.equal(report.fillsAnalyzed, 1);
  assert.equal(report.historyTruncated, false);
});

test("a full walk reaches all 10,000 fills Hyperliquid serves, so the cut is reported", async () => {
  const start = Date.now() - 10 * DAY;
  const served = Array.from({ length: 10_000 }, (_, i) => fill(i, 1, start + i * 1000));
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const { startTime } = JSON.parse(String(init?.body));
    return new Response(JSON.stringify(served.filter((f) => f.time >= startTime).slice(0, 2_000)));
  }) as typeof fetch;
  try {
    const hl = new HyperliquidClient({
      infoBaseUrl: "http://hl.test/info", requestTimeoutMs: 1000, maxRetries: 0, rateWeightPerMin: 100_000,
    } as unknown as Config);
    const report = await answer(traderReport, { address: addr(1), fullHistory: true }, { hl });

    assert.equal(report.fillsAnalyzed, 10_000);
    assert.equal(report.historyTruncated, true);
    assert.equal(report.periodStart, start);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("observations from before v1.17.0 stay stored but neither count nor block today's sample", () => {
  const db = new BetterSqlite3(":memory:");
  // The production schema of v1.16, with its dedupe index and a row sampled today.
  db.exec(`
    CREATE TABLE score_snapshots (
      id TEXT PRIMARY KEY, address TEXT NOT NULL, score REAL NOT NULL, account_value REAL NOT NULL, ts INTEGER NOT NULL,
      horizon_days INTEGER NOT NULL, resolved_at INTEGER, forward_pnl REAL, attempts INTEGER NOT NULL DEFAULT 0,
      equity_basis TEXT NOT NULL DEFAULT 'main');
    CREATE UNIQUE INDEX idx_score_dedupe ON score_snapshots(address, horizon_days, ts / 86400000);
    INSERT INTO score_snapshots VALUES ('old', '${addr(1)}', 50, 1000, ${100 * DAY}, 30, ${130 * DAY}, 10, 0, 'traded_dexes');
  `);
  const store = new ScoreStore(db);
  const today = 100 * DAY + 1;

  assert.equal(store.hasSampleForDay(30, today), false);
  store.record({ address: addr(1), score: 70, accountValue: 1000, horizonDays: 30, ts: today });
  store.record({ address: addr(1), score: 71, accountValue: 1000, horizonDays: 30, ts: today + 1 });

  assert.deepEqual(store.counts(), { total: 1, resolved: 0, pending: 1 });
  assert.deepEqual(store.outcomes(), []);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM score_snapshots`).get() as { n: number }).n, 2);
  assert.doesNotThrow(() => new ScoreStore(db), "the migration runs again on every start");
  assert.equal(store.due(10, today + 31 * DAY)[0].allTimePnl, null);
});

/** One observation taken at day 100, its engine, and the PnL histories served to it ("fail" makes the request fail). */
function dueObservation(history: Array<[number, string]>, { allTimePnl, allTimeNow }: { allTimePnl?: number; allTimeNow?: string } = {}) {
  const scores = new ScoreStore(new BetterSqlite3(":memory:"));
  const ts = 100 * DAY;
  scores.record({ address: addr(1), score: 60, accountValue: 1000, horizonDays: SCORE_HORIZON_DAYS, ts, allTimePnl });
  const served = { history: history as Array<[number, string]> | "fail" };
  const store = { alerts: { listActive: () => [] }, signals: { dueForScoring: () => [] }, scores } as unknown as Warehouse;
  const hl = {
    portfolio: async (address: string) => {
      if (served.history === "fail" || address === addr(666)) throw new Error("503");
      return [
        ["month", { pnlHistory: [[0, "999"]] }], ["perpMonth", { pnlHistory: served.history }],
        ...(allTimeNow === undefined ? [] : [["perpAllTime", { pnlHistory: [[0, "0.0"], [1, allTimeNow]] }]]),
      ];
    },
  } as unknown as HyperliquidClient;
  return { scores, served, ts, end: ts + 30 * DAY, engine: new AlertEngine(hl, store, {} as SignalSigner, {} as ToolContext) };
}

test("the outcome is the change of the wallet's perp PnL history over the window", async () => {
  const ts = 100 * DAY;
  const H = 3_600_000;
  const o = dueObservation([[ts - 5 * H, "0.0"], [ts + 10 * H, "150"], [ts + 30 * DAY, "250"], [ts + 30 * DAY + H, "9999"]]);

  await o.engine.tick(o.end + H);

  // At ts the history reads 50 (a third of the way from 0 to 150), at the end 250.
  const [outcome] = o.scores.outcomes();
  assert.ok(Math.abs(outcome.forwardReturn - 0.2) < 1e-9, String(outcome.forwardReturn));
});

test("a window the history does not cover gets no outcome", async () => {
  const ts = 100 * DAY;
  const o = dueObservation([[ts + DAY, "0.0"], [ts + 31 * DAY, "500"]]);

  await o.engine.tick(ts + 31 * DAY);

  assert.deepEqual(o.scores.outcomes(), []);
  assert.deepEqual(o.scores.counts(), { total: 1, resolved: 0, pending: 1 });
  assert.equal(o.scores.abandoned(), 1, "it can never be covered later");
});

test("the outcome does not depend on when it is read: a server that was down for three weeks still gets it", async () => {
  const end = 130 * DAY;
  // Sampled at an all-time PnL of 1,000. Now it is 1,700, of which 400 came after the window: 300 in it.
  const month: Array<[number, string]> = [[end - 9 * DAY, "0.0"], [end - DAY, "50"], [end + DAY, "150"], [end + 21 * DAY, "500"]];
  const o = dueObservation(month, { allTimePnl: 1_000, allTimeNow: "1700" });

  await o.engine.tick(end + 21 * DAY);

  assert.deepEqual(o.scores.outcomes(), [{ score: 60, forwardReturn: 0.3 }]);
});

test("once the month no longer reaches back to the end of the window the observation gets no outcome", async () => {
  const end = 130 * DAY;
  const o = dueObservation([[end + DAY, "0.0"], [end + 31 * DAY, "500"]], { allTimePnl: 1_000, allTimeNow: "1700" });

  await o.engine.tick(end + 31 * DAY);

  assert.deepEqual(o.scores.outcomes(), []);
  assert.equal(o.scores.abandoned(), 1);
});

test("failed requests do not write an observation off while its outcome can still be read", async () => {
  const end = 130 * DAY;
  const MINUTE = 60_000;
  const month: Array<[number, string]> = [[end - DAY, "0.0"], [end + DAY, "0.0"]];
  const o = dueObservation("fail" as never, { allTimePnl: 0, allTimeNow: "100" });
  for (let i = 0; i < 60; i++) await o.engine.tick(end + i * MINUTE); // an hour of outage
  assert.equal(o.scores.abandoned(), 0);

  o.served.history = month;
  for (let i = 60; i < 120; i++) await o.engine.tick(end + i * MINUTE);

  assert.deepEqual(o.scores.outcomes(), [{ score: 60, forwardReturn: 0.1 }]);
});

test("an address that always fails does not hold up the others, and is given up once out of reach", async () => {
  const end = 130 * DAY;
  const o = dueObservation([[end - DAY, "0.0"], [end + 2 * DAY, "0.0"]], { allTimePnl: 0, allTimeNow: "100" });
  // 40 older rows of one dead address, ahead of the healthy one by age.
  for (let i = 1; i <= 40; i++) {
    o.scores.record({ address: addr(666), score: 1, accountValue: 1, horizonDays: SCORE_HORIZON_DAYS, ts: o.ts - i * DAY, allTimePnl: 0 });
  }

  for (let i = 0; i < 60; i++) await o.engine.tick(end + i * 60_000);

  assert.equal(o.scores.outcomes().length, 1);
  o.scores.record({ address: addr(2), score: 50, accountValue: 1000, horizonDays: SCORE_HORIZON_DAYS, ts: o.ts + 1, allTimePnl: 0 });
  await o.engine.tick(end + 60 * 60_000);
  assert.equal(o.scores.counts().resolved, 2, "a new observation goes ahead of retries");

  for (let i = 0; i < 20; i++) await o.engine.tick(end + 32 * DAY + i * 60_000);
  assert.equal(o.scores.abandoned(), 40);
});

test("the sampler stores the all-time perp PnL with each observation, and samples even when it cannot be read", async () => {
  const db = new BetterSqlite3(":memory:");
  const scores = new ScoreStore(db);
  const hl = {
    ...countingHl([]),
    portfolio: async (address: string) => {
      if (address === addr(2)) throw new Error("503");
      return [["perpMonth", { pnlHistory: [[1, "5"]] }], ["perpAllTime", { pnlHistory: [[1, "10"], [2, "-1234.5"]] }]];
    },
  };
  const ctx = { config: { whaleAddresses: [addr(1), addr(2)] }, hl, store: { cohort: { get: () => null }, scores } } as unknown as ToolContext;

  await new ScoreSampler(ctx, 0).runOnce(100 * DAY);

  const saved = scores.due(10, 200 * DAY).map((r) => [r.address, r.allTimePnl]);
  assert.deepEqual(saved.sort(), [[addr(1), -1234.5], [addr(2), null]]);
});

test("a sample refused because the cohort is still being collected is retried within the day", async () => {
  const cohort: { get: () => unknown } = { get: () => null };
  const scores = new ScoreStore(new BetterSqlite3(":memory:"));
  const ctx = { config: { whaleAddresses: [], leaderboardUrl: "http://lb.test" }, hl: countingHl([]), store: { cohort, scores } } as unknown as ToolContext;
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const sampler = new ScoreSampler(ctx, 0);
  try {
    sampler.start();
    mock.timers.tick(300_000);
    await settle();
    assert.equal(scores.counts().total, 0);

    cohort.get = () => ({ addresses: [addr(1)], ageSeconds: 1, strategy: "openPositions" });
    mock.timers.tick(10 * 60_000);
    for (let i = 0; i < 5; i++) await settle();
    assert.equal(scores.counts().total, 1);
  } finally {
    sampler.stop();
    mock.timers.reset();
  }
});

test("the sampler scores the whole cohort of 60 with one fills request each and keeps the profiles", async () => {
  const scores = new ScoreStore(new BetterSqlite3(":memory:"));
  const hl = countingHl([]);
  const ctx = {
    config: { whaleAddresses: Array.from({ length: 60 }, (_, i) => addr(i + 1)) }, hl, store: { cohort: { get: () => null }, scores },
  } as unknown as ToolContext;

  const result = await new ScoreSampler(ctx, 0).runOnce();

  assert.equal(result.sampled, 60);
  assert.equal(hl.calls.userFills, 60);
  assert.equal(scores.getProfile(addr(60), 30, 0)?.profile.accountValue, 250_000);
});

test("hl_smart_money_score uses background profiles, loads at most 8 live and says what is missing", async () => {
  const scores = new ScoreStore(new BetterSqlite3(":memory:"));
  const cohort = Array.from({ length: 20 }, (_, i) => addr(i + 1));
  const hl = countingHl([]);
  const ctx = { hl, config: { whaleAddresses: cohort }, store: { cohort: { get: () => null }, scores } };
  const profile = await analyzeAddress(ctx as unknown as ToolContext, addr(1), 30);
  for (const address of cohort.slice(0, 5)) scores.saveProfile({ ...profile, address }, 30, Date.now() - 7_200_000);
  hl.calls.userFills = 0;

  const out = await answer(smartMoneyScore, { topN: 20, limit: 100 }, ctx);

  assert.equal(hl.calls.userFills, 8);
  assert.equal(out.analyzed, 13);
  assert.equal(out.walletsRequested, 20);
  assert.equal(out.notAnalyzed, 7);
  assert.match(out.summary, /7 not analyzed/);
  const ages = out.ranked.map((r: { profileAgeSeconds: number }) => r.profileAgeSeconds).sort((a: number, b: number) => b - a);
  assert.ok(ages[4] >= 7_200 && ages[5] < 60, String(ages));
  assert.equal(scores.counts().total, 0, "a caller's query never enters the calibration");
});

test("a wallet whose history is cut says since when it was counted, live and from a stored profile", async () => {
  const now = Date.now();
  const hl = countingHl(Array.from({ length: 2_000 }, (_, i) => fill(i, 1, now - i * 1000)));
  const scores = new ScoreStore(new BetterSqlite3(":memory:"));
  const ctx = { hl, config: { whaleAddresses: [addr(1)] }, store: { cohort: { get: () => null }, scores } };

  const live = await answer(smartMoneyScore, {}, ctx);
  const stored = await answer(smartMoneyScore, {}, ctx);

  assert.equal(hl.calls.userFills, 1);
  for (const { ranked } of [live, stored]) {
    assert.equal(ranked[0].historyTruncated, true);
    assert.equal(ranked[0].periodStart, now - 1_999_000);
  }
});

test("a profile taken over another lookback is not passed off as the requested one", async () => {
  const scores = new ScoreStore(new BetterSqlite3(":memory:"));
  const hl = countingHl([]);
  const ctx = { hl, config: { whaleAddresses: [addr(1)] }, store: { cohort: { get: () => null }, scores } };
  scores.saveProfile(await analyzeAddress(ctx as unknown as ToolContext, addr(1), 30), 30);
  hl.calls.userFills = 0;

  await answer(smartMoneyScore, { lookbackDays: 7 }, ctx);

  assert.equal(hl.calls.userFills, 1);
});
