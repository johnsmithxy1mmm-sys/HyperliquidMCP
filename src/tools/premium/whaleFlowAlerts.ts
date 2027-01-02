import { z } from "zod";
import type { ToolDef } from "../registry.js";
import { resolveCohort } from "../../hl/cohort.js";
import {
  loadCohortAccounts, missingWalletsNote, aggregateByCoin, changesSince, cohortSizeFor, noHistoryNote, recordOnCall, snapshotSource,
  ANALYTICS_DISCLAIMER,
} from "../../hl/whales.js";
import { resolveDexArg } from "../../hl/account.js";
import { round } from "../../core/format.js";

/** Half the default snapshot period: with a shorter lookback some baseline is still found, and its real age reported. */
const MIN_TOLERANCE_MS = 7.5 * 60_000;

/**
 * Detects large net trades of the cohort by coin since the snapshots taken
 * about `lookbackMinutes` ago, wallet by wallet (see hl/whaleChange.ts). Coins
 * the cohort has FULLY exited are part of the comparison, so "whale closed
 * everything" fires an alert instead of vanishing silently.
 */
export const whaleFlowAlerts: ToolDef = {
  name: "hl_whale_flow_alerts",
  tier: "premium",
  title: "Whale flow alerts (recent large moves)",
  description:
    "Recent large trades of the whale cohort: which coins the same wallets net bought or sold beyond a USD threshold " +
    "within a lookback window — 'who opened/closed what in the last hour'. Flow is the change in position size at the " +
    "current price, so a price move alone is not a flow. Detects full exits. Cohort = `cohort` arg or the server's own whales (the wallets with the largest open positions over the last 24h). " +
    ANALYTICS_DISCLAIMER,
  inputSchema: {
    cohort: z.array(z.string()).optional().describe("Explicit 0x wallet addresses; else the server's whale cohort."),
    topN: z.number().int().min(1).max(200).default(50),
    thresholdUsd: z.number().min(0).default(250_000).describe("Min absolute net flow to alert on."),
    lookbackMinutes: z.number().int().min(5).max(1440).default(60).describe("Compare against a snapshot ~this old."),
    dex: z
      .string()
      .optional()
      .describe("Perp dex: omit for the main dex, a HIP-3 builder dex name (e.g. 'xyz'), or 'all' for every dex (at most 20 wallets)."),
  },
  outputSchema: {
    source: z.string(),
    walletsQueried: z.number(),
    walletsFailed: z.number(),
    walletsRequested: z.number(),
    dex: z.string(),
    walletsCappedTo: z.number().nullable(),
    lookbackMinutes: z.number(),
    baselineFound: z.boolean(),
    walletsCompared: z.number(),
    baselineAgeMinutes: z.number().nullable(),
    snapshots: z.enum(["background", "on_call"]),
    note: z.string().nullable(),
    alerts: z.array(z.record(z.string(), z.any())),
    disclaimer: z.string(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const dex = await resolveDexArg(ctx.hl, args.dex);
    const size = cohortSizeFor(dex, (args.topN as number) ?? 50);
    const thresholdUsd = (args.thresholdUsd as number) ?? 250_000;
    const lookbackMinutes = (args.lookbackMinutes as number) ?? 60;
    const lookbackMs = lookbackMinutes * 60_000;

    const cohort = await resolveCohort(ctx, args.cohort as string[] | undefined, size.topN);
    const load = await loadCohortAccounts(ctx, cohort.addresses, dex);
    const accounts = load.loaded;
    const held = aggregateByCoin(accounts);
    const now = Date.now();
    const { walletsCompared, baselineAgeMinutes, flows } = changesSince(
      ctx, accounts, dex, now, lookbackMs, Math.max(lookbackMs / 2, MIN_TOLERANCE_MS),
    );
    const snapshots = snapshotSource(cohort, dex);
    if (snapshots === "on_call") recordOnCall(ctx, cohort, accounts, dex, now);
    const baselineFound = walletsCompared > 0;

    const alerts = [...flows]
      .filter(([, flow]) => flow.flowUsd !== 0 && Math.abs(flow.flowUsd) >= thresholdUsd)
      .sort((a, b) => Math.abs(b[1].flowUsd) - Math.abs(a[1].flowUsd))
      .map(([coin, flow]) => ({
        coin,
        changeUsd: round(flow.flowUsd, 2),
        direction: flow.flowUsd > 0 ? "net_long_increase" : "net_short_increase",
        netNtlUsdNow: round(flow.netNow, 2),
        netNtlUsdPrev: round(flow.netPrev, 2),
        wallets: held.get(coin)?.wallets ?? 0,
        fullyClosed: !held.has(coin),
        ageMinutes: baselineAgeMinutes,
      }));

    return {
      summary:
        (baselineFound
          ? `${alerts.length} whale flow alert(s) ≥ $${thresholdUsd} over ~${baselineAgeMinutes}m ` +
            `(${walletsCompared}/${cohort.addresses.length} wallets compared).`
          : `No baseline ~${lookbackMinutes}m old yet. ${noHistoryNote(snapshots)}`) +
        missingWalletsNote(load),
      data: {
        source: cohort.source,
        walletsQueried: accounts.length,
        walletsFailed: load.failed,
        walletsRequested: cohort.addresses.length,
        dex: dex ?? "main",
        walletsCappedTo: size.cappedTo,
        lookbackMinutes,
        baselineFound,
        walletsCompared,
        baselineAgeMinutes,
        snapshots,
        note: baselineFound ? null : noHistoryNote(snapshots),
        alerts,
        disclaimer: ANALYTICS_DISCLAIMER,
      },
    };
  },
};
