/** hl_get_account and hl_portfolio_risk on unified and portfolio-margin accounts. Numbers: examples 1.1 to 2.8. */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { ToolError } from "../src/core/errors.js";
import { fetchCohortAccounts } from "../src/hl/whales.js";
import { getAccount } from "../src/tools/free/getAccount.js";
import { portfolioRisk } from "../src/tools/premium/portfolioRisk.js";
import type { ToolContext } from "../src/tools/registry.js";
import { ADDRESS, callTool, client, down, fakeNetwork, market, meta, restoreFetch, type Body } from "./fake-exchange.js";

afterEach(restoreFetch);

const USDC = 0;
const USDH = 360;

interface Position { ntl: number; isolated?: number; coin?: string }
interface Dex { collateral?: number; accountValue?: number; maintenance?: number; marginUsed?: number; positions?: Position[] }
interface Balance { token: number; coin?: string; total: string | number; hold?: string | number; ltv?: string }
interface Account {
  mode?: unknown;
  balances?: Balance[];
  available?: Array<[number, string | number]>;
  ratio?: string;
  dexs?: Record<string, Dex>;
  /** Spot price in USDC per token index. */
  prices?: Record<number, string>;
}

const perpState = ({ accountValue = 0, maintenance = 0, marginUsed = 0, positions = [] }: Dex) => {
  const margin = { accountValue: String(accountValue), totalNtlPos: "0", totalRawUsd: "0", totalMarginUsed: String(marginUsed) };
  return {
    marginSummary: margin, crossMarginSummary: margin, crossMaintenanceMarginUsed: String(maintenance), withdrawable: "0", time: 1,
    assetPositions: positions.map(({ ntl, isolated, coin = "BTC" }) => ({
      type: "oneWay",
      position: {
        coin, szi: String(Math.sign(ntl) * 2), entryPx: "100", positionValue: String(Math.abs(ntl)), unrealizedPnl: "0", returnOnEquity: "0",
        leverage: { type: isolated === undefined ? "cross" : "isolated", value: 5 }, liquidationPx: null,
        marginUsed: String(isolated ?? Math.abs(ntl) / 5), maxLeverage: 40,
      },
    })),
  };
};

/** The exchange's answers about one account; `fail` names request types that are down. */
function exchange(a: Account, fail: string[] = []) {
  const dexs = a.dexs ?? { "": {} };
  return fakeNetwork((body: Body) => {
    if (fail.includes(body.type)) return down();
    const dex = dexs[body.dex ?? ""] ?? {};
    switch (body.type) {
      case "userAbstraction": return a.mode ?? "unifiedAccount";
      case "clearinghouseState": return perpState(dex);
      case "perpDexs": return [null, ...Object.keys(dexs).filter(Boolean).map((name) => ({ name }))];
      case "metaAndAssetCtxs": return meta([market("BTC")], dex.collateral ?? USDC);
      case "userFills": return [];
      case "spotClearinghouseState":
        return {
          balances: (a.balances ?? []).map((b) => ({ coin: `T${b.token}`, entryNtl: "0", ...b, total: String(b.total), hold: String(b.hold ?? 0) })),
          tokenToAvailableAfterMaintenance: (a.available ?? []).map(([t, v]) => [t, String(v)]),
          ...(a.ratio ? { portfolioMarginRatio: a.ratio } : {}),
        };
      case "spotMetaAndAssetCtxs": {
        // As live: the contexts name their pair and are not in the order of the universe.
        const pairs = Object.entries(a.prices ?? {}).map(([token, px]) => ({ token: Number(token), px }));
        return [
          { tokens: [], universe: pairs.flatMap(({ token }) => [{ name: `@${token}x`, tokens: [token, 268] }, { name: `@${token}`, tokens: [token, 0] }]) },
          [...pairs].reverse().flatMap(({ token, px }) => [{ coin: `@${token}`, markPx: px }, { coin: `@${token}x`, markPx: "7" }]),
        ];
      }
      default: throw new Error(`unexpected request ${body.type}`);
    }
  });
}

