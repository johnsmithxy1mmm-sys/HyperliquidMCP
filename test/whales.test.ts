/** Whale cohort by open positions, background snapshots, and changes computed from them. */
import { test } from "node:test";
import assert from "node:assert/strict";
import BetterSqlite3 from "better-sqlite3";
import { z } from "zod";
import { AlertEngine } from "../src/alerts/engine.js";
import type { AlertRecord } from "../src/alerts/types.js";
import type { HyperliquidClient } from "../src/core/hlClient.js";
import { CohortRefresher } from "../src/hl/cohortRefresh.js";
import { compareWallets } from "../src/hl/whaleChange.js";
import type { SignalSigner } from "../src/signals/signer.js";
import { CohortStore } from "../src/store/cohortStore.js";
import { WalletPositionStore } from "../src/store/walletPositionStore.js";
import type { Warehouse } from "../src/store/warehouse.js";
import type { ToolContext, ToolDef } from "../src/tools/registry.js";
import { liquidationMap } from "../src/tools/premium/liquidationMap.js";
import { whaleFlowAlerts } from "../src/tools/premium/whaleFlowAlerts.js";
import { whalePositions } from "../src/tools/premium/whalePositions.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

/** coin -> [signed size, price] */
type Book = Record<string, [number, number]>;

function accountState(book: Book) {
  const margin = { accountValue: "1000000", totalNtlPos: "0", totalRawUsd: "0", totalMarginUsed: "0" };
  return {
    marginSummary: margin, crossMarginSummary: margin, crossMaintenanceMarginUsed: "0", withdrawable: "0",
    assetPositions: Object.entries(book).map(([coin, [szi, px]]) => ({
      type: "oneWay",
      position: {
        coin, szi: String(szi), entryPx: String(px), positionValue: String(Math.abs(szi) * px), unrealizedPnl: "0", returnOnEquity: "0",
        leverage: { type: "cross", value: 1 }, liquidationPx: String(px * 0.9), marginUsed: "0", maxLeverage: 40,
      },
    })),
  };
}

const MARKETS = [
  { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] },
  [{ markPx: "100", prevDayPx: "100", funding: "0", oraclePx: "100", openInterest: "0", dayNtlVlm: "0" }],
];

/** A server whose wallets' books the test edits; "fail" makes a wallet's request fail. */
function world(books: Record<string, Book | "fail">, { leaderboardUrl, env = Object.keys(books) }: { leaderboardUrl?: string; env?: string[] } = {}) {
  const db = new BetterSqlite3(":memory:");
  const store = { cohort: new CohortStore(db), walletPositions: new WalletPositionStore(db) } as unknown as Warehouse;
  const hl = {
    metaAndAssetCtxs: async () => MARKETS,
    perpDexs: async () => [null, { name: "xyz" }],
    clearinghouseState: async (address: string) => {
      const book = books[address];
      if (book === "fail" || book === undefined) throw new Error("429 Too Many Requests");
      return accountState(book);
    },
  } as unknown as HyperliquidClient;
  const config = { whaleAddresses: env, leaderboardUrl, requestTimeoutMs: 1000 };
  return { books, db, store, hl, ctx: { hl, store, config } as unknown as ToolContext };
}

async function trackerFor(ctx: ToolContext) {
  const { WhaleTracker } = await import("../src/hl/whaleTracker.js");
  return new WhaleTracker(ctx, 0);
}

/** Runs a tool and checks its answer against its own strict output schema, as the registry does. */
async function answer(tool: ToolDef, args: Record<string, unknown>, ctx: ToolContext): Promise<any> {
  const { data } = await tool.run(args, ctx);
  return z.strictObject(tool.outputSchema!).parse(data);
}

const cohortOf = (store: Warehouse) => store.cohort.get()?.addresses ?? [];

async function withEnv<T>(vars: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  apply(vars);
  try {
    return await run();
  } finally {
    apply(saved);
  }
}

test("the cohort is the wallets with the largest peak open positions over 24h", async () => {
  const [big, small, empty, closer] = [1, 2, 3, 4].map(addr);
  const w = world({ [small]: { BTC: [1, 100] }, [empty]: {}, [big]: { BTC: [-50, 100] }, [closer]: { BTC: [20, 100] } });
  const tracker = await trackerFor(w.ctx);
  const t0 = Date.now();

  await tracker.runOnce(t0);
  assert.deepEqual(cohortOf(w.store), [big, closer, small], "ranked by gross notional; a wallet with no positions is not a whale");

  w.books[closer] = {};
  await tracker.runOnce(t0 + 2 * HOUR);
  assert.deepEqual(cohortOf(w.store), [big, closer, small], "closed two hours ago: still in, so its exit shows");

  await tracker.runOnce(t0 + 26 * HOUR);
  assert.deepEqual(cohortOf(w.store), [big, small], "24h after closing it drops out");
});

