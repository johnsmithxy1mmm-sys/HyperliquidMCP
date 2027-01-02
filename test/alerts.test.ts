/** Standing alerts on real stores: the cooldown, one failing row, deletions mid-pass, the whale sweep, limits, late scoring. */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { AlertEngine } from "../src/alerts/engine.js";
import type { AlertParams, AlertType } from "../src/alerts/types.js";
import { ToolError } from "../src/core/errors.js";
import type { SignalSigner } from "../src/signals/signer.js";
import { AlertStore } from "../src/store/alertStore.js";
import { ScoreStore } from "../src/store/scoreStore.js";
import { SignalStore } from "../src/store/signalStore.js";
import { SqliteSnapshotStore } from "../src/store/sqliteSnapshots.js";
import { createAlert, listAlerts } from "../src/tools/premium/alerts.js";
import type { ToolContext } from "../src/tools/registry.js";

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = Date.UTC(2027, 0, 15, 12);
const addr = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
const addrs = (from: number, count: number) => Array.from({ length: count }, (_, i) => addr(from + i));
const tick = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => mock.timers.enable({ apis: ["Date"], now: T0 }));
afterEach(() => mock.timers.reset());

/** A net position of `szi` BTC, as Hyperliquid reports it. */
const holding = (szi: number, coin = "BTC") => ({
  marginSummary: { accountValue: "1", totalNtlPos: "1", totalRawUsd: "0", totalMarginUsed: "0" },
  withdrawable: "0",
  assetPositions: [{ position: {
    coin, szi: String(szi), entryPx: "100", positionValue: String(Math.abs(szi) * 100), unrealizedPnl: "0",
    leverage: { type: "cross", value: 1 }, liquidationPx: null, marginUsed: "0",
  } }],
});

