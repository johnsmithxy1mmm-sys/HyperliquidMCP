/**
 * In-memory LRU + TTL cache. Used for markets (5s), metadata (5min),
 * whale cohorts (60s) etc. Single-process; good enough for MVP.
 *
 * The store holds mixed value types; get/set/getOrLoad are generic per call so
 * each caller recovers its concrete type.
 */

import { abortError, cancelled, currentCall, runInCall, type SharedLoad } from "./callContext.js";

/** A load in progress, shared by everyone who asked for the same key. */
interface Load {
  promise: Promise<unknown>;
  waiting: number;
  controller: AbortController;
  shared: SharedLoad;
}

interface Entry {
  value: unknown;
  expiresAt: number;
}

export class TtlLruCache {
  private readonly max: number;
  private readonly store = new Map<string, Entry>();
  private readonly pending = new Map<string, Load>();

  constructor(maxEntries = 500) {
    this.max = Math.max(1, maxEntries);
  }

  get<T>(key: string): T | undefined {
    const e = this.store.get(key);
    if (!e) return undefined;
    if (e.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    // refresh recency
    this.store.delete(key);
    this.store.set(key, e);
    return e.value as T;
  }

  set<T>(key: string, value: T, ttlMs: number): void {
    // Expired entries are otherwise only dropped when read again, and keys like
    // fills-by-start-time never are: large payloads piled up to the entry cap
    // and ran the heap out of memory.
    const now = Date.now();
    for (const [k, e] of this.store) if (e.expiresAt <= now) this.store.delete(k);
    if (this.store.has(key)) this.store.delete(key);
    this.store.set(key, { value, expiresAt: now + ttlMs });
    if (this.store.size > this.max) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
  }

  /**
   * Get-or-compute with per-key single-flight to avoid stampedes. The load runs
   * in the lane of everyone who asked for it, under its own signal,
   * which fires only when everyone waiting for it has left.
   */
  async getOrLoad<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
    const hit = this.get<T>(key);
    if (hit !== undefined) return hit;

    const { lane, signal } = currentCall();
    if (signal?.aborted) throw abortError(signal);
    const load = this.pending.get(key) ?? this.startLoad(key, ttlMs, lane, loader);
    load.waiting++;
    // Nobody waits behind the backlog of whoever asked first, or loses the load with a place taken from them.
    if (!load.shared.lanes.has(lane)) {
      load.shared.lanes.add(lane);
      load.shared.onJoin?.(lane);
    }
    if (!signal) return load.promise as Promise<T>;

    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(abortError(signal));
        load.waiting--;
        if (load.waiting > 0) return;
        // Forgotten before it is stopped: whoever asks next must load anew, not join this one.
        if (this.pending.get(key) === load) this.pending.delete(key);
        load.controller.abort(cancelled());
      };
      signal.addEventListener("abort", onAbort, { once: true });
      (load.promise as Promise<T>).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  private startLoad<T>(key: string, ttlMs: number, lane: string, loader: () => Promise<T>): Load {
    const controller = new AbortController();
    const shared: SharedLoad = { lanes: new Set([lane]) };
    const promise = runInCall({ lane, signal: controller.signal, shared }, async () => loader()).then((value) => {
      // Dropped while it was loading: what it read may be out of date by now.
      if (this.pending.get(key) === load) this.set(key, value, ttlMs);
      return value;
    });
    const load: Load = { promise, waiting: 0, controller, shared };
    this.pending.set(key, load);
    const forget = (): void => {
      if (this.pending.get(key) === load) this.pending.delete(key);
    };
    promise.then(forget, forget);
    return load;
  }

  /** Forgets every value and load in progress whose key starts with `prefix`: the next read goes to the source. */
  drop(prefix: string): void {
    for (const map of [this.store, this.pending]) {
      for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
    }
  }

  clear(): void {
    this.store.clear();
    this.pending.clear();
  }
}

/** Standard TTLs (ms) from the brief. */
export const TTL = {
  markets: 5_000,
  orderbook: 2_000,
  candles: 15_000,
  metadata: 5 * 60_000,
  /** Outlives a 45 s wait in the queue and the pause before a retry. */
  vaultDetails: 5 * 60_000,
  whaleCohort: 60_000,
  account: 5_000,
  accountMode: 60_000,
  heavyAggregation: 60_000,
} as const;
