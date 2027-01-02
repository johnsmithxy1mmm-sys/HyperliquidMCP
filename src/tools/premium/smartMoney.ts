import { z } from "zod";
import type { ToolDef } from "../registry.js";
import { resolveCohort } from "../../hl/cohort.js";
import { loadCohortAccounts, missingWalletsNote, cohortSizeFor, ANALYTICS_DISCLAIMER } from "../../hl/whales.js";
import { resolveDexArg } from "../../hl/account.js";
import { analyzeCohort } from "../../smartmoney/analyze.js";
import { scoreTrader } from "../../smartmoney/score.js";
import { detectCoordination, MIN_COINS_FOR_SIMILARITY, type WalletVector } from "../../smartmoney/coordination.js";
import { calibrate } from "../../smartmoney/calibration.js";
import { round, paginate } from "../../core/format.js";
import { SCORE_HORIZON_DAYS } from "../../store/scoreStore.js";

/** Wallets without a background profile fetched per call: each costs up to ~125 of the shared weight budget. */
const MAX_LIVE_PROFILES = 8;
/** The sampler runs daily; older than this, it has stopped and the profile is not current. */
const MAX_PROFILE_AGE_MS = 36 * 3_600_000;

export const smartMoneyScore: ToolDef = {
  name: "hl_smart_money_score",
  tier: "premium",
  title: "Smart-money screener & labels",
  description:
    "Rank a cohort of wallets by a composite screening score over their PAST results (risk-adjusted performance, " +
    "winrate, reward/risk, capital size, activity) and tag each with behavioral labels (whale, sharp, scalper, " +
    "market_maker_like, high_conviction, underwater, …). " +
    "IMPORTANT: this is a descriptive screener, NOT a validated predictor — the component weights are chosen by " +
    "judgement and have not been shown to predict future returns. Check `calibration` in the response for the " +
    "current out-of-sample evidence, and hl_score_calibration for detail. Use it to shortlist wallets to inspect, " +
    "not as a forecast. Trades are counted by order, over each wallet's latest 2,000 fills; `periodStart` says since when. The server's own whales are " +
    "profiled daily in the background (`profileAgeSeconds`); at most 8 other wallets are analyzed per call, and " +
    "`notAnalyzed` says how many were left out. Cohort = `cohort` arg or the server's own whales (the wallets with the largest open positions over the last 24h). " +
    ANALYTICS_DISCLAIMER,
  inputSchema: {
    cohort: z.array(z.string()).optional().describe("0x wallet addresses to score; else the server's whale cohort."),
    topN: z.number().int().min(1).max(100).default(50),
    lookbackDays: z.number().int().min(1).max(365).default(30).describe("Background profiles exist for 30 days only."),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100).default(25),
  },
  outputSchema: {
    source: z.string(),
    cohortAgeSeconds: z.number().nullable(),
    walletsRequested: z.number(),
    analyzed: z.number(),
    notAnalyzed: z.number(),
    walletsFailed: z.number(),
    ranked: z.array(z.record(z.string(), z.any())),
    nextOffset: z.number().nullable(),
    calibration: z.record(z.string(), z.any()),
    disclaimer: z.string(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const topN = (args.topN as number) ?? 50;
    const lookbackDays = (args.lookbackDays as number) ?? 30;
    const cohort = await resolveCohort(ctx, args.cohort as string[] | undefined, topN);
    const now = Date.now();
    const stored = cohort.addresses.flatMap((a) => ctx.store.scores.getProfile(a, lookbackDays, now - MAX_PROFILE_AGE_MS) ?? []);
    const known = new Set(stored.map((s) => s.profile.address));
    const missing = cohort.addresses.filter((a) => !known.has(a));
    const load = await analyzeCohort(ctx, missing.slice(0, MAX_LIVE_PROFILES), lookbackDays);
    const live = load.loaded;
    if (stored.length === 0 && live.length === 0 && load.failed > 0) throw load.cause;
    // Kept for the next call, which then gets to the wallets this one left out.
    // A caller's own wallets are not: the table would grow with every caller.
    if (cohort.source !== "arg") for (const p of live) ctx.store.scores.saveProfile(p, lookbackDays, now);
    const profiles = [...stored, ...live.map((profile) => ({ profile, at: now }))];
    const notAnalyzed = cohort.addresses.length - profiles.length;
    const notTried = missing.length - load.requested;

    const ranked = profiles
      .map(({ profile: p, at }) => {
        const s = scoreTrader(p);
        return {
          address: p.address,
          score: s.score,
          labels: s.labels,
          accountValue: p.accountValue,
          winratePct: p.winratePct,
          avgR: p.avgR,
          realizedPnl: p.realizedPnl,
          pnlSharpe: p.pnlSharpe,
          avgHoldMinutes: p.avgHoldMinutes,
          closedTrades: p.closedTrades,
          historyTruncated: p.historyTruncated,
          periodStart: p.periodStart,
          profileAgeSeconds: Math.max(0, Math.round((now - at) / 1000)),
          components: s.components,
        };
      })
      .sort((a, b) => b.score - a.score);

    // No observations are recorded here: the daily ScoreSampler is the only
    // writer. A caller's topN/lookbackDays would otherwise enter the published
    // calibration, and the first write of the day made the sampler skip it.
    const calibration = calibrate(ctx.store.scores.outcomes());
    const counts = ctx.store.scores.counts();

    const page = paginate(ranked, args.offset as number, args.limit as number);
    const top = ranked[0];
    return {
      summary:
        `Screened ${profiles.length}/${cohort.addresses.length} wallets (source=${cohort.source}).` +
        (notTried > 0 ? ` ${notTried} not analyzed: at most ${MAX_LIVE_PROFILES} per call are loaded live.` : "") +
        missingWalletsNote(load) +
        (top ? ` Top: ${top.address.slice(0, 10)}… score ${top.score} [${top.labels.join(",")}].` : "") +
        ` Score validation: ${calibration.verdict} (${counts.resolved} resolved of ${counts.total} observations).`,
      data: {
        source: cohort.source,
        cohortAgeSeconds: cohort.ageSeconds ?? null,
        walletsRequested: cohort.addresses.length,
        analyzed: profiles.length,
        notAnalyzed,
        walletsFailed: load.failed,
        ranked: page.items,
        nextOffset: page.nextOffset,
        calibration: {
          verdict: calibration.verdict,
          spearman: calibration.spearman,
          pValue: calibration.pValue,
          resolvedObservations: counts.resolved,
          pendingObservations: counts.pending,
          horizonDays: SCORE_HORIZON_DAYS,
          note:
            calibration.verdict === "insufficient_data"
              ? "Not yet validated: the score is a descriptive screener over past results, not a proven predictor."
              : "Spearman rank correlation between score and forward perp PnL (realized and unrealized) over the horizon.",
        },
        disclaimer: ANALYTICS_DISCLAIMER,
      },
    };
  },
};

