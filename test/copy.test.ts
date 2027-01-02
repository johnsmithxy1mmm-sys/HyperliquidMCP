/** hl_copy_wallet against a stand-in exchange: what it may touch, how it sizes, what it reports. */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import BetterSqlite3 from "better-sqlite3";
import { ToolError } from "../src/core/errors.js";
import { ExecutionRunner } from "../src/execution/runner.js";
import type { ToolContext } from "../src/tools/registry.js";
import { copyWallet } from "../src/tools/trading/execution.js";
import { down, restoreFetch, type Body } from "./fake-exchange.js";
import { venue, ME, WHALE, type FakeAccount, type Venue } from "./fake-venue.js";

afterEach(restoreFetch);

/** A tenth of the whale's equity, so a tenth of its positions. */
const pair = (mine: Record<string, number>, whale: Record<string, number>): Record<string, FakeAccount> => ({
  [ME]: { equity: 10_000, positions: mine },
  [WHALE]: { equity: 100_000, positions: whale },
});

type Setup = Parameters<typeof venue>[0];
type Copied = {
  mode: string; reason?: string; alreadyInSync: boolean; myEquityUsd: number; targetEquityUsd: number;
  orders: Array<{ coin: string; size: number }>; skipped: Array<{ coin: string; reason: string }>; results?: Array<Record<string, unknown>>;
};

function setup(options: Setup, db = new BetterSqlite3(":memory:")) {
  const v = venue(options);
  const ctx = { hl: v.hl, config: v.config, trading: v.trading, execution: new ExecutionRunner(v.trading, db), mode: "stdio" } as unknown as ToolContext;
  const copy = async (args: object = {}): Promise<Copied & { summary: string }> => {
    const { data, summary } = await copyWallet.run({ targetAddress: WHALE, scale: 1, maxLeverage: 3, confirm: true, dryRun: false, ...args }, ctx);
    return { ...(data as Copied), summary };
  };
  return { v, copy, held: () => v.accounts[ME].positions };
}

const code = (wanted: string) => (err: unknown) => err instanceof ToolError && err.code === wanted;
const PREVIEW = { confirm: false, dryRun: true };

// ---- Т1: repeating a copy ---------------------------------------------------

test("copying twice in a row does not double the position", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 1 }) });
  await v.hl.clearinghouseState(ME); // a read from a moment ago sits in the cache

  await copy();
  const again = await copy();

  assert.deepEqual(held(), { BTC: 0.1 });
  assert.equal(again.alreadyInSync, true);
});

test("two copies running at once do not double the position", async () => {
  const { copy, held } = setup({ accounts: pair({}, { BTC: 1 }) });

  await Promise.all([copy(), copy()]);

  assert.deepEqual(held(), { BTC: 0.1 });
});

// ---- Т2: capital of a unified account ----------------------------------------

test("unified accounts are sized by the collateral they keep in spot, on both sides", async () => {
  const { copy, held } = setup({
    accounts: {
      [ME]: { equity: 5_000, positions: {}, mode: "unifiedAccount", spotUsdc: 10_000 },
      [WHALE]: { equity: 20_000, positions: { BTC: 1 }, mode: "unifiedAccount", spotUsdc: 100_000 },
    },
  });

  const res = await copy();

  assert.deepEqual([res.myEquityUsd, res.targetEquityUsd], [10_000, 100_000]);
  assert.deepEqual(held(), { BTC: 0.1 });
});

test("myEquityUsd is checked against the unified account's real capital", async () => {
  const { copy } = setup({
    accounts: { ...pair({}, { BTC: 1 }), [ME]: { equity: 5_000, positions: {}, mode: "unifiedAccount", spotUsdc: 10_000 } },
  });

  await assert.rejects(copy({ myEquityUsd: 11_000 }), code("equity_overstated"));
  assert.equal((await copy({ myEquityUsd: 9_000 })).myEquityUsd, 9_000);
});

// ---- Т6: a source that left --------------------------------------------------

test("a source that closed everything and withdrew is followed out", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 1 }) });
  await copy();
  v.accounts[WHALE] = { equity: 0, positions: {} };
  v.hl.forgetAccount(WHALE);

  await copy();

  assert.equal(held().BTC, 0);
});

test("positions that cannot be scaled are an error, never 'in sync'", async () => {
  const noTarget = setup({ accounts: { [ME]: { equity: 10_000, positions: {} }, [WHALE]: { equity: 0, positions: { BTC: 1 } } } });
  await assert.rejects(noTarget.copy(), code("target_no_equity"));

  const noOwn = setup({ accounts: { [ME]: { equity: 0, positions: {} }, [WHALE]: { equity: 100_000, positions: { BTC: 1 } } } });
  await assert.rejects(noOwn.copy(), code("no_equity"));
});

