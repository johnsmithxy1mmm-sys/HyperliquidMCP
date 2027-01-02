/** Polymarket comparison: the touch formula (examples 3.x), which questions are prices, and paging. */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { parseThresholdMarket } from "../src/polymarket/parse.js";
import { impliedProbForMode } from "../src/polymarket/pricing.js";
import { polymarketDivergence } from "../src/tools/premium/polymarketDivergence.js";
import { callTool, client, down, fakeNetwork, HOUR, market, meta, restoreFetch } from "./fake-exchange.js";

afterEach(restoreFetch);

const YEAR = 31_536_000;
const DAY = 1 / 365;
for (const [id, mode, S, K, sigma, T, drift, expected] of [
  ["3.1", "touch", 93417.25, 118250, 0.5237, 47 * DAY, 0, 0.185904],
  ["3.2", "touch", 93417.25, 118250, 0.5237, 47 * DAY, 0.1873, 0.218876],
  ["3.3", "touch", 93417.25, 118250, 0.5237, 47 * DAY, -0.2461, 0.147778],
  ["3.4", "touch_below", 187.43, 151.2, 0.8119, 23 * DAY, 0, 0.324091],
  ["3.5", "touch_below", 187.43, 151.2, 0.8119, 23 * DAY, 0.3127, 0.293517],
  ["3.6", "touch_below", 187.43, 151.2, 0.8119, 23 * DAY, -0.3127, 0.356044],
  ["3.7", "touch", 3127.4, 3127.4, 0.61, 11 * DAY, 0.2, 1],
  ["3.8", "touch", 3127.41, 3127.4, 0.61, 11 * DAY, 0.2, 1],
  ["3.9", "touch", 3127.39, 3127.4, 0.61, 11 * DAY, 0.2, 0.999976],
  ["3.10", "touch_below", 3127.3, 3127.4, 0.61, 11 * DAY, 0.2, 1],
  ["3.11", "touch", 100, 103, 0.001, 90 * DAY, 0.35, 1],
  ["3.12", "touch", 100, 113, 0.001, 90 * DAY, 0.35, 0],
  ["3.13", "touch", 100, 103, 0.001, 90 * DAY, 0, 0],
  ["3.14", "touch", 100, 109, 0.02, 90 * DAY, 0.35, 0.525888],
  ["3.15", "touch_below", 100, 97, 0.001, 90 * DAY, -0.35, 1],
  ["3.16", "touch_below", 100, 97, 0.001, 90 * DAY, 0.35, 0],
  ["3.17", "touch", 93417.25, 93800, 0.5237, 1 / 8760, 0, 0.463981],
  ["3.18", "touch", 93417.25, 93500, 0.5237, 60 / YEAR, 0.1873, 0.220337],
  ["3.19", "touch", 93417.25, 118250, 0.5237, 1 / YEAR, 0.1873, 0],
  ["3.20", "touch_below", 93417.25, 93000, 0.5237, 1 / 8760, -0.2461, 0.426342],
] as const) {
  test(`${id} ${mode} ${K} from ${S}, drift ${drift}`, () => {
    const p = impliedProbForMode(mode, S, K, T, sigma, drift);
    assert.ok(Math.abs(p - expected) <= 1e-6, `${p}, expected ${expected}`);
  });
}

test("a touch probability stays a probability for any volatility and drift", () => {
  for (const mode of ["touch", "touch_below"] as const) {
    for (const sigma of [1e-300, 1e-9, 1e-4, 0.01, 0.5, 5, 50]) {
      for (const drift of [-20, -0.35, 0, 0.35, 20]) {
        for (const K of [50, 99.999999, 100.000001, 200]) {
          const p = impliedProbForMode(mode, 100, K, 0.25, sigma, drift);
          assert.ok(p >= 0 && p <= 1, `${mode} σ=${sigma} drift=${drift} K=${K}: ${p}`);
        }
      }
    }
  }
});

for (const question of [
  "Next GPT Sol (6.3+) released by March 31?",
  "Will the Colorado Avalanche win the 2027 Stanley Cup?",
  "Colorado Avalanche vs. Dallas Stars",
  "Will Avalanche beat the Stars by 2+ goals?",
  "Will Sol Bamba manage 3 matches?",
  "Will the Hype House reach 10 million followers?",
  "Will Ethereum ETF inflows reach $10 billion?",
  "Will Bitcoin dominance hit 70%?",
  "Will MicroStrategy hold 700,000 BTC?",
]) {
  test(`not a price: ${question}`, () => assert.equal(parseThresholdMarket(question), null));
}

