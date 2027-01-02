/** Orders and closes through the real client, against an exchange that is only pretended. */
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ToolError } from "../src/core/errors.js";
import { registerTools } from "../src/tools/index.js";
import type { ToolContext } from "../src/tools/registry.js";
import { closePosition } from "../src/tools/trading/closePosition.js";
import { placeOrder } from "../src/tools/trading/placeOrder.js";
import { actionHash, formatSize, signL1Action } from "../src/trading/signing.js";
import { down, restoreFetch, type Body } from "./fake-exchange.js";
import { AGENT, LIVE, ME, PREVIEW, WHALE, ok, venue, type Venue } from "./fake-venue.js";

afterEach(restoreFetch);

const code = (wanted: string, text?: RegExp) => (err: unknown) =>
  err instanceof ToolError && err.code === wanted && (!text || text.test(err.message));
const buy = (coin: string, sz: number, extra: object = {}) => ({ coin, isBuy: true, sz, reduceOnly: false, tif: "Ioc" as const, ...extra });
const ctxOf = (v: Venue) => ({ hl: v.hl, config: v.config, trading: v.trading, execution: {}, mode: "stdio" }) as unknown as ToolContext;

// ---- what the account holds now --------------------------------------------

test("a position opened a moment ago can be closed at once", async () => {
  const v = venue();
  await assert.rejects(v.trading.closePosition("BTC", PREVIEW), code("no_position")); // the flat account is now cached
  await v.trading.placeOrder(buy("BTC", 0.1), LIVE);

  await v.trading.closePosition("BTC", LIVE);

  assert.equal(v.accounts[ME].positions.BTC, 0);
});

test("after an unconfirmed order the account is read anew, so a check shows what really happened", async () => {
  const v = venue();
  await v.hl.clearinghouseState(ME); // flat, and cached
  v.onOrder = (_order, apply) => { apply(); return down(); };
  v.onInfo = (body) => (body.type === "orderStatus" ? down() : undefined);

  await assert.rejects(v.trading.placeOrder(buy("BTC", 0.1), LIVE), code("submission_unknown"));

  assert.equal((await v.hl.clearinghouseState(ME)).assetPositions.length, 1);
});

// ---- a submission nobody confirmed -----------------------------------------

for (const [what, failure] of [
  ["a 502", () => new Response("bad gateway", { status: 502 })],
  ["a dropped connection", () => { throw new TypeError("fetch failed"); }],
  ["an unreadable answer", () => new Response("<html>", { status: 200 })],
  ["an empty answer", () => null],
  ["an answer without a status", () => ({})],
] as const) {
  test(`${what} to an order that did fill is reported as filled, found by its client id`, async () => {
    const v = venue();
    v.onOrder = (_order, apply) => { apply(); return failure(); };

    const res = await v.trading.placeOrder(buy("BTC", 0.1), LIVE);

    assert.equal(res.mode, "submitted");
    assert.equal(res.fill?.filledSz, 0.1);
    assert.equal(v.submitted.length, 1, "never sent twice");
    const asked = v.asked.find((b) => b.type === "orderStatus")!;
    assert.deepEqual([asked.user, asked.oid], [ME, v.submitted[0].action.orders[0].c]);
  });
}

test("an order the exchange does not know after a failed answer is unknown, not failed", async () => {
  const v = venue();
  v.onOrder = () => down();

  await assert.rejects(v.trading.placeOrder(buy("BTC", 0.1), LIVE), (err: unknown) => {
    assert.ok(err instanceof ToolError);
    assert.equal(err.code, "submission_unknown");
    assert.match(err.message, /may have (gone through|filled)/i);
    assert.match(err.message, /do not (send|repeat)/i);
    assert.match(String(err.details?.cloid), /^0x[0-9a-f]{32}$/);
    return true;
  });
  assert.equal(v.submitted.length, 1);
});

test("an order whose status cannot be read after a failed answer is unknown", async () => {
  const v = venue();
  v.onOrder = () => down();
  v.onInfo = (body) => (body.type === "orderStatus" ? down() : undefined);

  await assert.rejects(v.trading.placeOrder(buy("BTC", 0.1), LIVE), code("submission_unknown"));
});

