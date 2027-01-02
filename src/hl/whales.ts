/**
 * Whale cohort aggregation: fetch each wallet's perp state (bounded concurrency)
 * and aggregate positions by coin. Shared by hl_whale_positions,
 * hl_whale_flow_alerts, and hl_liquidation_map.
 */
import type { ToolContext } from "../tools/registry.js";
import { normalizeAccount, accountStateFor, resolveDex, type NormalizedAccount, type NormalizedPosition } from "./account.js";
import { isAddress, round } from "../core/format.js";
import { abortError, currentCall } from "../core/callContext.js";
import { ToolError, UpstreamError } from "../core/errors.js";
import { log } from "../logger.js";
import type { CohortResolution } from "./cohort.js";
import { snapshotPeriodMin } from "./cohortRefresh.js";
import { compareWallets, positionsOf, type WalletComparison } from "./whaleChange.js";

export interface CohortAccount {
  address: string;
  account: NormalizedAccount;
}

/**
 * Wallets a whale tool may query on dex "all": each wallet costs one request per
 * dex (11 live), so 20 wallets stay well under the per-minute rate budget.
 */
export const MAX_WALLETS_ALL_DEXES = 20;

/** Cohort size to query for `dex`, and the cap applied (null when none was). */
export function cohortSizeFor(dex: string | undefined, topN: number): { topN: number; cappedTo: number | null } {
  if (dex !== "all" || topN <= MAX_WALLETS_ALL_DEXES) return { topN, cappedTo: null };
  return { topN: MAX_WALLETS_ALL_DEXES, cappedTo: MAX_WALLETS_ALL_DEXES };
}

/** What a cohort read brought back, and how many wallets it lacks for which reason. */
export interface CohortLoad<T> {
  loaded: T[];
  requested: number;
  failed: number;
  reasons: Map<string, number>;
  /** The error to answer with when nothing loaded. */
  cause?: unknown;
}

/**
 * Loads wallets `concurrency` at a time. A round in which none loaded ends the read: the server is busy
 * or Hyperliquid is down, and the rest would only wait to fail too. A cancelled call throws.
 */
export async function loadWallets<T>(
  addresses: string[],
  concurrency: number,
  load: (address: string) => Promise<T>,
): Promise<CohortLoad<T>> {
  const loaded: T[] = [];
  const reasons = new Map<string, number>();
  const count = (reason: string, n: number): void => void reasons.set(reason, (reasons.get(reason) ?? 0) + n);
  let cause: unknown;
  for (let i = 0; i < addresses.length; i += concurrency) {
    const batch = addresses.slice(i, i + concurrency);
    const results = await Promise.allSettled(batch.map(load));
    const { signal } = currentCall();
    if (signal?.aborted) throw abortError(signal);
    let reason = "";
    results.forEach((result, j) => {
      if (result.status === "fulfilled") {
        loaded.push(result.value);
        return;
      }
      const err: unknown = result.reason;
      log.warn("cohort wallet fetch failed", { address: batch[j], err: String(err) });
      reason = failureReason(err);
      count(reason, 1);
      if (cause === undefined || (isBusy(err) && !isBusy(cause))) cause = err;
    });
    if (results.every((r) => r.status === "rejected")) {
      const notReached = addresses.length - i - batch.length;
      if (notReached > 0) count(reason, notReached);
      break;
    }
  }
  return { loaded, requested: addresses.length, failed: addresses.length - loaded.length, reasons, cause };
}

const isBusy = (err: unknown): boolean => err instanceof ToolError && err.code === "server_busy";

function failureReason(err: unknown): string {
  if (isBusy(err)) return "the server was busy";
  return err instanceof UpstreamError ? "Hyperliquid did not answer or returned an error" : "their data could not be read";
}