function world() {
  const db = new Database(":memory:");
  const markets: Record<string, { px: number; apr?: number; delisted?: boolean }> = { BTC: { px: 100 }, ETH: { px: 100 } };
  const asked: string[] = [];
  const hooks: { markets?: () => void; wallet?: (address: string) => unknown } = {};
  const table = (coins: string[]) => [
    { universe: coins.map((name) => ({ name, szDecimals: 2, maxLeverage: 40, isDelisted: markets[name].delisted })) },
    coins.map((name) => ({
      markPx: String(markets[name].px), prevDayPx: "100", oraclePx: "100", openInterest: "1", dayNtlVlm: "1",
      funding: String((markets[name].apr ?? 0) / 8760),
    })),
  ];
  const hl = {
    metaAndAssetCtxs: async () => {
      await tick();
      hooks.markets?.();
      return table(Object.keys(markets).filter((c) => !c.includes(":")));
    },
    metaAndAssetCtxsForDex: async (dex: string) => table(Object.keys(markets).filter((c) => c.startsWith(`${dex}:`))),
    perpDexs: async () => [null, { name: "xyz" }],
    clearinghouseState: async (address: string, dex?: string) => {
      asked.push(`${address}|${dex ?? ""}`);
      return (await hooks.wallet?.(address)) ?? holding(1);
    },
    candles: async (): Promise<unknown> => [],
  };
  const store = {
    alerts: new AlertStore(db), signals: new SignalStore(db), snapshots: new SqliteSnapshotStore(db), scores: new ScoreStore(db),
    cohort: { get: () => null },
  };
  const sent: Array<{ subject: string; message: string }> = [];
  const ctx = { hl, store, subject: "key-1", config: { whaleAddresses: [] } } as unknown as ToolContext;
  const signer = { sign: () => ({ signature: "sig" }) } as unknown as SignalSigner;
  const engine = new AlertEngine(ctx.hl, ctx.store, signer, ctx, (subject, message) => sent.push({ subject, message }));
  const add = (type: AlertType, params: AlertParams, cooldown = 120, subject = "key-1") => {
    mock.timers.setTime(Date.now() + 1); // distinct creation times
    return store.alerts.create(subject, type, params, cooldown);
  };
  const at = (minutes: number) => mock.timers.setTime(T0 + minutes * MIN);
  const events = (subject = "key-1") => store.alerts.pollUnacked(subject, 200, false);
  const signals = () => db.prepare(`SELECT COUNT(*) FROM signals`).pluck().get();
  const failWrites = (when: string) => db.exec(`CREATE TRIGGER broken BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
  return { db, markets, asked, hooks, hl, store, sent, ctx, engine, add, at, events, signals, failWrites };
}

const create = (ctx: ToolContext, args: Record<string, unknown>) => createAlert.run({ coin: "BTC", cooldownMinutes: 120, ...args }, ctx);
const code = (expected: string) => (err: unknown) => err instanceof ToolError && err.code === expected;

/** Runs a tick every ten minutes with the price that applies then. */
async function priceDay(w: ReturnType<typeof world>, untilMinute: number, priceAt: (minute: number) => number) {
  for (let m = 0; m <= untilMinute; m += 10) {
    w.at(m);
    w.markets.BTC.px = priceAt(m);
    await w.engine.tick();
  }
}

test("a crash inside the cooldown is reported once the cooldown is over, exactly once", async () => {
  const w = world();
  w.add("price_move", { coin: "BTC", movePct: 0.05, windowMinutes: 60 });

  await priceDay(w, 170, (m) => (m < 60 ? 100 : m < 160 ? 106 : 79.5));
  assert.deepEqual(w.sent.map((s) => s.message.slice(0, 15)), ["BTC moved 6.00%"], "silent during the cooldown");
  await priceDay(w, 210, (m) => (m < 60 ? 100 : m < 160 ? 106 : 79.5));

  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1].message, /BTC moved -25\.00%/);
});

test("a crash that is gone by the end of the cooldown is not reported", async () => {
  const w = world();
  w.add("price_move", { coin: "BTC", movePct: 0.05, windowMinutes: 60 });

  await priceDay(w, 260, (m) => (m < 60 ? 100 : m >= 70 && m < 90 ? 79.5 : 106));

  assert.equal(w.sent.length, 1);
});

test("funding that jumps from +80% to -80% fires again, in the other direction", async () => {
  const w = world();
  w.add("funding_apr", { coin: "BTC", aprThreshold: 0.5 }, 60);

  w.markets.BTC.apr = 0.8;
  await w.engine.tick();
  w.markets.BTC.apr = -0.8;
  w.at(30);
  await w.engine.tick();
  assert.equal(w.sent.length, 1, "the cooldown holds it back");
  w.at(61);
  await w.engine.tick();
  w.at(200);
  await w.engine.tick();

  assert.deepEqual(w.events().map((e) => e.payload.direction), ["short", "long"]);
});

test("a state saved without its sign does not fire by itself, but the next change of sign does", async () => {
  const w = world();
  const a = w.add("funding_apr", { coin: "BTC", aprThreshold: 0.5 }, 60);
  w.store.alerts.updateState(a.id, { over: true }, null);

  w.markets.BTC.apr = -0.8;
  await w.engine.tick();
  assert.equal(w.sent.length, 0);
  w.markets.BTC.apr = 0.8;
  await w.engine.tick();

  assert.equal(w.sent.length, 1);
});

test("one alert whose writes fail does not stop the next one, and /healthz shows the error", async () => {
  const w = world();
  const first = w.add("funding_apr", { coin: "BTC", aprThreshold: 0.5 });
  w.add("funding_apr", { coin: "ETH", aprThreshold: 0.5 });
  w.markets.BTC.apr = w.markets.ETH.apr = 0.8;
  w.failWrites(`INSERT ON fired_events WHEN NEW.alert_id = '${first.id}'`);

  await w.engine.tick();

  assert.deepEqual(w.events().map((e) => e.payload.coin), ["ETH"]);
  assert.match(String(w.engine.status().lastTickError), /disk I\/O error/);
});

test("a failure between the event and the state keeps the event", async () => {
  const w = world();
  w.add("funding_apr", { coin: "BTC", aprThreshold: 0.5 });
  w.markets.BTC.apr = 0.8;
  w.failWrites("UPDATE ON alerts");

  await w.engine.tick();

  assert.equal(w.events().length, 1);
});

for (const params of ["{broken", "null", '{"coin":5}', '{"coin":"BTC","cohort":"0x1"}']) {
  test(`an alert stored with params ${params} is skipped, reported, and stays visible and deletable`, async () => {
    const w = world();
    const bad = w.add("whale_net_flip", { coin: "BTC" });
    w.db.prepare(`UPDATE alerts SET params = ? WHERE id = ?`).run(params, bad.id);
    w.add("funding_apr", { coin: "ETH", aprThreshold: 0.5 });
    w.markets.ETH.apr = 0.8;

    await w.engine.tick();

    assert.equal(w.sent.length, 1, "the healthy alert fired");
    assert.match(String(w.engine.status().lastTickError), /unreadable/);
    const { data } = await listAlerts.run({}, w.ctx);
    const listed = (data as { alerts: Array<{ id: string; note?: string }> }).alerts.find((a) => a.id === bad.id);
    assert.match(String(listed?.note), /unreadable/);
    assert.equal(w.store.alerts.delete(bad.id, "key-1"), true);
  });
}

test("alerts deleted while the pass is loading are not sent, stored or signed", async () => {
  const w = world();
  const price = w.add("funding_apr", { coin: "BTC", aprThreshold: 0.5 });
  const whale = w.add("whale_net_flip", { coin: "BTC", cohort: [addr(1)] }, 5);
  await w.engine.tick(); // the cohort is long
  w.markets.BTC.apr = 0.8;
  w.hooks.markets = () => void w.store.alerts.delete(price.id, "key-1");
  w.hooks.wallet = () => {
    w.store.alerts.delete(whale.id, "key-1");
    return holding(-1);
  };

  await w.engine.tick();

  assert.deepEqual([w.sent.length, w.events().length, w.signals()], [0, 0, 0]);
});

test("alerts of a disabled key are not evaluated", async () => {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE api_keys (key_hash TEXT PRIMARY KEY, disabled INTEGER NOT NULL);
           INSERT INTO api_keys VALUES ('off', 0), ('on', 0);`);
  const alerts = new AlertStore(db);
  for (const subject of ["off", "on", "house", "local"]) alerts.create(subject, "price_move", { coin: "BTC" }, 60);
  db.exec(`UPDATE api_keys SET disabled = 1 WHERE key_hash = 'off'`);

  assert.deepEqual(alerts.listActive().map((a) => a.subject).sort(), ["house", "local", "on"]);
});

