import { z } from "zod";
import type { ToolDef } from "../registry.js";
import { resolveCohort } from "../../hl/cohort.js";
import {
  loadCohortAccounts, missingWalletsNote, aggregateByCoin, blank, changesSince, cohortSizeFor, noHistoryNote, recordOnCall, snapshotSource,
  ANALYTICS_DISCLAIMER,
} from "../../hl/whales.js";
import { resolveDexArg } from "../../hl/account.js";
import { dexOf } from "../../hl/markets.js";
import { round } from "../../core/format.js";

export const whalePositions: ToolDef = {
  name: "hl_whale_positions",
  tier: "premium",
  title: "Aggregate whale positions by coin",
  description:
    "Aggregated positioning of a whale cohort for a coin (or all coins): total long/short size & notional, " +
    "long/short wallet counts, weighted-average entry, net bias, and what the same wallets " +
    "bought (+) or sold (-) over 1h/24h: change in position size at the current price, so a price move alone is 0; coins they " +
    "fully exited are listed with zero size, and a null change means no wallet holding the coin has a snapshot that old. Cohort = `cohort` arg or the server's own whales (the wallets with the largest open positions over the last 24h). " +
    ANALYTICS_DISCLAIMER,
  inputSchema: {
    coin: z.string().optional().describe("Restrict to one coin (a HIP-3 coin like 'xyz:XYZ100' reads its own dex); omit for all coins."),
    dex: z
      .string()
      .optional()
      .describe("Perp dex: omit for the main dex, a HIP-3 builder dex name (e.g. 'xyz'), or 'all' for every dex (at most 20 wallets)."),
    cohort: z.array(z.string()).optional().describe("Explicit list of 0x wallet addresses."),
    topN: z.number().int().min(1).max(200).default(50).describe("Max wallets to include from the cohort."),
  },
  outputSchema: {
    source: z.string(),
    walletsQueried: z.number(),
    walletsFailed: z.number(),
    walletsRequested: z.number(),
    dex: z.string(),
    walletsCappedTo: z.number().nullable(),
    asOf: z.number(),
    snapshots: z.enum(["background", "on_call"]),
    change1h: z.object({ walletsCompared: z.number(), baselineAgeMinutes: z.number().nullable() }),
    change24h: z.object({ walletsCompared: z.number(), baselineAgeMinutes: z.number().nullable() }),
    changeNote: z.string().nullable(),
    coins: z.array(z.record(z.string(), z.any())),
    disclaimer: z.string(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const coinArg = args.coin as string | undefined;
    const coinFilter = coinArg?.toUpperCase();
    // A coin names its own dex: "xyz:XYZ100" lives on xyz, "BTC" on the main dex.
    const dex = await resolveDexArg(ctx.hl, coinArg ? dexOf(coinArg) : args.dex);
    const size = cohortSizeFor(dex, (args.topN as number) ?? 50);
    const cohort = await resolveCohort(ctx, args.cohort as string[] | undefined, size.topN);
    const load = await loadCohortAccounts(ctx, cohort.addresses, dex);
    const accounts = load.loaded;
    const agg = aggregateByCoin(accounts);
    const now = Date.now();
    const change1h = changesSince(ctx, accounts, dex, now, 3_600_000, 1_800_000);
    const change24h = changesSince(ctx, accounts, dex, now, 86_400_000, 6 * 3_600_000);
    const snapshots = snapshotSource(cohort, dex);
    if (snapshots === "on_call") recordOnCall(ctx, cohort, accounts, dex, now);

    // Coins held at a baseline and by nobody now: a full exit is a change too.
    const exited = [...new Set([...change1h.flows.keys(), ...change24h.flows.keys()])].filter((coin) => !agg.has(coin));
    let coins = [...agg.values(), ...exited.map(blank)];
    if (coinFilter) coins = coins.filter((c) => c.coin.toUpperCase() === coinFilter);
    coins.sort((a, b) => Math.abs(b.netNtlUsd) - Math.abs(a.netNtlUsd));

    const changeOf = (comparison: typeof change1h, coin: string): number | null => {
      const flow = comparison.flows.get(coin);
      if (flow) return round(flow.flowUsd, 2);
      // Held now, but by no compared wallet: unknown. Held by nobody at either moment: 0.
      return comparison.walletsCompared === 0 || agg.has(coin) ? null : 0;
    };
    const enriched = coins.map((c) => ({
      ...c,
      netBias: c.netNtlUsd > 0 ? "long" : c.netNtlUsd < 0 ? "short" : "flat",
      change1hUsd: changeOf(change1h, c.coin),
      change24hUsd: changeOf(change24h, c.coin),
    }));

    const changeNote =
      change1h.walletsCompared === 0 || change24h.walletsCompared === 0
        ? noHistoryNote(snapshots)
        : enriched.some((c) => c.change1hUsd === null || c.change24hUsd === null)
          ? "A null change: no wallet holding that coin has a snapshot that old yet."
          : null;

    const lead = enriched[0];
    return {
      summary:
        `Whale cohort (${accounts.length}/${cohort.addresses.length} wallets, source=${cohort.source}) — ` +
        (lead
          ? `${lead.coin} net ${lead.netBias} $${Math.abs(lead.netNtlUsd)} across ${lead.wallets} wallets.`
          : "no open cohort positions.") +
        missingWalletsNote(load),
      data: {
        source: cohort.source,
        walletsQueried: accounts.length,
        walletsFailed: load.failed,
        walletsRequested: cohort.addresses.length,
        dex: dex ?? "main",
        walletsCappedTo: size.cappedTo,
        asOf: now,
        snapshots,
        change1h: { walletsCompared: change1h.walletsCompared, baselineAgeMinutes: change1h.baselineAgeMinutes },
        change24h: { walletsCompared: change24h.walletsCompared, baselineAgeMinutes: change24h.baselineAgeMinutes },
        changeNote,
        coins: enriched,
        disclaimer: ANALYTICS_DISCLAIMER,
      },
    };
  },
};
