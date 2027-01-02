/**
 * Declarative tool definition + registration onto an McpServer.
 *
 * Each tool declares its tier, Zod input/output shapes, annotations, and a thin
 * `run` that returns `{ summary, data }`. The registrar wires validation,
 * premium billing gates, structuredContent, and actionable error conversion so
 * individual tool files stay focused on logic.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, type ZodRawShape } from "zod";
import type { Config } from "../config.js";
import type { HyperliquidClient } from "../core/hlClient.js";
import type { MidsFeed } from "../core/ws.js";
import type { SnapshotStore } from "../core/snapshots.js";
import type { Warehouse } from "../store/warehouse.js";
import type { SignalSigner } from "../signals/signer.js";
import type { TradingService } from "../trading/exchange.js";
import type { ExecutionRunner } from "../execution/runner.js";
import type { TelegramBot } from "../telegram/bot.js";
import type { WebhookSender } from "../webhook/webhooks.js";
import type { SettlementResponse } from "../billing/x402.js";
import type { KeyDataCounts } from "../billing/keyData.js";
import { FREE_KEY_STEP } from "../billing/tiers.js";
import { ToolError } from "../core/errors.js";
import { cancelled, runInCall, tracked, type CallContext } from "../core/callContext.js";
import { ipBucket } from "../core/clientIp.js";
import { randomBytes } from "node:crypto";
import { log } from "../logger.js";

export type Tier = "free" | "premium" | "trading";

/**
 * The slice of BillingService tools may use. Declared structurally so the tool
 * layer does not depend on the billing module (which owns the SQLite handle).
 */
/**
 * What authorize() charged for a premium call: refunded when the tool fails,
 * and (x402) settled only once the tool has delivered.
 */
export interface Charge {
  refund(): void;
  /** Resolves to the receipt the client gets in `_meta["x402/payment-response"]`. */
  settle?(): Promise<SettlementResponse>;
  /** Told to the client along with the answer (what is left of its trial calls). */
  notice?: string;
}

export interface BillingLike {
  /** Premium calls a month served without a key; 0 = none. */
  readonly trialCalls?: number;
  issueFreeKey(
    fingerprint: string,
    now?: number,
    opts?: { presentedKeyHash?: string; network?: string },
  ): { rawKey: string; monthlyPremiumCalls: number; reissued: boolean; carriedOver: KeyDataCounts | null };
  freeKeyUsage(fingerprint: string): number | null;
  /** Notes an uncounted call, so that its key does not count as idle. */
  markKeyUsed?(keyHash: string): void;
  assertProPurchasable(subject: string): void;
  planProPurchase(subject: string): {
    rawKey?: string;
    renewed: boolean;
    expiresAt: number;
    commit(): number;
    discard(): void;
    reference: string;
  };
}

export interface ToolContext {
  config: Config;
  hl: HyperliquidClient;
  mids: MidsFeed;
  snapshots: SnapshotStore;
  /** Persistent SQLite-backed stores (snapshots, alerts, signals). */
  store: Warehouse;
  /** Signs emitted signals for a verifiable track record. */
  signer: SignalSigner;
  /** Owner identity for per-subject resources (alerts). "local" in stdio. */
  subject: string;
  mode: "stdio" | "http";
  /** The request carried an API key that is not valid (http mode). */
  keyRejected?: boolean;
  /**
   * Client IP, http mode only. Used solely to bound self-serve free keys and trial calls;
   * it is hashed before storage and never logged raw. Requires TRUST_PROXY
   * behind a reverse proxy, otherwise every client shares the proxy's address.
   */
  clientIp?: string;
  /** Billing service, http mode only (self-serve key issuance). */
  billing?: BillingLike;
  /** Telegram delivery, when TELEGRAM_BOT_TOKEN is set (http mode). */
  telegram?: TelegramBot;
  /** Webhook delivery of fired alerts (http mode). */
  webhooks?: WebhookSender;
  /**
   * Premium billing gate. Free/trading tools ignore it; premium tools await it
   * first. Returns what it charged, if anything.
   */
  authorize: (
    toolName: string,
    opts?: { priceUsdc?: number; payment?: unknown; trialEligible?: boolean },
  ) => Promise<Charge | undefined>;
  /** Present only in stdio mode when trading is enabled. */
  trading?: TradingService;
  /** Background execution runner (stdio trading only). */
  execution?: ExecutionRunner;
}

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  title?: string;
}