const near = (actual: unknown, expected: number, what = "value"): void => {
  assert.equal(typeof actual, "number", `${what} is ${actual}`);
  assert.ok(Math.abs((actual as number) - expected) <= 1.0001e-6, `${what}: ${actual}, expected ${expected}`);
};
const matches = (data: Body, expected: Record<string, number | string | boolean | null>): void => {
  for (const [field, value] of Object.entries(expected)) {
    if (typeof value === "number") near(data[field], value, field);
    else assert.equal(data[field], value, field);
  }
};
const account = async (a: Account, dex?: string) => (exchange(a), callTool(getAccount, { address: ADDRESS, dex }));
const risk = async (a: Account, shocks: number[] = [-0.1], dex?: string) =>
  (exchange(a), callTool(portfolioRisk, { address: ADDRESS, shocks, dex }));

const BIG: Account = { balances: [{ token: USDC, total: "1408874.844" }], available: [[USDC, "1408874.844"]], dexs: { "": { accountValue: 1408874.844 } } };
const MIXED: Account = {
  balances: [{ token: USDC, total: "124139.69222064", hold: "55895.647698" }],
  available: [[USDC, "88051.65952264"]],
  dexs: {
    "": {
      accountValue: 13868.970251, maintenance: 6043.67, marginUsed: 12590.777382,
      positions: [{ ntl: 241746.8 }, { ntl: 4870.55, isolated: 503.44, coin: "ETH" }],
    },
  },
};
const ISOLATED: Account = {
  balances: [{ token: USDC, total: "82410.237865", hold: "82410.230551" }],
  available: [[USDC, "0.007314"]],
  dexs: { "": { positions: [{ ntl: 412051.15, isolated: 82410.230551 }] } },
};

test("1.1 a unified account's equity is its spot collateral, all of it free", async () => {
  const { data, text } = await account(BIG);

  matches(data, {
    accountMode: "unified", accountValue: 1408874.844, withdrawable: 1408874.844, availableAfterMaintenance: 1408874.844,
    otherDexMarginReserved: 0, marginUtilization: 0, portfolioMarginRatio: null,
  });
  assert.match(text, /1408874\.84/);
  const { data: r } = await risk(BIG);
  matches(r, { accountValue: 1408874.844, effectiveLeverage: 0 });
  matches(r.stressScenarios[0], { equityChangePct: 0, wipeout: false });
});

test("1.2 collateral held on other dexes is named, with the advice to look at all of them", async () => {
  for (const { data, text } of [await account(MIXED), await risk(MIXED)]) {
    matches(data, {
      accountValue: 124139.69222064, availableAfterMaintenance: 88051.65952264, otherDexMarginReserved: 29540.922698,
      marginUtilization: 0.101424,
    });
    assert.match(text, /\$29540\.92/);
    assert.match(text, /dex: "all"/);
  }
  matches((await account(MIXED)).data, { withdrawable: 68244.04452264 });
});

test("1.3 margin that is all on this dex is not blamed on others", async () => {
  const { data, text } = await account(ISOLATED);

  matches(data, { accountValue: 82410.237865, withdrawable: 0.007314, availableAfterMaintenance: 0.007314, otherDexMarginReserved: 0 });
  assert.doesNotMatch(text, /other perp dexes/);
});

test("1.4 no positions here while collateral is held elsewhere is not called safe", async () => {
  const empty = { ...MIXED, dexs: { "": { accountValue: 13868.970251 } } };
  const { data, text } = await risk(empty);

  matches(data, { otherDexMarginReserved: 36088.032698, effectiveLeverage: 0 });
  assert.match(text, /\$36088\.03/);
  assert.match(text, /dex: "all"/);
  assert.doesNotMatch(text, /safe|no risk/i);
});

