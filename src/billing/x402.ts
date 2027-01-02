/**
 * x402 (HTTP 402 Payment Required) support for pay-per-call premium access.
 * Structured to the x402 spec: a refusal carries `accepts[]` payment requirements;
 * the client retries with a payment we verify (via a configured facilitator) and
 * record for replay protection. Two formats are served: v2, sent in the call's
 * `_meta["x402/payment"]` (the MCP transport), and v1, sent in the `X-PAYMENT` header.
 *
 * Fail-closed: without a facilitator we cannot verify settlement, so payment is
 * treated as unverified (access denied) rather than fabricating success.
 */
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { Config } from "../config.js";
import { consumePaymentId, hasPaymentId, releasePaymentId } from "./db.js";
import { log } from "../logger.js";
import { PaymentRequiredError } from "../core/errors.js";

/** Base mainnet USDC (6 decimals). Override via X402_ASSET_ADDRESS if needed. */
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** Circle's USDC on Base Sepolia: the token for testing the whole payment flow. */
const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

export interface PaymentRequirements {
  x402Version: number;
  accepts: Array<{
    scheme: string;
    network: string;
    maxAmountRequired: string;
    resource: string;
    description: string;
    mimeType: string;
    payTo: string;
    maxTimeoutSeconds: number;
    asset: string;
    extra: Record<string, unknown>;
  }>;
}

/** The v2 `PaymentRequired` object, with the v1 requirements kept in `x402` for older clients. */
export interface PaymentRequiredV2 extends Record<string, unknown> {
  x402Version: 2;
  error: string;
  resource: { url: string; description: string; mimeType: string };
  accepts: Array<{
    scheme: string;
    /** CAIP-2 id, e.g. "eip155:8453". */
    network: string;
    amount: string;
    asset: string;
    payTo: string;
    maxTimeoutSeconds: number;
    extra: { name: unknown; version: unknown };
  }>;
  x402: PaymentRequirements;
}

/** What the facilitator reports about a settled payment; goes to the client as the receipt. */
export interface SettlementResponse {
  success: boolean;
  transaction: string;
  network: string;
  payer?: string;
}

const CAIP2_NETWORKS: Record<string, string> = { base: "eip155:8453", "base-sepolia": "eip155:84532" };

export function buildPaymentRequirements(
  config: Config,
  toolName: string,
  priceUsdc = config.x402.pricePerCallUsdc,
): PaymentRequirements {
  const priceAtomic = Math.max(0, Math.round(priceUsdc * 1_000_000)).toString();
  const asset = process.env.X402_ASSET_ADDRESS ?? (config.x402.network === "base-sepolia" ? BASE_SEPOLIA_USDC : BASE_USDC);
  return {
    x402Version: 1,
    accepts: [
      {
        scheme: "exact",
        network: config.x402.network,
        maxAmountRequired: priceAtomic,
        resource: `mcp://hypersignal/${toolName}`,
        description: `HyperSignal premium call: ${toolName}`,
        mimeType: "application/json",
        payTo: config.x402.payTo ?? "0x0000000000000000000000000000000000000000",
        maxTimeoutSeconds: 60,
        asset,
        // The EIP-712 domain of the token: standard x402 clients sign
        // transferWithAuthorization against it, so a wrong or missing name or
        // version makes every payment fail verification.
        extra: { name: eip712Name(config.x402.network), version: process.env.X402_EIP712_VERSION ?? "2", decimals: 6 },
      },
    ],
  };
}

export function buildPaymentRequired(config: Config, toolName: string, priceUsdc?: number): PaymentRequiredV2 {
  return toV2(buildPaymentRequirements(config, toolName, priceUsdc));
}

/** Derived from the v1 requirements, so both formats always ask for the same money. */
function toV2(v1: PaymentRequirements): PaymentRequiredV2 {
  const [req] = v1.accepts;
  return {
    x402Version: 2,
    error: "payment_required",
    resource: {
      url: req.resource.replace("mcp://hypersignal/", "mcp://tool/"),
      description: req.description,
      mimeType: req.mimeType,
    },
    accepts: [
      {
        scheme: req.scheme,
        network: CAIP2_NETWORKS[req.network] ?? req.network,
        amount: req.maxAmountRequired,
        asset: req.asset,
        payTo: req.payTo,
        maxTimeoutSeconds: req.maxTimeoutSeconds,
        extra: { name: req.extra.name, version: req.extra.version },
      },
    ],
    x402: v1,
  };
}

/** USDC's EIP-712 domain name: "USD Coin" on Base mainnet, "USDC" on Base Sepolia. */
function eip712Name(network: string): string {
  return process.env.X402_EIP712_NAME ?? (network === "base-sepolia" ? "USDC" : "USD Coin");
}

/**
 * A verified, reserved payment that has not been settled yet. Settled only once
 * the tool has delivered, so a call that fails costs the payer nothing.
 */
export interface X402Charge {
  /** Settle on-chain. Throws PaymentRequiredError when the payment did not settle. */
  settle(): Promise<SettlementResponse>;
  /** Free the reservation after a failed call, unless settlement may already have happened. */
  release(): void;
}

