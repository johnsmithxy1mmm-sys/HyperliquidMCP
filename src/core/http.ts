/**
 * Low-level JSON POST with timeout + exponential backoff retries.
 * Hard rule #4: every external call has a timeout and 3 exponential retries.
 */
import { UpstreamError } from "./errors.js";
import { abortError } from "./callContext.js";
import { log } from "../logger.js";

export interface PostOptions {
  timeoutMs: number;
  maxRetries: number;
  /** Extra headers (e.g. for signed exchange calls). */
  headers?: Record<string, string>;
  /** Called before each retry attempt (e.g. to charge the rate limiter again), with a signal to stop waiting on. */
  onRetry?: (signal: AbortSignal) => Promise<void>;
  /** The caller no longer needs the answer. Never read from the call context: an order must not depend on its client staying. */
  signal?: AbortSignal;
  /** Bound on all attempts together, with the pauses between them (ms). */
  deadlineMs?: number;
}

const RETRIABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function postJson<T>(url: string, body: unknown, opts: PostOptions): Promise<T> {
  const { signal, deadlineMs } = opts;
  if (signal?.aborted) throw abortError(signal);
  // Stops every attempt and pause at once: the caller left, or the deadline passed.
  const overall = new AbortController();
  const progress = { lastFailure: "no response" };
  const onAbort = (): void => overall.abort(abortError(signal as AbortSignal));
  signal?.addEventListener("abort", onAbort, { once: true });
  const deadline =
    deadlineMs === undefined
      ? undefined
      : setTimeout(() => {
          const seconds = Math.round(deadlineMs / 1_000);
          overall.abort(new UpstreamError(`Hyperliquid did not answer within ${seconds} s (last attempt: ${progress.lastFailure})`));
        }, deadlineMs);
  try {
    return await attempts<T>(url, body, opts, overall.signal, progress);
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener("abort", onAbort);
  }
}

async function attempts<T>(
  url: string,
  body: unknown,
  opts: PostOptions,
  overall: AbortSignal,
  progress: { lastFailure: string },
): Promise<T> {
  const payload = JSON.stringify(body);
  let lastErr: unknown;

  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    if (attempt > 0) await opts.onRetry?.(overall);
    const controller = new AbortController();
    const abortAttempt = (): void => controller.abort();
    const timer = setTimeout(abortAttempt, opts.timeoutMs);
    overall.addEventListener("abort", abortAttempt, { once: true });
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
        body: payload,
        signal: controller.signal,
      });

      if (!res.ok) {
        progress.lastFailure = `HTTP ${res.status}`;
        const text = await res.text().catch(() => "");
        if (RETRIABLE_STATUS.has(res.status) && attempt < opts.maxRetries) {
          const backoff = backoffMs(attempt, res.status === 429);
          log.warn("http retry", { url, status: res.status, attempt, backoff });
          await sleep(backoff, overall);
          continue;
        }
        throw new UpstreamError(`Hyperliquid returned HTTP ${res.status}`, {
          status: res.status,
          bodyPreview: text.slice(0, 300),
        });
      }

      const ct = res.headers.get("content-type") ?? "";
      if (ct.includes("application/json")) return (await res.json()) as T;
      const raw = await res.text();
      try {
        return JSON.parse(raw) as T;
      } catch {
        throw new UpstreamError("Expected JSON from Hyperliquid but got non-JSON body", {
          bodyPreview: raw.slice(0, 300),
        });
      }
    } catch (err) {
      if (overall.aborted) throw overall.reason;
      lastErr = err;
      const aborted = err instanceof Error && err.name === "AbortError";
      const isUpstream = err instanceof UpstreamError;
      // Non-retriable UpstreamError (already exhausted or 4xx) bubbles up.
      if (isUpstream && !aborted) throw err;
      progress.lastFailure = aborted ? "timed out" : "connection failed";
      if (attempt < opts.maxRetries) {
        const backoff = backoffMs(attempt, false);
        log.warn("http network retry", { url, attempt, backoff, aborted });
        await sleep(backoff, overall);
        continue;
      }
    } finally {
      clearTimeout(timer);
      overall.removeEventListener("abort", abortAttempt);
    }
  }

  const reason = opts.deadlineMs === undefined ? "" : ` (last attempt: ${progress.lastFailure})`;
  throw new UpstreamError(`Hyperliquid request failed after retries${reason}`, {
    cause: lastErr instanceof Error ? lastErr.message : String(lastErr),
  });
}

function backoffMs(attempt: number, rateLimited: boolean): number {
  const base = rateLimited ? 1_000 : 400;
  const exp = base * 2 ** attempt;
  const jitter = Math.floor(Math.random() * 250);
  return Math.min(exp + jitter, 16_000);
}
