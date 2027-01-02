/** Candles, funding history and open orders: the newest data, honest windows, the right dex. Examples 4.x and 5.x. */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { getCandles } from "../src/tools/free/getCandles.js";
import { getFundingHistory } from "../src/tools/free/getFundingHistory.js";
import { getOpenOrders } from "../src/tools/free/getOpenOrders.js";
import { ADDRESS, callTool, client, down, fakeNetwork, HOUR, market, meta, restoreFetch, type Body } from "./fake-exchange.js";

const at = (iso: string) => Date.parse(`${iso}:00.000Z`);
const NOW = at("2027-01-01T00:20");

beforeEach(() => mock.timers.enable({ apis: ["Date"], now: NOW }));
afterEach(() => {
  mock.timers.reset();
  restoreFetch();
});

const btc = meta([market("BTC")]);

/** Hourly candles `count` long ending with the one opened at `lastOpen`; candle i closes at 90000 + 13.7 i. */
const candles = (count: number, lastOpen = at("2027-01-01T00:00")) =>
  Array.from({ length: count }, (_, i) => {
    const t = lastOpen - (count - 1 - i) * HOUR;
    const px = String(Math.round((90_000 + 13.7 * i) * 10) / 10);
    return { t, T: t + HOUR - 1, s: "BTC", i: "1h", o: px, h: px, l: px, c: px, v: "1", n: 1 };
  });
const candlePage = (rows: unknown[], args: object = {}) => {
  const net = fakeNetwork((b) => (b.type === "candleSnapshot" ? rows : btc));
  return callTool(getCandles, { coin: "BTC", limit: 100, ...args }).then((r) => ({ ...r, sent: net.sent }));
};
const edges = (data: Body) => [data.candles[0], data.candles.at(-1)].map((c) => [new Date(c.t).toISOString().slice(0, 16), c.c]);

test("5.1 to 5.4 candles start with the newest page, and nextOffset walks the whole history back", async () => {
  const first = await candlePage(candles(250));
  assert.deepEqual(edges(first.data), [["2026-12-27T21:00", 92055], ["2027-01-01T00:00", 93411.3]]);
  assert.equal(first.data.nextOffset, 100);
  assert.equal(first.data.lastCandleClosed, false);
  assert.match(first.text, /93411\.3/);
  assert.match(first.text, /still open/);

  const second = await candlePage(candles(250), { offset: 100 });
  assert.deepEqual(edges(second.data), [["2026-12-23T17:00", 90685], ["2026-12-27T20:00", 92041.3]]);
  assert.equal(second.data.nextOffset, 200);
  assert.equal(second.data.lastCandleClosed, true);
  assert.match(second.text, /older page/i);

  const third = await candlePage(candles(250), { offset: 200 });
  assert.deepEqual(edges(third.data), [["2026-12-21T15:00", 90000], ["2026-12-23T16:00", 90671.3]]);
  assert.equal(third.data.nextOffset, null);

  const joined = [third, second, first].flatMap((p) => p.data.candles.map((c: Body) => c.t));
  assert.deepEqual(joined, candles(250).map((c) => c.t));
});

test("paging stays put when the client passes back the window's end", async () => {
  const first = await candlePage(candles(250));
  assert.equal(first.data.endTime, NOW);

  const next = await candlePage(candles(250), { offset: 100, endTime: first.data.endTime });
  assert.equal(next.sent.find((b) => b.type === "candleSnapshot")!.req.endTime, first.data.endTime);
});