for (const [question, coin, thresholdUsd, mode] of [
  ["Will Bitcoin reach $150,000 by December 31, 2027?", "BTC", 150_000, "touch"],
  ["Will Solana dip to $80 in January?", "SOL", 80, "touch_below"],
  ["Will the price of Ethereum be above $4,000 on January 15?", "ETH", 4_000, "above"],
  ["Will Avalanche reach $50 in 2027?", "AVAX", 50, "touch"],
  ["Will Hyperliquid (HYPE) hit $100?", "HYPE", 100, "touch"],
  ["Will SOL be above $200 on March 1?", "SOL", 200, "above"],
] as const) {
  test(`a price: ${question}`, () => {
    const parsed = parseThresholdMarket(question);
    assert.deepEqual([parsed?.coin, parsed?.thresholdUsd, parsed?.mode], [coin, thresholdUsd, mode]);
  });
}

const DAY_MS = 24 * HOUR;
/** BTC at 100 with 30 daily closes swinging a few percent, and a funding rate of 87.6% a year. */
const hyperliquid = (b: { type: string }) =>
  b.type === "candleSnapshot"
    ? Array.from({ length: 30 }, (_, i) => ({ t: i * DAY_MS, c: String(100 + (i % 2) * 3) }))
    : meta([market("BTC", "100", { funding: "0.0001" })]);
const pm = (i: number) => ({
  question: i === 250 ? "Will Bitcoin reach $120 by December 31?" : `Q${i}`, slug: `s${i}`,
  endDate: new Date(Date.now() + 60 * DAY_MS).toISOString(), outcomes: '["Yes","No"]', outcomePrices: '["0.99","0.01"]',
});
/** 260 markets, 100 a page at most like Gamma; `fail` names offsets that are down. A host per test: pages are cached. */
const gamma = (total: number, fail: number[] = []) => (url: URL) => {
  const offset = Number(url.searchParams.get("offset"));
  if (fail.includes(offset)) return down();
  const limit = Math.min(100, Number(url.searchParams.get("limit")));
  return Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => pm(offset + i));
};
let host = 0;
const scan = (gammaUrl = `http://gamma${++host}.test`, args: object = {}) =>
  callTool(polymarketDivergence, { coin: "BTC", ...args }, client(), { config: { polymarket: { gammaUrl } } });

test("every page of 100 is read until a short one, up to 1,500 markets", async () => {
  const { urls } = fakeNetwork(hyperliquid, gamma(260));
  const { data } = await scan();
  assert.equal(data.marketsScanned, 260);
  assert.deepEqual(urls.map((u) => u.searchParams.get("offset")), ["0", "100", "200"]);
  assert.equal(data.divergences[0].thresholdUsd, 120, "the market on the third page is priced");

  const many = fakeNetwork(hyperliquid, gamma(5_000));
  assert.equal((await scan()).data.marketsScanned, 1_500);
  assert.equal(many.urls.length, 15);
});

test("useFundingDrift moves the probability of a touch", async () => {
  fakeNetwork(hyperliquid, gamma(260));
  const flat = (await scan()).data.divergences[0].hlImpliedProb;
  const drifting = (await scan(undefined, { useFundingDrift: true })).data.divergences[0].hlImpliedProb;

  assert.ok(drifting > flat + 0.01, `${flat} and ${drifting}`);
});

test("Polymarket down is an error, uncharged and not remembered", async () => {
  for (const broken of [down, () => { throw new Error("no route"); }, () => ({ error: "odd" })]) {
    const url = `http://gamma${++host}.test`;
    fakeNetwork(hyperliquid, broken);
    const { data, isError, refunds } = await scan(url);
    assert.equal(isError, true);
    assert.equal(data.error, "upstream_unavailable");
    assert.equal(refunds, 1);

    fakeNetwork(hyperliquid, gamma(260));
    assert.equal((await scan(url)).data.marketsScanned, 260);
  }
});

test("a later page that fails is named, and loaded again by the next call", async () => {
  const url = `http://gamma${++host}.test`;
  fakeNetwork(hyperliquid, gamma(260, [100]));
  const partial = await scan(url);
  assert.equal(partial.isError, false);
  assert.equal(partial.data.marketsScanned, 100);
  assert.match(partial.text, /incomplete/i);
  assert.match(partial.data.note, /incomplete/i);

  fakeNetwork(hyperliquid, gamma(260));
  const whole = await scan(url);
  assert.equal(whole.data.marketsScanned, 260);
  assert.doesNotMatch(whole.text, /incomplete/i);
});

test("no markets at all, honestly answered, is a result", async () => {
  fakeNetwork(hyperliquid, () => []);
  const { data, isError } = await scan();

  assert.equal(isError, false);
  assert.equal(data.marketsScanned, 0);
  assert.doesNotMatch(data.note, /unreachable/);
});

test("a client that left while Polymarket was read is cancelled, not told it is down", async () => {
  const leaving = new AbortController();
  fakeNetwork(hyperliquid, (url) => {
    if (url.searchParams.get("offset") === "100") leaving.abort();
    return gamma(260)(url);
  });
  const { data, refunds } = await callTool(polymarketDivergence, { coin: "BTC" }, client(), {
    config: { polymarket: { gammaUrl: `http://gamma${++host}.test` } }, signal: leaving.signal,
  });

  assert.equal(data.error, "cancelled");
  assert.equal(refunds, 1);
});