test("HL_COHORT_SIZE bounds the cohort, 60 by default", async () => {
  const books = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [addr(i + 1), { BTC: [i + 1, 100] } as Book]));
  const w = world(books);

  await (await trackerFor(w.ctx)).runOnce(Date.now());

  assert.equal(cohortOf(w.store).length, 60);
  assert.equal(cohortOf(w.store)[0], addr(70));
});

test("a failed load is not recorded as an empty wallet, and under 80% loaded the cohort stays", async () => {
  const wallets = [1, 2, 3, 4].map(addr);
  const w = world(Object.fromEntries(wallets.map((a, i) => [a, { BTC: [i + 1, 100] } as Book])));
  const tracker = await trackerFor(w.ctx);
  const t0 = Date.now();
  await tracker.runOnce(t0);
  const before = cohortOf(w.store);

  w.books[wallets[3]] = "fail";
  w.books[wallets[0]] = { BTC: [500, 100] }; // would lead the ranking
  await tracker.runOnce(t0 + 2 * HOUR);

  assert.equal(w.store.walletPositions.nearest(wallets[3], "", t0 + 2 * HOUR, HOUR), undefined);
  assert.deepEqual(cohortOf(w.store), before, "3 of 4 loaded");

  w.books[wallets[3]] = {};
  await tracker.runOnce(t0 + 2 * HOUR + 15 * 60_000);
  assert.deepEqual(w.store.walletPositions.nearest(wallets[3], "", t0 + 2 * HOUR + 15 * 60_000, HOUR)?.positions, {});
  assert.equal(cohortOf(w.store)[0], wallets[0], "the skipped re-rank happens on the next good pass, not an hour later");
});

test("with a leaderboard the tracker watches the pool, HL_WHALE_ADDRESSES and the current cohort", async () => {
  const [pooled, manual, left] = [1, 2, 3].map(addr);
  const w = world({ [pooled]: { BTC: [1, 100] }, [manual]: { BTC: [2, 100] }, [left]: {} }, { leaderboardUrl: "http://lb.test", env: [manual] });
  const now = Date.now();
  w.store.cohort.replaceCandidates([pooled]);
  // A v1.16 cohort picked by equity; `left` closed an hour ago and fell off the leaderboard.
  w.store.cohort.replace([{ address: left, accountValue: 1, pnl: 0, rankBy: 1 }], "accountValue", now);
  w.store.walletPositions.record(left, "", { BTC: { szi: 9, ntlUsd: 900 } }, now - HOUR);

  await (await trackerFor(w.ctx)).runOnce(now);

  assert.deepEqual(cohortOf(w.store), [left, manual, pooled]);
  assert.equal(w.store.cohort.get()?.strategy, "openPositions");
});

test("a leaderboard strategy chosen by the operator is not overwritten by the tracker", async () => {
  const [a, b] = [1, 2].map(addr);
  const w = world({ [a]: { BTC: [1, 100] }, [b]: { BTC: [5, 100] } }, { leaderboardUrl: "http://lb.test" });
  const now = Date.now();
  w.store.cohort.replace([{ address: a, accountValue: 1, pnl: 0, rankBy: 1 }], "pnlMonth", now);

  await withEnv({ HL_COHORT_STRATEGY: "pnlMonth" }, async () => (await trackerFor(w.ctx)).runOnce(now));

  assert.deepEqual(cohortOf(w.store), [a]);
  assert.ok(w.store.walletPositions.nearest(a, "", now, HOUR), "its positions are still recorded");
});

