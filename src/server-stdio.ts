#!/usr/bin/env node
/**
 * Local stdio entrypoint: FREE + TRADING tiers (hard rule #2: trading is never
 * remote). Premium tools can be included locally & unmetered for the operator's
 * own use via HL_STDIO_INCLUDE_PREMIUM=true. stdout is reserved for JSON-RPC.
 */
import { accessSync, constants, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, type Config } from "./config.js";
import { Core, buildServer } from "./server-core.js";
import { TradingService } from "./trading/exchange.js";
import { ExecutionRunner } from "./execution/runner.js";
import { getDb } from "./billing/db.js";
import { AlertEngine } from "./alerts/engine.js";
import { CohortRefresher } from "./hl/cohortRefresh.js";
import { WhaleTracker } from "./hl/whaleTracker.js";
import { ScoreSampler } from "./smartmoney/scoreSampler.js";
import type { Tier, ToolContext } from "./tools/registry.js";
import { log } from "./logger.js";
import { BACKGROUND_LANE, callsSettled, runInCall } from "./core/callContext.js";

/** How long a stopping server waits for orders on their way; a lost answer is looked up for most of this. */
const STOP_GRACE_MS = 40_000;

/** Desktop clients start the server in "/", where the default ./data cannot be created: the database goes home then. */
function withWritableDb(config: Config): Config {
  if (process.env.HYPERSIGNAL_DB_PATH?.trim()) return config;
  try {
    mkdirSync(dirname(config.dbPath), { recursive: true });
    accessSync(dirname(config.dbPath), constants.W_OK);
    return config;
  } catch {
    const dbPath = join(homedir(), ".hypersignal", "hypersignal.db");
    log.info("./data is not writable, using the home folder", { dbPath });
    return { ...config, dbPath };
  }
}

async function main(): Promise<void> {
  const config = withWritableDb(loadConfig());
  const core = new Core(config);

  const tiers: Tier[] = ["free", "trading"];
  if (process.env.HL_STDIO_INCLUDE_PREMIUM === "true") tiers.push("premium");

  // Trading service always available locally so dry-run previews work without a key.
  const trading = new TradingService(config, core.hl);
  const execution = new ExecutionRunner(trading, getDb(config.dbPath));

  const server = buildServer(core, { tiers, mode: "stdio", subject: "local", trading, execution });

  const cohortCtx = { config, hl: core.hl, store: core.store } as unknown as ToolContext;
  // Keeps the pool of whale candidates current (no-op unless HL_LEADERBOARD_URL is set).
  const whaleTracker = new WhaleTracker(cohortCtx);
  // Timers keep the context they were set in, so all of this work stays in its own queue lane.
  await runInCall({ lane: BACKGROUND_LANE }, async () => {
    const poolReady = new CohortRefresher(config, core.store.cohort).start(() => void whaleTracker.poolLoaded());
    // Periodic position snapshots, and the cohort ranked from them.
    whaleTracker.start(poolReady);
    // Standing-alert engine (evaluates local alerts + builds the track record).
    new AlertEngine(core.hl, core.store, core.signer, cohortCtx).start();

    // Daily score sample for the local calibration record. The first pass is
    // minutes out and the timers are unref'd, so a short stdio session never
    // triggers it; set HL_SCORE_SAMPLE_ENABLED=false to opt out entirely.
    new ScoreSampler(cohortCtx).start();
  });

  // A live TWAP runs only while the client is here to watch it: when it leaves,
  // or on a signal, the plans stop and are kept as interrupted, never resumed.
  // What was already sent is a real position, so its result is waited for and
  // what was left unfilled is reported.
  let stopping = false;
  const stop = (reason: string): void => {
    if (stopping) return;
    stopping = true;
    log.info("shutting down", { reason });
    for (const p of execution.cancelAllPending()) {
      log.warn("execution plan stopped", {
        reason,
        plan: p.id,
        coin: p.coin,
        side: p.side,
        submittedChildren: p.submitted,
        inFlightChildren: p.inFlight,
        unfilledChildren: p.unfilled,
      });
    }
    const work = async (): Promise<void> => {
      await new Promise((resolve) => setImmediate(resolve)); // requests read just before the end start first
      await callsSettled();
      await execution.settled();
      await new Promise((resolve) => setImmediate(resolve)); // and their answers go out
    };
    setTimeout(() => process.exit(0), STOP_GRACE_MS);
    void work().then(() => process.exit(0));
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
  // The transport does not watch for the end of stdin, which is how a client leaves.
  process.stdin.on("end", () => stop("client disconnected"));
  process.stdout.on("error", () => stop("client disconnected"));

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info("hypersignal-mcp stdio ready", {
    network: config.network,
    tiers,
    tradingEnabled: config.tradingEnabled,
    builder: config.builder.address ? "configured" : "none",
  });
}

main().catch((err) => {
  log.error("fatal", { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
