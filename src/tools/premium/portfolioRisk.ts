import { z } from "zod";
import type { ToolDef } from "../registry.js";
import { assertAddress, round } from "../../core/format.js";
import { resolveDexArg } from "../../hl/account.js";
import { accountEquityFor, applyShock, equityNote, roundOrNull } from "../../hl/unifiedAccount.js";
import { rethrowUnlessSource } from "../../hl/upstream.js";
import { closedOrders, recentFills, tradeStats } from "../../smartmoney/trades.js";
import { log } from "../../logger.js";
import { ANALYTICS_DISCLAIMER } from "../../hl/whales.js";

/** Both directions: a short loses on a rise. */
const DEFAULT_SHOCKS = [-0.05, -0.1, -0.2, 0.05, 0.1, 0.2];

/**
 * Ready-made risk report for any address: per-position liquidation distance,
 * effective leverage, concentration, uniform price-shock stress scenarios, and
 * Sharpe of realized PnL from recent fills. Estimates from public state.
 */
export const portfolioRisk: ToolDef = {
  name: "hl_portfolio_risk",
  tier: "premium",
  title: "Portfolio risk report",
  description:
    "Risk report for a perp address: liquidation distance per position, effective leverage, concentration (HHI + " +
    "largest position share), uniform stress scenarios (±5/10/20%), and Sharpe of realized PnL from " +
    "recent fills (per order). On a unified account equity is the spot balance of the dex's collateral token " +
    "(`accountMode`: 'unified'), in portfolio margin the collateral tokens less debt; `otherDexMarginReserved` is collateral held for " +
    "positions on other dexes. A scenario's `wipeout` means liquidation; it is null where that " +
    "cannot be told, as in portfolio margin. Leverage and percentages are null when positions are open without capital. " +
    ANALYTICS_DISCLAIMER,
  inputSchema: {
    address: z.string().describe("EVM 0x address."),
    dex: z.string().optional().describe("Perp dex: omit for the main dex, a HIP-3 builder dex name (e.g. 'xyz'), or 'all' for every dex."),
    shocks: z
      .array(z.number())
      .default(DEFAULT_SHOCKS)
      .describe("Price-shock fractions to stress test (applied uniformly across positions)."),
  },
  outputSchema: {
    address: z.string(),
    accountValue: z.number(),
    effectiveLeverage: z.number().nullable(),
    marginUtilization: z.number().nullable(),
    accountMode: z.enum(["standard", "unified", "portfolio_margin"]),
    availableAfterMaintenance: z.number().nullable(),
    portfolioMarginRatio: z.number().nullable(),
    otherDexMarginReserved: z.number().nullable(),
    concentrationHhi: z.number(),
    largestPositionShare: z.number(),
    positions: z.array(z.record(z.string(), z.any())),
    stressScenarios: z.array(z.record(z.string(), z.any())),
    realizedPnlSharpe: z.number().nullable(),
    disclaimer: z.string(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const address = assertAddress(String(args.address));
    const shocks = (args.shocks as number[] | undefined)?.length ? (args.shocks as number[]) : DEFAULT_SHOCKS;

    const acct = await accountEquityFor(ctx.hl, address, await resolveDexArg(ctx.hl, args.dex));
    const totalNtl = acct.account.positions.reduce((a, p) => a + Math.abs(p.positionValueUsd), 0);

    const positions = acct.account.positions.map((p) => {
      const markPx = p.entryPx && p.szi !== 0 ? Math.abs(p.positionValueUsd / p.szi) : p.entryPx ?? 0;
      const liqDistPct =
        p.liquidationPx && markPx > 0 ? round(((p.liquidationPx - markPx) / markPx) * 100, 2) : null;
      return {
        coin: p.coin,
        side: p.side,
        szi: p.szi,
        notionalUsd: round(Math.abs(p.positionValueUsd), 2),
        entryPx: p.entryPx,
        markPx: round(markPx, 6),
        leverage: p.leverage,
        liquidationPx: p.liquidationPx,
        liquidationDistancePct: liqDistPct,
        unrealizedPnl: round(p.unrealizedPnl, 2),
        shareOfBook: totalNtl > 0 ? round(Math.abs(p.positionValueUsd) / totalNtl, 4) : 0,
      };
    });

    const shares = positions.map((p) => p.shareOfBook);
    const hhi = round(shares.reduce((a, s) => a + s * s, 0), 4);
    const largestShare = shares.length ? round(Math.max(...shares), 4) : 0;

    const outcomes = shocks.map((shock) => ({ shockPct: round(shock * 100, 1), ...applyShock(acct, shock) }));
    const stressScenarios = outcomes.map((o) => ({
      shockPct: o.shockPct,
      pnlChangeUsd: round(o.pnlChange, 6),
      newEquityUsd: roundOrNull(o.newEquity),
      equityChangePct: roundOrNull(o.changePct),
      wipeout: o.wipeout,
      ...(o.isolatedLost > 0 ? { isolatedPositionsLost: o.isolatedLost } : {}),
    }));

    let realizedPnlSharpe: number | null = null;
    let fillsNote = "";
    try {
      const { fills } = await recentFills(ctx.hl, address, 0);
      realizedPnlSharpe = tradeStats(closedOrders(fills)).pnlSharpe;
    } catch (err) {
      rethrowUnlessSource(err);
      log.warn("fills for the risk report failed", { address, err: String(err) });
      fillsNote = " PnL Sharpe is missing: the wallet's fills did not load.";
    }

    const worst = [...outcomes].sort((a, b) => a.pnlChange - b.pnlChange)[0];
    const signed = (pct: number): string => `${pct > 0 ? "+" : ""}${pct}%`;
    const shocksWhere = (test: (o: (typeof outcomes)[number]) => boolean): string =>
      outcomes.filter(test).map((o) => signed(o.shockPct)).join(", ");
    // With no capital left every scenario is a wipeout, and equityNote says why.
    const liquidatedAt = acct.equity > 0 ? shocksWhere((o) => o.wipeout === true) : "";
    const isolatedLostAt = shocksWhere((o) => o.isolatedLost > 0);
    return {
      summary:
        `Risk ${address.slice(0, 8)}…: equity $${round(acct.equity, 2)}, ` +
        `eff. leverage ${acct.effectiveLeverage === null ? "n/a" : `${round(acct.effectiveLeverage, 3)}x`}, ` +
        `concentration ${round(largestShare * 100, 1)}% in top position.` +
        (worst
          ? ` Worst stress ${signed(worst.shockPct)} → ` +
            (worst.newEquity === null
              ? `positions change by $${round(worst.pnlChange, 2)}.`
              : `equity $${round(worst.newEquity, 2)}${worst.changePct === null ? "" : ` (${round(worst.changePct, 2)}%)`}.`)
          : "") +
        (liquidatedAt ? ` Liquidation at ${liquidatedAt}.` : "") +
        (isolatedLostAt ? ` Isolated margin of at least one position is lost in full at ${isolatedLostAt}.` : "") +
        equityNote(acct) +
        (outcomes.some((o) => o.wipeout === null)
          ? acct.mode === "portfolio_margin"
            ? " Whether a move liquidates the account is not estimated: it changes the collateral too."
            : " Whether a move liquidates the account is unknown: Hyperliquid gave no margin reserve for its collateral."
          : "") +
        fillsNote,
      data: {
        address,
        accountValue: round(acct.equity, 6),
        effectiveLeverage: roundOrNull(acct.effectiveLeverage),
        marginUtilization: roundOrNull(acct.marginUtilization),
        accountMode: acct.mode,
        availableAfterMaintenance: roundOrNull(acct.availableAfterMaintenance),
        portfolioMarginRatio: acct.portfolioMarginRatio,
        otherDexMarginReserved: acct.otherDexMarginReserved,
        concentrationHhi: hhi,
        largestPositionShare: largestShare,
        positions,
        stressScenarios,
        realizedPnlSharpe,
        disclaimer: ANALYTICS_DISCLAIMER,
      },
    };
  },
};