test("a whale sweep that hangs delays no price alert, and a second sweep does not start over it", async () => {
  const w = world();
  w.add("whale_net_flip", { coin: "BTC", cohort: [addr(1)] });
  w.add("funding_apr", { coin: "BTC", aprThreshold: 0.5 });
  let release = (_state: unknown): void => {};
  w.hooks.wallet = () => new Promise((resolve) => { release = resolve; });

  const sweeping = w.engine.tick();
  while (w.asked.length === 0) await tick();
  w.at(1);
  w.markets.BTC.apr = 0.8;
  await w.engine.tick();

  assert.equal(w.sent.length, 1);
  assert.equal(w.asked.length, 1);
  release(holding(1));
  await sweeping;
});

test("a stopped engine asks for no more wallets and fires nothing", async () => {
  const w = world();
  const a = w.add("whale_net_flip", { coin: "BTC", cohort: [addr(1)] }, 5);
  w.add("whale_net_flip", { coin: "BTC", cohort: [addr(2)] }, 5);
  await w.engine.tick();
  const before = w.asked.length;
  w.hooks.wallet = () => {
    w.engine.stop();
    return holding(-1);
  };

  await w.engine.tick();

  assert.equal(w.asked.length, before + 1);
  assert.equal(w.sent.length, 0);
  assert.equal((w.store.alerts.list("key-1").find((x) => x.id === a.id)?.lastState as { sign: number }).sign, 1);
});

test("the 101st wallet of a key is refused with the number in use; the same wallets count once", async () => {
  const w = world();
  await create(w.ctx, { type: "whale_net_flip", cohort: addrs(1, 100) });
  await create(w.ctx, { type: "whale_net_flip", coin: "ETH", cohort: addrs(1, 100).map((a) => a.toUpperCase().replace("0X", "0x")) });

  await assert.rejects(create(w.ctx, { type: "whale_net_flip", cohort: [addr(500)] }), (err: unknown) => {
    assert.ok(code("too_many_wallets")(err));
    assert.match((err as Error).message, /\b100\b/);
    assert.equal((err as ToolError).details?.walletsInUse, 100);
    return true;
  });
  await create({ ...w.ctx, subject: "key-2" } as ToolContext, { type: "whale_net_flip", cohort: [addr(500)] });
});