test("1.5, 1.6 neither free funds nor the reserve go below zero", async () => {
  const over = await account({ balances: [{ token: USDC, total: "500.25", hold: "612.4" }], available: [[USDC, "0"]] });
  matches(over.data, { withdrawable: 0, otherDexMarginReserved: 500.25 });

  const under = await account({
    balances: [{ token: USDC, total: "5000.5" }], available: [[USDC, "4700.25"]], dexs: { "": { maintenance: 310.4 } },
  });
  matches(under.data, { otherDexMarginReserved: 0 });
  assert.doesNotMatch(under.text, /other perp dexes/);
});

test("1.7 an account with separate balances keeps its perp equity", async () => {
  for (const mode of ["default", "disabled", "dexAbstraction", "somethingNew"]) {
    const { data } = await account({ ...MIXED, mode });
    matches(data, {
      accountMode: "standard", accountValue: 13868.970251, availableAfterMaintenance: null, otherDexMarginReserved: null, portfolioMarginRatio: null,
    });
  }
});

test("1.8 a mode or a spot balance that cannot be read is an error, uncharged, and asked for again", async () => {
  for (const type of ["userAbstraction", "spotClearinghouseState"]) {
    const { sent } = exchange(MIXED, [type]);
    const hl = client();
    for (let i = 1; i <= 2; i++) {
      const { data, isError, refunds } = await callTool(portfolioRisk, { address: ADDRESS }, hl);
      assert.equal(isError, true);
      assert.equal(data.error, "upstream_unavailable");
      assert.equal(refunds, 1);
      assert.equal(sent.filter((b) => b.type === type).length, i);
    }
    const free = await callTool(getAccount, { address: ADDRESS }, hl);
    assert.equal(free.data.error, "upstream_unavailable");
    assert.equal(free.data.accountValue, undefined);
  }
  // An answer that says nothing is not a mode either.
  exchange({ ...MIXED, mode: { odd: true } });
  assert.equal((await callTool(getAccount, { address: ADDRESS })).data.error, "upstream_unavailable");
});

const TWO_TOKENS: Account = {
  balances: [
    { token: USDC, total: "124139.69222064", hold: "55895.647698" },
    { token: USDH, total: "5210.37", hold: "1033.18" },
  ],
  available: [[USDC, "88051.65952264"], [USDH, "812.44"]],
  prices: { [USDH]: "0.9987" },
  dexs: { "": { positions: [{ ntl: 241746.8 }] }, xyz: {}, flx: { collateral: USDH, positions: [{ ntl: 8250.5, coin: "flx:GOLD" }] } },
};

test("1.9 over every dex each collateral token counts once, at its price", async () => {
  const { data, text } = await account(TWO_TOKENS, "all");

  matches(data, { accountValue: 129343.28873964, otherDexMarginReserved: 0 });
  assert.doesNotMatch(text, /other perp dexes/);
});

test("1.10 one dex with another collateral token shows that token only", async () => {
  matches((await account(TWO_TOKENS, "flx")).data, {
    accountValue: 5203.596519, withdrawable: 4171.759653, availableAfterMaintenance: 811.383828,
  });
  matches((await risk(TWO_TOKENS, [-0.1], "flx")).data, { effectiveLeverage: 1.585538 });
});

test("1.11 collateral without a price is an error, not zero dollars", async () => {
  const { data, isError } = await account({ ...TWO_TOKENS, prices: {} }, "flx");

  assert.equal(isError, true);
  assert.equal(data.error, "upstream_unavailable");
});

test("1.12 other tokens on a unified account are not collateral", async () => {
  const { data } = await account({ ...BIG, balances: [...BIG.balances!, { token: 150, coin: "HYPE", total: "1000" }], prices: { 150: "70.835" } });

  matches(data, { accountValue: 1408874.844 });
});

