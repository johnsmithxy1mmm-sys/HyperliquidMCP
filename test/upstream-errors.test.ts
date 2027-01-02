/** Paid tools when a source fails: an uncharged error, or an answer that names what is missing. */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { ToolError } from "../src/core/errors.js";
import { fundingScreener } from "../src/tools/premium/fundingScreener.js";
import { hip3Analytics } from "../src/tools/premium/hip3Analytics.js";
import { vaultScreener } from "../src/tools/premium/vaultScreener.js";
import { callTool, client, down, fakeNetwork, market, meta, restoreFetch, type Body, type Outcome } from "./fake-exchange.js";

afterEach(restoreFetch);

const refused = ({ data, isError, refunds }: Outcome, code = "upstream_unavailable") => {
  assert.equal(isError, true);
  assert.equal(data.error, code);
  assert.equal(refunds, 1);
};

const DEXS = [null, { name: "xyz" }, { name: "flx" }];
/** Builder dexes with one market each; `fail` picks the requests that are down. */
const hip3 = (fail: (b: Body) => boolean) =>
  fakeNetwork((b) => {
    if (fail(b)) return down();
    if (b.type === "perpDexs") return DEXS;
    return b.dex ? meta([market(`${b.dex}:GOLD`)]) : meta([market("BTC")]);
  });

test("hl_hip3_analytics without the list of dexes, or without any of them, is an uncharged error", async () => {
  for (const [fail, args] of [
    [(b: Body) => b.type === "perpDexs", {}],
    [(b: Body) => b.type === "perpDexs", { dex: "xyz" }],
    [(b: Body) => !!b.dex, {}],
    [(b: Body) => b.dex === "xyz", { dex: "xyz" }],
  ] as const) {
    const hl = client();
    hip3(fail);
    refused(await callTool(hip3Analytics, args, hl));

    hip3(() => false);
    assert.equal((await callTool(hip3Analytics, args, hl)).isError, false, "the failure is not remembered");
  }
});

test("hl_hip3_analytics names the dex that did not answer", async () => {
  hip3((b) => b.dex === "flx");
  const { data, text, isError } = await callTool(hip3Analytics, {});

  assert.equal(isError, false);
  assert.deepEqual(data.dexsFailed, ["flx"]);
  assert.equal(data.hip3MarketCount, 1);
  assert.match(text, /incomplete.*flx/i);
});

test("hl_hip3_analytics still says that a dex does not exist", async () => {
  hip3(() => false);
  refused(await callTool(hip3Analytics, { dex: "nope" }), "unknown_dex");
});

const venue = (rate: string) => ({ fundingRate: rate, nextFundingTime: 1, fundingIntervalHours: 1 });
const predicted = ["BTC", "JELLY", "GHOST"].map((coin) => [coin, [["HlPerp", venue("0.0001")], ["BinPerp", venue("0")]]]);
const screener = (pf: unknown) =>
  fakeNetwork((b) =>
    b.type === "predictedFundings"
      ? pf
      : meta([
          market("BTC", "100", { funding: "0.0000125" }), // the base rate, 10.95% a year
          market("ETH", "100", { funding: "0.00002" }), // 17.52%
          market("JELLY", "1", { funding: "0.01", isDelisted: true }),
        ]),
  );

test("hl_funding_screener without predicted funding is an uncharged error; without spreads it is not needed", async () => {
  for (const broken of [down(), null, { odd: 1 }]) {
    screener(broken);
    refused(await callTool(fundingScreener, {}));
  }
  screener(down());
  assert.equal((await callTool(fundingScreener, { includeVenueSpreads: false })).isError, false);

  const hl = client();
  screener(down());
  refused(await callTool(fundingScreener, {}, hl));
  screener(predicted);
  assert.equal((await callTool(fundingScreener, {}, hl)).isError, false);
});

test("spreads list only coins that trade on Hyperliquid", async () => {
  screener(predicted);
  const { data } = await callTool(fundingScreener, {});

  assert.deepEqual(data.venueSpreads.map((s: Body) => s.coin), ["BTC"]);
});

test("the screener's default threshold is above base funding, and its description says what it covers", async () => {
  screener(predicted);
  const { data } = await callTool(fundingScreener, {});

  assert.deepEqual(data.results.map((r: Body) => r.coin), ["ETH"]);
  assert.equal(data.scannedMarkets, 2, "a delisted market is not screened");
  assert.doesNotMatch(fundingScreener.description, /every Hyperliquid perp/i);
  assert.match(fundingScreener.description, /HIP-3/);
  assert.match(fundingScreener.description, /15%/);
});

const VAULTS = ["1", "2", "3"].map((d) => `0x${d.repeat(40)}`);
const vaults = (load: (vault: string) => unknown) => ({ rawInfo: async (b: Body) => load(b.vaultAddress) });
const details = { leader: "0xlead", followers: [], portfolio: [["allTime", { accountValueHistory: [[1, "100"]], pnlHistory: [] }]] };

test("hl_vault_screener: a vault the exchange refuses is named, the rest is served", async () => {
  fakeNetwork((b) => (b.vaultAddress === VAULTS[1] ? down() : details));
  const { data, isError, text } = await callTool(vaultScreener, { vaults: VAULTS });

  assert.equal(isError, false);
  assert.equal(data.screened, 2);
  assert.deepEqual(data.unavailable, [VAULTS[1]]);
  assert.match(text, /1 unavailable/);
});

test("hl_vault_screener: no vault loaded because the exchange is down is an uncharged error", async () => {
  fakeNetwork(down);
  refused(await callTool(vaultScreener, { vaults: VAULTS }));

  // Answered, but not vaults: that is a result.
  fakeNetwork(() => null);
  assert.deepEqual((await callTool(vaultScreener, { vaults: VAULTS })).data.unavailable, VAULTS);
});

test("hl_vault_screener: a busy server or a client that left ends the call uncharged", async () => {
  for (const code of ["server_busy", "cancelled"]) {
    const hl = vaults((v) => {
      if (v === VAULTS[1]) throw new ToolError(code, code, { retryAfterSeconds: 30 });
      return details;
    });
    refused(await callTool(vaultScreener, { vaults: VAULTS }, hl), code);
  }
});
