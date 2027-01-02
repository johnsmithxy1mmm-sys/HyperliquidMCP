/**
 * Token-bucket rate limiter modelling Hyperliquid's aggregated request-weight
 * budget. Each Info call has a weight; we refill continuously and make callers
 * wait when the budget is exhausted. This is a client-side safety valve, not a
 * replacement for server-side limits.
 *
 * Waiting requests queue in lanes (one per client, one for the server's own
 * background work) served in turn, so nobody waits behind another's backlog.
 */
import { abortError, BACKGROUND_LANE, currentCall } from "./callContext.js";
import { ToolError } from "./errors.js";

/** How much one client may have waiting, in minutes of the whole budget. */
const MAX_LANE_MINUTES = 2;
/** Waiting requests: all clients together, and the background on its own. */
const MAX_WAITING = 500;
const QUEUE_FULL = "too many requests to Hyperliquid are already waiting";
const CLIENT_WAIT_MS = 45_000;
const BACKGROUND_WAIT_MS = 10 * 60_000;

interface Waiter {
  weight: number;
  /** Taken together with the weight, but not waited for. */
  hold: number;
  grant: () => void;
  /** Ends the wait with server_busy. */
  refuse: () => void;
}

export class RateLimiter {
  private tokens: number;
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private last = Date.now();
  /** Non-empty lanes only, in the order of their next turn. */
  private readonly lanes = new Map<string, Waiter[]>();
  /** One wake-up timer for the request whose turn is next. */
  private wakeUp: NodeJS.Timeout | undefined;

  constructor(weightPerMinute: number) {
    this.capacity = Math.max(1, weightPerMinute);
    this.tokens = this.capacity;
    this.refillPerMs = this.capacity / 60_000;
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.last;
    if (elapsed <= 0) return;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
    this.last = now;
  }

  private pump(): void {
    this.refill();
    clearTimeout(this.wakeUp);
    for (;;) {
      const next = this.lanes.entries().next();
      if (next.done) return;
      const [lane, waiters] = next.value;
      const [head] = waiters;
      if (this.tokens < head.weight) {
        const waitMs = Math.ceil((head.weight - this.tokens) / this.refillPerMs);
        this.wakeUp = setTimeout(() => this.pump(), Math.min(waitMs, 5_000));
        return;
      }
      this.tokens -= head.weight + head.hold;
      this.remove(head);
      const rest = this.lanes.get(lane);
      if (rest) {
        this.lanes.delete(lane);
        this.lanes.set(lane, rest); // back to the end of the round
      }
      head.grant();
    }
  }

  /**
   * Acquire `weight` budget units for the current call, waiting for its lane's turn if necessary.
   * `hold` is taken at the same moment, into debt if need be; give it back with charge().
   */
  async acquire(weight = 1, hold = 0): Promise<void> {
    const { lane, signal, shared } = currentCall();
    if (signal?.aborted) throw abortError(signal);
    // Clamp to [1, capacity]: a weight above capacity could never be satisfied
    // and would deadlock the queue; non-finite input degrades to 1.
    const w = Math.min(Number.isFinite(weight) ? Math.max(1, Math.floor(weight)) : 1, this.capacity);
    this.refill();
    if (this.lanes.size === 0 && this.tokens >= w) {
      this.tokens -= w + hold;
      return;
    }
    const lanes = [...(shared?.lanes ?? [lane])];
    if (lanes.every((name) => this.isFull(name, w)) || !this.makeRoom(lanes)) throw this.busy(QUEUE_FULL);

    await new Promise<void>((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (shared) shared.onJoin = undefined;
      };
      const waiter: Waiter = {
        weight: w,
        hold,
        grant: () => {
          done();
          resolve();
        },
        refuse: () => giveUp(this.busy(QUEUE_FULL)),
      };
      const giveUp = (err: Error): void => {
        done();
        this.remove(waiter);
        this.pump(); // the wake-up may have been set for the request that just left
        reject(err);
      };
      const onAbort = (): void => giveUp(abortError(signal as AbortSignal));
      const timer = setTimeout(
        () => giveUp(this.busy("a request to Hyperliquid waited too long for its turn")),
        lane === BACKGROUND_LANE ? BACKGROUND_WAIT_MS : CLIENT_WAIT_MS,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      const enqueue = (names: string[]): void => {
        for (const name of names) this.lanes.set(name, [...(this.lanes.get(name) ?? []), waiter]);
        this.pump(); // once it stands in every lane: a waiter granted earlier would be queued again
      };
      if (shared) shared.onJoin = (name) => enqueue([name]);
      enqueue(lanes);
    });
  }

  /** Spend `weight` at once, going into debt if need be; a negative weight gives budget back. */
  charge(weight: number): void {
    this.refill();
    this.tokens = Math.min(this.capacity, this.tokens - weight);
    this.pump();
  }

  private isFull(lane: string, weight: number): boolean {
    const waiting = this.lanes.get(lane) ?? [];
    if (lane === BACKGROUND_LANE) return waiting.length >= MAX_WAITING;
    return weightOf(waiting) + weight > MAX_LANE_MINUTES * this.capacity;
  }

  /**
   * Whether the clients' queue has a place for a request of `lanes`. A full one takes it from the newest
   * request of the longest lane, unless that lane is the newcomer's own. A request standing in several
   * lanes counts by the shortest: a client with little waiting must not lose what it shares with a flood.
   * What the background waits for too stands in the background's places: neither counted nor given up here.
   */
  private makeRoom(lanes: string[]): boolean {
    if (lanes.includes(BACKGROUND_LANE)) return true;
    const background = new Set(this.lanes.get(BACKGROUND_LANE));
    const placesOf = (name: string): Waiter[] => (this.lanes.get(name) ?? []).filter((w) => !background.has(w));
    const shortest = new Map<Waiter, number>();
    for (const name of this.lanes.keys()) {
      const waiters = placesOf(name);
      for (const w of waiters) shortest.set(w, Math.min(shortest.get(w) ?? Infinity, waiters.length));
    }
    if (shortest.size < MAX_WAITING) return true;
    let longest = Math.min(...lanes.map((name) => placesOf(name).length)) + 1; // with the newcomer in it
    let newest: Waiter | undefined;
    for (const [waiter, length] of shortest) {
      if (length > longest || (newest && length === longest)) {
        longest = length;
        newest = waiter;
      }
    }
    newest?.refuse();
    return newest !== undefined;
  }

  /** Takes a waiter out of every lane it stands in. */
  private remove(waiter: Waiter): void {
    for (const [lane, waiters] of this.lanes) {
      if (!waiters.includes(waiter)) continue;
      const rest = waiters.filter((w) => w !== waiter);
      if (rest.length > 0) this.lanes.set(lane, rest);
      else this.lanes.delete(lane);
    }
  }

  private busy(why: string): ToolError {
    const queued = [...this.lanes.values()].reduce((sum, waiters) => sum + weightOf(waiters), 0);
    const retryAfterSeconds = Math.max(1, Math.ceil((queued - this.tokens) / this.refillPerMs / 1_000));
    return new ToolError("server_busy", `The server is busy: ${why}. Retry in about ${retryAfterSeconds} s; not charged.`, {
      retryAfterSeconds,
    });
  }
}

function weightOf(waiters: Waiter[]): number {
  return waiters.reduce((sum, w) => sum + w.weight, 0);
}