test("an order the exchange says it refused is refused, whatever happened to the first answer", async () => {
  const v = venue();
  v.onOrder = () => down();
  v.onInfo = (body) =>
    body.type === "orderStatus" ? { status: "order", order: { order: { sz: "0.1", origSz: "0.1", oid: 7 }, status: "perpMarginRejected" } } : undefined;

  await assert.rejects(v.trading.placeOrder(buy("BTC", 0.1), LIVE), code("order_rejected", /perpMarginRejected/));
});

test("a 4xx answer is a plain refusal: the order was never accepted", async () => {
  const v = venue();
  v.onOrder = () => new Response("Failed to deserialize", { status: 422 });

  await assert.rejects(v.trading.placeOrder(buy("BTC", 0.1), LIVE), code("upstream_error"));
  assert.equal(v.asked.some((b) => b.type === "orderStatus"), false);
});

test("a cancel nobody confirmed is unknown too, and may be repeated", async () => {
  const v = venue();
  const answer = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init: { body: string }) => (init.body.includes('"cancel"') ? down() : answer(url as string, init))) as typeof fetch;

  await assert.rejects(v.trading.cancelOrder("BTC", 7, LIVE), code("submission_unknown", /again/));
});

// ---- the operator's cap ----------------------------------------------------

test("a sell far below the market is capped by what it will fetch, not by its limit price", async () => {
  const v = venue();

  // 0.3 BTC is $15,000 at the mark and $1,500 at the limit; the cap is $10,000.
  await assert.rejects(
    v.trading.placeOrder({ coin: "BTC", isBuy: false, sz: 0.3, limitPx: 5_000, reduceOnly: false, tif: "Ioc" }, PREVIEW),
    code("order_too_large"),
  );
});

test("the refusal of a too large order does not offer a way around the cap", async () => {
  await assert.rejects(venue().trading.placeOrder(buy("BTC", 1), PREVIEW), (err: unknown) => err instanceof ToolError && !/twap/i.test(err.message));
});

// ---- size ------------------------------------------------------------------

test("a size is never rounded up", () => {
  assert.equal(formatSize(1.5, 0), "1");
  assert.equal(formatSize(1.23456789, 3), "1.234");
  // The product of two floats may fall just short of the whole number it stands for.
  assert.equal(formatSize(0.29, 2), "0.29");
  assert.equal(formatSize(1.1, 5), "1.1");
  assert.equal(formatSize(123456.78901, 5), "123456.78901");
});

test("half a lot is refused instead of becoming a whole one", async () => {
  await assert.rejects(venue().trading.placeOrder(buy("LIT", 0.5), PREVIEW), code("size_too_small"));
});

// ---- partial fills ---------------------------------------------------------

test("a close that only filled in part says what is still open", async () => {
  const v = venue({ accounts: { [ME]: { equity: 10_000, positions: { BTC: 0.1 } } } });
  v.onOrder = (_order, apply) => apply(0.001);

  const { summary, data } = await closePosition.run({ coin: "BTC", ...LIVE }, ctxOf(v));

  assert.deepEqual((data as { fill: Body }).fill, { requestedSz: 0.1, filledSz: 0.001, avgPx: 50_000, resting: false });
  assert.match(summary, /0\.001 of 0\.1/);
  assert.match(summary, /0\.099 .*still open/);
});

test("a market order that only filled in part says so", async () => {
  const v = venue();
  v.onOrder = (_order, apply) => apply(0.02);

  const { summary } = await placeOrder.run({ coin: "BTC", side: "buy", size: 0.1, slippageBps: 50, ...LIVE }, ctxOf(v));

  assert.match(summary, /0\.02 of 0\.1/);
});

test("an order that rests on the book is not reported as filled", async () => {
  const v = venue();
  v.onOrder = () => ok({ resting: { oid: 7 } });

  const { summary, data } = await placeOrder.run({ coin: "BTC", side: "buy", size: 0.1, limitPx: 40_000, tif: "Gtc", ...LIVE }, ctxOf(v));

  assert.equal((data as { fill: Body }).fill.resting, true);
  assert.match(summary, /rest(s|ing)/i);
});

// ---- subaccounts and vaults ------------------------------------------------

