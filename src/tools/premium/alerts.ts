import { z } from "zod";
import type { ToolDef, ToolContext } from "../registry.js";
import { ToolError } from "../../core/errors.js";
import { ANALYTICS_DISCLAIMER } from "../../hl/whales.js";
import { resolveMarket } from "../../hl/markets.js";
import { isAddress } from "../../core/format.js";
import type { AlertType, AlertParams } from "../../alerts/types.js";
import { MIN_MOVE_PCT } from "../../alerts/evaluate.js";
import { MAX_WALLET_PAIRS_PER_KEY, overWalletLimit, walletPairUse } from "../../alerts/walletLimit.js";

const ALERT_TYPES = ["funding_apr", "price_move", "whale_net_flip"] as const;
const MAX_ALERTS_PER_KEY = 20;

function requireOwner(ctx: ToolContext): string {
  if (!ctx.subject || ctx.subject === "anon") {
    throw new ToolError(
      "auth_required",
      "Standing alerts are tied to your API key. Provide a valid key (X-API-Key) to create/list alerts.",
    );
  }
  return ctx.subject;
}

export const createAlert: ToolDef = {
  name: "hl_create_alert",
  tier: "premium",
  requiresSubject: true,
  title: "Create a standing alert",
  description:
    "Register a persistent alert the server evaluates on a schedule; fired events are retrieved with hl_poll_alerts. " +
    "Types: funding_apr (|annualized funding| crosses a threshold), price_move (|return| over a window), " +
    "whale_net_flip (cohort net position flips long/short). Turns the server into a market watcher for your agent. " +
    ANALYTICS_DISCLAIMER,
  inputSchema: {
    type: z.enum(ALERT_TYPES),
    coin: z.string().describe("Perp coin symbol the alert watches."),
    aprThreshold: z.number().min(0).optional().describe("funding_apr: |APR| fraction (0.5 = 50%)."),
    movePct: z.number().min(MIN_MOVE_PCT).max(1).optional().describe("price_move: |return| fraction (0.05 = 5%, from 0.01 to 1)."),
    windowMinutes: z.number().int().min(5).max(1440).optional().describe("price_move lookback window."),
    cohort: z.array(z.string()).max(100).optional().describe("whale_net_flip: up to 100 0x addresses; else the server's own whales, picked automatically (the wallets with the largest open positions over the last 24h). " +
      `All alerts of one key may watch ${MAX_WALLET_PAIRS_PER_KEY} different wallet + dex pairs; the server's own whales take all of them on a HIP-3 dex and none on the main dex.`),
    cooldownMinutes: z.number().int().min(5).max(10080).default(120).describe("Min gap between re-fires."),
  },
  outputSchema: { id: z.string(), type: z.string(), coin: z.string(), cooldownMinutes: z.number() },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  run: async (args, ctx) => {
    const subject = requireOwner(ctx);
    const type = args.type as AlertType;
    // Validate the coin NOW: an alert on a typo'd symbol would otherwise sit
    // silently forever without firing. Also canonicalizes the casing.
    const market = await resolveMarket(ctx.hl, String(args.coin));
    if (market.isDelisted) {
      throw new ToolError(
        "market_delisted",
        `${market.coin} is delisted on Hyperliquid, so an alert on it would never fire. Call hl_get_markets to pick a live coin.`,
        { coin: market.coin },
      );
    }
    const params: AlertParams = {
      coin: market.coin,
      aprThreshold: args.aprThreshold as number | undefined,
      movePct: args.movePct as number | undefined,
      windowMinutes: args.windowMinutes as number | undefined,
      cohort: args.cohort as string[] | undefined,
    };
    if (type === "funding_apr" && params.aprThreshold === undefined) params.aprThreshold = 0.5;
    if (type === "price_move" && params.movePct === undefined) params.movePct = 0.05;
    if (type === "whale_net_flip" && params.cohort && params.cohort.length > 0) {
      const bad = params.cohort.filter((a) => !isAddress(a));
      if (bad.length > 0) {
        throw new ToolError("invalid_cohort", `Invalid 0x addresses in cohort: ${bad.slice(0, 3).join(", ")}.`, {
          invalid: bad,
        });
      }
      params.cohort = params.cohort.map((a) => a.toLowerCase());
    }
    // Each alert is evaluated every tick against the shared Hyperliquid budget;
    // self-serve keys are free, so what one key holds must be bounded. Counted
    // here, with nothing awaited before create(), so parallel calls cannot all pass.
    const mine = ctx.store.alerts.listActive().filter((a) => a.subject === subject);
    if (mine.length >= MAX_ALERTS_PER_KEY) {
      throw new ToolError(
        "too_many_alerts",
        `This key already has ${mine.length} active alerts (max ${MAX_ALERTS_PER_KEY}). Delete one with hl_delete_alert first.`,
      );
    }
    if (type === "whale_net_flip") {
      const { inUse, added } = walletPairUse(mine, params);
      if (added > 0 && inUse + added > MAX_WALLET_PAIRS_PER_KEY) {
        throw new ToolError(
          "too_many_wallets",
          `This key's whale alerts already watch ${inUse} different wallet + dex pairs (max ${MAX_WALLET_PAIRS_PER_KEY}) and ` +
            `this one would add ${added}. Use a smaller cohort or wallets you already watch, or delete an alert with hl_delete_alert.`,
          { walletsInUse: inUse, walletsAdded: added, max: MAX_WALLET_PAIRS_PER_KEY },
        );
      }
    }
    const rec = ctx.store.alerts.create(subject, type, params, args.cooldownMinutes as number);
    return {
      summary: `Alert ${rec.id.slice(0, 8)}… created: ${type} on ${params.coin}. Poll with hl_poll_alerts.`,
      data: { id: rec.id, type, coin: params.coin ?? "", cooldownMinutes: rec.cooldownMinutes },
    };
  },
};

