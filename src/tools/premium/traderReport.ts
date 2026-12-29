import { z } from "zod";
import type { ToolDef } from "../registry.js";
import { assertAddress, num, round, sharpe } from "../../core/format.js";
import { ANALYTICS_DISCLAIMER } from "../../hl/whales.js";
import { estimateHoldMinutes } from "../../smartmoney/profile.js";
import { MAX_AVAILABLE_FILLS } from "../../core/hlClient.js";

/**
 * Full trader breakdown from fills: winrate, average R (win/loss ratio),
 * realized PnL curve, trading style (scalp/swing via holding time), and the
 * coins traded most. Uses userFillsByTime over a lookback window.
 */
export const traderReport: ToolDef = {
  name: "hl_trader_report",
  tier: "premium",
  title: "Trader report",
  description:
    "Behavioral report for any wallet from its fills: winrate, average R (avg win / avg loss), total realized PnL, " +
    "PnL curve, holding-time style (scalp vs swing), fees paid, and most-traded coins. Lookback in days " +
    "(Hyperliquid serves only a wallet's 10,000 most recent fills; `historyTruncated` says when that cut the " +
    "window short, so very active wallets are covered only for their latest trades). " +
    ANALYTICS_DISCLAIMER,
  inputSchema: {
    address: z.string().describe("EVM 0x address."),
    lookbackDays: z.number().int().min(1).max(365).default(30),
    curvePoints: z.number().int().min(2).max(200).default(50).describe("Downsampled points in the returned PnL curve."),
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
    disclaimer: z.string(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const address = assertAddress(String(args.address));
    const lookbackDays = (args.lookbackDays as number) ?? 30;
    const curvePoints = (args.curvePoints as number) ?? 50;
    const startTime = Date.now() - lookbackDays * 86_400_000;

    // Copy before sorting: hlClient returns the CACHED array by reference, and
    // an in-place sort would mutate it under any concurrent reader.
    const fills = [...(await ctx.hl.userFillsByTime(address, startTime))].sort((a, b) => a.time - b.time);

    const closed = fills.filter((f) => num(f.closedPnl) !== 0);
    const wins = closed.filter((f) => num(f.closedPnl) > 0);
    const losses = closed.filter((f) => num(f.closedPnl) < 0);
    const avgWin = wins.length ? wins.reduce((a, f) => a + num(f.closedPnl), 0) / wins.length : 0;
    const avgLoss = losses.length ? Math.abs(losses.reduce((a, f) => a + num(f.closedPnl), 0) / losses.length) : 0;
    const totalPnl = closed.reduce((a, f) => a + num(f.closedPnl), 0);
    const totalFees = fills.reduce((a, f) => a + num(f.fee), 0);
    const winrate = closed.length ? (wins.length / closed.length) * 100 : 0;
    const avgR = avgLoss > 0 ? round(avgWin / avgLoss, 3) : null;

    // PnL curve (cumulative), downsampled.
    let cum = 0;
    const fullCurve = closed.map((f) => {
      cum += num(f.closedPnl);
      return { t: f.time, cumPnl: round(cum, 2) };
    });
    const pnlCurve = downsample(fullCurve, curvePoints);
    const pnlSharpe = closed.length >= 2 ? sharpe(closed.map((f) => num(f.closedPnl))) : null;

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
        `${address.slice(0, 8)}… over ${lookbackDays}d: ${closed.length} closed trades, ` +
        `winrate ${round(winrate, 1)}%, avgR ${avgR ?? "n/a"}, realized PnL $${round(totalPnl, 2)}, style ${style}.`,
      data: {
        address,
        windowDays: lookbackDays,
        closedTrades: closed.length,
        winratePct: round(winrate, 2),
        avgWinUsd: round(avgWin, 2),
        avgLossUsd: round(avgLoss, 2),
        avgR,
        totalRealizedPnl: round(totalPnl, 2),
        totalFees: round(totalFees, 2),
        pnlSharpe,
        style,
        avgHoldMinutes,
        topCoins,
        pnlCurve,
        fillsAnalyzed: fills.length,
        historyTruncated: fills.length >= MAX_AVAILABLE_FILLS,
        disclaimer: ANALYTICS_DISCLAIMER,
      },
    };
  },
};

function downsample<T>(arr: T[], points: number): T[] {
  if (arr.length <= points) return arr;
  const step = arr.length / points;
  const out: T[] = [];
  for (let i = 0; i < points; i++) out.push(arr[Math.floor(i * step)]);
  out.push(arr[arr.length - 1]);
  return out;
}