for (const role of [{ role: "subAccount", data: { master: AGENT } }, { role: "vault" }]) {
  test(`an order for a ${role.role} is signed for it and goes to it`, async () => {
    const v = venue({ accounts: { [ME]: { equity: 10_000, positions: {}, role }, [AGENT]: { equity: 0, positions: {}, role: { role: "user" } } } });

    await v.trading.placeOrder(buy("BTC", 0.1), LIVE);

    assert.equal(v.submitted[0].vaultAddress, ME);
    assert.equal(await signerOf(v.submitted[0], ME), AGENT);
  });
}

test("an order for a master account names no vault", async () => {
  const v = venue();

  await v.trading.placeOrder(buy("BTC", 0.1), LIVE);

  assert.equal(v.submitted[0].vaultAddress, null);
  assert.equal(await signerOf(v.submitted[0], null), AGENT);
});

test("no order goes out when the kind of account is not known or cannot trade", async () => {
  for (const [role, wanted] of [
    [{ role: "agent", data: { user: AGENT } }, "bad_account_address"],
    [{ role: "missing" }, "bad_account_address"],
    [{}, "account_role_unknown"],
    [down(), "account_role_unknown"],
  ] as const) {
    const v = venue();
    v.onInfo = (body) => (body.type === "userRole" && body.user === ME ? role : undefined);

    await assert.rejects(v.trading.placeOrder(buy("BTC", 0.1), LIVE), code(wanted));
    assert.equal(v.submitted.length, 0);
  }
});

test("signatures for a vault and for an order with a client id match the official SDK's", async () => {
  const key = "0x0123456789012345678901234567890123456789012345678901234567890123"; // from the SDK's own tests
  const order = { a: 1, b: true, p: "100", s: "100", r: false, t: { limit: { tif: "Gtc" } }, c: "0x00000000000000000000000000000001" };

  const vault = await signL1Action(key, { type: "dummy", num: 100_000_000_000 }, 0, true, "0x1719884eb866cb12b2287399b15f7db5e7d775ea");
  const cloid = await signL1Action(key, { type: "order", orders: [order], grouping: "na" }, 0, true);

  // As numbers: the SDK drops leading zeros.
  assert.equal(BigInt(vault.r), 0x3c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239n);
  assert.equal(BigInt(cloid.r), 0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3n);
});

/** The address whose key signed `body` for that vault. */
async function signerOf(body: Body, vault: string | null): Promise<string> {
  const { recoverTypedDataAddress } = await import("viem");
  const { r, s, v } = body.signature;
  const signer = await recoverTypedDataAddress({
    domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent",
    message: { source: "b", connectionId: actionHash(body.action, vault, body.nonce) },
    signature: `${r}${s.slice(2)}${v.toString(16)}` as `0x${string}`,
  });
  return signer.toLowerCase();
}

// ---- previews that the exchange would refuse -------------------------------

test("an order under $10 is refused in the preview, a close of any size is not", async () => {
  const v = venue();

  await assert.rejects(v.trading.placeOrder(buy("BTC", 0.0001), PREVIEW), code("order_too_small"));
  assert.equal((await v.trading.placeOrder({ ...buy("BTC", 0.0001), reduceOnly: true }, PREVIEW)).mode, "dry_run");
});

test("an order on a delisted coin is refused in the preview", async () => {
  await assert.rejects(venue().trading.placeOrder(buy("DEAD", 10), PREVIEW), code("market_delisted"));
});

// ---- HIP-3: the switch is for new exposure ---------------------------------

test("HIP-3 trading switched off still lets a position be closed and an order cancelled", async () => {
  const v = venue({ dexs: ["xyz"], accounts: { [ME]: { equity: 10_000, positions: { "xyz:AAA": 2 } } } });

  const close = await v.trading.closePosition("xyz:AAA", LIVE);
  const cancel = await v.trading.cancelOrder("xyz:AAA", 7, LIVE);
  const open = await v.trading.placeOrder(buy("xyz:AAA", 1), LIVE);

  assert.deepEqual([close.mode, cancel.mode, open.mode], ["submitted", "submitted", "blocked"]);
  assert.equal(v.accounts[ME].positions["xyz:AAA"], 0);
});

// ---- builder fee -----------------------------------------------------------

