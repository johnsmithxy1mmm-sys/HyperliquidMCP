/**
 * How many wallets one key's whale_net_flip alerts may make the server load:
 * every wallet costs a request per sweep out of a budget all keys share.
 */
import type { AlertParams, AlertRecord } from "./types.js";
import { isAddress } from "../core/format.js";
import { dexOf } from "../hl/markets.js";

export const MAX_WALLET_PAIRS_PER_KEY = 100;

/**
 * The "wallet + dex" pairs an alert makes the server load. The server's own
 * cohort is loaded on the main dex anyway, for the house alerts; on a builder
 * dex it is loaded for the caller and may hold the full hundred.
 */
function walletPairs(params: AlertParams): string[] {
  const dex = dexOf(params.coin ?? "") ?? "";
  const wallets = params.cohort?.length
    ? params.cohort.filter(isAddress).map((a) => a.toLowerCase())
    : dex
      ? Array.from({ length: MAX_WALLET_PAIRS_PER_KEY }, (_, i) => `server#${i}`)
      : [];
  return wallets.map((w) => `${w}|${dex}`);
}

/** Pairs all of one key's alerts use, each counted once, and how many `extra` would add. */
export function walletPairUse(alerts: AlertRecord[], extra?: AlertParams): { inUse: number; added: number } {
  const used = new Set(alerts.filter((a) => a.type === "whale_net_flip").flatMap((a) => walletPairs(a.params)));
  const added = extra ? new Set(walletPairs(extra).filter((p) => !used.has(p))).size : 0;
  return { inUse: used.size, added };
}

/**
 * Ids of the alerts left out because their key was over the limit before it
 * existed: oldest first, an alert is watched whole or not at all, since part of
 * a cohort would give a wrong sign.
 */
export function overWalletLimit(alerts: AlertRecord[]): Set<string> {
  const watched = new Map<string, Set<string>>();
  const over = new Set<string>();
  for (const a of alerts.filter((x) => x.type === "whale_net_flip").sort((x, y) => x.createdAt - y.createdAt)) {
    const pairs = new Set([...(watched.get(a.subject) ?? []), ...walletPairs(a.params)]);
    if (pairs.size > MAX_WALLET_PAIRS_PER_KEY) over.add(a.id);
    else watched.set(a.subject, pairs);
  }
  return over;
}
