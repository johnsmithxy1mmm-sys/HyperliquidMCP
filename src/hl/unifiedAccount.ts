/**
 * Equity by account mode, for hl_get_account and hl_portfolio_risk. In unified
 * and portfolio-margin accounts the collateral lies in spot, and its `total`
 * already includes the PnL of the positions: perp equity is never added to it.
 */
import type { HyperliquidClient } from "../core/hlClient.js";
import { ToolError } from "../core/errors.js";
import { num, round } from "../core/format.js";
import { mergeStates, normalizeAccount, resolveDex, type NormalizedAccount, type NormalizedPosition } from "./account.js";
import type { ClearinghouseState, SpotClearinghouseState } from "./types.js";
import { sourceUnavailable } from "./upstream.js";

export type AccountMode = "standard" | "unified" | "portfolio_margin";

/** Money in USD, unrounded. Notionals and PnL of a dex are taken as USD whatever its collateral token. */
export interface AccountEquity {
  mode: AccountMode;
  account: NormalizedAccount;
  /** Positions of every dex are in `account`, not of one. */
  allDexes: boolean;
  equity: number;
  withdrawable: number | null;
  availableAfterMaintenance: number | null;
  portfolioMarginRatio: number | null;
  otherDexMarginReserved: number | null;
  /** This and marginUtilization are fractions of equity: null when positions are open on no capital. */
  effectiveLeverage: number | null;
  marginUtilization: number | null;
  maintenanceMargin: number;
  /** Positions by the token that backs them. */
  pools: Pool[];
}

interface Pool {
  /** In units of the token; null when the exchange gave none. */
  available: number | null;
  positions: NormalizedPosition[];
}

type AccountClient = Pick<
  HyperliquidClient,
  "clearinghouseState" | "perpDexs" | "userAbstraction" | "spotClearinghouseState" | "collateralToken" | "spotMetaAndAssetCtxs"
>;

const USDC_TOKEN = 0;

/** To the micro-dollar, for the answer. */
export const roundOrNull = (x: number | null): number | null => (x === null ? null : round(x, 6));

/** `dex` as in accountStateFor: the main dex when omitted, one HIP-3 dex, or "all". */
export async function accountEquityFor(hl: AccountClient, address: string, dex?: string): Promise<AccountEquity> {
  const dexs =
    dex === "all"
      ? [undefined, ...(await hl.perpDexs()).flatMap((d) => (d?.name ? [d.name] : []))]
      : [dex ? await resolveDex(hl, dex) : undefined];
  const [mode, states] = await Promise.all([
    accountMode(hl, address),
    Promise.all(dexs.map((d) => hl.clearinghouseState(address, d))),
  ]);
  // Read as "no positions", such an answer would close or hide every position there is.
  if (!states.every((s) => Array.isArray(s?.assetPositions))) {
    throw new ToolError("upstream_unavailable", "Hyperliquid's answer has no list of positions, so this account's positions are unknown. Try again.");
  }
  const state = states.length > 1 ? mergeStates(states) : states[0];
  const account = normalizeAccount(state);
  const allDexes = dex === "all";
  if (mode === "standard") {
    return withRatios({
      mode,
      account,
      allDexes,
      equity: num(state.marginSummary?.accountValue),
      withdrawable: num(state.withdrawable),
      availableAfterMaintenance: null,
      portfolioMarginRatio: null,
      otherDexMarginReserved: null,
      maintenanceMargin: num(state.crossMaintenanceMarginUsed),
      pools: [{ available: null, positions: account.positions }],
    });
  }

  let spot: SpotClearinghouseState;
  let tokens: number[];
  try {
    [spot, tokens] = await Promise.all([hl.spotClearinghouseState(address), Promise.all(dexs.map((d) => hl.collateralToken(d)))]);
    if (!Array.isArray(spot?.balances)) throw new Error("no spot balances in the answer");
  } catch (err) {
    throw sourceUnavailable("This account keeps its collateral in spot, and Hyperliquid did not return the spot balance, so its equity is unknown. Try again.", err);
  }
  const usd = await usdPrices(hl, spot, mode === "portfolio_margin", tokens);
  const collateral = [...new Set(tokens)].map((token) => collateralOf(token, spot, states.filter((_, i) => tokens[i] === token)));
  const sum = (pick: (c: Collateral) => number): number => collateral.reduce((a, c) => a + pick(c) * usd(c.token), 0);
  const known = collateral.every((c) => c.available !== null);
  const availableAfterMaintenance = known ? sum((c) => c.available ?? 0) : null;
  const common = { mode, account, allDexes, availableAfterMaintenance, maintenanceMargin: num(state.crossMaintenanceMarginUsed), pools: collateral };

  if (mode === "portfolio_margin") {
    return withRatios({
      ...common,
      equity: spot.balances.filter(countsInPortfolioMargin).reduce((a, b) => a + num(b.total) * usd(b.token), 0),
      withdrawable: null,
      portfolioMarginRatio: spot.portfolioMarginRatio === undefined ? null : num(spot.portfolioMarginRatio),
      otherDexMarginReserved: null,
    });
  }
  return withRatios({
    ...common,
    equity: sum((c) => c.total),
    withdrawable: sum((c) => Math.max(0, c.total - c.hold)),
    portfolioMarginRatio: null,
    // Rounded: the difference of two large balances leaves noise around zero.
    otherDexMarginReserved: allDexes ? 0 : known ? round(sum((c) => Math.max(0, c.total - (c.available ?? 0) - c.reservedHere)), 6) : null,
  });
}

