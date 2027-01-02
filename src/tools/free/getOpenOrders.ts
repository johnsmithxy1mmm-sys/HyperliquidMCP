import { z } from "zod";
import type { ToolDef } from "../registry.js";
import { assertAddress, num, paginate } from "../../core/format.js";
import { resolveDexArg } from "../../hl/account.js";
import { dexOf } from "../../hl/markets.js";
import { ToolError } from "../../core/errors.js";
import type { HyperliquidClient } from "../../core/hlClient.js";

/** The dex to read: the one named, else the one the coin's prefix names. A pair that contradicts itself would find nothing. */
async function dexFor(hl: HyperliquidClient, rawDex: unknown, coin: string | undefined): Promise<string | undefined> {
  const dexGiven = typeof rawDex === "string" && rawDex.trim() !== "";
  if (!coin) return resolveDexArg(hl, rawDex);
  const coinDex = await resolveDexArg(hl, dexOf(coin));
  if (!dexGiven) return coinDex;
  const dex = await resolveDexArg(hl, rawDex);
  if (dex === "all" || dex === coinDex) return dex;
  throw new ToolError(
    "dex_mismatch",
    `Coin "${coin}" trades on ${coinDex ? `the "${coinDex}" dex` : "the main dex"}, not on ${dex ? `"${dex}"` : "the main dex"}. ` +
      `Omit dex, or name the coin as that dex does${dex ? ` ("${dex}:SYMBOL")` : " (no prefix)"}.`,
    { coin, dex: dex ?? "main" },
  );
}

export const getOpenOrders: ToolDef = {
  name: "hl_get_open_orders",
  tier: "free",
  title: "Get open orders",
  description:
    "Open resting orders for an address: coin, side, price, size, order id, type, and trigger info. " +
    "Read-only; paginated. Use to inspect any wallet's live order book footprint.",
  inputSchema: {
    address: z.string().describe("EVM 0x address."),
    dex: z.string().optional().describe("Perp dex: omit for the main dex, a HIP-3 builder dex name (e.g. 'xyz'), or 'all' for every dex."),
    coin: z.string().optional().describe("Optional filter to a single coin. A HIP-3 coin ('xyz:TSLA') is looked up on its own dex, so dex can be omitted."),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(200).default(100),
  },
  outputSchema: {
    address: z.string(),
    total: z.number(),
    orders: z.array(z.record(z.string(), z.any())),
    nextOffset: z.number().nullable(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const address = assertAddress(String(args.address));
    const coin = (args.coin as string | undefined)?.trim();
    const coinFilter = coin?.toUpperCase();
    const dex = await dexFor(ctx.hl, args.dex, coin);
    const dexs = dex === "all" ? [undefined, ...(await ctx.hl.perpDexs()).flatMap((d) => (d?.name ? [d.name] : []))] : [dex || undefined];
    const raw = (await Promise.all(dexs.map((d) => ctx.hl.openOrders(address, d)))).flat();

    let orders = raw.map((o) => ({
      coin: o.coin,
      oid: o.oid,
      side: o.side === "B" ? "buy" : "sell",
      limitPx: num(o.limitPx),
      sz: num(o.sz),
      origSz: o.origSz !== undefined ? num(o.origSz) : undefined,
      reduceOnly: o.reduceOnly ?? false,
      orderType: o.orderType ?? "limit",
      isTrigger: o.isTrigger ?? false,
      triggerPx: o.triggerPx !== undefined ? num(o.triggerPx) : undefined,
      timestamp: o.timestamp,
    }));
    if (coinFilter) orders = orders.filter((o) => o.coin.toUpperCase() === coinFilter);

    const page = paginate(orders, args.offset as number, args.limit as number);
    return {
      summary: `${address.slice(0, 8)}…: ${page.total} open orders${coinFilter ? ` on ${coinFilter}` : ""}.`,
      data: { address, total: page.total, orders: page.items, nextOffset: page.nextOffset },
    };
  },
};
