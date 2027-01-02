/**
 * Strict reading of the settings that choose a network or hold a number. A value
 * that cannot be read stops the start: a default in its place would trade on
 * another network, or under another limit, than the operator asked for.
 */

export const NETWORKS = ["mainnet", "testnet"] as const;
export type Network = (typeof NETWORKS)[number];

interface NumberRule {
  /** Used when the variable is unset or empty. */
  def: number;
  /** A number out of bounds is pulled to the nearest one. */
  min?: number;
  max?: number;
  /** Zero and below have no meaning here and give the default. */
  positive?: boolean;
  /** Only whole numbers from 0 are accepted. */
  count?: boolean;
}

/** Every numeric setting, wherever it is read: checkEnv() refuses a bad one before the server does any work. */
const NUMBERS = {
  HL_REQUEST_TIMEOUT_MS: { def: 10_000, min: 500, max: 120_000 },
  HL_MAX_RETRIES: { def: 3, min: 0, max: 10 },
  HL_RATE_WEIGHT_PER_MIN: { def: 1_100, min: 10, max: 100_000 },
  PORT: { def: 8080, min: 1, max: 65_535 },
  HL_BUILDER_FEE_TENTHS_BPS: { def: 5 },
  HL_MAX_ORDER_NOTIONAL_USD: { def: 10_000, min: 1, max: 1_000_000_000 },
  X402_PRICE_PER_CALL_USDC: { def: 0.01 },
  X402_PRO_PRICE_USDC: { def: 29, min: 0.01, max: 100_000 }, // floor: a 0 or leftover test value must not give Pro away
  HL_TRIAL_CALLS: { def: 5, count: true },
  HTTP_RATE_LIMIT_PER_MIN: { def: 120, min: 1, positive: true },
  ALERT_INTERVAL_SEC: { def: 60, min: 15, positive: true },
  HL_WHALE_SNAPSHOT_MIN: { def: 15, min: 5, max: 60, positive: true }, // a 1h change needs a snapshot about that old
  HL_COHORT_REFRESH_MIN: { def: 60, min: 15, positive: true },
  HL_COHORT_MIN_EQUITY: { def: 50_000, positive: true },
  HL_COHORT_SIZE: { def: 60, positive: true },
  HL_SCORE_SAMPLE_INTERVAL_HOURS: { def: 24, min: 1, positive: true },
  HL_SCORE_SAMPLE_DELAY_SEC: { def: 300, min: 60, positive: true },
  HL_SCORE_SAMPLE_SIZE: { def: 60, min: 1, positive: true },
} satisfies Record<string, NumberRule>;

export type NumericSetting = keyof typeof NUMBERS;

/** Settings the server cannot start with. Names them all, and never quotes a value: it may be a misplaced secret. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid settings: ${problems.join("; ")}`);
    this.name = "ConfigError";
  }
}

export function envNum(name: NumericSetting): number {
  const rule: NumberRule = NUMBERS[name];
  const raw = process.env[name]?.trim();
  if (!raw) return rule.def;
  // Number() alone would take "0x10" and "Infinity".
  const n = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(raw) ? Number(raw) : NaN;
  if (!Number.isFinite(n)) throw new ConfigError([`${name} must be a plain number, without currency signs, separators or units`]);
  if (rule.count && !(Number.isInteger(n) && n >= 0)) throw new ConfigError([`${name} must be a whole number, 0 or more`]);
  if (rule.positive && n <= 0) return rule.def;
  return Math.min(rule.max ?? Infinity, Math.max(rule.min ?? -Infinity, n));
}

export function envNetwork(): Network {
  const raw = process.env.HL_NETWORK?.trim().toLowerCase() || "mainnet";
  const network = NETWORKS.find((n) => n === raw);
  if (!network) throw new ConfigError([`HL_NETWORK must be ${NETWORKS.join(" or ")}`]);
  return network;
}

/** Reads every strict setting once and reports all the bad ones together. */
export function checkEnv(): void {
  const problems: string[] = [];
  const readers = [envNetwork, ...(Object.keys(NUMBERS) as NumericSetting[]).map((name) => () => envNum(name))];
  for (const read of readers) {
    try {
      read();
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      problems.push(...err.problems);
    }
  }
  if (problems.length > 0) throw new ConfigError(problems);
}
