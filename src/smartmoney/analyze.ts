/**
 * Network wrapper: fetch each address's fills + account state (bounded
 * concurrency, failed wallets counted) and build a TraderProfile. Kept separate
 * from the pure scoring so the latter stays unit-testable.
 */
import type { ToolContext } from "../tools/registry.js";
import { normalizeAccount, mergeStates } from "../hl/account.js";
import { dexOf } from "../hl/markets.js";
import { buildTraderProfile, type TraderProfile } from "./profile.js";
import { recentFills } from "./trades.js";
import { loadWallets, type CohortLoad } from "../hl/whales.js";

export async function analyzeAddress(ctx: ToolContext, address: string, lookbackDays: number): Promise<TraderProfile> {
  const startTime = Date.now() - lookbackDays * 86_400_000;
  const [recent, main] = await Promise.all([
    recentFills(ctx.hl, address, startTime),
    ctx.hl.clearinghouseState(address),
  ]);
  // Fills cover every perp dex, so equity and positions must too: PnL made on
  // HIP-3 dexes over main-dex equity alone overstates the return.
  // shortcut: a dex with positions but no fills in the window is missed; read every dex if that matters.
  const dexs = [...new Set(recent.fills.map((f) => dexOf(f.coin)).filter((d): d is string => !!d))];
  const others = await Promise.all(dexs.map((d) => ctx.hl.clearinghouseState(address, d)));
  // A delisted dex answers null.
  return buildTraderProfile(address, recent, normalizeAccount(mergeStates([main, ...others.filter((s) => s)])));
}

/** The caller decides what an empty result means: a profile may be stored already. */
export function analyzeCohort(
  ctx: ToolContext,
  addresses: string[],
  lookbackDays: number,
  concurrency = 4,
): Promise<CohortLoad<TraderProfile>> {
  return loadWallets(addresses, concurrency, (address) => analyzeAddress(ctx, address, lookbackDays));
}
