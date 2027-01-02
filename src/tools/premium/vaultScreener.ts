import { z } from "zod";
import type { ToolContext, ToolDef } from "../registry.js";
import { TTL, TtlLruCache } from "../../core/cache.js";
import { isAddress, num, round, sharpe, sortino, maxDrawdown } from "../../core/format.js";
import { ANALYTICS_DISCLAIMER } from "../../hl/whales.js";
import { rethrowUnlessSource, sourceUnavailable } from "../../hl/upstream.js";
import { log } from "../../logger.js";

interface PortfolioPeriod {
  accountValueHistory?: Array<[number, string]>;
  pnlHistory?: Array<[number, string]>;
  vlm?: string;
}
interface VaultDetails {
  name?: string;
  vaultAddress?: string;
  leader?: string;
  apr?: number;
  leaderFraction?: number;
  isClosed?: boolean;
  portfolio?: Array<[string, PortfolioPeriod]>;
  followers?: Array<{ user?: string; vaultEquity?: string; pnl?: string; daysFollowing?: number }>;
}

/**
 * Metrics by vault, one cache per exchange client, so that a repeat does not spend 20 units of budget on each vault again.
 * Only the metrics: whole answers, followers and history included, are too large to keep.
 */
const metricsCache = new WeakMap<ToolContext["hl"], TtlLruCache>();

function vaultMetrics(hl: ToolContext["hl"], vaultAddress: string): Promise<Record<string, unknown> | null> {
  const cache = metricsCache.get(hl) ?? new TtlLruCache();
  metricsCache.set(hl, cache);
  return cache.getOrLoad(vaultAddress, TTL.vaultDetails, async () => {
    const d = await hl.rawInfo<VaultDetails | null>({ type: "vaultDetails", vaultAddress });
    return d && (d.portfolio || d.followers) ? deriveMetrics(d) : null; // null: not a vault
  });
}

/**
 * Screens user vaults by risk-adjusted performance. Since the Info API exposes
 * vault metrics per address (`vaultDetails`), the screener takes an explicit
 * list of vault addresses (arg `vaults` or env HL_VAULT_ADDRESSES) and ranks
 * them. Vaults whose details can't be fetched are reported as unavailable.
 */