const HEDGED: Account = {
  balances: [{ token: USDC, total: "7315.62" }], available: [[USDC, "4102.18"]],
  dexs: { "": { positions: [{ ntl: -18240.75 }, { ntl: 9120.4, isolated: 1824.08, coin: "ETH" }] } },
};
const edge = (available: string): Account => ({
  balances: [{ token: USDC, total: "3418.77" }], available: [[USDC, available]], dexs: { "": { positions: [{ ntl: 10004 }] } },
});

for (const [id, a, leverage, shock, newEquityUsd, equityChangePct, wipeout] of [
  ["1.13", MIXED, 1.986612, -0.1, 99477.95722064, -19.866116, false],
  ["1.14", MIXED, 1.986612, -0.2, 75286.89222064, -39.353086, false],
  ["1.15", MIXED, 1.986612, -0.36, 36607.40422064, -70.511121, false],
  ["1.16", MIXED, 1.986612, -0.37, 34189.93622064, -72.458498, true],
  ["1.17", MIXED, 1.986612, 0.1, 148801.42722064, 19.866116, false],
  ["1.18", ISOLATED, 5, -0.1, 41205.122865, -49.999995, false],
  ["1.19", ISOLATED, 5, -0.25, 0.007314, -99.999991, false],
  ["1.20", HEDGED, 3.7401, 0.1, 6403.585, -12.466954, false],
  ["1.21", HEDGED, 3.7401, 0.25, 5035.5325, -31.167386, true],
  ["1.22", HEDGED, 3.7401, -0.25, 10051.7275, 37.400897, false],
  ["1.23", edge("1250.51"), 10004 / 3418.77, -0.125, 2168.27, -36.577483, false],
  ["1.24", edge("1250.50"), 10004 / 3418.77, -0.125, 2168.27, -36.577483, true],
  ["1.25", edge("1250.49"), 10004 / 3418.77, -0.125, 2168.27, -36.577483, true],
] as const) {
  test(`${id} a move of ${shock * 100}%`, async () => {
    const { data, text } = await risk(a, [shock]);

    matches(data, { effectiveLeverage: leverage });
    matches(data.stressScenarios[0], { newEquityUsd, equityChangePct, wipeout });
    assert.equal(/liquidat/i.test(text), wipeout, text);
    assert.equal(/isolated margin .*lost in full/i.test(text), ["1.14", "1.16", "1.15", "1.19", "1.22"].includes(id), text);
  });
}

test("1.26 one collateral token running out is a liquidation, whatever the others hold", async () => {
  const { data, text } = await risk(TWO_TOKENS, [-0.1], "all");

  assert.equal(data.stressScenarios[0].wipeout, true);
  assert.match(text, /liquidat/i);
});

for (const [id, total, shock] of [["1.27", "0", -0.1], ["1.28", "-12.34", -0.1], ["1.29", "-12.34", 0.1]] as const) {
  test(`${id} positions on an account with $${total} do not look safe`, async () => {
    const a: Account = { balances: [{ token: USDC, total }], available: [[USDC, total]], dexs: { "": { marginUsed: 50, positions: [{ ntl: 1520.75 }] } } };
    const { data, text } = await risk(a, [shock]);

    matches(data, { accountValue: Number(total), effectiveLeverage: null, marginUtilization: null });
    matches(data.stressScenarios[0], { equityChangePct: null, wipeout: true, newEquityUsd: Number(total) + 1520.75 * shock });
    assert.match(text, /no capital/i);
    assert.doesNotMatch(text, /leverage 0x|\(0%\)|null|NaN/);

    const free = await account(a);
    matches(free.data, { withdrawable: 0, marginUtilization: null });
    assert.match(free.text, /no capital/i);
    assert.doesNotMatch(free.text, /null|NaN/);
  });
}