test("5.5 to 5.8 the end of history, one candle, none, and a closed last candle", async () => {
  const exact = await candlePage(candles(200), { offset: 100 });
  assert.equal(exact.data.candles.length, 100);
  assert.equal(exact.data.nextOffset, null);

  const one = await candlePage(candles(1));
  assert.equal(one.data.candles.length, 1);
  assert.equal(one.data.nextOffset, null);
  assert.equal(one.data.lastCandleClosed, false);

  const none = await candlePage([]);
  assert.deepEqual(none.data.candles, []);
  assert.equal(none.data.nextOffset, null);
  assert.equal(none.data.lastCandleClosed, null);
  assert.doesNotMatch(none.text, /last|NaN/);

  const closed = await candlePage(candles(5, at("2026-12-31T23:00")));
  assert.equal(closed.data.lastCandleClosed, true);
  assert.doesNotMatch(closed.text, /still open/);
});

test("5.9, 5.10 a window that cannot be served is refused before any request", async () => {
  const end = at("2027-01-01T00:00");
  for (const window of [
    { startTime: end, endTime: end },
    { startTime: end + HOUR, endTime: end },
    { startTime: NOW + HOUR, endTime: NOW + 2 * HOUR },
    { startTime: end - 5_010 * HOUR, endTime: end },
  ]) {
    const { data, isError, sent } = await candlePage(candles(1), { interval: "1h", ...window });
    assert.equal(isError, true);
    assert.equal(data.error, "invalid_range");
    assert.equal(sent.length, 0);
  }
  assert.match((await candlePage([], { startTime: end - 5_010 * HOUR, endTime: end })).text, /5,?000/);

  for (const hours of [4_999, 5_000]) {
    assert.equal((await candlePage(candles(1), { startTime: end - hours * HOUR, endTime: end })).isError, false);
  }
});

const FUNDING_END = at("2027-01-01T00:00");
/** Hourly rates for the `rates.length` hours before the new year, served like Hyperliquid: oldest first, 500 a page. */
const funding = (rates: number[], lastHour = FUNDING_END - HOUR) =>
  fakeNetwork((b) => {
    if (b.type !== "fundingHistory") return btc;
    return rates
      .map((rate, i) => ({ coin: "BTC", fundingRate: String(rate), premium: "0", time: lastHour - (rates.length - 1 - i) * HOUR }))
      .filter((e) => e.time >= b.startTime && e.time <= b.endTime)
      .slice(0, 500);
  });
