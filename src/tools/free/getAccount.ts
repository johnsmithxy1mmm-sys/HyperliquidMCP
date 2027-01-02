import { z } from "zod";
import type { ToolDef } from "../registry.js";
import { assertAddress, round } from "../../core/format.js";
import { resolveDexArg } from "../../hl/account.js";
import { accountEquityFor, equityNote, roundOrNull } from "../../hl/unifiedAccount.js";

export const getAccount: ToolDef = {
  name: "hl_get_account",
  tier: "free",
  title: "Get account positions & margin",
  description:
    "Perp account snapshot for any address: equity, margin usage, withdrawable, and open positions " +
    "(size, entry, uPnL, leverage, liquidation price). On a unified account equity is the spot balance of the dex's collateral token " +
    "(`accountMode`: 'unified'), in portfolio margin the collateral tokens less debt; `otherDexMarginReserved` is collateral held for " +
    "positions on other dexes. `withdrawable` is null in portfolio margin, " +
    "`marginUtilization` when positions are open without capital. Read-only; works for any public 0x address.",
  inputSchema: {
    address: z.string().describe("EVM 0x address (42 hex chars)."),
    dex: z.string().optional().describe("Perp dex: omit for the main dex, a HIP-3 builder dex name (e.g. 'xyz'), or 'all' for every dex."),
  },
  outputSchema: {
    address: z.string(),
    accountValue: z.number(),
    totalNtlPos: z.number(),
    totalMarginUsed: z.number(),
    withdrawable: z.number().nullable(),
    marginUtilization: z.number().nullable(),
    accountMode: z.enum(["standard", "unified", "portfolio_margin"]),
    availableAfterMaintenance: z.number().nullable(),
    portfolioMarginRatio: z.number().nullable(),
    otherDexMarginReserved: z.number().nullable(),
    positions: z.array(z.record(z.string(), z.any())),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const address = assertAddress(String(args.address));
    const acct = await accountEquityFor(ctx.hl, address, await resolveDexArg(ctx.hl, args.dex));
    const { positions, totalNtlPos, totalMarginUsed } = acct.account;
    const { marginUtilization } = acct;

    return {
      summary:
        `Account ${address.slice(0, 8)}…: equity $${round(acct.equity, 2)}, ` +
        `${positions.length} positions, margin util ${marginUtilization === null ? "n/a" : `${round(marginUtilization * 100, 1)}%`}.` +
        equityNote(acct),
      data: {
        address,
        accountValue: round(acct.equity, 6),
        totalNtlPos,
        totalMarginUsed,
        withdrawable: roundOrNull(acct.withdrawable),
        marginUtilization: roundOrNull(marginUtilization),
        accountMode: acct.mode,
        availableAfterMaintenance: roundOrNull(acct.availableAfterMaintenance),
        portfolioMarginRatio: acct.portfolioMarginRatio,
        otherDexMarginReserved: acct.otherDexMarginReserved,
        positions,
      },
    };
  },
};