async function accountMode(hl: AccountClient, address: string): Promise<AccountMode> {
  try {
    const mode: unknown = await hl.userAbstraction(address);
    if (typeof mode !== "string") throw new Error("the answer is not an account mode");
    return mode === "unifiedAccount" ? "unified" : mode === "portfolioMargin" ? "portfolio_margin" : "standard";
  } catch (err) {
    throw sourceUnavailable("Hyperliquid did not say whether this account is unified, so its equity is unknown. Try again.", err);
  }
}

interface Collateral extends Pool {
  token: number;
  total: number;
  hold: number;
  /** Maintenance and isolated margin of the dexes asked about. */
  reservedHere: number;
}

function collateralOf(token: number, spot: SpotClearinghouseState, states: ClearinghouseState[]): Collateral {
  const balance = spot.balances.find((b) => b.token === token);
  const total = num(balance?.total);
  const available = spot.tokenToAvailableAfterMaintenance?.find(([t]) => t === token)?.[1];
  const positions = states.flatMap((s) => normalizeAccount(s).positions);
  const isolated = positions.filter(isIsolated).reduce((a, p) => a + p.marginUsed, 0);
  return {
    token,
    total,
    hold: num(balance?.hold),
    // A token the account does not hold backs nothing.
    available: available !== undefined ? num(available) : total === 0 ? 0 : null,
    reservedHere: states.reduce((a, s) => a + num(s.crossMaintenanceMarginUsed), 0) + isolated,
    positions,
  };
}

const isIsolated = (p: NormalizedPosition): boolean => p.leverageType === "isolated";

/** An `ltv` of "0.0" counts too: that is USDC, where a negative total is the debt. */
const countsInPortfolioMargin = (b: { ltv?: string }): boolean => b.ltv !== undefined;

/** USD price by token index, for the tokens that count in this account. Throws when one of them has none. */
async function usdPrices(
  hl: AccountClient,
  spot: SpotClearinghouseState,
  portfolioMargin: boolean,
  collateralTokens: number[],
): Promise<(token: number) => number> {
  const held = spot.balances.filter((b) => num(b.total) !== 0 && (collateralTokens.includes(b.token) || (portfolioMargin && countsInPortfolioMargin(b))));
  // Portfolio margin can leave a reserve in a token the account does not hold.
  const reserved = (spot.tokenToAvailableAfterMaintenance ?? []).filter(([t, left]) => num(left) !== 0 && collateralTokens.includes(t));
  const needed = new Set([...held.map((b) => b.token), ...reserved.map(([t]) => t)]);
  needed.delete(USDC_TOKEN);
  const prices = new Map<number, number>([[USDC_TOKEN, 1]]);
  if (needed.size > 0) {
    try {
      const [meta, ctxs] = await hl.spotMetaAndAssetCtxs();
      const byPair = new Map(ctxs.map((c) => [c.coin, num(c.markPx)]));
      for (const { name, tokens } of meta.universe) {
        const px = byPair.get(name) ?? 0;
        if (tokens[1] === USDC_TOKEN && px > 0 && !prices.has(tokens[0])) prices.set(tokens[0], px);
      }
    } catch (err) {
      throw sourceUnavailable("Hyperliquid did not return spot prices, so this account's collateral cannot be valued. Try again.", err);
    }
    const unpriced = [...needed].find((token) => !prices.has(token));
    if (unpriced !== undefined) {
      const name = spot.balances.find((b) => b.token === unpriced)?.coin ?? `spot token ${unpriced}`;
      throw new ToolError(
        "upstream_unavailable",
        `Hyperliquid has no USD price for ${name}, which this account uses as collateral, so its equity is unknown.`,
      );
    }
  }
  // The rest have neither a balance nor a reserve.
  return (token) => prices.get(token) ?? 0;
}

