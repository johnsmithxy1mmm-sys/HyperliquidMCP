#!/usr/bin/env node
/**
 * Remote HTTP entrypoint: FREE + PREMIUM tiers only. Trading tools are NEVER
 * exposed here (hard rule #2). Streamable HTTP in stateless JSON mode — a new
 * server+transport is created per request (no sessions, no SSE streaming).
 * Premium calls are metered by the billing layer (API key or x402).
 *
 * Hardening: per-IP rate limit (protects our Hyperliquid weight budget from
 * anonymous hammering), JSON-RPC parse errors instead of HTML, opt-in CORS,
 * TRUST_PROXY for correct client IPs behind Fly/Nginx, no x-powered-by.
 */
import { loadConfig } from "./config.js";
import { Core } from "./server-core.js";
import { BillingService } from "./billing/service.js";
import { AlertEngine } from "./alerts/engine.js";
import { CohortRefresher } from "./hl/cohortRefresh.js";
import { WhaleTracker } from "./hl/whaleTracker.js";
import { ScoreSampler } from "./smartmoney/scoreSampler.js";
import type { ToolContext } from "./tools/registry.js";
import { log } from "./logger.js";
import { BACKGROUND_LANE, runInCall } from "./core/callContext.js";
import { buildHttpApp, envFlag } from "./http/app.js";
import { exitOnSignal } from "./http/shutdown.js";
import { ensureHouseAlerts } from "./alerts/house.js";
import { TelegramBot } from "./telegram/bot.js";
import { TelegramStore } from "./telegram/store.js";
import { WebhookSender, WebhookStore } from "./webhook/webhooks.js";
import { getDb } from "./billing/db.js";
import { disableOrphanAlerts } from "./billing/keyData.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const core = new Core(config);
  const billing = new BillingService(config);
  // After billing, which puts the keys from the settings into the database.
  const orphans = disableOrphanAlerts(getDb(config.dbPath));
  if (orphans > 0) log.warn("alerts of keys that no longer exist switched off", { orphans });

  const cohortCtx = { config, hl: core.hl, store: core.store } as unknown as ToolContext;
  // Keeps the pool of whale candidates current without manual curation (no-op unless
  // HL_LEADERBOARD_URL is set).
  const whaleTracker = new WhaleTracker(cohortCtx);
  const refresher = new CohortRefresher(config, core.store.cohort);
  // Telegram delivery is optional: without a token the server behaves as before.
  const telegram = config.telegram.botToken
    ? new TelegramBot(config.telegram.botToken, new TelegramStore(getDb(config.dbPath)), {
        channelId: config.telegram.channelId,
        publicBaseUrl: config.telegram.publicBaseUrl,
      })
    : undefined;

  // Webhooks need no setup: a key only gets POSTs after setting a vetted https URL.
  const webhooks = new WebhookSender(new WebhookStore(getDb(config.dbPath)));

  // Standing-alert engine: evaluates alerts server-side and builds the track record.
  const engine = new AlertEngine(core.hl, core.store, core.signer, cohortCtx, (subject, message, payload) => {
    // Caught here: a rejection nobody handles would end the process.
    telegram?.notify(subject, message).catch((err: unknown) => log.warn("telegram notify failed", { err: String(err) }));
    void webhooks.notify(subject, payload);
  });

  // The server's own alerts keep the published track record growing without customers.
  const refreshHouseAlerts = () =>
    ensureHouseAlerts(core.hl, core.store.alerts).catch((err) =>
      log.warn("house alerts refresh failed", { err: String(err) }),
    );

  // Samples the server-selected cohort daily so the score calibration keeps
  // accumulating evidence instead of waiting on customer traffic.
  const sampler = new ScoreSampler(cohortCtx);

  // Timers keep the context they were set in, so all of this work stays in its own queue lane.
  const background = new AbortController();
  let houseTimer: NodeJS.Timeout | undefined;
  await runInCall({ lane: BACKGROUND_LANE, signal: background.signal }, async () => {
    const poolReady = refresher.start(() => void whaleTracker.poolLoaded());
    // Periodic position snapshots, and the cohort ranked from them.
    whaleTracker.start(poolReady);
    telegram?.start();
    engine.start();
    void refreshHouseAlerts();
    houseTimer = setInterval(() => void refreshHouseAlerts(), 24 * 3_600_000).unref();
    sampler.start();
  });
  const stopBackground = (): void => {
    for (const job of [refresher, whaleTracker, telegram, engine, sampler]) job?.stop();
    clearInterval(houseTimer);
    background.abort();
  };

  const app = buildHttpApp({ core, billing, engine, telegram, webhooks });
  const server = app.listen(config.httpPort, () => {
    log.info("hypersignal-mcp http ready", {
      port: config.httpPort,
      path: config.httpPath,
      network: config.network,
      x402: config.x402.enabled,
      trustProxy: envFlag("TRUST_PROXY"),
    });
  });
  exitOnSignal(server, stopBackground);
}

main().catch((err) => {
  log.error("fatal", { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
