import { z } from "zod";
import type { ToolDef } from "../registry.js";
import { ToolError } from "../../core/errors.js";
import { round } from "../../core/format.js";
import type { Fill } from "../../trading/exchange.js";

function closed(coin: string, fill: Fill | undefined): string {
  if (!fill || fill.filledSz === null) return `Submitted reduce-only close for ${coin}; the exchange did not report the fill, so check the position.`;
  const left = round(fill.requestedSz - fill.filledSz, 8);
  return left > 0
    ? `Closed only ${fill.filledSz} of ${fill.requestedSz} ${coin}: ${left} ${coin} is still open. Call again to close the rest.`
    : `Closed ${fill.filledSz} ${coin}.`;
}

export const closePosition: ToolDef = {
  name: "hl_close_position",
  tier: "trading",
  title: "Close position (agent wallet)",
  description:
    "Close an open perp position with a reduce-only market (IOC) order via your local agent wallet, builder code " +
    "attached. Dry-run by default; set confirm=true AND dryRun=false to submit. Irreversible; not investment advice.",
  inputSchema: {
    coin: z.string().describe("Perp coin symbol of the position to close."),
    address: z.string().optional().describe("Account holding the position; defaults to the agent wallet address."),
    confirm: z.boolean().default(false),
    dryRun: z.boolean().default(true),
  },
  outputSchema: {
    mode: z.string(),
    reason: z.string().optional(),
    action: z.record(z.string(), z.any()),
    builderAttached: z.record(z.string(), z.any()).nullable(),
    agentAddress: z.string().optional(),
    response: z.any().optional(),
    fill: z.record(z.string(), z.any()).optional().describe("requestedSz, filledSz (null: not reported), avgPx, and whether the rest is resting on the book."),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  run: async (args, ctx) => {
    if (!ctx.trading) throw new ToolError("trading_unavailable", "Trading tools are only available in local stdio mode.");
    const result = await ctx.trading.closePosition(
      String(args.coin),
      { confirm: args.confirm === true, dryRun: args.dryRun !== false },
      args.address as string | undefined,
    );
    const summary =
      result.mode === "submitted"
        ? closed(String(args.coin), result.fill)
        : result.mode === "blocked"
          ? `Close of ${args.coin} blocked (${result.reason}); not submitted.`
          : `Dry-run: would close ${args.coin}. Set confirm=true & dryRun=false to submit.`;
    return { summary, data: result };
  },
};
