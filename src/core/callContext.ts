/**
 * Who a request to Hyperliquid is made for, carried through every await
 * instead of through the signature of each tool and client method.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { ToolError } from "./errors.js";

/** Lane of the server's own periodic work. */
export const BACKGROUND_LANE = "background";

/** A load several callers wait for: it queues in the lane of each, and goes out at the first turn of any. */
export interface SharedLoad {
  lanes: Set<string>;
  /** Set while the load is queued. */
  onJoin?: (lane: string) => void;
}

export interface CallContext {
  /** Queue lane: "background", "local" (stdio, tests) or one key per client. */
  lane: string;
  /** Aborts when nobody waits for the result any more. */
  signal?: AbortSignal;
  /** Set inside a load shared through the cache. */
  shared?: SharedLoad;
}

const LOCAL: CallContext = { lane: "local" };
const storage = new AsyncLocalStorage<CallContext>();

/** Timers and promises started by `fn` keep this context after it returns. */
export function runInCall<T>(ctx: CallContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

export function currentCall(): CallContext {
  return storage.getStore() ?? LOCAL;
}

export function cancelled(): ToolError {
  return new ToolError("cancelled", "The request was cancelled before its result was delivered; not charged.");
}

/** Why an aborted signal fired, as an error a tool may answer with. */
export function abortError(signal: AbortSignal): ToolError {
  return signal.reason instanceof ToolError ? signal.reason : cancelled();
}

const active = new Set<Promise<unknown>>();

/** Wraps a tool handler so that a shutdown waits for its calls, payment included. */
export function tracked<A extends unknown[], T>(handler: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  return (...args) => {
    const call = handler(...args);
    active.add(call);
    const done = (): void => void active.delete(call);
    call.then(done, done);
    return call;
  };
}

export async function callsSettled(): Promise<void> {
  while (active.size > 0) await Promise.allSettled(active);
}
