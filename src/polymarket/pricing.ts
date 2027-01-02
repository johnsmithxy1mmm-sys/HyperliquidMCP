/**
 * Pure probability math for Hyperliquid↔Polymarket divergence. Given Hyperliquid
 * price + realized volatility, estimate the probability of a price-threshold
 * event and compare it to the prediction-market's implied odds. No I/O.
 *
 * These are lognormal, driftless-by-default estimates (you can pass funding as
 * drift) — an analytical edge signal, not a guarantee.
 */

/** Standard normal CDF via Abramowitz-Stegun 7.1.26 (erf approximation). */
export function normCdf(x: number): number {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

function erf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-x * x);
  return x >= 0 ? y : -y;
}

/** Annualized volatility from close prices (log returns * sqrt(periods/year)). */
export function annualizedVol(closes: number[], periodsPerYear: number): number {
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i - 1] > 0 && closes[i] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 2) return 0;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(periodsPerYear);
}

function clamp01(x: number): number {
  return Math.max(0, Math.min(1, x));
}

/** P(S_T ≥ K) at expiry under lognormal dynamics (European "above at resolution"). */
export function probAboveAtExpiry(S: number, K: number, tYears: number, sigma: number, drift = 0): number {
  if (!(S > 0) || !(K > 0)) return 0;
  if (tYears <= 0 || sigma <= 0) return S >= K ? 1 : 0;
  const d2 = (Math.log(S / K) + (drift - (sigma * sigma) / 2) * tYears) / (sigma * Math.sqrt(tYears));
  return clamp01(normCdf(d2));
}

/** P(S_T ≤ K) at expiry = 1 - P(above). */
export function probBelowAtExpiry(S: number, K: number, tYears: number, sigma: number, drift = 0): number {
  return clamp01(1 - probAboveAtExpiry(S, K, tYears, sigma, drift));
}

/** N(−z)/φ(z), the normal tail over its density, for z ≥ 1 (continued fraction). */
function tailOverDensity(z: number): number {
  let f = z;
  for (let k = 100; k > 0; k--) f = z + k / f;
  return 1 / f;
}

/**
 * P(a log-price drifting by `mu` a year climbs `b` > 0 before T):
 * N((−b+μT)/(σ√T)) + e^(2μb/σ²)·N((−b−μT)/(σ√T)).
 */
function probHit(b: number, mu: number, tYears: number, sigma: number): number {
  const sd = sigma * Math.sqrt(tYears);
  const near = (b - mu * tYears) / sd;
  const far = (b + mu * tYears) / sd;
  // The exponent overflows at low volatility while its normal tail is 0. Their
  // product is φ(near)·N(−far)/φ(far), which does not.
  const reflected =
    far >= 1
      ? (Math.exp((-near * near) / 2) / Math.sqrt(2 * Math.PI)) * tailOverDensity(far)
      : Math.exp(2 * (mu / sigma) * (b / sigma)) * normCdf(-far);
  return clamp01(normCdf(-near) + reflected);
}

/** P(price touches K at ANY time before T), K above the price. For "reach/hit by date" markets. */
export function probTouchAbove(S: number, K: number, tYears: number, sigma: number, drift = 0): number {
  if (!(S > 0) || !(K > 0)) return 0;
  if (S >= K) return 1;
  if (tYears <= 0 || sigma <= 0) return 0;
  return probHit(Math.log(K / S), drift - (sigma * sigma) / 2, tYears, sigma);
}

/** P(price touches K at ANY time before T), K below the price: the mirror image of probTouchAbove. */
export function probTouchBelow(S: number, K: number, tYears: number, sigma: number, drift = 0): number {
  if (!(S > 0) || !(K > 0)) return 0;
  if (S <= K) return 1;
  if (tYears <= 0 || sigma <= 0) return 0;
  return probHit(Math.log(S / K), (sigma * sigma) / 2 - drift, tYears, sigma);
}

/** Hyperliquid-implied probability of a parsed threshold event ("Yes" side). */
export function impliedProbForMode(
  mode: "above" | "below" | "touch" | "touch_below",
  S: number,
  K: number,
  tYears: number,
  sigma: number,
  drift = 0,
): number {
  switch (mode) {
    case "below":
      return probBelowAtExpiry(S, K, tYears, sigma, drift);
    case "touch":
      return probTouchAbove(S, K, tYears, sigma, drift);
    case "touch_below":
      return probTouchBelow(S, K, tYears, sigma, drift);
    case "above":
    default:
      return probAboveAtExpiry(S, K, tYears, sigma, drift);
  }
}