const RATES = [
  ...Array<number>(2_200).fill(0.0000125),
  ...Array<number>(2_500).fill(0.0000317),
  ...Array<number>(2_500).fill(-0.0000083),
];
const DAYS_300 = { coin: "BTC", startTime: FUNDING_END - 7_200 * HOUR, endTime: FUNDING_END };
const near = (actual: number, expected: number, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual}, expected ${expected}`);

for (const [id, rates, count, first, truncated, cumulative, avgHourly] of [
  ["4.1", RATES, 5_000, "2026-06-06T16:00", true, 0.0585, 0.0000117],
  ["4.3", RATES.slice(-5_000), 5_000, "2026-06-06T16:00", false, 0.0585, 0.0000117],
  ["4.4", RATES.slice(-5_001), 5_000, "2026-06-06T16:00", true, 0.0585, 0.0000117],
  ["4.5", RATES.slice(-4_999), 4_999, "2026-06-06T17:00", false, 0.0584683, 0.000011696],
  ["4.6", Array<number>(120).fill(0.0000125), 120, "2026-12-27T00:00", false, 0.0015, 0.0000125],
  ["4.7", [-0.0000083], 1, "2026-12-31T23:00", false, -0.0000083, -0.0000083],
] as const) {
  test(`${id} funding over 300 days with ${rates.length} hours of history`, async () => {
    funding([...rates]);
    const { data, text } = await callTool(getFundingHistory, DAYS_300);

    assert.equal(data.count, count);
    assert.equal(data.truncated, truncated);
    assert.equal(data.windowStart, at(first));
    assert.equal(data.windowEnd, at("2026-12-31T23:00"));
    near(data.cumulative, cumulative);
    near(data.avgHourly, avgHourly, 1e-9);
    near(data.avgApr, avgHourly * 8760, 2e-6);
    assert.ok(text.includes(first.slice(0, 10)), text);
    assert.equal(/truncated/i.test(text), truncated);
    assert.doesNotMatch(text, /300/);
  });
}

test("4.4 the 5,001st hour is noticed when the window begins with it", async () => {
  funding(RATES.slice(-5_001));
  const { data } = await callTool(getFundingHistory, { ...DAYS_300, startTime: FUNDING_END - 5_001 * HOUR });

  assert.equal(data.count, 5_000);
  assert.equal(data.truncated, true);
});

test("4.8 no funding in the window is no average, not a zero one", async () => {
  funding([]);
  const { data, text } = await callTool(getFundingHistory, DAYS_300);

  assert.deepEqual(
    [data.count, data.cumulative, data.avgHourly, data.avgApr, data.windowStart, data.windowEnd, data.truncated],
    [0, 0, null, null, null, null, false],
  );
  assert.doesNotMatch(text, /NaN|null/);
});

test("a coin that stopped trading before the newest 5,000 hours still shows its history", async () => {
  funding(RATES.slice(0, 1_200), FUNDING_END - 5_500 * HOUR);
  const { data } = await callTool(getFundingHistory, DAYS_300);

  assert.equal(data.count, 1_200);
  assert.equal(data.truncated, false);
});

test("the newest hours of a coin that stopped trading long ago are its last ones", async () => {
  const lastHour = FUNDING_END - 5_500 * HOUR;
  funding(Array<number>(6_500).fill(0.0000125), lastHour);
  const { data } = await callTool(getFundingHistory, { ...DAYS_300, startTime: FUNDING_END - 13_000 * HOUR });

  assert.equal(data.windowEnd, lastHour);
  assert.equal(data.truncated, true);
});

test("funding pages that fail are an error, not a shorter history", async () => {
  let page = 0;
  fakeNetwork((b) => (b.type !== "fundingHistory" ? btc : page++ ? down() : Array.from({ length: 500 }, (_, i) => ({ fundingRate: "0", premium: "0", time: b.startTime + i * HOUR }))));

  assert.equal((await callTool(getFundingHistory, DAYS_300)).isError, true);
});

const orders = () =>
  fakeNetwork((b) => {
    if (b.type === "perpDexs") return [null, { name: "xyz" }, { name: "flx" }];
    const order = (coin: string, oid: number) => ({ coin, oid, side: "B", limitPx: "1", sz: "1", timestamp: 1 });
    return b.dex === "xyz" ? [order("xyz:TSLA", 1), order("xyz:TSLA", 2), order("xyz:GOLD", 3)] : b.dex ? [] : [order("BTC", 4)];
  });
const openOrders = async (args: object) => {
  const { sent } = orders();
  const r = await callTool(getOpenOrders, { address: ADDRESS, ...args }, client());
  return { ...r, dexs: sent.filter((b) => b.type === "frontendOpenOrders").map((b) => b.dex ?? "main") };
};

test("a HIP-3 coin is looked up on its own dex", async () => {
  for (const args of [{ coin: "xyz:TSLA" }, { coin: "XYZ:tsla" }, { coin: "xyz:TSLA", dex: "xyz" }]) {
    const { data, dexs } = await openOrders(args);
    assert.equal(data.total, 2);
    assert.deepEqual(dexs, ["xyz"]);
  }
  assert.equal((await openOrders({ coin: "xyz:TSLA", dex: "all" })).data.total, 2);
  assert.equal((await openOrders({ coin: "BTC" })).data.total, 1);
});

test("a dex that contradicts the coin is an error, not zero orders", async () => {
  for (const args of [{ coin: "xyz:TSLA", dex: "flx" }, { coin: "xyz:TSLA", dex: "main" }, { coin: "TSLA", dex: "xyz" }]) {
    const { data, isError, text, dexs } = await openOrders(args);
    assert.equal(isError, true);
    assert.equal(data.error, "dex_mismatch");
    assert.match(text, /TSLA/);
    assert.deepEqual(dexs, []);
  }
});