test("an answer without positions is not read as a source that closed everything", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 1 }) });
  await copy();
  v.hl.forgetAccount(WHALE);
  v.onInfo = (body) => (body.type === "clearinghouseState" && body.user === WHALE ? { marginSummary: {} } : undefined);

  await assert.rejects(copy(), code("upstream_unavailable"));
  assert.deepEqual(held(), { BTC: 0.1 });
});

// ---- Т7: only what copying opened --------------------------------------------

test("a position the owner opened is left alone and reported, whether or not the source holds the coin", async () => {
  const { copy, held } = setup({ accounts: pair({ ETH: -1, LIT: 50 }, { BTC: 1, LIT: 5_000 }) });

  const res = await copy();
  const again = await copy();

  assert.deepEqual(held(), { ETH: -1, LIT: 50, BTC: 0.1 });
  assert.deepEqual(res.skipped.map((s) => [s.coin, s.reason]).sort(), [["ETH", "not_opened_by_copying"], ["LIT", "not_opened_by_copying"]]);
  assert.match(res.summary, /ETH/);
  assert.equal(again.alreadyInSync, false);
});

test("a copied position the owner added to by hand is left alone; one they reduced is still followed", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 1, ETH: 10 }) });
  await copy();
  Object.assign(v.accounts[ME].positions, { BTC: 0.15, ETH: 0.4 });

  const res = await copy();

  assert.deepEqual(held(), { BTC: 0.15, ETH: 1 });
  assert.deepEqual(res.skipped.map((s) => s.coin), ["BTC"]);
});

test("a position once seen with the owner's size in it stays theirs when they reduce it", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 1 }) });
  await copy();
  held().BTC = 0.3; // 0.2 of it bought by hand
  await copy();
  held().BTC = 0.08;
  v.accounts[WHALE].positions = {};
  v.hl.forgetAccount(WHALE);

  await copy();

  assert.equal(held().BTC, 0.08);
});

test("what was copied is remembered after a restart", async () => {
  const db = new BetterSqlite3(":memory:");
  const first = setup({ accounts: pair({}, { BTC: 1 }) }, db);
  await first.copy();

  const second = setup({ accounts: pair({ BTC: 0.1 }, {}) }, db);
  await second.copy();

  assert.equal(second.held().BTC, 0);
});

test("a coin copying closed is the owner's own when they open it again", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 1 }) });
  await copy();
  v.accounts[ME].positions.BTC = 0; // closed by hand
  v.accounts[WHALE].positions = {};
  v.hl.forgetAccount(WHALE);
  await copy(); // sees it is gone
  v.accounts[ME].positions.BTC = 0.05;

  await copy();

  assert.equal(held().BTC, 0.05);
});

test("a preview neither sends nor remembers anything", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 1 }) });
  const res = await copy(PREVIEW);
  held().BTC = 0.1; // opened by the owner, not by copying

  const after = await copy();

  assert.deepEqual([res.mode, res.orders.length], ["dry_run", 1]);
  assert.equal(v.submitted.length, 0);
  assert.deepEqual(after.skipped.map((s) => s.coin), ["BTC"]);
});

// ---- sizes -------------------------------------------------------------------

test("sizes are whole lots, so a matched copy stays matched", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { LIT: 37 }) });

  await copy();
  const again = await copy();

  assert.equal(held().LIT, 3);
  assert.equal(v.submitted.length, 1);
  assert.equal(again.alreadyInSync, true);
});

test("a leg below the exchange's $10 minimum is reported, not sent and not called in sync", async () => {
  const { v, copy } = setup({ accounts: pair({}, { BTC: 0.001 }) }); // $5 at a tenth

  const res = await copy();

  assert.equal(v.submitted.length, 0);
  assert.equal(res.alreadyInSync, false);
  assert.deepEqual(res.skipped.map((s) => [s.coin, s.reason]), [["BTC", "below_minimum"]]);
});

test("a delisted coin is skipped with the reason", async () => {
  const { copy, held } = setup({ accounts: pair({}, { DEAD: 100, BTC: 1 }) });

  const res = await copy();

  assert.deepEqual(held(), { BTC: 0.1 });
  assert.deepEqual(res.skipped.map((s) => [s.coin, s.reason]), [["DEAD", "delisted"]]);
});

// ---- maxLeverage ---------------------------------------------------------------

test("maxLeverage bounds everything held after the copy, the owner's own positions included, in a preview too", async () => {
  const { v, copy } = setup({ accounts: pair({ ETH: 14 }, { BTC: 1 }) }); // $28k of their own on $10k

  await assert.rejects(copy(), code("risk_limit_exceeded"));
  await assert.rejects(copy(PREVIEW), code("risk_limit_exceeded"));
  assert.equal(v.submitted.length, 0);
});