test("the same wallet on another dex is another pair, and the server's cohort costs a key only on a builder dex", async () => {
  const w = world();
  w.markets["xyz:TSLA"] = { px: 100 };
  await create(w.ctx, { type: "whale_net_flip" });
  await create(w.ctx, { type: "whale_net_flip", cohort: addrs(1, 60) });

  await assert.rejects(create(w.ctx, { type: "whale_net_flip", coin: "xyz:TSLA", cohort: addrs(1, 60) }), code("too_many_wallets"));
  await assert.rejects(create(w.ctx, { type: "whale_net_flip", coin: "xyz:TSLA" }), code("too_many_wallets"));
});

test("alerts created over the wallet limit stay, marked, and the engine loads only the first 100 pairs", async () => {
  const w = world();
  w.add("whale_net_flip", { coin: "BTC", cohort: addrs(1, 60) });
  const over = w.add("whale_net_flip", { coin: "BTC", cohort: addrs(100, 60) });
  w.add("whale_net_flip", { coin: "ETH", cohort: addrs(1, 40) });

  await w.engine.tick();

  assert.deepEqual([...new Set(w.asked)].sort(), addrs(1, 60).map((a) => `${a}|`).sort());
  assert.equal(w.asked.length, 60, "a wallet shared by two alerts is loaded once");
  const { data } = await listAlerts.run({}, w.ctx);
  const marked = (data as { alerts: Array<{ id: string; note?: string }> }).alerts.filter((a) => a.note);
  assert.deepEqual(marked.map((a) => a.id), [over.id]);
  assert.match(String(marked[0].note), /100/);
});

test("forty alerts created at once leave twenty, the rest are refused", async () => {
  const w = world();

  const results = await Promise.allSettled(Array.from({ length: 40 }, () => create(w.ctx, { type: "price_move" })));

  assert.equal(w.store.alerts.list("key-1").length, 20);
  const refused = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
  assert.equal(refused.length, 20);
  assert.ok(refused.every(code("too_many_alerts")));
});

test("a move over 100% and a delisted coin are refused", async () => {
  const w = world();
  w.markets.GONE = { px: 1, delisted: true };

  assert.equal(createAlert.inputSchema.movePct?.safeParse(5).success, false);
  assert.equal(createAlert.inputSchema.movePct?.safeParse(1).success, true);
  await assert.rejects(create(w.ctx, { type: "price_move", coin: "GONE" }), code("market_delisted"));
});

/** One signal due `lateMs` ago whose candles come from `candles`. */
function lateSignals(w: ReturnType<typeof world>, count = 1, lateMs = 4 * DAY) {
  const dueAt = Date.now() - lateMs;
  const ids = Array.from({ length: count }, (_, i) =>
    w.store.signals.record({ type: "price_move", coin: "BTC", direction: "long", refPx: 100, horizonMinutes: 1440, ts: dueAt - DAY + i }));
  const scored = () => w.db.prepare(`SELECT scored_px AS px, score_source AS source FROM signals WHERE scored_at IS NOT NULL`).all();
  return { dueAt, ids, scored };
}

test("a late signal without minute candles is priced from the 5m, then the 15m candle that covers the moment", async () => {
  for (const [available, minutes] of [["5m", 5], ["15m", 15]] as const) {
    const w = world();
    const { dueAt, scored } = lateSignals(w);
    const asked: string[] = [];
    // The moment is 1 minute after the open: the open price is the nearest one.
    const t = dueAt - MIN;
    const span = minutes * MIN;
    w.hl.candles = async (...args: unknown[]) => {
      asked.push(String(args[1]));
      return args[1] === available
        ? [{ t: t - span, o: "1", c: "2" }, { t, o: "110", c: "120" }, { t: t + span, o: "3", c: "4" }]
        : [];
    };

    await w.engine.tick();

    assert.deepEqual(asked, available === "5m" ? ["1m", "5m"] : ["1m", "5m", "15m"]);
    assert.deepEqual(scored(), [{ px: 110, source: "historical" }]);
  }
});

test("the close is used when it is nearer, and a candle from after the moment never is", async () => {
  const w = world();
  const { dueAt, scored } = lateSignals(w);
  w.hl.candles = async (...args: unknown[]) => (args[1] === "5m" ? [{ t: dueAt - 4 * MIN, o: "110", c: "120" }] : [{ t: dueAt + MIN, o: "3", c: "4" }]);

  await w.engine.tick();
  assert.deepEqual(scored(), [{ px: 120, source: "historical" }]);

  const later = world();
  const only = lateSignals(later);
  later.hl.candles = async () => [{ t: only.dueAt + 1, o: "3", c: "4" }];
  await later.engine.tick();
  assert.deepEqual(only.scored(), []);
});