/** A sentence for the summary naming the missing wallets, or "" when none are. */
export function missingWalletsNote({ requested, failed, reasons }: CohortLoad<unknown>): string {
  if (failed === 0) return "";
  const why = [...reasons].map(([reason, n]) => `${n} because ${reason}`).join(", ");
  return ` Incomplete: ${failed} of ${requested} wallets did not load (${why}).`;
}

/** Accounts for a tool's answer, on `dex` as in fetchCohortAccounts. Throws the cause when no wallet loaded. */
export async function loadCohortAccounts(ctx: ToolContext, addresses: string[], dex?: string): Promise<CohortLoad<CohortAccount>> {
  const load = await loadWallets(addresses, 5, async (address) => ({
    address,
    account: normalizeAccount(await accountStateFor(ctx.hl, address, dex)),
  }));
  if (load.loaded.length === 0 && load.failed > 0) throw load.cause;
  return load;
}

/**
 * For background passes, which go on past a bad stretch: fetch accounts on the
 * main dex (no `dex`), one HIP-3 dex, or "all", with bounded concurrency; failed
 * wallets are skipped (graceful).
 */
export async function fetchCohortAccounts(
  ctx: ToolContext,
  addresses: string[],
  dex?: string,
  concurrency = 5,
): Promise<CohortAccount[]> {
  // Resolved once up front: per wallet an unknown dex would be skipped as a failed load.
  const exactDex = dex && dex !== "all" ? await resolveDex(ctx.hl, dex) : dex;
  const out: CohortAccount[] = [];
  let i = 0;
  async function worker(): Promise<void> {
    while (i < addresses.length) {
      const idx = i++;
      const address = addresses[idx];
      try {
        const state = await accountStateFor(ctx.hl, address, exactDex);
        out.push({ address, account: normalizeAccount(state) });
      } catch (err) {
        log.warn("cohort wallet fetch failed", { address, err: String(err) });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, addresses.length) }, worker));
  return out;
}

/** Calls closer together than this do not add another snapshot of the same wallet. */
const ON_CALL_MIN_GAP_MS = 5 * 60_000;

/** Who records the baselines a call compares against: the background tracker, or only calls like it. */
export function snapshotSource(cohort: CohortResolution, dex: string | undefined): "background" | "on_call" {
  return dex || cohort.source === "arg" ? "on_call" : "background";
}

/** What `accounts` traded since their snapshots about `ageMs` old. */
export function changesSince(
  ctx: ToolContext,
  accounts: CohortAccount[],
  dex: string | undefined,
  now: number,
  ageMs: number,
  toleranceMs: number,
): WalletComparison {
  const baseline = new Map(
    accounts.flatMap(({ address }) => {
      const snapshot = ctx.store.walletPositions.nearest(address, dex ?? "", now - ageMs, toleranceMs);
      return snapshot ? [[address, snapshot] as const] : [];
    }),
  );
  return compareWallets(new Map(accounts.map((a) => [a.address, positionsOf(a.account)])), baseline, now);
}

/** Wallets the tracker follows: the leaderboard candidates, HL_WHALE_ADDRESSES and the current cohort. */
export function trackedWallets({ config, store }: ToolContext): string[] {
  const manual = config.whaleAddresses.filter(isAddress).map((a) => a.toLowerCase());
  if (!config.leaderboardUrl) return [...new Set(manual)];
  // The current cohort too: a whale that closed and withdrew leaves the
  // leaderboard pool, but must stay for the rest of its 24h.
  return [...new Set([...store.cohort.candidates(), ...manual, ...(store.cohort.get()?.addresses ?? [])])];
}

/** Record what a call loaded, for the wallets and dexes the tracker does not cover. */
export function recordOnCall(
  ctx: ToolContext,
  cohort: CohortResolution,
  accounts: CohortAccount[],
  dex: string | undefined,
  now: number,
): void {
  const tracked = new Set(cohort.source === "arg" ? trackedWallets(ctx) : cohort.addresses);
  for (const { address, account } of accounts) {
    if (ctx.store.walletPositions.nearest(address, dex ?? "", now, ON_CALL_MIN_GAP_MS)) continue;
    ctx.store.walletPositions.record(address, dex ?? "", positionsOf(account), now, tracked.has(address));
  }
}

