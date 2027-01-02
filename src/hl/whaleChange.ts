/**
 * What a set of wallets traded between two moments. Pure.
 *
 * Only wallets seen at both moments count, so a changed cohort or a wallet that
 * failed to load is not read as a trade. Flow is the change in position SIZE at
 * one price: a rising price with nobody trading gives zero.
 */
import type { NormalizedAccount } from "./account.js";
import { round } from "../core/format.js";

/** Open positions of one wallet by coin; {} = the wallet loaded and holds nothing. */
export type WalletPositions = Record<string, { szi: number; ntlUsd: number }>;

export interface CoinFlow {
  /** Signed: net buying > 0, net selling < 0. */
  flowUsd: number;
  /** Net notional of the compared wallets now and then, each at its own moment's price. */
  netNow: number;
  netPrev: number;
}

export interface WalletComparison {
  walletsCompared: number;
  /** Mean age of the baselines used; null when nothing could be compared. */
  baselineAgeMinutes: number | null;
  /** Coins held by a compared wallet at either moment. */
  flows: Map<string, CoinFlow>;
}

export function positionsOf(account: NormalizedAccount): WalletPositions {
  return Object.fromEntries(
    account.positions.filter((p) => p.szi !== 0).map((p) => [p.coin, { szi: p.szi, ntlUsd: Math.abs(p.positionValueUsd) }]),
  );
}

export function compareWallets(
  current: Map<string, WalletPositions>,
  baseline: Map<string, { at: number; positions: WalletPositions }>,
  now: number,
): WalletComparison {
  // Any current holder gives the coin's price, compared or not.
  const pricesNow = new Map<string, number>();
  for (const positions of current.values()) {
    for (const [coin, p] of Object.entries(positions)) pricesNow.set(coin, p.ntlUsd / Math.abs(p.szi));
  }

  const flows = new Map<string, CoinFlow>();
  let walletsCompared = 0;
  let ageSum = 0;
  for (const [address, positionsNow] of current) {
    const base = baseline.get(address);
    if (!base) continue;
    walletsCompared++;
    ageSum += now - base.at;
    for (const coin of new Set([...Object.keys(positionsNow), ...Object.keys(base.positions)])) {
      const after = positionsNow[coin];
      const before = base.positions[coin];
      // Nobody holds it any more: its last known price is the baseline's.
      const px = pricesNow.get(coin) ?? before.ntlUsd / Math.abs(before.szi);
      const flow = flows.get(coin) ?? { flowUsd: 0, netNow: 0, netPrev: 0 };
      flows.set(coin, {
        flowUsd: flow.flowUsd + ((after?.szi ?? 0) - (before?.szi ?? 0)) * px,
        netNow: flow.netNow + signedNtl(after),
        netPrev: flow.netPrev + signedNtl(before),
      });
    }
  }
  return {
    walletsCompared,
    baselineAgeMinutes: walletsCompared > 0 ? round(ageSum / walletsCompared / 60_000, 1) : null,
    flows,
  };
}

function signedNtl(p: { szi: number; ntlUsd: number } | undefined): number {
  return p ? Math.sign(p.szi) * p.ntlUsd : 0;
}