test("a standard account without capital is held to the same rule", async () => {
  const { data, text } = await risk({ mode: "default", dexs: { "": { accountValue: 0, positions: [{ ntl: 1520.75 }] } } });

  matches(data, { effectiveLeverage: null, marginUtilization: null });
  matches(data.stressScenarios[0], { equityChangePct: null, wipeout: true });
  assert.match(text, /no capital/i);
});

test("1.30 an empty account is empty, without alarm", async () => {
  for (const [mode, total] of [["unifiedAccount", 0], ["unifiedAccount", -12.34], ["default", 0]] as const) {
    const { data, text } = await risk({ mode, balances: [{ token: USDC, total }], available: [[USDC, 0]], dexs: { "": {} } });

    matches(data, { accountValue: total, effectiveLeverage: 0, marginUtilization: 0 });
    matches(data.stressScenarios[0], { equityChangePct: 0, wipeout: false });
    assert.doesNotMatch(text, /no capital|liquidat/i);
  }
});

test("1.31 a cent of capital is still capital", async () => {
  const { data } = await risk({ balances: [{ token: USDC, total: "0.01" }], available: [[USDC, "0.01"]], dexs: { "": { positions: [{ ntl: 15.25 }] } } });

  matches(data, { effectiveLeverage: 1525 });
  matches(data.stressScenarios[0], { equityChangePct: -15250, wipeout: true });
});

test("a token the exchange gives no reserve for leaves the liquidation unknown, not excluded", async () => {
  const { data } = await risk({ ...edge("0"), available: [] }, [-0.125]);

  matches(data, { availableAfterMaintenance: null, otherDexMarginReserved: null });
  assert.equal(data.stressScenarios[0].wipeout, null);
});

const HYPE = 150;
const UBTC = 197;
const PURR = 1;
const margined = (hypePx = "70.835", positions: Position[] = []): Account => ({
  mode: "portfolioMargin", ratio: "0.746571488",
  balances: [
    { token: USDC, total: "-17173070.6988414116", ltv: "0.0" },
    { token: HYPE, total: "430996.8054333", ltv: "0.65" },
    { token: UBTC, total: "0.38450525", ltv: "0.5" },
    { token: PURR, total: "1160042.33" },
  ],
  prices: { [HYPE]: hypePx, [UBTC]: "49125", [PURR]: "0.0753" },
  dexs: { "": { accountValue: 5, positions } },
});
const LONGS: Position[] = [{ ntl: 21504318.66 }];

test("2.1, 2.2 portfolio margin: tokens with an ltv at their price, less the debt", async () => {
  const { data, text } = await account(margined());

  matches(data, { accountMode: "portfolio_margin", accountValue: 13375476.8344326439, portfolioMarginRatio: 0.746571488, withdrawable: null, otherDexMarginReserved: null });
  assert.match(text, /other spot tokens/i);
  assert.doesNotMatch(text, /null/);
});

test("portfolio margin on one dex says that positions on the others are not shown", async () => {
  const a = margined(undefined, LONGS);
  const both = { ...a, dexs: { ...a.dexs, xyz: { positions: [{ ntl: 5_000_000, coin: "xyz:GOLD" }] } } };
  for (const tool of [account, (x: Account, dex?: string) => risk(x, [-0.1], dex)]) {
    for (const dex of [undefined, "xyz"]) assert.match((await tool(both, dex)).text, /other perp dexes.*not shown.*dex: "all"/, String(dex));
    assert.doesNotMatch((await tool(both, "all")).text, /other perp dexes/);
  }
});

test("2.3 portfolio margin: a price move changes the positions; what it does to the account is not claimed", async () => {
  const { data, text } = await risk(margined(undefined, LONGS));

  matches(data, { effectiveLeverage: 1.607742 });
  matches(data.stressScenarios[0], { pnlChangeUsd: -2150431.866, newEquityUsd: null, equityChangePct: null, wipeout: null });
  assert.match(text, /not estimated/i);
  assert.doesNotMatch(text, /null|NaN/);
});