test("the builder-fee approval names the chain it is for", () => {
  const builder = { address: `0x${"b".repeat(40)}`, feeTenthsBps: 5 };
  const main = venue({ config: { builder, network: "mainnet" } }).trading.approveBuilderFeeGuide().action;
  const testnet = venue({ config: { builder } }).trading.approveBuilderFeeGuide().action;

  assert.equal(main.hyperliquidChain, "Mainnet");
  assert.equal(testnet.hyperliquidChain, "Testnet");
  for (const action of [main, testnet]) assert.match(String(action.signatureChainId), /^0x[0-9a-f]+$/);
});

test("an order refused for want of a builder approval says how to give it", async () => {
  const v = venue({ config: { builder: { address: `0x${"b".repeat(40)}`, feeTenthsBps: 5 } } });
  v.onOrder = () => ok({ error: "Builder fee has not been approved." });

  await assert.rejects(v.trading.placeOrder(buy("BTC", 0.1), LIVE), code("order_rejected", /hl_approve_builder_fee_guide/));
});

test("an order is not sent when the key trades for another account than the one it was sized from", async () => {
  const agentOf = (user: string) => ({ [ME]: { equity: 10_000, positions: {} }, [AGENT]: { equity: 0, positions: {}, role: { role: "agent", data: { user } } } });

  const other = venue({ accounts: agentOf(WHALE) });
  await assert.rejects(other.trading.placeOrder(buy("BTC", 0.1), LIVE), code("bad_account_address", new RegExp(WHALE)));
  assert.equal(other.submitted.length, 0);

  const unset = venue({ accounts: agentOf(ME), config: { accountAddress: undefined } });
  await assert.rejects(unset.trading.placeOrder(buy("BTC", 0.1), LIVE), code("bad_account_address", new RegExp(`HL_ACCOUNT_ADDRESS.*${ME}`)));
  assert.equal(unset.submitted.length, 0);

  const silent = venue();
  silent.onInfo = (body) => (body.type === "userRole" && body.user === AGENT ? down() : undefined);
  await assert.rejects(silent.trading.placeOrder(buy("BTC", 0.1), LIVE), code("account_role_unknown"));
});

// ---- what an order is worth ---------------------------------------------------

test("a buy limit below the market counts at its own price, for the cap and for the minimum", async () => {
  const limit = (sz: number, limitPx: number) => ({ coin: "BTC", isBuy: true, sz, limitPx, reduceOnly: false, tif: "Gtc" as const });

  assert.equal((await venue().trading.placeOrder(limit(0.3, 30_000), PREVIEW)).mode, "dry_run"); // $9,000, and it never pays more
  await assert.rejects(venue().trading.placeOrder(limit(0.0003, 30_000), PREVIEW), code("order_too_small")); // $9
});

test("an order found as filled, with a part of it left, is reported by what was filled", async () => {
  const v = venue();
  v.onOrder = (_order, apply) => { apply(0.04); return down(); };
  v.onInfo = (body) =>
    body.type === "orderStatus" ? { status: "order", order: { order: { sz: "0.06", origSz: "0.1", oid: 7 }, status: "filled" } } : undefined;

  assert.equal((await v.trading.placeOrder(buy("BTC", 0.1), LIVE)).fill?.filledSz, 0.04);
});

// ---- arguments, through a real server --------------------------------------

async function connected(v: Venue): Promise<Client> {
  const server = new McpServer({ name: "test", version: "1" });
  registerTools(server, { ...ctxOf(v), subject: "local", authorize: async () => undefined } as unknown as ToolContext, ["trading"]);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

test("a trading tool refuses an argument it does not know instead of dropping it", async () => {
  const client = await connected(venue());

  const refused = await client.callTool({ name: "hl_place_order", arguments: { coin: "BTC", side: "buy", size: 0.01, stopLoss: 45_000 } });
  const accepted = await client.callTool({ name: "hl_place_order", arguments: { coin: "BTC", side: "buy", size: 0.01 } });

  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.content), /stopLoss/);
  assert.notEqual(accepted.isError, true);
});

test("an order id that cannot exist is refused", async () => {
  const client = await connected(venue());

  assert.equal((await client.callTool({ name: "hl_cancel_order", arguments: { coin: "BTC", oid: -5 } })).isError, true);
});