export interface ToolDef {
  name: string;
  tier: Tier;
  title: string;
  description: string;
  inputSchema: ZodRawShape;
  outputSchema?: ZodRawShape;
  annotations: ToolAnnotations;
  /**
   * Tool stores per-user state and needs a stable identity (API key). Checked
   * BEFORE the billing gate so an x402 pay-per-call user is never charged for
   * a call that would then be refused for lack of identity.
   */
  requiresSubject?: boolean;
  /** A premium tool that neither checks nor uses up the key's quota: it only manages what the key already owns. */
  unmetered?: boolean;
  /** Registered in local stdio mode only, never on the remote HTTP server. */
  localOnly?: boolean;
  /** Registered on the remote HTTP server only (it needs billing and x402). */
  remoteOnly?: boolean;
  /**
   * The tool is a purchase: always paid over x402 at this price, whatever keys
   * or quota the caller holds. `precheck` refuses a call that could not be
   * served, before any payment is reserved.
   */
  payOnly?: { priceUsdc: (ctx: ToolContext) => number; precheck?: (ctx: ToolContext) => void };
  run: (
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) => Promise<{
    summary: string;
    data: unknown;
    /** Runs after the payment has settled and before the result is returned: for what must not happen on an unpaid call. */
    onDelivered?: () => void;
    /** Runs when the call ends without delivering (payment refused, cancelled): drops what run prepared. */
    onUndelivered?: () => void;
    /** Quoted in errors and logs so a payment that went wrong can be matched to this call. */
    reference?: string;
  }>;
}

/**
 * Prefix premium descriptions with their access requirement.
 *
 * An agent picks a tool by reading its description. Without this, 16 of 25
 * tools look free, the agent picks one, and its first real call is a refusal —
 * which is where new users were being lost. Applied centrally so a tool cannot
 * be added later and silently miss the label.
 *
 * stdio never meters, so the label would be a lie there and is omitted.
 */
function describeFor(def: ToolDef, ctx: ToolContext): string {
  if (def.tier !== "premium" || ctx.mode !== "http") return def.description;
  if (def.unmetered) return `[Needs the API key that owns the alerts; not counted, works after it expires or runs out] ${def.description}`;
  const access =
    trialEligible(def) && ctx.billing?.trialCalls
      ? `${ctx.billing.trialCalls} trial calls a month without a key, then call hl_request_free_key for a free key, `
      : "needs an API key: call hl_request_free_key first for a free key, ";
  return `[PREMIUM — ${access}or pay per call via x402] ${def.description}`;
}

/** A keyless caller may try what only reads and belongs to nobody. */
function trialEligible(def: ToolDef): boolean {
  return def.tier === "premium" && def.annotations.readOnlyHint === true && !def.requiresSubject && !def.payOnly;
}

/** One queue lane per client: its key, or without one its network. */
function callContextFor(def: ToolDef, ctx: ToolContext, signal?: AbortSignal): CallContext {
  const lane =
    ctx.subject && ctx.subject !== "anon" ? ctx.subject : ctx.clientIp ? ipBucket(ctx.clientIp) : "local";
  // An order on its way must be seen through even if the client cancels the call; server-stdio stops a TWAP when it leaves.
  return def.tier === "trading" ? { lane } : { lane, signal };
}