test("the refresher stores the candidate pool, and the cohort only under a leaderboard strategy", async () => {
  const row = (n: number, accountValue: number, pnl: number, vlm: number) => ({
    ethAddress: addr(n), accountValue, windowPerformances: [["week", { pnl: 0, vlm }], ["month", { pnl, vlm: 0 }]],
  });
  // 200 rich wallets push the busy and the profitable one out of the equity top 150.
  const rows = [
    ...Array.from({ length: 200 }, (_, i) => row(i + 1, 1_000_000 + i, 0, 0)),
    row(900, 60_000, 5_000_000, 0), row(901, 60_000, 0, 9e9), row(902, 100, 9e9, 9e9),
  ];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ leaderboardRows: rows }))) as typeof fetch;
  const w = world({}, { leaderboardUrl: "http://lb.test" });
  const refresher = new CohortRefresher(w.ctx.config, w.store.cohort);
  try {
    await withEnv({ HL_COHORT_STRATEGY: undefined }, () => refresher.refresh());
    const pool = w.store.cohort.candidates();
    assert.ok(pool.includes(addr(900)) && pool.includes(addr(901)));
    assert.ok(!pool.includes(addr(902)), "under the $50k floor");
    assert.equal(w.store.cohort.get(), null, "picking the cohort is the tracker's job");

    await withEnv({ HL_COHORT_STRATEGY: "accountValue" }, () => refresher.refresh());
    assert.equal(w.store.cohort.get()?.strategy, "accountValue");
    assert.equal(cohortOf(w.store)[0], addr(200));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("snapshots past 26h are thinned to one per wallet per day and dropped after 90 days", () => {
  const db = new BetterSqlite3(":memory:");
  const store = new WalletPositionStore(db);
  const now = 1_000 * DAY + 12 * HOUR;
  for (const ago of [1, 2, 25]) store.record(addr(1), "", {}, now - ago * HOUR);
  for (const hour of [1, 2, 3]) {
    store.record(addr(1), "", {}, 990 * DAY + hour * HOUR);
    store.record(addr(2), "", {}, 990 * DAY + hour * HOUR);
  }
  store.record(addr(1), "", {}, now - 91 * DAY);

  store.prune(now);
  store.prune(now);

  const rows = db.prepare(`SELECT address, at FROM wallet_positions ORDER BY address, at`).all() as Array<{ address: string; at: number }>;
  assert.deepEqual(rows.map((r) => [r.address, r.at]), [
    [addr(1), 990 * DAY + HOUR], [addr(1), now - 25 * HOUR], [addr(1), now - 2 * HOUR], [addr(1), now - HOUR],
    [addr(2), 990 * DAY + HOUR],
  ]);
});

test("the first call has 1h and 24h changes once the background history exists", async () => {
  const [a, b] = [1, 2].map(addr);
  const w = world({ [a]: { BTC: [10, 100], ETH: [-5, 100] }, [b]: { BTC: [10, 100] } });
  const tracker = await trackerFor(w.ctx);
  const now = Date.now();
  await tracker.runOnce(now - DAY);
  w.books[a] = { BTC: [15, 110], ETH: [-5, 100] };
  await tracker.runOnce(now - HOUR);
  w.books[a] = { BTC: [15, 120] }; // ETH short closed; b only saw the price rise
  w.books[b] = { BTC: [10, 120] };

  const positions = await answer(whalePositions, {}, w.ctx);
  const flow = await answer(whaleFlowAlerts, { thresholdUsd: 100, lookbackMinutes: 60 }, w.ctx);

  const coin = (name: string) => positions.coins.find((c: { coin: string }) => c.coin === name);
  assert.equal(coin("BTC").change1hUsd, 0, "a price rise is not a purchase");
  assert.equal(coin("BTC").change24hUsd, 600, "5 BTC bought, at the current 120");
  assert.equal(coin("ETH").change1hUsd, 500, "the closed short is bought back, at the baseline price");
  assert.equal(coin("ETH").netBias, "flat");
  assert.equal(positions.change1h.walletsCompared, 2);
  assert.ok(Math.abs(positions.change1h.baselineAgeMinutes - 60) < 1);
  assert.equal(positions.changeNote, null);
  assert.equal(flow.baselineFound, true);
  assert.deepEqual(flow.alerts.map((x: any) => [x.coin, x.changeUsd, x.fullyClosed]), [["ETH", 500, true]]);
  assert.equal(flow.walletsCompared, 2);
});

test("without history the change is null with an explanation, not zero", async () => {
  const w = world({ [addr(1)]: { BTC: [10, 100] } });

  const positions = await answer(whalePositions, {}, w.ctx);
  const flow = await answer(whaleFlowAlerts, {}, w.ctx);

  assert.equal(positions.coins[0].change1hUsd, null);
  assert.equal(positions.coins[0].change24hUsd, null);
  assert.match(positions.changeNote, /history/i);
  assert.equal(flow.baselineFound, false);
  assert.match(flow.note, /history/i);
});

test("a wallet that fails to load or is new to the cohort does not count as a trade", async () => {
  const [a, b, fresh] = [1, 2, 3].map(addr);
  const w = world({ [a]: { BTC: [10, 100] }, [b]: { BTC: [10, 100] }, [fresh]: "fail" });
  await (await trackerFor(w.ctx)).runOnce(Date.now() - HOUR);
  w.store.cohort.replace([a, b, fresh].map((address) => ({ address, accountValue: 1, pnl: 0, rankBy: 1 })), "openPositions");
  w.books[a] = { BTC: [11, 100] };
  w.books[b] = "fail";
  w.books[fresh] = { BTC: [99, 100] };

  const { coins, change1h } = await answer(whalePositions, {}, w.ctx);

  assert.equal(coins[0].change1hUsd, 100);
  assert.equal(change1h.walletsCompared, 1);
});

test("for HIP-3 and caller-supplied wallets the call itself records the baseline, and says so", async () => {
  const w = world({ [addr(1)]: { BTC: [10, 100] } }, { env: [] });
  const cohort = [addr(1)];

  const first = await answer(whalePositions, { cohort }, w.ctx);
  await answer(whalePositions, { cohort, dex: "xyz" }, w.ctx);
  await answer(whaleFlowAlerts, { cohort }, w.ctx);

  assert.equal(first.snapshots, "on_call");
  assert.match(first.changeNote, /call again/i);
  const rows = w.db.prepare(`SELECT dex, COUNT(*) AS n FROM wallet_positions GROUP BY dex ORDER BY dex`).all();
  assert.deepEqual(rows, [{ dex: "", n: 1 }, { dex: "xyz", n: 1 }], "repeated calls do not pile up snapshots");
});

test("compareWallets prices a flow at the current price even when the trader has closed", () => {
  const current = new Map([["a", {}], ["b", { BTC: { szi: 1, ntlUsd: 200 } }]]);
  const baseline = new Map([["a", { at: 0, positions: { BTC: { szi: 3, ntlUsd: 300 } } }]]);

  const { flows, walletsCompared, baselineAgeMinutes } = compareWallets(current, baseline, 60_000);

  assert.deepEqual(flows.get("BTC"), { flowUsd: -600, netNow: 0, netPrev: 300 });
  assert.equal(walletsCompared, 1);
  assert.equal(baselineAgeMinutes, 1);
});

test("the liquidation map says which wallets it is built on", async () => {
  const w = world({ [addr(1)]: { BTC: [10, 100] }, [addr(2)]: { BTC: [5, 100] } });
  await (await trackerFor(w.ctx)).runOnce(Date.now());
  w.books[addr(2)] = "fail";

  const map = await answer(liquidationMap, { coin: "BTC" }, w.ctx);

  assert.equal(map.source, "auto");
  assert.equal(typeof map.cohortAgeSeconds, "number");
  assert.equal(map.walletsRequested, 2);
  assert.equal(map.walletsQueried, 1);
});

test("a changed whale cohort is not a flip; a real flip of the same cohort is", async () => {
  const [longs, shorts] = [addr(1), addr(2)];
  const w = world({ [longs]: { BTC: [10, 100] }, [shorts]: { BTC: [-10, 100] } });
  const cohort = (address: string) => w.store.cohort.replace([{ address, accountValue: 1, pnl: 0, rankBy: 1 }], "openPositions");
  // State saved by v1.16: a sign without the cohort it was seen on.
  const alert: AlertRecord = {
    id: "w", subject: "s", type: "whale_net_flip", params: { coin: "BTC" },
    enabled: true, cooldownMinutes: 5, lastFiredAt: null, lastState: { sign: -1 }, createdAt: 0,
  };
  const signals: Array<{ direction: string }> = [];
  const store = {
    ...w.store,
    alerts: {
      listActive: () => [alert],
      updateState: (_id: string, state: unknown) => { alert.lastState = state; },
      recordFired: () => undefined,
    },
    signals: { dueForScoring: () => [], record: (s: { direction: string }) => signals.push(s) },
    scores: { due: () => [] },
  } as unknown as Warehouse;
  let signed = 0;
  const signer = { sign: () => { signed++; return { signature: "sig" }; } } as unknown as SignalSigner;
  const engine = new AlertEngine(w.hl, store, signer, { ...w.ctx, store } as ToolContext);

  cohort(longs);
  assert.equal(await engine.tick(1_000), 0, "state without a cohort key");
  cohort(shorts);
  assert.equal(await engine.tick(2_000), 0, "other wallets, not a flip");
  assert.equal(signed, 0);

  w.books[shorts] = { BTC: [10, 100] };
  assert.equal(await engine.tick(3_000), 1);
  assert.deepEqual(signals.map((s) => s.direction), ["long"]);
});