/** Why a change is missing. */
export function noHistoryNote(source: "background" | "on_call"): string {
  return source === "background"
    ? `Position history is still being collected: snapshots are taken in the background about every ${snapshotPeriodMin()} minutes, so changes appear once one is old enough.`
    : "No position history for these wallets on this dex: they are recorded only when this tool is called. Call again after the period you want to compare.";
}

export interface CoinAggregate {
  coin: string;
  wallets: number;
  longWallets: number;
  shortWallets: number;
  longSz: number;
  shortSz: number;
  netSz: number;
  longNtlUsd: number;
  shortNtlUsd: number;
  netNtlUsd: number;
  wavgEntryLong: number | null;
  wavgEntryShort: number | null;
  totalUnrealizedPnl: number;
}

export function aggregateByCoin(accounts: CohortAccount[]): Map<string, CoinAggregate> {
  const map = new Map<string, CoinAggregate>();
  const entryLongAccum = new Map<string, { pxSz: number; sz: number }>();
  const entryShortAccum = new Map<string, { pxSz: number; sz: number }>();

  for (const { account } of accounts) {
    for (const p of account.positions) {
      if (p.side === "flat" || p.szi === 0) continue;
      const agg = map.get(p.coin) ?? blank(p.coin);
      const absSz = Math.abs(p.szi);
      const ntl = Math.abs(p.positionValueUsd);
      agg.wallets += 1;
      agg.totalUnrealizedPnl += p.unrealizedPnl;
      if (p.side === "long") {
        agg.longWallets += 1;
        agg.longSz += absSz;
        agg.longNtlUsd += ntl;
        accumEntry(entryLongAccum, p, absSz);
      } else {
        agg.shortWallets += 1;
        agg.shortSz += absSz;
        agg.shortNtlUsd += ntl;
        accumEntry(entryShortAccum, p, absSz);
      }
      map.set(p.coin, agg);
    }
  }

  for (const [coin, agg] of map) {
    agg.netSz = round(agg.longSz - agg.shortSz, 6);
    agg.netNtlUsd = round(agg.longNtlUsd - agg.shortNtlUsd, 2);
    agg.longSz = round(agg.longSz, 6);
    agg.shortSz = round(agg.shortSz, 6);
    agg.longNtlUsd = round(agg.longNtlUsd, 2);
    agg.shortNtlUsd = round(agg.shortNtlUsd, 2);
    agg.totalUnrealizedPnl = round(agg.totalUnrealizedPnl, 2);
    const el = entryLongAccum.get(coin);
    const es = entryShortAccum.get(coin);
    agg.wavgEntryLong = el && el.sz > 0 ? round(el.pxSz / el.sz, 6) : null;
    agg.wavgEntryShort = es && es.sz > 0 ? round(es.pxSz / es.sz, 6) : null;
  }
  return map;
}

function accumEntry(m: Map<string, { pxSz: number; sz: number }>, p: NormalizedPosition, absSz: number): void {
  if (p.entryPx === null) return;
  const cur = m.get(p.coin) ?? { pxSz: 0, sz: 0 };
  cur.pxSz += p.entryPx * absSz;
  cur.sz += absSz;
  m.set(p.coin, cur);
}

/** A coin nobody holds. */
export function blank(coin: string): CoinAggregate {
  return {
    coin,
    wallets: 0,
    longWallets: 0,
    shortWallets: 0,
    longSz: 0,
    shortSz: 0,
    netSz: 0,
    longNtlUsd: 0,
    shortNtlUsd: 0,
    netNtlUsd: 0,
    wavgEntryLong: null,
    wavgEntryShort: null,
    totalUnrealizedPnl: 0,
  };
}

export const ANALYTICS_DISCLAIMER = "Analytics only, not investment advice.";