function withRatios(e: Omit<AccountEquity, "effectiveLeverage" | "marginUtilization">): AccountEquity {
  const notional = e.account.positions.reduce((a, p) => a + Math.abs(p.positionValueUsd), 0);
  const perEquity = (x: number): number | null => (e.equity > 0 ? x / e.equity : e.account.positions.length > 0 ? null : 0);
  return { ...e, effectiveLeverage: perEquity(notional), marginUtilization: perEquity(e.account.totalMarginUsed) };
}

export interface ShockResult {
  pnlChange: number;
  newEquity: number | null;
  /** Percent of equity. */
  changePct: number | null;
  /** Null when it cannot be told. */
  wipeout: boolean | null;
  /** Isolated positions whose whole margin is gone (unified accounts only). */
  isolatedLost: number;
}

/** What moving every price by `shock` does to the account. */
export function applyShock(e: AccountEquity, shock: number): ShockResult {
  const capped = e.mode === "unified";
  const pools = e.pools.map((pool) => {
    const moves = pool.positions.map((p) => {
      const change = Math.sign(p.szi) * Math.abs(p.positionValueUsd) * shock;
      // An isolated position loses no more than its own margin.
      const lost = capped && isIsolated(p) && change <= -p.marginUsed;
      return { change: lost ? -p.marginUsed : change, lost, cross: !isIsolated(p) };
    });
    const cross = moves.filter((m) => m.cross);
    return {
      change: moves.reduce((a, m) => a + m.change, 0),
      lost: moves.filter((m) => m.lost).length,
      // Only cross positions draw on the shared collateral.
      left: cross.length === 0 ? Infinity : pool.available === null ? null : pool.available + cross.reduce((a, m) => a + m.change, 0),
    };
  });
  const pnlChange = pools.reduce((a, p) => a + p.change, 0);
  const isolatedLost = pools.reduce((a, p) => a + p.lost, 0);
  const open = e.account.positions.length > 0;
  if (e.mode === "portfolio_margin") {
    // The move changes the collateral as well, by a rule Hyperliquid does not publish.
    return { pnlChange, newEquity: null, changePct: null, wipeout: !open ? false : e.equity <= 0 ? true : null, isolatedLost };
  }
  const newEquity = e.equity + pnlChange;
  if (!open) return { pnlChange, newEquity, changePct: 0, wipeout: false, isolatedLost };
  if (e.equity <= 0) return { pnlChange, newEquity, changePct: null, wipeout: true, isolatedLost };
  const wipeout =
    e.mode === "standard"
      ? newEquity <= e.maintenanceMargin
      : pools.some((p) => p.left !== null && p.left <= 0)
        ? true
        : pools.some((p) => p.left === null)
          ? null
          : false;
  return { pnlChange, newEquity, changePct: (pnlChange / e.equity) * 100, wipeout, isolatedLost };
}

/** What the figures alone would hide, as sentences for the summary; "" when nothing. */
export function equityNote(e: AccountEquity): string {
  const notes: string[] = [];
  if (e.equity <= 0 && e.account.positions.length > 0) {
    notes.push(`No capital: positions are open on an equity of $${round(e.equity, 2)}, so leverage and percentages have no meaning.`);
  }
  if (e.mode === "portfolio_margin") {
    notes.push("Portfolio margin: equity is the collateral tokens less debt; other spot tokens are not counted.");
    // The exchange does not say how much of the margin other dexes hold, so this is said whether they do or not.
    if (!e.allDexes) notes.push('Positions on other perp dexes, if any, are not shown or counted in the leverage: pass dex: "all" to include them.');
  }
  const elsewhere = round(e.otherDexMarginReserved ?? 0, 2);
  if (elsewhere > 0) {
    notes.push(`$${elsewhere} of this account's collateral is held for positions on other perp dexes, not shown here: pass dex: "all" to include them.`);
  }
  return notes.map((n) => ` ${n}`).join("");
}