test("2.4 to 2.6 portfolio margin on both sides of zero", async () => {
  const above = await risk(margined("39.81", LONGS));
  matches(above.data, { accountValue: 3800.945865 });
  assert.equal(above.data.stressScenarios[0].wipeout, null);

  const below = await risk(margined("39.80", LONGS));
  matches(below.data, { accountValue: -509.02219, effectiveLeverage: null, marginUtilization: null });
  matches(below.data.stressScenarios[0], { equityChangePct: null, wipeout: true });
  assert.match(below.text, /no capital/i);

  const idle = await risk(margined("39.80"));
  assert.equal(idle.data.stressScenarios[0].wipeout, false);

  const zero = await risk({
    mode: "portfolioMargin", balances: [{ token: USDC, total: "-7083.5", ltv: "0" }, { token: HYPE, total: "100", ltv: "0.65" }],
    prices: { [HYPE]: "70.835" }, dexs: { "": { positions: LONGS } },
  });
  matches(zero.data, { accountValue: 0 });
  matches(zero.data.stressScenarios[0], { equityChangePct: null, wipeout: true });
});

test("2.7, 2.8 a missing price matters only for a token that counts", async () => {
  const { [HYPE]: _hype, ...noHype } = margined().prices!;
  assert.equal((await account({ ...margined(), prices: noHype })).data.error, "upstream_unavailable");

  const { [PURR]: _purr, ...noPurr } = margined().prices!;
  matches((await account({ ...margined(), prices: noPurr })).data, { accountValue: 13375476.8344326439 });
});

test("a reserve in a token the account does not hold is valued too", async () => {
  const a = margined();
  const flx = { ...a, available: [[USDH, "1000"]] as Array<[number, string]>, dexs: { "": {}, flx: { collateral: USDH } } };

  matches((await account({ ...flx, prices: { ...a.prices, [USDH]: "0.9987" } }, "flx")).data, { availableAfterMaintenance: 998.7 });
  assert.equal((await account(flx, "flx")).data.error, "upstream_unavailable");
});

test("whale and alert reads ask the exchange for nothing new", async () => {
  const { sent } = exchange(MIXED);

  const [whale] = await fetchCohortAccounts({ hl: client() } as unknown as ToolContext, [ADDRESS]);

  assert.equal(whale.account.accountValue, 13868.97);
  assert.deepEqual(sent.map((b) => b.type), ["clearinghouseState"]);
});

test("PnL Sharpe counts orders, not fills, like hl_trader_report", async () => {
  const fill = (oid: number, closedPnl: string, time: number) => ({ coin: "BTC", px: "1", sz: "1", side: "A", time, closedPnl, oid, tid: time });
  const { sent } = exchange(BIG);
  const hl = Object.assign(client(), { userFills: async () => [fill(1, "10", 1), fill(1, "20", 2), fill(2, "-10", 3)] });

  const { data } = await callTool(portfolioRisk, { address: ADDRESS }, hl);

  // Two orders, +30 and -10: mean 10, sample deviation 28.284271.
  assert.equal(data.realizedPnlSharpe, 0.3536);
  assert.ok(sent.length > 0);
});

test("fills that did not load are named; a busy server or a client that left ends the call uncharged", async () => {
  exchange(BIG, ["userFills"]);
  const partial = await callTool(portfolioRisk, { address: ADDRESS });
  assert.equal(partial.isError, false);
  assert.equal(partial.data.realizedPnlSharpe, null);
  assert.match(partial.text, /Sharpe is missing/);

  for (const code of ["server_busy", "cancelled"]) {
    exchange(BIG);
    const hl = Object.assign(client(), { userFills: async () => { throw new ToolError(code, code); } });
    const { data, refunds } = await callTool(portfolioRisk, { address: ADDRESS }, hl);
    assert.equal(data.error, code);
    assert.equal(refunds, 1);
  }
});