export const vaultScreener: ToolDef = {
  name: "hl_vault_screener",
  tier: "premium",
  title: "Vault screener",
  description:
    "Screen Hyperliquid user vaults by APR, max drawdown, Sharpe/Sortino, age, TVL, and leader capital share. " +
    "Provide `vaults` (list of vault 0x addresses) or set HL_VAULT_ADDRESSES. Metrics derived from vault history. " +
    ANALYTICS_DISCLAIMER,
  inputSchema: {
    vaults: z.array(z.string()).max(50).optional().describe("Vault 0x addresses to screen (max 50); else HL_VAULT_ADDRESSES."),
    sort: z.enum(["apr", "sharpe", "sortino", "tvl", "maxDrawdown"]).default("sharpe"),
    minTvlUsd: z.number().min(0).default(0),
  },
  outputSchema: {
    screened: z.number(),
    unavailable: z.array(z.string()),
    vaults: z.array(z.record(z.string(), z.any())),
    disclaimer: z.string(),
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  run: async (args, ctx) => {
    const provided = (args.vaults as string[] | undefined) ?? [];
    const fromEnv = process.env.HL_VAULT_ADDRESSES?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
    const raw = provided.length ? provided : fromEnv;
    // One malformed address must not sink the whole screen — report it instead.
    const invalid = raw.filter((a) => !isAddress(a));
    const list = raw.filter(isAddress).map((a) => a.toLowerCase());
    if (list.length === 0) {
      return {
        summary:
          invalid.length > 0
            ? `No valid vault addresses (${invalid.length} invalid). Pass 42-char 0x addresses.`
            : "No vaults to screen. Pass `vaults` (0x addresses) or set HL_VAULT_ADDRESSES.",
        data: { screened: 0, unavailable: invalid, vaults: [], disclaimer: ANALYTICS_DISCLAIMER },
      };
    }
    const sort = (args.sort as "apr" | "sharpe" | "sortino" | "tvl" | "maxDrawdown") ?? "sharpe";
    const minTvl = (args.minTvlUsd as number) ?? 0;

    const unavailable: string[] = [...invalid];
    const results: Array<Record<string, unknown>> = [];

    const failures: unknown[] = [];

    await Promise.all(
      list.map(async (vaultAddress) => {
        try {
          const metrics = await vaultMetrics(ctx.hl, vaultAddress);
          if (!metrics) {
            unavailable.push(vaultAddress);
            return;
          }
          if (Number(metrics.tvlUsd) < minTvl) return;
          results.push({ vaultAddress, ...metrics });
        } catch (err) {
          rethrowUnlessSource(err);
          failures.push(err);
          log.warn("vaultDetails failed", { vaultAddress, err: String(err) });
          unavailable.push(vaultAddress);
        }
      }),
    );

    if (failures.length === list.length) {
      throw sourceUnavailable("Hyperliquid did not return any of these vaults. Check the addresses, or try again in a minute.", failures[0]);
    }

    // Map sort names to the actual metric field names.
    const SORT_FIELD: Record<string, string> = {
      apr: "aprPct",
      sharpe: "sharpe",
      sortino: "sortino",
      tvl: "tvlUsd",
      maxDrawdown: "maxDrawdownPct",
    };
    results.sort((a, b) => {
      const key = SORT_FIELD[sort];
      const av = Number(a[key] ?? 0);
      const bv = Number(b[key] ?? 0);
      return sort === "maxDrawdown" ? av - bv : bv - av; // lower drawdown is better
    });

    const top = results[0] as { name?: string; aprPct?: number } | undefined;
    return {
      summary:
        `Screened ${results.length}/${list.length} vaults (${unavailable.length} unavailable), sorted by ${sort}.` +
        (top ? ` Top: ${top.name ?? "vault"} (${top.aprPct}% APR).` : ""),
      data: { screened: results.length, unavailable, vaults: results, disclaimer: ANALYTICS_DISCLAIMER },
    };
  },
};

function deriveMetrics(d: VaultDetails): Record<string, unknown> {
  const periods = new Map((d.portfolio ?? []).map(([k, v]) => [k, v]));
  const allTime = periods.get("allTime") ?? periods.get("month") ?? periods.get("week");
  const avHistory = allTime?.accountValueHistory ?? [];
  // Returns from PnL over the prior account value, not account value changes:
  // deposits and withdrawals move account value without being performance, so
  // a withdrawal read as a drawdown and a deposit as a gain.
  const pnlAt = new Map((allTime?.pnlHistory ?? []).map(([t, v]) => [t, num(v)]));
  const returns: number[] = [];
  for (let i = 1; i < avHistory.length; i++) {
    const prevValue = num(avHistory[i - 1][1]);
    const pnlNow = pnlAt.get(avHistory[i][0]);
    const pnlPrev = pnlAt.get(avHistory[i - 1][0]);
    if (prevValue > 0 && pnlNow !== undefined && pnlPrev !== undefined) returns.push((pnlNow - pnlPrev) / prevValue);
  }
  // Flow-free performance index for drawdown.
  const equity = [1];
  for (const r of returns) equity.push(equity[equity.length - 1] * (1 + r));

  const followers = d.followers ?? [];
  // The vault's whole capital: the API lists at most 100 followers, so their sum falls short.
  const latest = avHistory[avHistory.length - 1];
  const tvlUsd = latest ? num(latest[1]) : null;
  const leaderEquity = followers.find((f) => f.user && d.leader && f.user.toLowerCase() === d.leader.toLowerCase());
  const leaderShare =
    typeof d.leaderFraction === "number"
      ? d.leaderFraction
      : tvlUsd !== null && tvlUsd > 0 && leaderEquity
        ? num(leaderEquity.vaultEquity) / tvlUsd
        : null;

  const firstTs = avHistory[0]?.[0];
  const ageDays = firstTs ? round((Date.now() - firstTs) / 86_400_000, 1) : null;

  return {
    name: d.name ?? null,
    leader: d.leader ?? null,
    isClosed: d.isClosed ?? false,
    aprPct: typeof d.apr === "number" ? round(d.apr * 100, 2) : null,
    tvlUsd: tvlUsd !== null ? round(tvlUsd, 2) : null,
    followers: followers.length,
    leaderSharePct: leaderShare !== null ? round(leaderShare * 100, 2) : null,
    ageDays,
    sharpe: sharpe(returns),
    sortino: sortino(returns),
    maxDrawdownPct: round(maxDrawdown(equity) * 100, 2),
  };
}
