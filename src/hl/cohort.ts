/**
 * Whale-cohort resolution, in priority order:
 *   1. `cohort` argument      — caller knows exactly which wallets they want
 *   2. auto-refreshed cohort  — persisted, ranked by WhaleTracker or the leaderboard job
 *   3. HL_WHALE_ADDRESSES     — manual fallback / override for the job
 *   4. a stale auto cohort    — flagged, when no other source can be expected
 *
 * The auto cohort outranks the env list because a stale hand-written list is
 * the failure mode we're removing; the env list stays as a deliberate manual
 * override when no leaderboard is configured. While the first cohort is being
 * collected the call is refused as such. No invented endpoints (hard
 * rule #6): with no source at all we raise an actionable error.
 */
import type { ToolContext } from "../tools/registry.js";
import { ToolError } from "../core/errors.js";
import { isAddress } from "../core/format.js";
import { log } from "../logger.js";

export interface CohortResolution {
  addresses: string[];
  /** "auto_stale": an auto cohort past its freshness window, served because nothing else was available. */
  source: "arg" | "auto" | "auto_stale" | "env";
  /** Age of the auto cohort snapshot, when that's the source. */
  ageSeconds?: number;
  strategy?: string;
}

/** Error code of a refusal that passes by itself in a few minutes. */
export const COHORT_COLLECTING = "cohort_collecting";

/** Auto cohorts older than this are considered stale and skipped. */
const MAX_AUTO_AGE_SECONDS = 24 * 3600;
/** A stale auto cohort is still served, flagged, up to this age when no other source exists. */
const MAX_STALE_AUTO_AGE_SECONDS = 7 * 24 * 3600;

export async function resolveCohort(
  ctx: ToolContext,
  argCohort: string[] | undefined,
  topN: number,
): Promise<CohortResolution> {
  if (argCohort && argCohort.length > 0) {
    const valid = dedupe(argCohort.filter(isAddress).map((a) => a.toLowerCase()));
    if (valid.length === 0) throw invalidCohort();
    return { addresses: valid.slice(0, topN), source: "arg" };
  }

  // Auto-refreshed cohort (preferred: always current, zero manual upkeep).
  const auto = ctx.store.cohort.get(topN);
  if (auto && auto.addresses.length > 0 && auto.ageSeconds <= MAX_AUTO_AGE_SECONDS) {
    return {
      addresses: auto.addresses.slice(0, topN),
      source: "auto",
      ageSeconds: auto.ageSeconds,
      strategy: auto.strategy,
    };
  }
  if (auto && auto.ageSeconds > MAX_AUTO_AGE_SECONDS) {
    log.warn("auto cohort is stale, falling back", { ageSeconds: auto.ageSeconds });
  }

  if (ctx.config.whaleAddresses.length > 0) {
    const valid = dedupe(ctx.config.whaleAddresses.filter(isAddress).map((a) => a.toLowerCase()));
    if (valid.length > 0) return { addresses: valid.slice(0, topN), source: "env" };
  }

  // Never downloaded here: the leaderboard is 40 MB, and the refresher is already on it.
  if (ctx.config.leaderboardUrl && !ctx.store.cohort.leaderboardDown) throw collecting();

  // A refresher outage of a day used to stop every whale tool and the daily
  // sampler. Positions of last week's top wallets beat no answer, if flagged.
  if (auto && auto.addresses.length > 0 && auto.ageSeconds <= MAX_STALE_AUTO_AGE_SECONDS) {
    return {
      addresses: auto.addresses.slice(0, topN),
      source: "auto_stale",
      ageSeconds: auto.ageSeconds,
      strategy: auto.strategy,
    };
  }

  throw ctx.config.leaderboardUrl ? collecting() : noCohort();
}

function dedupe(xs: string[]): string[] {
  return [...new Set(xs)];
}

function invalidCohort(): ToolError {
  return new ToolError(
    "invalid_cohort",
    "No valid 0x addresses in `cohort`. Pass an array of 42-char 0x addresses.",
  );
}

/** The server has a source and is still working on it: nothing for the caller or the operator to set up. */
function collecting(): ToolError {
  return new ToolError(
    COHORT_COLLECTING,
    "The server is still collecting its whale cohort (first start, or a long downtime). Retry in a few minutes, " +
      "or pass `cohort` (array of 0x addresses).",
  );
}

function noCohort(): ToolError {
  return new ToolError(
    "no_cohort",
    "Whale tools need a wallet cohort. Options, best first: set HL_LEADERBOARD_URL so the server " +
      "auto-refreshes a ranked cohort hourly; or set HL_WHALE_ADDRESSES to a fixed list; or pass " +
      "`cohort` (array of 0x addresses) per call.",
  );
}
