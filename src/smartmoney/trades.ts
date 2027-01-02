/**
 * A wallet's recent fills, and trades counted from them. One trade = one order:
 * the exchange splits an order into as many fills as it finds counterparties, so
 * counting fills made winrate depend on the depth of the book.
 */
import type { HyperliquidClient } from "../core/hlClient.js";
import { FILLS_PAGE_LIMIT } from "../core/hlClient.js";
import type { UserFill } from "../hl/types.js";
import { num, round, sharpe } from "../core/format.js";

export interface RecentFills {
  /** Oldest first. */
  fills: UserFill[];
  /** The window reaches further back than the fills do. */
  truncated: boolean;
  /** Start of the period the fills really cover. */
  coveredFrom: number;
}

/** Latest fills since `startTime`, in one request (Hyperliquid returns at most the newest 2,000). */
export async function recentFills(hl: Pick<HyperliquidClient, "userFills">, address: string, startTime: number): Promise<RecentFills> {
  // Copy before sorting: hlClient returns the CACHED array by reference. Served
  // newest first; reversed, so fills of the same millisecond stay in order.
  const served = [...(await hl.userFills(address))].reverse().sort((a, b) => a.time - b.time);
  const truncated = served.length >= FILLS_PAGE_LIMIT && served[0].time > startTime;
  return {
    fills: served.filter((f) => f.time >= startTime),
    truncated,
    coveredFrom: truncated ? served[0].time : startTime,
  };
}

export interface ClosedOrder {
  /** Time of the order's last fill. */
  time: number;
  pnl: number;
}

/** Orders that realized PnL, oldest first. `fills` must be sorted by time. */
export function closedOrders(fills: UserFill[]): ClosedOrder[] {
  const byOrder = new Map<string, ClosedOrder>();
  for (const f of fills) {
    if (num(f.closedPnl) === 0) continue;
    const key = `${f.coin}:${f.oid}`;
    byOrder.set(key, { time: f.time, pnl: (byOrder.get(key)?.pnl ?? 0) + num(f.closedPnl) });
  }
  return [...byOrder.values()].sort((a, b) => a.time - b.time);
}

export interface TradeStats {
  closedTrades: number;
  winratePct: number;
  avgWinUsd: number;
  avgLossUsd: number;
  avgR: number | null;
  realizedPnl: number;
  pnlSharpe: number | null;
}

export function tradeStats(orders: ClosedOrder[]): TradeStats {
  const pnls = orders.map((o) => o.pnl);
  const wins = pnls.filter((p) => p > 0);
  const losses = pnls.filter((p) => p < 0);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const avgWin = wins.length ? sum(wins) / wins.length : 0;
  const avgLoss = losses.length ? Math.abs(sum(losses) / losses.length) : 0;
  return {
    closedTrades: pnls.length,
    winratePct: pnls.length ? round((wins.length / pnls.length) * 100, 2) : 0,
    avgWinUsd: round(avgWin, 2),
    avgLossUsd: round(avgLoss, 2),
    avgR: avgLoss > 0 ? round(avgWin / avgLoss, 3) : null,
    realizedPnl: round(sum(pnls), 2),
    pnlSharpe: pnls.length >= 2 ? sharpe(pnls) : null,
  };
}