export interface VerifyResult {
  ok: boolean;
  reason?: string;
  charge?: X402Charge;
}

/**
 * A v2 PaymentPayload for the one thing we offer: an EIP-3009 `exact` transfer.
 * `from` and `nonce` are checked strictly because the replay key is built from them.
 */
const PaymentPayloadV2 = z.object({
  x402Version: z.literal(2),
  accepted: z.object({
    scheme: z.string(),
    network: z.string(),
    amount: z.string(),
    asset: z.string(),
    payTo: z.string(),
  }),
  payload: z.object({
    signature: z.string(),
    authorization: z.object({
      from: z.string().regex(/^0x[0-9a-f]{40}$/i),
      to: z.string(),
      value: z.string(),
      validAfter: z.string(),
      validBefore: z.string(),
      nonce: z.string().regex(/^0x[0-9a-f]{64}$/i),
    }),
  }),
});

type FacilitatorRequest = {
  x402Version: 1 | 2;
  paymentPayload: Record<string, unknown>;
  paymentRequirements: { network: string };
};

/** Turn either payment format into the facilitator's request, always on the server's own terms. */
function facilitatorRequest(
  payment: unknown,
  requirements: PaymentRequirements,
): { request: FacilitatorRequest } | { reason: string } {
  if (typeof payment === "string") {
    let payload: Record<string, unknown> | null = null;
    try {
      payload = JSON.parse(Buffer.from(payment, "base64").toString("utf8"));
    } catch {
      /* not JSON: refused below */
    }
    // A v2 payload here would skip the check of its `accepted` terms.
    if (payload?.x402Version !== 1) return { reason: "malformed_payment_header" };
    return { request: { x402Version: 1, paymentPayload: payload, paymentRequirements: requirements.accepts[0] } };
  }
  const parsed = PaymentPayloadV2.safeParse(payment);
  if (!parsed.success) return { reason: "malformed_payment" };
  const { resource, accepts } = toV2(requirements);
  const { accepted, payload } = parsed.data;
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  const agreed =
    accepted.scheme === accepts[0].scheme &&
    accepted.network === accepts[0].network &&
    accepted.amount === accepts[0].amount &&
    same(accepted.asset, accepts[0].asset) &&
    same(accepted.payTo, accepts[0].payTo);
  if (!agreed) return { reason: "payment_mismatch" };
  return {
    request: {
      x402Version: 2,
      paymentPayload: { x402Version: 2, resource, accepted: accepts[0], payload },
      paymentRequirements: accepts[0],
    },
  };
}

/**
 * Verify a payment: the X-PAYMENT header (a base64 string, v1) or the object
 * from `_meta["x402/payment"]` (v2). Asks the facilitator to verify it and
 * reserves the payment id to block replays. Settlement is left to the
 * returned charge.
 */
export async function verifyPayment(
  config: Config,
  db: Database.Database,
  payment: unknown,
  requirements: PaymentRequirements,
): Promise<VerifyResult> {
  if (payment === undefined) return { ok: false, reason: "missing_payment" };

  const read = facilitatorRequest(payment, requirements);
  if ("reason" in read) return { ok: false, reason: read.reason };
  const payload = read.request.paymentPayload;

  if (!config.x402.facilitatorUrl) {
    log.warn("x402 payment received but no facilitator configured; failing closed");
    return { ok: false, reason: "no_facilitator_configured" };
  }

  // Checked before the facilitator, which would call a settled payment invalid
  // for a reason of its own; the reservation below still decides a race.
  const reservationId = deriveId(payload);
  if (hasPaymentId(db, reservationId)) return { ok: false, reason: "payment_replayed" };

  const auth = authorizationOf(payload);
  // The tool runs between verify and settle; an authorization that expires
  // first can never settle, so the call would run for nothing.
  if (auth?.validBefore !== undefined && Number(auth.validBefore) * 1000 < Date.now() + EXPIRY_MARGIN_MS) {
    return { ok: false, reason: "authorization_expiring" };
  }
  // /verify checks each authorization's balance on its own, so one small
  // wallet could start any number of runs with distinct nonces before one
  // settles. Bound how many may be in flight per payer.
  const payer = typeof auth?.from === "string" ? auth.from.toLowerCase() : undefined;
  if (payer && (pendingByPayer.get(payer) ?? 0) >= MAX_PENDING_PER_PAYER) {
    return { ok: false, reason: "too_many_pending_payments" };
  }

  const base = config.x402.facilitatorUrl.replace(/\/$/, "");
  const body = JSON.stringify(read.request);

  try {
    const verifyRes = await postWithTimeout(`${base}/verify`, body, VERIFY_TIMEOUT_MS);
    const verifyBody = (verifyRes.body ?? {}) as { isValid?: boolean; invalidReason?: string };
    if (!verifyRes.ok || !verifyBody.isValid) {
      return { ok: false, reason: verifyBody.invalidReason ?? `verify_failed_${verifyRes.status}` };
    }

    // Reserve BEFORE settling. Settling first and checking for a replay
    // afterwards means a caller whose payload we have already seen gets charged
    // again and then refused — taking money for a call we do not serve.
    let fresh: boolean;
    try {
      fresh = consumePaymentId(db, reservationId);
    } catch (err) {
      // Nothing was settled, so the payer may simply retry.
      log.error("x402 payment could not be reserved", { err: String(err) });
      return { ok: false, reason: "server_storage_error" };
    }
    if (!fresh) return { ok: false, reason: "payment_replayed" };
    if (payer) pendingByPayer.set(payer, (pendingByPayer.get(payer) ?? 0) + 1);
    const receipt = { network: read.request.paymentRequirements.network, payer: typeof auth?.from === "string" ? auth.from : undefined };
    return { ok: true, charge: reservedCharge(db, base, body, reservationId, payer, requirements, receipt) };
  } catch (err) {
    log.warn("x402 verify error", { err: String(err) });
    return { ok: false, reason: "facilitator_unreachable" };
  }
}

