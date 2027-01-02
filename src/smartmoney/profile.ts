/**
 * Trader profile: condensed behavioral + performance metrics derived from an
 * address's fills and current account state. Pure (given fetched data), so the
 * scoring/labeling built on top is fully testable.
 */
import type { UserFill } from "../hl/types.js";
import type { NormalizedAccount } from "../hl/account.js";
import { num, round } from "../core/format.js";
import { closedOrders, tradeStats, type RecentFills } from "./trades.js";

export interface TraderProfile {
  address: string;
  accountValue: number;
  /** Orders, opening ones included. */
  tradeCount: number;
  closedTrades: number;
  winratePct: number;
  avgR: number | null;
  realizedPnl: number;
  pnlSharpe: number | null;
  avgHoldMinutes: number | null;
  distinctCoins: number;
  topConcentrationPct: number; // largest current position share of book (0..1)
  longShortBalance: number; // 0 = one-sided, 1 = perfectly balanced
  /** Only the latest fills of the window were available. */
  historyTruncated: boolean;
  /** Start of the period the metrics cover. */
  periodStart: number;
}

export function buildTraderProfile(address: string, { fills: sorted, truncated, coveredFrom }: RecentFills, account: NormalizedAccount): TraderProfile {
  const stats = tradeStats(closedOrders(sorted));

  const distinctCoins = new Set(sorted.map((f) => f.coin)).size;

  // Current-position stats.
  const notl = account.positions.map((p) => Math.abs(p.positionValueUsd));
  const totalNtl = notl.reduce((a, b) => a + b, 0);
  const topConcentrationPct = totalNtl > 0 ? round(Math.max(0, ...notl) / totalNtl, 4) : 0;
  const longNtl = account.positions.filter((p) => p.side === "long").reduce((a, p) => a + Math.abs(p.positionValueUsd), 0);
  const shortNtl = account.positions.filter((p) => p.side === "short").reduce((a, p) => a + Math.abs(p.positionValueUsd), 0);
  const gross = longNtl + shortNtl;
  const longShortBalance = gross > 0 ? round(1 - Math.abs(longNtl - shortNtl) / gross, 4) : 0;

  return {
    address,
    accountValue: account.accountValue,
    tradeCount: new Set(sorted.map((f) => `${f.coin}:${f.oid}`)).size,
    closedTrades: stats.closedTrades,
    winratePct: stats.winratePct,
    avgR: stats.avgR,
    realizedPnl: stats.realizedPnl,
    pnlSharpe: stats.pnlSharpe,
    avgHoldMinutes: estimateHoldMinutes(sorted),
    distinctCoins,
    topConcentrationPct,
    longShortBalance,
    historyTruncated: truncated,
    periodStart: coveredFrom,
  };
}

/** Median minutes between a position-opening fill and its closing fill. */
export function estimateHoldMinutes(fills: UserFill[]): number | null {
  const gaps: number[] = [];
  const openTimeByCoin = new Map<string, number>();
  for (const f of fills) {
    if (Math.abs(num(f.startPosition)) < 1e-9 && !openTimeByCoin.has(f.coin)) openTimeByCoin.set(f.coin, f.time);
    if (num(f.closedPnl) !== 0) {
      const opened = openTimeByCoin.get(f.coin);
      if (opened !== undefined) {
        gaps.push((f.time - opened) / 60_000);
        openTimeByCoin.delete(f.coin);
      }
    }
  }
  if (gaps.length === 0) return null;
  gaps.sort((a, b) => a - b);
  const mid = Math.floor(gaps.length / 2);
  return round(gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2, 1);
}