/** Register a single tool onto the server, wrapping billing + error handling. */
export function registerTool(server: McpServer, def: ToolDef, ctx: ToolContext): void {
  server.registerTool(
    def.name,
    {
      title: def.title,
      description: describeFor(def, ctx),
      // A dropped `stopLoss` would leave an agent sure that its stop is in place.
      inputSchema: def.tier === "trading" ? z.strictObject(def.inputSchema) : def.inputSchema,
      // Declared loosely: SDK clients check errors and invoices against this schema
      // too, and would throw instead of returning them. The strict check of a
      // successful result is ours, below.
      ...(def.outputSchema ? { outputSchema: z.looseObject(def.outputSchema).partial() } : {}),
      annotations: { title: def.title, ...def.annotations },
    },
    // The SDK validates args against inputSchema before calling us.
    tracked(async (args: Record<string, unknown>, extra?: { signal?: AbortSignal; _meta?: Record<string, unknown> }) => {
      let charge: Charge | undefined;
      let undo: (() => void) | undefined;
      let reference: string | undefined;
      try {
        if (def.requiresSubject && ctx.keyRejected) {
          throw new ToolError(
            "auth_required",
            `Tool "${def.name}": the API key you sent is not valid (mistyped, replaced or revoked). ` +
              `Next step: check the key, or ${FREE_KEY_STEP}.`,
            { reason: "invalid_api_key", nextStep: `check the key, or ${FREE_KEY_STEP}` },
          );
        }
        if (def.requiresSubject && (!ctx.subject || ctx.subject === "anon")) {
          throw new ToolError(
            "auth_required",
            `Tool "${def.name}" stores per-user state and requires an API key (X-API-Key header). ` +
              `Next step: ${FREE_KEY_STEP}. Pay-per-call x402 has no stable identity, so it cannot own alerts.`,
            { reason: "no_api_key", nextStep: FREE_KEY_STEP },
          );
        }
        const payment = extra?._meta?.["x402/payment"];
        if (def.payOnly) {
          def.payOnly.precheck?.(ctx);
          charge = await ctx.authorize(def.name, { priceUsdc: def.payOnly.priceUsdc(ctx), payment });
        } else if (def.tier === "premium" && !def.unmetered) {
          charge = await ctx.authorize(def.name, { payment, trialEligible: trialEligible(def) });
        } else if (def.unmetered) {
          ctx.billing?.markKeyUsed?.(ctx.subject); // before run: reading events marks them delivered
        }
        const { summary, data, onDelivered, onUndelivered, reference: ref } = await runInCall(
          callContextFor(def, ctx, extra?.signal),
          () => def.run(args ?? {}, ctx),
        );
        undo = onUndelivered;
        reference = ref;
        // The SDK drops the response of a cancelled or disconnected request, so
        // charging for it would take money for a result nobody receives.
        if (extra?.signal?.aborted) throw cancelled();
        // Checked before settling: a client that validates would drop this answer
        // after paying for it.
        const valid = def.outputSchema && z.object(def.outputSchema).safeParse(data);
        if (valid && !valid.success) throw new Error(`result does not match its output schema: ${valid.error.message}`);
        // x402 settles only now that the tool has delivered; if settlement
        // fails, the result is withheld rather than given away.
        let receipt: SettlementResponse | undefined;
        try {
          receipt = await charge?.settle?.();
        } catch (err) {
          if (reference && err instanceof ToolError) {
            log.error("payment for a purchase did not settle", { tool: def.name, reference, code: err.code });
            throw new ToolError(err.code, `${err.message} Reference: ${reference}.`, { ...err.details, reference });
          }
          throw err;
        }
        undo = undefined; // paid: what run prepared is now the purchase
        try {
          onDelivered?.();
        } catch (err) {
          // The money has moved: say so, with enough for the operator to put it right.
          const ref = reference ?? randomBytes(4).toString("hex");
          log.error("tool could not finish after its payment settled", { tool: def.name, reference: ref, err: String(err) });
          throw new ToolError(
            "activation_failed",
            `Your payment was taken but ${def.name} could not finish. Open an issue with the time of the payment and ` +
              `this reference: ${ref}.`,
            { reference: ref },
          );
        }
        return {
          content: [{ type: "text" as const, text: charge?.notice ? `${summary}\n\n${charge.notice}` : summary }],
          structuredContent: data as Record<string, unknown>,
          ...(receipt ? { _meta: { "x402/payment-response": receipt } } : {}),
        };
      } catch (err) {
        // A call that delivered nothing must not use up the caller's quota or money.
        charge?.refund();
        undo?.();
        return toErrorResult(err, def.name);
      }
    }),
  );
}

function toErrorResult(err: unknown, toolName: string) {
  if (err instanceof ToolError) {
    // Upstream bodies and causes are third-party text; log them, return the status.
    const { bodyPreview, cause, ...details } = err.details ?? {};
    const payload = { error: err.code, message: err.message, ...details };
    log.warn("tool error", { tool: toolName, code: err.code, bodyPreview, cause });
    // An x402 invoice: v2 clients that read only text expect its JSON there first.
    const invoice = "accepts" in payload ? [{ type: "text" as const, text: JSON.stringify(payload) }] : [];
    return {
      content: [...invoice, { type: "text" as const, text: `${err.message}` }],
      structuredContent: payload,
      isError: true,
    };
  }
  // An unexpected error's text can carry paths, SQL or stack details: the client
  // gets an id to quote, the log keeps the text under the same id.
  const errorId = randomBytes(4).toString("hex");
  const message = err instanceof Error ? err.message : String(err);
  log.error("tool unexpected error", { tool: toolName, errorId, message });
  return {
    content: [{ type: "text" as const, text: `Internal error in ${toolName} (id ${errorId}).` }],
    structuredContent: { error: "internal_error", message: `Internal error (id ${errorId}).`, errorId },
    isError: true,
  };
}
