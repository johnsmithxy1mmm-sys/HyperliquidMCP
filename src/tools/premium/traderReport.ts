import { z } from "zod";
import type { ToolContext, ToolDef } from "../registry.js";
import { assertAddress, num, round } from "../../core/format.js";
import { ANALYTICS_DISCLAIMER } from "../../hl/whales.js";
import { estimateHoldMinutes } from "../../smartmoney/profile.js";
import { closedOrders, recentFills, tradeStats, type RecentFills } from "../../smartmoney/trades.js";
import { MAX_AVAILABLE_FILLS } from "../../core/hlClient.js";

/**
 * Full trader breakdown from fills: winrate, average R (win/loss ratio),
 * realized PnL curve, trading style (scalp/swing via holding time), and the
 * coins traded most. Reads the latest fills in one request unless the caller
 * asks for the full walk, which takes tens of seconds on a busy wallet.
 */
export const traderReport: ToolDef = {
  name: "hl_trader_report",
  tier: "premium",
  title: "Trader report",
  description:
    "Behavioral report for any wallet from its fills: winrate, average R (avg win / avg loss), total realized PnL, " +
    "PnL curve, holding-time style (scalp vs swing), fees paid, and most-traded coins. A trade is one order, however " +
    "many fills it took. Reads the latest 2,000 fills; `fullHistory: true` walks all that Hyperliquid serves, about 10,000 or more " +
    "(slow for active wallets). `historyTruncated` and `periodStart` say when that covers less than the lookback. " +
    ANALYTICS_DISCLAIMER,
  inputSchema: {
    address: z.string().describe("EVM 0x address."),
    lookbackDays: z.number().int().min(1).max(365).default(30),
    curvePoints: z.number().int().min(2).max(200).default(50).describe("Downsampled points in the returned PnL curve."),
    fullHistory: z.boolean().default(false).describe("Walk all the fills Hyperliquid serves (about 10,000 or more) instead of the latest 2,000. Slow for active wallets."),
  },
  outputSchema: {
    address: z.string(),
    windowDays: z.number(),
    closedTrades: z.number(),
    winratePct: z.number(),
    avgWinUsd: z.number(),
    avgLossUsd: z.number(),
    avgR: z.number().nullable(),
    totalRealizedPnl: z.number(),
    totalFees: z.number(),
    pnlSharpe: z.number().nullable(),
    style: z.string(),
    avgHoldMinutes: z.number().nullable(),
    topCoins: z.array(z.record(z.string(), z.any())),
    pnlCurve: z.array(z.record(z.string(), z.any())),
    fillsAnalyzed: z.number(),
    historyTruncated: z.boolean(),
    periodStart: z.number(),
    disclaimer: z.string(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const address = assertAddress(String(args.address));
    const lookbackDays = (args.lookbackDays as number) ?? 30;
    const curvePoints = (args.curvePoints as number) ?? 50;
    const startTime = Date.now() - lookbackDays * 86_400_000;

    const { fills, truncated, coveredFrom } = args.fullHistory
      ? await fullFills(ctx, address, startTime)
      : await recentFills(ctx.hl, address, startTime);
    const orders = closedOrders(fills);
    const stats = tradeStats(orders);
    const totalFees = fills.reduce((a, f) => a + num(f.fee), 0);

    // PnL curve (cumulative), downsampled.
    let cum = 0;
    const fullCurve = orders.map((o) => {
      cum += o.pnl;
      return { t: o.time, cumPnl: round(cum, 2) };
    });
    const pnlCurve = downsample(fullCurve, curvePoints);

    // Holding-time style: median gap between consecutive fills on the same coin.
    const avgHoldMinutes = estimateHoldMinutes(fills);
    const style =
      avgHoldMinutes === null
        ? "unknown"
        : avgHoldMinutes < 60
          ? "scalp"
          : avgHoldMinutes < 24 * 60
            ? "intraday"
            : "swing";

    // Most-traded coins by notional.
    const byCoin = new Map<string, { notional: number; fills: number; pnl: number }>();
    for (const f of fills) {
      const e = byCoin.get(f.coin) ?? { notional: 0, fills: 0, pnl: 0 };
      e.notional += num(f.px) * num(f.sz);
      e.fills += 1;
      e.pnl += num(f.closedPnl);
      byCoin.set(f.coin, e);
    }
    const topCoins = [...byCoin.entries()]
      .map(([coin, e]) => ({ coin, notionalUsd: round(e.notional, 0), fills: e.fills, realizedPnl: round(e.pnl, 2) }))
      .sort((a, b) => b.notionalUsd - a.notionalUsd)
      .slice(0, 10);

    return {
      summary:
        `${address.slice(0, 8)}… over ${lookbackDays}d: ${stats.closedTrades} closed trades, ` +
        `winrate ${round(stats.winratePct, 1)}%, avgR ${stats.avgR ?? "n/a"}, realized PnL $${stats.realizedPnl}, style ${style}.` +
        (truncated
          ? ` Covers only the latest ${fills.length} fills, since ${new Date(coveredFrom).toISOString()}` +
            (args.fullHistory ? ": Hyperliquid serves no older ones." : "; pass fullHistory: true for a longer (slower) walk.")
          : ""),
      data: {
        address,
        windowDays: lookbackDays,
        closedTrades: stats.closedTrades,
        winratePct: stats.winratePct,
        avgWinUsd: stats.avgWinUsd,
        avgLossUsd: stats.avgLossUsd,
        avgR: stats.avgR,
        totalRealizedPnl: stats.realizedPnl,
        totalFees: round(totalFees, 2),
        pnlSharpe: stats.pnlSharpe,
        style,
        avgHoldMinutes,
        topCoins,
        pnlCurve,
        fillsAnalyzed: fills.length,
        historyTruncated: truncated,
        periodStart: coveredFrom,
        disclaimer: ANALYTICS_DISCLAIMER,
      },
    };
  },
};

async function fullFills(ctx: ToolContext, address: string, startTime: number): Promise<RecentFills> {
  // Copy before sorting: hlClient returns the CACHED array by reference, and
  // an in-place sort would mutate it under any concurrent reader.
  const fills = [...(await ctx.hl.userFillsByTime(address, startTime))].sort((a, b) => a.time - b.time);
  const truncated = fills.length >= MAX_AVAILABLE_FILLS;
  return { fills, truncated, coveredFrom: truncated ? fills[0].time : startTime };
}

function downsample<T>(arr: T[], points: number): T[] {
  if (arr.length <= points) return arr;
  const step = arr.length / points;
  const out: T[] = [];
  for (let i = 0; i < points; i++) out.push(arr[Math.floor(i * step)]);
  out.push(arr[arr.length - 1]);
  return out;
}