test("maxLeverage counts a unified account's positions on the builder dexes", async () => {
  const { copy } = setup({
    dexs: ["xyz"],
    accounts: { ...pair({}, { BTC: 1 }), [ME]: { equity: 0, positions: { "xyz:AAA": 280 }, mode: "unifiedAccount", spotUsdc: 10_000 } },
  });

  await assert.rejects(copy(), code("risk_limit_exceeded"));
});

test("maxLeverage counts the builder dexes of a standard account too", async () => {
  const { copy } = setup({ dexs: ["xyz"], accounts: pair({ "xyz:AAA": 280 }, { BTC: 1 }) });

  await assert.rejects(copy(), code("risk_limit_exceeded"));
});

test("a copy that only shrinks goes through above maxLeverage", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 8 }), config: { maxOrderNotionalUsd: 100_000 } });
  await copy({ maxLeverage: 5 }); // $40k on $10k
  v.accounts[WHALE].positions.BTC = 7;
  v.hl.forgetAccount(WHALE);

  await copy();

  assert.equal(held().BTC, 0.7);
});

test("when a closing leg fails, an opening leg that needed its room is not sent", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 5 }), config: { maxOrderNotionalUsd: 100_000 } });
  await copy(); // $25k on $10k
  v.accounts[WHALE].positions = { ETH: 125 };
  v.hl.forgetAccount(WHALE);
  v.onOrder = (order, apply) => (order.a === 0 ? { status: "ok", response: { data: { statuses: [{ error: "no liquidity" }] } } } : apply());

  const res = await copy();

  assert.deepEqual(held(), { BTC: 0.5 });
  assert.deepEqual(res.results?.map((r) => [r.coin, r.mode]), [["BTC", "error"], ["ETH", "skipped"]]);
});

// ---- what it says ----------------------------------------------------------------

test("with trading switched off the copy is blocked and says why", async () => {
  const { copy } = setup({ accounts: pair({}, { BTC: 1 }), config: { tradingEnabled: false } });

  const res = await copy();

  assert.equal(res.mode, "blocked");
  assert.match(res.summary, /HL_ENABLE_TRADING/);
  assert.doesNotMatch(res.summary, /submitted:/i);
});

test("a partly filled leg is reported as such, and the next copy finishes it", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 1 }) });
  v.onOrder = (_order, apply) => apply(0.04);

  const res = await copy();
  v.onOrder = undefined;
  await copy();

  assert.deepEqual(res.results?.map((r) => [r.mode, r.filledSz, r.size]), [["partial", 0.04, 0.1]]);
  assert.match(res.summary, /0\/1/);
  assert.deepEqual(held(), { BTC: 0.1 });
});

test("a leg nobody confirmed is unknown, and the next copy neither repeats nor disowns it", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 1 }) });
  v.onOrder = (_order, apply) => { apply(); return down(); };
  v.onInfo = (body: Body) => (body.type === "orderStatus" ? down() : undefined);

  const res = await copy();
  v.onOrder = undefined;
  const again = await copy();
  v.accounts[WHALE].positions = {};
  v.hl.forgetAccount(WHALE);
  await copy();

  assert.equal(res.results?.[0].mode, "unknown");
  assert.match(res.summary, /unknown|not confirmed/i);
  assert.equal(again.alreadyInSync, true);
  assert.equal(held().BTC, 0);
});

test("a leg that lands after the copy gave up on it is not sent a second time, and stays copying's", async () => {
  const { v, copy, held } = setup({ accounts: pair({}, { BTC: 1 }) });
  let land = (): unknown => undefined;
  v.onOrder = (_order, apply) => { land = apply; return down(); };

  await copy();
  const meanwhile = await copy(); // the account still looks flat
  land();
  v.onOrder = undefined;
  v.accounts[WHALE].positions = {};
  v.hl.forgetAccount(WHALE);
  v.hl.forgetAccount(ME);
  await copy();

  assert.deepEqual(meanwhile.skipped.map((s) => [s.coin, s.reason]), [["BTC", "unconfirmed"]]);
  assert.equal(held().BTC, 0);
  assert.equal(v.submitted.length, 2); // the lost one, and the one that closed it
});

test("a copy whose every leg was refused is failed, not submitted", async () => {
  const { v, copy } = setup({ accounts: pair({}, { BTC: 1 }) });
  v.onOrder = () => ({ status: "ok", response: { data: { statuses: [{ error: "Insufficient margin" }] } } });

  const res = await copy();

  assert.equal(res.mode, "failed");
  assert.match(String(res.results?.[0].reason), /Insufficient margin/);
});