test("twenty late signals are priced in one pass and the 21st in the next", async () => {
  const w = world();
  const { scored } = lateSignals(w, 21);
  w.hl.candles = async (...args: unknown[]) => [{ t: Number(args[3]) - 1, o: "110", c: "120" }];

  await w.engine.tick();
  assert.equal(scored().length, 20);
  w.at(1);
  await w.engine.tick();
  assert.equal(scored().length, 21);
});

test("late signals that cannot be priced do not hold back the ones behind them, nor the ones on time", async () => {
  const w = world();
  const { scored } = lateSignals(w, 20);
  w.store.signals.record({ type: "price_move", coin: "ETH", direction: "long", refPx: 100, horizonMinutes: 1440, ts: Date.now() - 3 * DAY });
  w.store.signals.record({ type: "price_move", coin: "ETH", direction: "long", refPx: 100, horizonMinutes: 1440, ts: Date.now() - DAY });
  w.hl.candles = async (...args: unknown[]) => (args[0] === "ETH" ? [{ t: Number(args[3]) - 1, o: "110", c: "120" }] : []);

  await w.engine.tick();
  assert.deepEqual(scored().map((s: any) => s.source), ["live"]);
  w.at(1);
  await w.engine.tick();

  assert.deepEqual(scored().map((s: any) => s.source).sort(), ["historical", "live"]);
});

test("a failed candle request does not write off an old signal: it is priced on a later pass", async () => {
  const w = world();
  const { scored } = lateSignals(w, 1, 10 * DAY); // older than the lag after which a missing price is final
  let down = true;
  w.hl.candles = async (...args: unknown[]) => {
    if (down) throw new Error("429");
    return [{ t: Number(args[3]) - 1, o: "110", c: "120" }];
  };

  await w.engine.tick();
  assert.deepEqual(scored(), []);
  down = false;
  w.at(16);
  await w.engine.tick();

  assert.deepEqual(scored(), [{ px: 110, source: "historical" }]);
});

test("a signal no candle can reach any more is given up even when requests fail", async () => {
  const w = world();
  lateSignals(w, 1, 60 * DAY);
  w.hl.candles = async () => { throw new Error("500"); };

  await w.engine.tick();

  assert.equal(w.store.signals.dueForScoring(Date.now()).length, 0);
});

test("a sweep over 400 cohorts reads each alert a few times, lets other work in, and skips what was deleted meanwhile", async () => {
  const w = world();
  const pool = addrs(1, 29); // 406 pairs of wallets: 400 different cohorts, no request left after the first 29
  const pairs = pool.flatMap((a, i) => pool.slice(i + 1).map((b) => [a, b])).slice(0, 400);
  const ids = pairs.map((cohort, i) => w.add("whale_net_flip", { coin: "BTC", cohort }, 5, `key-${i % 40}`).id);
  w.add("funding_apr", { coin: "BTC", aprThreshold: 0.5 }, 5, "pricer");
  await w.engine.tick(); // every cohort is long
  w.at(10);
  w.asked.length = 0;
  w.hooks.wallet = () => holding(-1);
  let read = 0;
  const listActive = w.store.alerts.listActive.bind(w.store.alerts);
  w.store.alerts.listActive = (...args) => {
    const rows = listActive(...args);
    read += rows.length;
    return rows;
  };

  let swept = false;
  const sweeping = w.engine.tick().then(() => { swept = true; });
  while (w.asked.length < pool.length) await tick();
  w.store.alerts.delete(ids[399], "key-39");
  w.markets.BTC.apr = 0.8;
  await w.engine.tick();
  assert.equal(w.events("pricer").length, 1);
  assert.equal(swept, false, "the price alert did not wait for the sweep");
  await sweeping;

  assert.ok(read < 401 * 8, `${read} alert rows read for 401 alerts`);
  const fired = new Set(w.db.prepare(`SELECT alert_id FROM fired_events WHERE subject <> 'pricer'`).pluck().all());
  assert.deepEqual([fired.size, fired.has(ids[399])], [399, false]);
});
