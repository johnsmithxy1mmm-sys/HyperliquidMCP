/**
 * Pure alert evaluators — no I/O, fully unit-testable. Each takes the alert plus
 * the precomputed market context it needs and returns whether it fired, a
 * message, the new persisted state (for crossing detection), and a signal
 * payload for the track record.
 */
import type { AlertRecord, EvalResult } from "./types.js";

/**
 * Smallest price_move threshold. price_move has no crossing edge, so a near-zero
 * threshold fires on every cooldown and floods the public track record.
 */
export const MIN_MOVE_PCT = 0.01;

export interface EvalInputs {
  now: number;
  /** Current market data for the alert's coin. */
  markPx?: number;
  fundingApr?: number;
  /** Price ~windowMinutes ago (price_move). */
  priorPx?: number;
  /** Current whale net notional USD for the cohort+coin (whale_net_flip). */
  whaleNetNtlUsd?: number;
  /** Identifies the wallets behind that figure. */
  whaleCohortKey?: string;
}

export function evaluateAlert(alert: AlertRecord, inp: EvalInputs): EvalResult {
  switch (alert.type) {
    case "funding_apr":
      return evalFundingApr(alert, inp);
    case "price_move":
      return evalPriceMove(alert, inp);
    case "whale_net_flip":
      return evalWhaleFlip(alert, inp);
    default:
      return { fired: false };
  }
}

/** Not seen over the threshold on this side yet. A state saved before the sign was says nothing about sides. */
function isNews(alert: AlertRecord, sign: number): boolean {
  const prev = alert.lastState as { over?: boolean; sign?: number } | null;
  return prev?.over !== true || (prev.sign !== undefined && prev.sign !== sign);
}

function evalFundingApr(alert: AlertRecord, inp: EvalInputs): EvalResult {
  const threshold = alert.params.aprThreshold ?? 0.5;
  const coin = alert.params.coin ?? "?";
  if (inp.fundingApr === undefined || inp.markPx === undefined) return { fired: false };
  const over = Math.abs(inp.fundingApr) >= threshold;
  const sign = over ? (inp.fundingApr > 0 ? 1 : -1) : 0;
  const state = { over, sign };
  // Fire only on the rising edge (crossing into "over") or a jump to the other side.
  if (over && isNews(alert, sign)) {
    // Carry direction: positive funding => shorts receive => "short"; else "long".
    const direction: "long" | "short" = inp.fundingApr > 0 ? "short" : "long";
    return {
      fired: true,
      message: `${coin} funding at ${(inp.fundingApr * 100).toFixed(1)}% APR crossed |${(threshold * 100).toFixed(0)}%| — carry favors ${direction}.`,
      state,
      signal: { type: "funding_apr", coin, direction, refPx: inp.markPx },
    };
  }
  return { fired: false, state };
}

function evalPriceMove(alert: AlertRecord, inp: EvalInputs): EvalResult {
  // Clamped too: alerts stored before the floor existed may hold 0.
  const movePct = Math.max(alert.params.movePct ?? 0.05, MIN_MOVE_PCT);
  const coin = alert.params.coin ?? "?";
  if (inp.markPx === undefined || inp.priorPx === undefined || inp.priorPx <= 0) return { fired: false };
  const ret = (inp.markPx - inp.priorPx) / inp.priorPx;
  const over = Math.abs(ret) >= movePct;
  const sign = over ? (ret > 0 ? 1 : -1) : 0;
  const state = { over, sign };
  // Rising edge only: a move that persists for the whole window would
  // otherwise re-fire on every cooldown and flood the track record.
  if (over && isNews(alert, sign)) {
    const direction: "long" | "short" = ret > 0 ? "long" : "short";
    return {
      fired: true,
      message: `${coin} moved ${(ret * 100).toFixed(2)}% over the window (≥ ${(movePct * 100).toFixed(1)}%).`,
      state,
      signal: { type: "price_move", coin, direction, refPx: inp.markPx },
    };
  }
  return { fired: false, state };
}

function evalWhaleFlip(alert: AlertRecord, inp: EvalInputs): EvalResult {
  const coin = alert.params.coin ?? "?";
  if (inp.whaleNetNtlUsd === undefined || inp.markPx === undefined) return { fired: false };
  const sign = inp.whaleNetNtlUsd > 0 ? 1 : inp.whaleNetNtlUsd < 0 ? -1 : 0;
  const prev = alert.lastState as { sign?: number; cohort?: string } | null;
  // A sign seen on other wallets (or saved before the cohort was) says nothing
  // about these: remember the new one instead of firing a signed signal.
  const prevSign = prev?.cohort === inp.whaleCohortKey ? (prev?.sign ?? 0) : 0;
  const state = { sign, cohort: inp.whaleCohortKey };
  // Fire on a genuine long<->short flip (ignore flips through/into flat).
  if (sign !== 0 && prevSign !== 0 && sign !== prevSign) {
    const direction: "long" | "short" = sign > 0 ? "long" : "short";
    return {
      fired: true,
      message: `${coin} whale cohort net position flipped ${prevSign > 0 ? "long→short" : "short→long"} ($${Math.round(inp.whaleNetNtlUsd).toLocaleString()} net).`,
      state,
      signal: { type: "whale_net_flip", coin, direction, refPx: inp.markPx },
    };
  }
  return { fired: false, state };
}
