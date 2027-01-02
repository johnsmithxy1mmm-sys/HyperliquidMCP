import { z } from "zod";
import type { ToolDef } from "../registry.js";
import { resolveMarket } from "../../hl/markets.js";
import { num, round, annualizeHourlyFunding, paginate } from "../../core/format.js";

export const getFundingHistory: ToolDef = {
  name: "hl_get_funding_history",
  tier: "free",
  title: "Get funding rate history",
  description:
    "Historical hourly funding rates for a coin over a time window, with cumulative and average annualized funding. " +
    "Use for carry analysis and funding trend. Defaults to the last 7 days if no window is given. " +
    "At most the newest 5,000 hours of the window are read: `truncated` says when older ones were left out, and " +
    "`windowStart`/`windowEnd` are the times of the first and last hour the figures cover.",
  inputSchema: {
    coin: z.string().describe("Perp coin symbol, e.g. 'BTC'."),
    startTime: z.number().int().optional().describe("Start time ms epoch (default: 7 days ago)."),
    endTime: z.number().int().optional().describe("End time ms epoch (default now)."),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(500).default(200),
  },
  outputSchema: {
    coin: z.string(),
    count: z.number(),
    avgHourly: z.number().nullable(),
    avgApr: z.number().nullable(),
    cumulative: z.number(),
    truncated: z.boolean(),
    windowStart: z.number().nullable(),
    windowEnd: z.number().nullable(),
    entries: z.array(z.record(z.string(), z.any())),
    nextOffset: z.number().nullable(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const coin = String(args.coin);
    const market = await resolveMarket(ctx.hl, coin);
    const endTime = (args.endTime as number | undefined) ?? Date.now();
    const startTime = (args.startTime as number | undefined) ?? endTime - 7 * 86_400_000;

    const { entries: raw, truncated } = await ctx.hl.fundingHistory(market.coin, startTime, endTime);
    // Copy: `raw` is the cached array (shared by reference across requests).
    const sorted = [...raw].sort((a, b) => a.time - b.time);
    const rates = sorted.map((e) => num(e.fundingRate));
    const avgHourly = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null;
    const cumulative = rates.reduce((a, b) => a + b, 0);

    const entries = sorted.map((e) => ({
      time: e.time,
      fundingRate: round(num(e.fundingRate), 8),
      premium: round(num(e.premium), 8),
    }));
    const windowStart = sorted[0]?.time ?? null;
    const windowEnd = sorted.at(-1)?.time ?? null;
    const page = paginate(entries, args.offset as number, args.limit as number);

    return {
      summary:
        avgHourly === null || windowStart === null || windowEnd === null
          ? `${market.coin} funding: no data in this window.`
          : `${market.coin} funding: ${entries.length} points, avg ${round(annualizeHourlyFunding(avgHourly) * 100, 3)}% APR, ` +
            `cumulative ${round(cumulative * 100, 4)}% from ${new Date(windowStart).toISOString()} to ${new Date(windowEnd).toISOString()}.` +
            (truncated ? ` Truncated: the window holds more hours, these are its newest ${entries.length}.` : ""),
      data: {
        coin: market.coin,
        count: entries.length,
        avgHourly: avgHourly === null ? null : round(avgHourly, 10),
        avgApr: avgHourly === null ? null : round(annualizeHourlyFunding(avgHourly), 6),
        cumulative: round(cumulative, 8),
        truncated,
        windowStart,
        windowEnd,
        entries: page.items,
        nextOffset: page.nextOffset,
      },
    };
  },
};