export const listAlerts: ToolDef = {
  name: "hl_list_alerts",
  tier: "premium",
  unmetered: true,
  requiresSubject: true,
  title: "List your standing alerts",
  description:
    "List the standing alerts registered under your API key, with their type, params, and last-fired time. " +
    "An alert the server is not evaluating carries a `note` saying why.",
  inputSchema: {},
  outputSchema: { count: z.number(), alerts: z.array(z.record(z.string(), z.any())) },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: async (_args, ctx) => {
    const subject = requireOwner(ctx);
    const stored = ctx.store.alerts.list(subject);
    const over = overWalletLimit(stored.filter((a) => !a.broken));
    const alerts = stored.map((a) => ({
      id: a.id,
      type: a.type,
      params: a.params,
      cooldownMinutes: a.cooldownMinutes,
      lastFiredAt: a.lastFiredAt,
      createdAt: a.createdAt,
      ...(a.broken ? { note: "Not evaluated: its stored parameters are unreadable. Delete it and create it again." } : {}),
      ...(over.has(a.id)
        ? { note: `Not evaluated: this key's older alerts already take up the limit of ${MAX_WALLET_PAIRS_PER_KEY} wallet + dex pairs. Delete one to free room.` }
        : {}),
    }));
    const idle = alerts.filter((a) => "note" in a).length;
    return { summary: `${alerts.length} alert(s)${idle ? `, ${idle} of them not evaluated (see note)` : ""}.`, data: { count: alerts.length, alerts } };
  },
};

export const deleteAlert: ToolDef = {
  name: "hl_delete_alert",
  tier: "premium",
  unmetered: true,
  requiresSubject: true,
  title: "Delete a standing alert",
  description: "Delete one of your standing alerts by id.",
  inputSchema: { id: z.string().describe("Alert id from hl_create_alert / hl_list_alerts.") },
  outputSchema: { deleted: z.boolean() },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  run: async (args, ctx) => {
    const subject = requireOwner(ctx);
    const deleted = ctx.store.alerts.delete(String(args.id), subject);
    if (!deleted) throw new ToolError("not_found", `No alert ${args.id} owned by you.`);
    return { summary: `Alert ${String(args.id).slice(0, 8)}… deleted.`, data: { deleted } };
  },
};

export const pollAlerts: ToolDef = {
  name: "hl_poll_alerts",
  tier: "premium",
  unmetered: true,
  requiresSubject: true,
  title: "Poll fired alerts",
  description:
    "Retrieve alert events that fired since your last poll. Default is simple at-most-once delivery (events are " +
    "marked delivered as soon as they are read — a lost response loses them). For reliable at-least-once delivery, " +
    "pass reliable=true: events are then redelivered on every poll until you acknowledge them by passing the highest " +
    "event `id` you have processed as ackThroughId. Each event includes a signed signal payload verifiable with " +
    "hl_signal_pubkey. Call periodically to act on the market.",
  inputSchema: {
    limit: z.number().int().min(1).max(200).default(50),
    reliable: z
      .boolean()
      .default(false)
      .describe("true = at-least-once: events redeliver until acknowledged via ackThroughId."),
    ackThroughId: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Acknowledge all events with id <= this value (from a previous reliable poll)."),
  },
  outputSchema: { count: z.number(), acked: z.number(), events: z.array(z.record(z.string(), z.any())) },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  run: async (args, ctx) => {
    const subject = requireOwner(ctx);
    // Ack BEFORE reading, so the watermark from the caller's previous poll
    // clears those events out of this response.
    const acked =
      args.ackThroughId !== undefined ? ctx.store.alerts.ackThrough(subject, args.ackThroughId as number) : 0;
    const events = ctx.store.alerts.pollUnacked(subject, args.limit as number, args.reliable !== true);
    return {
      summary: events.length
        ? `${events.length} alert event(s) fired.` +
          (args.reliable === true ? ` Acknowledge with ackThroughId=${events[events.length - 1].id}.` : "")
        : "No new alert events.",
      data: { count: events.length, acked, events },
    };
  },
};
