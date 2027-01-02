/** The shared Hyperliquid queue: fair lanes, bounds, deadlines, cancellation, shared loads. */
import { afterEach, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../src/config.js";
import { currentCall, runInCall } from "../src/core/callContext.js";
import { HyperliquidClient } from "../src/core/hlClient.js";
import { postJson } from "../src/core/http.js";
import { getOrderbook } from "../src/tools/free/getOrderbook.js";
import { hip3Analytics } from "../src/tools/premium/hip3Analytics.js";
import { vaultScreener } from "../src/tools/premium/vaultScreener.js";
import { registerTool, type ToolContext, type ToolDef } from "../src/tools/registry.js";

type Body = Record<string, any>;
type Answer = (body: Body, signal: AbortSignal) => unknown;

const realFetch = globalThis.fetch;
let sent: Body[] = [];
let signals: AbortSignal[] = [];
let answer: Answer = () => ({});

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  sent = [];
  signals = [];
  answer = () => ({});
  globalThis.fetch = (async (_url: unknown, init: { body: string; signal: AbortSignal }) => {
    const body = JSON.parse(init.body) as Body;
    sent.push(body);
    signals.push(init.signal);
    const value = await answer(body, init.signal);
    return value instanceof Response ? value : new Response(JSON.stringify(value), { status: 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  mock.timers.reset();
  globalThis.fetch = realFetch;
});

const client = (over: Partial<Config> = {}) =>
  new HyperliquidClient({
    infoBaseUrl: "http://hl.test/info", requestTimeoutMs: 10_000, maxRetries: 3, rateWeightPerMin: 1100, ...over,
  } as Config);

/** Lets every settled promise run its continuations. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};
/** Moves the clock in small steps, so nothing runs with a date later than its own. */
const pass = async (ms: number) => {
  for (let left = ms; left > 0; left -= 500) {
    mock.timers.tick(Math.min(500, left));
    await settle();
  }
};
/** Never answers; rejects like fetch does when its signal fires. */
const hang: Answer = (_body, signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
  });

interface Call {
  result?: any;
  refunds: number;
  abort: () => void;
}

/** One call of a tool by one client, through the real registry. */
function call(run: () => Promise<unknown>, over: Partial<ToolContext> = {}, tier: ToolDef["tier"] = "premium"): Call {
  const controller = new AbortController();
  const state: Call = { refunds: 0, abort: () => controller.abort() };
  let handler!: (args: object, extra: { signal: AbortSignal }) => Promise<any>;
  const server = { registerTool: (_n: string, _c: unknown, h: typeof handler) => { handler = h; } } as unknown as McpServer;
  const def: ToolDef = {
    name: "hl_test", tier, title: "t", description: "d", inputSchema: {}, annotations: {},
    run: async () => ({ summary: "ok", data: { value: await run() } }),
  };
  registerTool(server, def, {
    mode: "http", subject: "client-a", authorize: async () => ({ refund: () => { state.refunds++; } }), ...over,
  } as unknown as ToolContext);
  void handler({}, { signal: controller.signal }).then((r) => { state.result = r; });
  return state;
}
const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const errorOf = (c: Call) => c.result?.structuredContent?.error;
const countOf = (type: string) => sent.filter((b) => b.type === type).length;

test("another client's order book goes out next round, not behind 1,000 units of somebody else's work", async () => {
  const hl = client();
  times(105, (i) => call(() => hl.portfolio(`0x${i}`))); // 55 spend the budget, 50 (1,000 units) wait
  await settle();
  assert.equal(sent.length, 55);

  const book = call(() => hl.l2Book("BTC"), { subject: "client-b" });
  await pass(2_500); // the budget returns 18.3 units a second

  assert.equal(countOf("l2Book"), 1);
  assert.notEqual(book.result.isError, true);
  assert.ok(countOf("portfolio") <= 57);
});

/** What hl_get_orderbook reads: the market list, shared by every tool, and then the book. */
const market: Answer = ({ type }) => {
  if (type === "metaAndAssetCtxs") return [{ universe: [{ name: "BTC", szDecimals: 3, maxLeverage: 40 }] }, [{ markPx: "1" }]];
  return type === "l2Book" ? { coin: "BTC", time: 1, levels: [[], []] } : [];
};

for (const [who, start] of [
  ["another client", (run: () => Promise<unknown>) => void call(run)],
  ["the background", (run: () => Promise<unknown>) => void runInCall({ lane: "background" }, run).catch(() => {})],
] as const) {
  test(`a market list already queued at the end of the backlog of ${who} does not hold up an order book`, async () => {
    const hl = client();
    answer = market;
    times(105, (i) => start(() => hl.portfolio(`0x${i}`)));
    start(() => hl.metaAndAssetCtxs());
    await settle();

    const book = call(() => getOrderbook.run({ coin: "BTC", depth: 10 }, { hl } as ToolContext), { subject: "client-b" });
    await pass(10_000);

    assert.notEqual(book.result?.isError, true);
    assert.equal(countOf("l2Book"), 1);
    assert.equal(countOf("metaAndAssetCtxs"), 1, "loaded once for both");
    await pass(60_000);
    assert.equal(countOf("metaAndAssetCtxs"), 1, "its place in the backlog is gone too");
  });
}

test("a collateral token already queued at the end of another client's backlog does not hold up an account", async () => {
  const hl = client();
  answer = market;
  times(105, (i) => call(() => hl.portfolio(`0x${i}`)));
  call(() => hl.collateralToken());
  await settle();

  const token = call(() => hl.collateralToken(), { subject: "client-b" });
  await pass(10_000);

  assert.equal(token.result?.structuredContent.value, 0);
  assert.equal(countOf("metaAndAssetCtxs"), 1, "loaded once for both");
});

test("answers heavier than their question do not put the budget in debt for everybody", async () => {
  const hl = client();
  answer = (b) => (b.type === "userFills" ? times(2_000, (i) => ({ tid: i })) : {});
  times(60, (i) => call(() => hl.userFills(`0x${i}`))); // 120 units each
  await settle();

  const book = call(() => hl.l2Book("BTC"), { subject: "client-b" });
  await pass(20_000);

  assert.notEqual(book.result?.isError, true);
  assert.equal(countOf("l2Book"), 1);
});

test("one client may queue two minutes of budget; the next call is refused, uncharged, and others still queue", async () => {
  const hl = client();
  const calls = times(55 + 110, (i) => call(() => hl.portfolio(`0x${i}`)));
  await settle();
  assert.ok(calls.every((c) => c.refunds === 0));

  const over = call(() => hl.portfolio("0xover"));
  const other = call(() => hl.portfolio("0xother"), { subject: "client-b" });
  await settle();

  assert.equal(errorOf(over), "server_busy");
  assert.ok(over.result.structuredContent.retryAfterSeconds >= 1);
  assert.equal(over.refunds, 1);
  assert.equal(other.result, undefined, "waits its turn");
});

test("at most 500 client requests wait in all; the background has 500 of its own", async () => {
  const hl = client({ rateWeightPerMin: 1_000 });
  const background: string[] = [];
  const inBackground = (i: number) =>
    void runInCall({ lane: "background" }, () => hl.portfolio(`0xb${i}`)).then(() => background.push("ok"), (e) => background.push(e.code));
  times(50 + 500, inBackground);
  await settle();
  assert.deepEqual([...new Set(background)], ["ok"]);
  inBackground(999);
  await settle();
  assert.equal(background.at(-1), "server_busy");

  const clients = times(500, (i) => call(() => hl.l2Book(`C${i}`), { subject: `client-${i % 10}` }));
  await settle();
  assert.ok(clients.every((c) => c.result === undefined), "a full background does not refuse clients");

  const over = call(() => hl.l2Book("OVER"), { subject: "client-3" });
  await settle();
  assert.equal(errorOf(over), "server_busy", "every lane is as long as its own");
});

test("a client that fills the queue with light requests gives up its newest ones to the others", async () => {
  const hl = client({ rateWeightPerMin: 1_000 });
  await hl.portfolio("0xfirst");
  const flood = times(490 + 500, (i) => call(() => hl.l2Book(`A${i}`))); // 980 units go out, 500 requests wait
  await settle();
  assert.ok(flood.every((c) => !c.result?.isError));

  const others = times(48, (i) => call(() => hl.l2Book(`B${i}`), { subject: `client-${i}` }));
  await settle();
  const own = call(() => hl.l2Book("A-more"));
  await settle();

  assert.ok(others.every((c) => c.result === undefined), "every other client got a place");
  assert.deepEqual(flood.flatMap((c, i) => (errorOf(c) === "server_busy" ? [i] : [])), times(48, (i) => 942 + i));
  assert.ok(flood.slice(942).every((c) => c.refunds === 1));
  assert.equal(errorOf(own), "server_busy");
  await pass(15_000);
  assert.ok(others.every((c) => c.result && !c.result.isError));
});

test("a load that a client with a short lane waits for too is not given up", async () => {
  const hl = client({ rateWeightPerMin: 1_000 });
  await hl.portfolio("0xfirst");
  const flood = times(490 + 500, (i) => call(() => hl.l2Book(`A${i}`)));
  const joined = call(() => hl.l2Book("A989"), { subject: "client-b" }); // the flood's newest
  await settle();

  call(() => hl.l2Book("NEW"), { subject: "client-c" });
  await settle();

  assert.equal(errorOf(flood[988]), "server_busy");
  assert.equal(joined.result, undefined);
  await pass(5_000);
  assert.notEqual(joined.result?.isError, true);
  assert.ok(joined.result);
});

/** 1,000 units go out and client A has 470 light requests waiting. Returns what the background does with a load. */
async function floodedByA(hl: HyperliquidClient) {
  await hl.portfolio("0xfirst");
  const flood = times(490 + 470, (i) => call(() => hl.l2Book(`A${i}`)));
  await settle();
  const outcome: { value?: string } = {};
  const inBackground = () =>
    void runInCall({ lane: "background" }, () => hl.l2Book("SHARED")).then(() => { outcome.value = "ok"; }, (e) => { outcome.value = e.code; });
  return { flood, outcome, inBackground };
}
const crowd = (hl: HyperliquidClient) => times(40, (i) => call(() => hl.l2Book(`B${i}`), { subject: `client-${i}` }));

for (const [order, aFirst, aLeaves] of [
  ["the background, then the client", false, false],
  ["the client, then the background", true, false],
  ["the client, which leaves after the background joined", true, true],
  ["the background, then the client, which leaves", false, true],
] as const) {
  test(`a load the background waits for too is not given up for a newcomer: ${order}`, async () => {
    const hl = client({ rateWeightPerMin: 1_000 });
    const { flood, outcome, inBackground } = await floodedByA(hl);

    if (!aFirst) inBackground();
    const shared = call(() => hl.l2Book("SHARED"));
    if (aFirst) inBackground();
    await settle();
    if (aLeaves) shared.abort();
    const others = crowd(hl);
    await settle();

    assert.equal(outcome.value, undefined);
    assert.equal(errorOf(shared), aLeaves ? "cancelled" : undefined);
    assert.ok(others.every((c) => c.result === undefined), "every other client got a place");
    assert.ok(flood.some((c) => errorOf(c) === "server_busy"), "taken from the flood's own requests");
    await pass(15_000);
    assert.equal(outcome.value, "ok");
    assert.equal(sent.filter((b) => b.coin === "SHARED").length, 1);
  });
}

test("loads shared with the background take none of the clients' places", async () => {
  const hl = client({ rateWeightPerMin: 1_000 });
  times(50, (i) => call(() => hl.portfolio(`0x${i}`), { subject: "client-z" })); // the whole budget
  await settle();
  times(500, (i) => void runInCall({ lane: "background" }, () => hl.l2Book(`S${i}`)).catch(() => {}));
  const joined = times(500, (i) => call(() => hl.l2Book(`S${i}`)));
  await settle();

  const other = call(() => hl.l2Book("OTHER"), { subject: "client-b" });
  const own = call(() => hl.l2Book("OWN"));
  await settle();

  assert.equal(other.result, undefined, "waits its turn");
  assert.equal(own.result, undefined, "a client is not long for what the background asked for");
  assert.ok(joined.every((c) => c.result === undefined));
});

const VAULTS = times(50, (i) => `0x${String(i).padStart(40, "0")}`);
const screen = (hl: HyperliquidClient) => call(() => vaultScreener.run({ vaults: VAULTS }, { hl } as ToolContext));
const screened = (c: Call) => c.result?.structuredContent?.value?.data.screened;

test("50 vaults are screened again right after the first time", async () => {
  const hl = client();
  answer = () => ({ followers: [], portfolio: [] });
  const first = screen(hl);
  await settle();
  const second = screen(hl);
  await settle();

  assert.deepEqual([screened(first), screened(second)], [50, 50]);
  assert.equal(countOf("vaultDetails"), 50);
});

test("50 vaults refused for lack of budget: the retry asks only for those that did not load", async () => {
  const hl = client();
  answer = () => ({ followers: [], portfolio: [] });
  times(55, (i) => call(() => hl.portfolio(`0x${i}`), { subject: "client-b" })); // the whole budget
  await settle();
  const refusedCall = screen(hl);
  await pass(46_000);
  assert.equal(errorOf(refusedCall), "server_busy");
  assert.ok(countOf("vaultDetails") < 50);

  await pass(30_000);
  const retry = screen(hl);
  await settle();

  assert.equal(screened(retry), 50);
  assert.equal(countOf("vaultDetails"), 50, "none asked for twice");
});

test("HIP-3 dexes that hang cost the time of one read, not of one each", async () => {
  const hl = client();
  const names = times(10, (i) => `dex${i}`);
  const serve = (hung: (dex: string) => boolean): Answer => (body, signal) => {
    if (body.type === "perpDexs") return [null, ...names.map((name) => ({ name }))];
    if (body.dex && hung(body.dex)) return hang(body, signal);
    if (body.dex === "dex0") return new Promise((resolve) => setTimeout(() => resolve(rows(body.dex)), 1_000));
    return rows(body.dex);
  };
  const rows = (dex?: string) => [{ universe: [{ name: dex ? `${dex}:GOLD` : "BTC", szDecimals: 3, maxLeverage: 40 }] }, [{ markPx: "1" }]];
  const run = () => call(() => hip3Analytics.run({ offset: 0, limit: 50 }, { hl } as ToolContext));

  answer = serve(() => true);
  const none = run();
  await pass(21_000);
  assert.equal(errorOf(none), "upstream_unavailable");

  // Rows of equal volume stay in the order of the dexes, which answer out of order.
  answer = serve((dex) => dex === "dex1" || dex === "dex4");
  const some = run();
  await pass(21_000);
  const { data } = some.result.structuredContent.value;
  assert.deepEqual(data.dexsFailed, ["dex1", "dex4"]);
  assert.deepEqual(data.markets.map((m: Body) => m.dex), data.dexsScanned);
  assert.deepEqual(data.dexsScanned, names.filter((n) => n !== "dex1" && n !== "dex4"));
});

test("a client that left stops the HIP-3 reads", async () => {
  const hl = client();
  answer = (body, signal) =>
    body.type === "perpDexs" ? [null, { name: "x" }, { name: "y" }] : body.dex ? hang(body, signal) : [{ universe: [] }, []];
  const run = call(() => hip3Analytics.run({ offset: 0, limit: 50 }, { hl } as ToolContext));
  await settle();
  assert.equal(signals.length, 4, "the dex list, the main market and both dexes");
  run.abort();
  await settle();

  assert.equal(errorOf(run), "cancelled");
  assert.ok(signals.slice(2).every((s) => s.aborted));
  const before = sent.length;
  await pass(25_000);
  assert.equal(sent.length, before);
});

test("a client waits at most 45 s for its turn, the background at most 10 minutes", async () => {
  const hl = client({ rateWeightPerMin: 10 }); // one request a minute
  await hl.portfolio("0xfirst");
  const waiting = call(() => hl.portfolio("0xsecond"));
  await pass(44_000);
  assert.equal(waiting.result, undefined);
  await pass(1_500);
  assert.equal(errorOf(waiting), "server_busy");
  assert.equal(waiting.refunds, 1);

  const outcomes: string[] = [];
  times(12, (i) =>
    void runInCall({ lane: "background" }, () => hl.portfolio(`0xb${i}`)).then(() => outcomes.push("ok"), (e) => outcomes.push(e.code)));
  await pass(590_000);
  assert.ok(outcomes.length >= 9 && outcomes.every((o) => o === "ok"));
  await pass(15_000);
  assert.equal(outcomes.length, 12);
  assert.equal(outcomes.at(-1), "server_busy");
});

test("a client that left: queued requests are dropped, the running one is aborted, nothing is charged", async () => {
  const hl = client();
  answer = hang;
  const calls = times(60, (i) => call(() => hl.portfolio(`0x${i}`)));
  await settle();
  assert.equal(sent.length, 55);

  calls.forEach((c) => c.abort());
  await settle();

  assert.ok(signals.every((s) => s.aborted));
  assert.ok(calls.every((c) => errorOf(c) === "cancelled" && c.refunds === 1));
  await pass(30_000);
  assert.equal(sent.length, 55, "no retry, and nothing left in the queue");
});

test("a client that left is not paged for", async () => {
  const hl = client();
  let deliver!: (rows: unknown) => void;
  answer = () => new Promise((resolve) => { deliver = resolve; });
  const history = call(() => hl.fundingHistory("BTC", 0));
  await settle();

  history.abort();
  deliver(times(500, (i) => ({ time: i + 1 }))); // a full page: there would be a next one
  await settle();

  assert.equal(sent.length, 1);
  assert.equal(history.refunds, 1);
});

test("a shared load outlives the client that started it, and stops when everybody has left", async () => {
  const hl = client();
  const deliver: Array<(v: unknown) => void> = [];
  answer = (body, signal) => Promise.race([hang(body, signal), new Promise((resolve) => deliver.push(resolve))]);
  const first = call(() => hl.l2Book("BTC"));
  const second = call(() => hl.l2Book("BTC"), { subject: "client-b" });
  await settle();
  assert.equal(sent.length, 1);

  first.abort();
  await settle();
  assert.equal(errorOf(first), "cancelled");
  assert.equal(signals[0].aborted, false);
  deliver[0]({ coin: "BTC" });
  await settle();
  assert.deepEqual(second.result.structuredContent.value, { coin: "BTC" });

  const both = ["client-a", "client-b"].map((subject) => call(() => hl.l2Book("ETH"), { subject }));
  await settle();
  both.forEach((c) => c.abort());
  const late = call(() => hl.l2Book("ETH"), { subject: "client-c" });
  await settle();
  assert.equal(signals[1].aborted, true);
  assert.equal(sent.length, 3, "the newcomer loads anew");
  deliver[2]({ coin: "ETH" });
  await settle();
  assert.deepEqual(late.result.structuredContent.value, { coin: "ETH" });
});

test("data already received is returned even when the queue is full", async () => {
  const hl = client();
  let deliver!: (rows: unknown) => void;
  answer = (b) => (b.type === "userFills" ? new Promise((resolve) => { deliver = resolve; }) : {});
  const fills = call(() => hl.userFills("0xabc"));
  const rest = times(200, (i) => call(() => hl.portfolio(`0x${i}`)));
  await settle();
  assert.equal(errorOf(rest[199]), "server_busy");

  deliver(times(2_000, (i) => ({ tid: i })));
  await settle();

  assert.equal(fills.result?.structuredContent.value.length, 2_000);
  assert.equal(fills.refunds, 0);
});

test("a hung Hyperliquid is reported within 20 s, all attempts together, by name", async () => {
  const hl = client();
  answer = hang;
  const hung = call(() => hl.l2Book("BTC"));
  await settle();
  await pass(20_000);

  assert.equal(errorOf(hung), "upstream_error");
  assert.match(hung.result.structuredContent.message, /did not answer within 20 s/);
  assert.equal(hung.refunds, 1);
});

test("the 20 s also cover a retry that waits for its turn, and name the last failure", async () => {
  const hl = client({ rateWeightPerMin: 10 });
  answer = () => new Response("busy", { status: 503 });
  const failing = call(() => hl.portfolio("0xabc"));
  await pass(20_500);

  assert.equal(errorOf(failing), "upstream_error");
  assert.match(failing.result.structuredContent.message, /HTTP 503/);
});

test("an order sent through postJson keeps its own timeout and attempts, and ignores the caller's cancellation", async () => {
  const gone = new AbortController();
  gone.abort();
  const send = (maxRetries: number) => {
    const out: { error?: any } = {};
    void runInCall({ lane: "local", signal: gone.signal }, () => postJson("http://hl.test/exchange", {}, { timeoutMs: 30_000, maxRetries }))
      .catch((err) => { out.error = err; });
    return out;
  };
  answer = hang;
  const order = send(0);
  await pass(29_500);
  assert.equal(order.error, undefined);
  await pass(500);
  assert.equal(order.error.message, "Hyperliquid request failed after retries");
  assert.equal(sent.length, 1);

  answer = () => new Response("", { status: 500 });
  const retried = send(3);
  await pass(10_000);
  assert.equal(retried.error.message, "Hyperliquid returned HTTP 500");
  assert.equal(sent.length, 1 + 4);
});

test("a trading call reads on after the client left, as do the timers of a TWAP it started", async () => {
  const hl = client();
  let later: unknown;
  const order = call(async () => {
    setTimeout(() => void hl.l2Book("ETH").then((v) => { later = v; }), 60_000);
    await hl.l2Book("BTC");
    return hl.portfolio("0xabc");
  }, {}, "trading");
  order.abort();
  await pass(61_000);

  assert.equal(sent.length, 3);
  assert.deepEqual(later, {});
});

test("a client is its key, or without one its network", async () => {
  const lanes: string[] = [];
  for (const over of [
    { subject: "hash-1", clientIp: "2001:db8::1" }, { subject: "anon", clientIp: "2001:db8::1" },
    { subject: "anon", clientIp: "2001:db8::2" }, { subject: "anon" },
  ]) call(async () => lanes.push(currentCall().lane), over);
  await settle();

  assert.equal(lanes[0], "hash-1");
  assert.equal(lanes[1], lanes[2]);
  assert.notEqual(lanes[1], lanes[0]);
  assert.equal(lanes[3], "local");
  assert.equal(currentCall().lane, "local");
});

test("the account mode and the spot balances are read at weights 20 and 2, and cached", async () => {
  const hl = client({ rateWeightPerMin: 22 }) as any;
  const spot = { balances: [{ coin: "USDC", token: 0, total: "10.5", hold: "0.0", entryNtl: "0.0" }] };
  answer = (b) => (b.type === "userAbstraction" ? "unifiedAccount" : spot);

  assert.equal(await hl.userAbstraction("0xABC"), "unifiedAccount");
  assert.deepEqual(await hl.spotClearinghouseState("0xABC"), spot);
  assert.deepEqual(sent, [{ type: "userAbstraction", user: "0xABC" }, { type: "spotClearinghouseState", user: "0xABC" }]);

  await hl.userAbstraction("0xabc");
  await hl.spotClearinghouseState("0xabc");
  assert.equal(sent.length, 2);

  const next = call(() => hl.l2Book("BTC")); // weight 2: the 22 units are spent exactly
  await settle();
  assert.equal(next.result, undefined);
  await pass(6_000);
  assert.notEqual(next.result?.isError, true);
  await hl.userAbstraction("0xabc");
  assert.equal(countOf("userAbstraction"), 1, "the mode is cached for a minute");
});