/** An authorization must outlive the call by this much to be worth running. */
const EXPIRY_MARGIN_MS = 15_000;
/** Verified-but-unfinished payments one payer may hold at once. */
const MAX_PENDING_PER_PAYER = 3;
const VERIFY_TIMEOUT_MS = 10_000;
/** Settlement waits for the chain; Base can take longer than a verify. */
const SETTLE_TIMEOUT_MS = 30_000;
// shortcut: per-process count; a multi-instance deployment would need it in the shared DB.
const pendingByPayer = new Map<string, number>();

function reservedCharge(
  db: Database.Database,
  base: string,
  body: string,
  reservationId: string,
  payer: string | undefined,
  requirements: PaymentRequirements,
  /** Stands in for what the facilitator's settle answer leaves out. */
  receipt: { network: string; payer?: string },
): X402Charge {
  let state: "reserved" | "settled" | "unknown" | "released" = "reserved";
  const finish = (next: typeof state): void => {
    state = next;
    if (!payer) return;
    const left = (pendingByPayer.get(payer) ?? 1) - 1;
    if (left > 0) pendingByPayer.set(payer, left);
    else pendingByPayer.delete(payer);
  };
  const release = (): void => {
    if (state !== "reserved") return;
    releasePaymentId(db, reservationId);
    finish("released");
  };
  const unknownOutcome = (detail: Record<string, unknown>): never => {
    // The transfer may already be on-chain. Keep the reservation: releasing it
    // or re-running settle could charge twice.
    finish("unknown");
    log.warn("x402 settle outcome unknown; reservation kept", detail);
    throw new PaymentRequiredError(
      "Payment settlement could not be confirmed and may still complete. Do not pay again for this call.",
      { reason: "settlement_unconfirmed" },
    );
  };
  const settle = async (): Promise<SettlementResponse> => {
    let settleRes: { ok: boolean; status: number; body: unknown };
    try {
      settleRes = await postWithTimeout(`${base}/settle`, body, SETTLE_TIMEOUT_MS);
    } catch (err) {
      return unknownOutcome({ err: String(err) });
    }
    const settleBody = settleRes.body as Partial<SettlementResponse> | undefined;
    if (settleBody?.success === true) {
      finish("settled");
      log.info("x402 payment settled", { transaction: settleBody.transaction });
      return {
        success: true,
        transaction: settleBody.transaction ?? "",
        network: settleBody.network ?? receipt.network,
        payer: settleBody.payer ?? receipt.payer,
      };
    }
    // Only an explicit, parsed refusal with no transaction means nothing moved;
    // a gateway 5xx/429 or an unreadable body says nothing about the chain.
    if (settleBody?.success === false && !settleBody.transaction) {
      release();
      throw new PaymentRequiredError("Payment did not settle; it was not charged. Pay again to retry.", {
        ...toV2(requirements),
        reason: "settlement_failed",
      });
    }
    return unknownOutcome({ status: settleRes.status });
  };
  return { settle, release };
}

function authorizationOf(
  payload: Record<string, unknown>,
): { from?: unknown; nonce?: unknown; validBefore?: unknown } | undefined {
  return (payload.payload as { authorization?: { from?: unknown; nonce?: unknown; validBefore?: unknown } } | undefined)
    ?.authorization;
}

/**
 * Replay key for a payment: the EIP-3009 authorization's (from, nonce), which
 * the token contract itself treats as single-use. Hashing the serialized JSON
 * let one payment be re-encoded (key order, extra fields) into many distinct
 * ids, each passing /verify before the first settle landed.
 */
function deriveId(payload: Record<string, unknown>): string {
  const auth = authorizationOf(payload);
  if (typeof auth?.from === "string" && typeof auth?.nonce === "string") {
    return `eip3009:${auth.from.toLowerCase()}:${auth.nonce.toLowerCase()}`;
  }
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * Facilitator calls must never hang a request. The timeout covers the body
 * too: clearing it once headers arrive let a stalled body hang forever.
 * `body` is undefined when the response is not JSON.
 */
async function postWithTimeout(
  url: string,
  body: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return { ok: res.ok, status: res.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}
