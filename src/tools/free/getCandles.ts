import { z } from "zod";
import type { ToolDef } from "../registry.js";
import { resolveMarket } from "../../hl/markets.js";
import { num, round, paginate } from "../../core/format.js";
import { ToolError } from "../../core/errors.js";
import type { Candle } from "../../hl/types.js";

const INTERVALS = ["1m", "3m", "5m", "15m", "30m", "1h", "2h", "4h", "8h", "12h", "1d", "3d", "1w", "1M"] as const;

const INTERVAL_MS: Record<string, number> = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "3d": 259_200_000,
  "1w": 604_800_000,
  "1M": 2_592_000_000,
};

/** Hyperliquid serves no more candles than this in one answer. */
const MAX_WINDOW_CANDLES = 5_000;

/** Refused here: the exchange answers a bad window with an error that is retried for seconds. */
function checkWindow(startTime: number, endTime: number, intervalMs: number, interval: string): void {
  const problem =
    startTime > Date.now()
      ? "startTime is in the future"
      : startTime >= endTime
        ? "startTime must be before endTime"
        : (endTime - startTime) / intervalMs > MAX_WINDOW_CANDLES
          ? `the window holds more than ${MAX_WINDOW_CANDLES} ${interval} candles; narrow it or use a longer interval`
          : null;
  if (problem) throw new ToolError("invalid_range", `Invalid candle window: ${problem}.`, { startTime, endTime });
}

export const getCandles: ToolDef = {
  name: "hl_get_candles",
  tier: "free",
  title: "Get OHLCV candles",
  description:
    "OHLCV candlestick history for a coin at a given interval. Provide either an explicit [startTime,endTime] " +
    "(ms epoch) or a `lookback` count of the most recent candles. Without `offset` you get the newest `limit` candles, oldest first " +
    "within the page; `nextOffset` leads further into the past. The last candle may still be open (`lastCandleClosed`: false). " +
    "When paging without your own endTime, pass the returned `endTime` back: otherwise a candle opened meanwhile shifts the pages. " +
    "At most 5,000 candles per window.",
  inputSchema: {
    coin: z.string().describe("Perp coin symbol, e.g. 'ETH'."),
    interval: z.enum(INTERVALS).default("1h"),
    lookback: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .optional()
      .describe("Number of most-recent candles to fetch (ignored if startTime given)."),
    startTime: z.number().int().optional().describe("Start time in ms epoch."),
    endTime: z.number().int().optional().describe("End time in ms epoch (default now)."),
    offset: z.number().int().min(0).default(0).describe("Candles to skip, counted back from the newest."),
    limit: z.number().int().min(1).max(500).default(200),
  },
  outputSchema: {
    coin: z.string(),
    interval: z.string(),
    candles: z.array(z.record(z.string(), z.any())),
    total: z.number(),
    nextOffset: z.number().nullable(),
    endTime: z.number(),
    lastCandleClosed: z.boolean().nullable(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const coin = String(args.coin);
    const interval = (args.interval as string) ?? "1h";
    const intervalMs = INTERVAL_MS[interval] ?? 3_600_000;

    // Bucket the defaulted endTime to 10s so back-to-back calls share a cache
    // key (Date.now() would make every request a cache miss).
    const endTime = (args.endTime as number | undefined) ?? Math.floor(Date.now() / 10_000) * 10_000;
    let startTime = args.startTime as number | undefined;
    if (startTime === undefined) {
      const lookback = (args.lookback as number | undefined) ?? 200;
      startTime = Math.max(0, endTime - lookback * intervalMs);
    }
    checkWindow(startTime, endTime, intervalMs, interval);
    const market = await resolveMarket(ctx.hl, coin);

    const raw = await ctx.hl.candles(market.coin, interval, startTime, endTime);
    // Copy: `raw` is the cached array (shared by reference across requests).
    const newestFirst = [...raw].sort((a, b) => b.t - a.t);
    const page = paginate(newestFirst, args.offset as number, args.limit as number);
    const rows = [...page.items].reverse();
    const last = rows.at(-1);
    const lastCandleClosed = last ? last.T < Date.now() : null;
    return {
      summary:
        `${market.coin} ${interval}: ${page.total} candles` +
        (last ? describeLast(last, lastCandleClosed === true, page.offset > 0) : "."),
      data: {
        coin: market.coin,
        interval,
        candles: rows.map((c) => ({
          t: c.t,
          o: num(c.o),
          h: num(c.h),
          l: num(c.l),
          c: num(c.c),
          v: round(num(c.v), 4),
          n: c.n,
        })),
        total: page.total,
        nextOffset: page.nextOffset,
        endTime,
        lastCandleClosed,
      },
    };
  },
};

function describeLast(last: Candle, closed: boolean, olderPage: boolean): string {
  const opened = new Date(last.t).toISOString();
  if (olderPage) return `. An older page: it ends with the candle of ${opened}, close $${num(last.c)}.`;
  return closed ? `, last close $${num(last.c)} at ${opened}.` : `, last price $${num(last.c)} (candle of ${opened}, still open).`;
}
