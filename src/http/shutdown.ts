/**
 * Stopping without cutting anybody off: a deploy must not lose an answer in
 * progress, nor an x402 settlement whose client has already disconnected.
 */
import type { Server } from "node:http";
import { callsSettled } from "../core/callContext.js";
import { log } from "../logger.js";

/** Below Fly's kill_timeout (fly.toml); an x402 settlement may take 30 s. */
const GRACE_MS = 40_000;

/**
 * Watches `server`; the returned function stops it and resolves once every request and tool call
 * has finished, or to false when the grace period ran out first.
 */
export function gracefulStop(server: Server, graceMs = GRACE_MS): () => Promise<boolean> {
  let open = 0;
  let stopping = false;
  let onIdle = (): void => {};
  // Ahead of the app's own listener, so the header is set before it answers.
  server.prependListener("request", (_req, res) => {
    open++;
    if (stopping) res.setHeader("Connection", "close");
    res.once("close", () => {
      open--;
      if (open === 0) onIdle();
    });
  });

  return async () => {
    stopping = true;
    server.close();
    const work = async (): Promise<boolean> => {
      while (open > 0) await new Promise<void>((resolve) => (onIdle = resolve));
      await callsSettled();
      return true;
    };
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), graceMs);
    });
    const complete = await Promise.race([work(), limit]);
    clearTimeout(timer);
    server.closeAllConnections(); // only idle ones are left, unless the grace period ran out
    return complete;
  };
}

/** On SIGTERM or SIGINT: stop the background work, finish what is running, exit with 0. */
export function exitOnSignal(server: Server, stopBackground: () => void): void {
  const stop = gracefulStop(server);
  let stopping = false;
  const onSignal = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { signal });
    try {
      stopBackground();
    } catch (err) {
      log.error("background work did not stop cleanly", { err: String(err) });
    }
    void stop().then((complete) => {
      if (!complete) log.warn("shutdown cut off work still running", { graceMs: GRACE_MS });
      process.exit(0);
    });
  };
  // `on`, not `once`: without a listener a repeated signal would kill the process.
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
}