export const coordinationScan: ToolDef = {
  name: "hl_coordination_scan",
  tier: "premium",
  title: "Wallet coordination scan",
  description:
    "Find wallets in a cohort that hold near-identical directional exposure right now (high cosine similarity of " +
    "their position vectors) — likely the same entity, a copy-bot, or a coordinated group. Returns clusters and the " +
    "strongest pairs. Cohort = `cohort` arg or the server's own whales (the wallets with the largest open positions over the last 24h). " +
    ANALYTICS_DISCLAIMER,
  inputSchema: {
    cohort: z.array(z.string()).optional(),
    topN: z.number().int().min(2).max(150).default(80),
    threshold: z.number().min(0.5).max(1).default(0.9).describe("Cosine similarity to link two wallets."),
    dex: z
      .string()
      .optional()
      .describe("Perp dex: omit for the main dex, a HIP-3 builder dex name (e.g. 'xyz'), or 'all' for every dex (at most 20 wallets)."),
  },
  outputSchema: {
    source: z.string(),
    walletsQueried: z.number(),
    walletsFailed: z.number(),
    walletsCompared: z.number(),
    dex: z.string(),
    walletsCappedTo: z.number().nullable(),
    clusters: z.array(z.array(z.string())),
    pairs: z.array(z.record(z.string(), z.any())),
    disclaimer: z.string(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const dex = await resolveDexArg(ctx.hl, args.dex);
    const size = cohortSizeFor(dex, (args.topN as number) ?? 80);
    const threshold = (args.threshold as number) ?? 0.9;
    const cohort = await resolveCohort(ctx, args.cohort as string[] | undefined, size.topN);
    const load = await loadCohortAccounts(ctx, cohort.addresses, dex);
    const accounts = load.loaded;

    const wallets: WalletVector[] = accounts
      .map(({ address, account }) => {
        const gross = account.positions.reduce((a, p) => a + Math.abs(p.positionValueUsd), 0);
        const vec = new Map<string, number>();
        if (gross > 0) {
          for (const p of account.positions) {
            if (p.szi === 0) continue;
            vec.set(p.coin, (p.szi > 0 ? 1 : -1) * (Math.abs(p.positionValueUsd) / gross));
          }
        }
        return { address, vec };
      })
      .filter((w) => w.vec.size > 0);

    const { pairs, clusters, compared } = detectCoordination(wallets, threshold);
    return {
      summary:
        `${clusters.length} coordinated cluster(s) among ${compared} wallets holding ${MIN_COINS_FOR_SIMILARITY}+ coins ` +
        `(≥${round(threshold * 100, 0)}% similarity); ${pairs.length} linked pair(s).` +
        missingWalletsNote(load),
      data: {
        source: cohort.source,
        walletsQueried: accounts.length,
        walletsFailed: load.failed,
        walletsCompared: compared,
        dex: dex ?? "main",
        walletsCappedTo: size.cappedTo,
        clusters,
        pairs,
        disclaimer: ANALYTICS_DISCLAIMER,
      },
    };
  },
};
