/**
 * Billing service: turns a request's credentials (API key, x402 payment, client
 * IP) into an `authorize(toolName)` gate for premium tools.
 *
 * Order of checks: a payment that was sent decides the call; then the key (pro
 * unlimited, free by monthly quota); then, with no key at all, a trial call. On
 * denial, throws PaymentRequiredError carrying x402 requirements + upgrade
 * guidance so the agent knows exactly what to do.
 */
import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import type { Config } from "../config.js";
import { PaymentRequiredError, ToolError } from "../core/errors.js";
import {
  getDb,
  getKey,
  grantProKey,
  discardProKey,
  extendProKey,
  recordProPurchase,
  incrementUsage,
  decrementUsage,
  takeTrialCall,
  TRIAL_PREFIX,
  monthlyTotal,
  upsertKey,
  disableMissingBootstrapKeys,
  getFreeKeyGrant,
  countFreeKeyGrants,
  countNetworkGrants,
  fingerprintOf,
  markPaidCall,
  releaseIdleFreeKeys,
  recordFreeKeyGrant,
  type KeyRow,
} from "./db.js";
import type { KeyDataCounts } from "./keyData.js";
import { tierFor, FREE_KEY_STEP, TIERS, PRICING_URL, PRO_TERM_DAYS, type TierName } from "./tiers.js";
import { buildPaymentRequired, verifyPayment, type SettlementResponse } from "./x402.js";
import { ipBucket } from "../core/clientIp.js";
import { envNum } from "../core/env.js";
import { log } from "../logger.js";

export interface RequestAuth {
  apiKey?: string;
  /** The X-PAYMENT header (x402 v1). */
  xPayment?: string;
  /** Meters trial calls; stored only as a hash. Without it there are none. */
  clientIp?: string;
}

export interface AuthorizeOptions {
  /** The call is a purchase at this price: only a payment covers it. */
  priceUsdc?: number;
  /** `_meta["x402/payment"]` of the call (x402 v2); wins over the X-PAYMENT header. */
  payment?: unknown;
  /** The tool may be served as a trial call. */
  trialEligible?: boolean;
}

interface Charge {
  refund: () => void;
  settle?: () => Promise<SettlementResponse>;
  notice?: string;
}

type KeyProblem = "no_api_key" | "invalid_api_key" | "key_expired" | "quota_exhausted";

/** A Pro purchase worked out before payment; `commit` runs only after the payment has settled. */
export interface ProPurchasePlan {
  /** The new key's raw value: only for a new key (a renewal keeps its own). */
  rawKey?: string;
  renewed: boolean;
  /** The new end of the term, as it stands now (a renewal's final value comes from `commit`). */
  expiresAt: number;
  /** Records the purchase and applies a renewal; returns the key's final end. */
  commit(): number;
  /** The payment did not settle: drop what was prepared. */
  discard(): void;
  /** Quoted in the answer and the log, so a payment that went wrong can be matched to its purchase. */
  reference: string;
}

const DAY_MS = 86_400_000;

const INVALID_KEY = "the API key you sent is not valid (mistyped, replaced or revoked).";

/** Trial calls the whole server gives away in a month: IPs are cheap, our upstream budget is not. */
const MAX_TRIAL_CALLS_TOTAL = 5_000;

/** Ceiling on distinct self-serve fingerprints, so the grants table is bounded. */
const MAX_SELF_SERVE_KEYS = 5_000;

/** Of them, how many one IPv6 /48 may hold: a site gets 65,536 /64s, each a requester of its own. */
const MAX_KEYS_PER_NETWORK = 20;

/** One re-issue per requester per hour, so a request loop cannot churn keys and rows. */
const FREE_KEY_REISSUE_COOLDOWN_MS = 60 * 60_000;

export class BillingService {
  private readonly db: Database.Database;
  /** x402 is only operable with a payout address; otherwise it must stay off. */
  private readonly x402Ready: boolean;
  /** Premium calls a month for a caller without a key (HL_TRIAL_CALLS); 0 = none. */
  readonly trialCalls: number;

  constructor(private readonly config: Config) {
    this.db = getDb(config.dbPath);
    this.bootstrapKeysFromEnv();
    this.trialCalls = envNum("HL_TRIAL_CALLS");
    this.x402Ready = config.x402.enabled && Boolean(config.x402.payTo);
    if (config.x402.enabled && !this.x402Ready) {
      log.warn("x402 enabled but X402_PAY_TO is not set; x402 flow disabled (would pay to zero address)");
    }
  }

  /**
   * Sync env-provisioned keys (comma-separated raw keys) into SQLite.
   * The env is the source of truth for bootstrap keys: keys REMOVED from the
   * env are revoked (disabled) — otherwise a "revoked" key would keep working
   * forever from a previous startup's upsert.
   */
  private bootstrapKeysFromEnv(): void {
    const present: string[] = [];
    const provision = (raw: string | undefined, tier: TierName) => {
      for (const k of (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
        const h = this.hash(k);
        upsertKey(this.db, h, tier, `${tier}-bootstrap`);
        present.push(h);
      }
    };
    provision(process.env.HYPERSIGNAL_PRO_KEYS, "pro");
    provision(process.env.HYPERSIGNAL_FREE_KEYS, "free");
    // Both lists empty is far more likely a secret lost on redeploy than an
    // operator revoking every customer at once; keep the keys and say so.
    if (present.length === 0) {
      log.warn("HYPERSIGNAL_PRO_KEYS and HYPERSIGNAL_FREE_KEYS are both empty; bootstrap keys left as they were");
      return;
    }
    const revoked = disableMissingBootstrapKeys(this.db, present);
    if (revoked > 0) log.info("revoked bootstrap keys removed from env", { revoked });
  }

  private hash(rawKey: string): string {
    return createHash("sha256").update(rawKey).digest("hex");
  }

  private period(): string {
    const d = new Date();
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  }

  /**
   * Issue a self-serve free key to a client fingerprint (a hashed IP).
   *
   * Without this, the payment-required error advertises a free tier that has no
   * self-serve path — the requester is told the door is open and handed no key.
   *
   * Abuse bounds: exactly one ACTIVE free key per fingerprint (re-issuing
   * revokes the old one and carries its monthly usage across, so re-requesting
   * is not a quota reset), a cap per IPv6 network, plus a global ceiling on
   * distinct fingerprints so the table cannot be grown without limit.
   *
   * `presentedKeyHash` is the valid key the request itself carried, if any: only
   * the key being replaced hands its alerts and delivery settings to the new one.
   */
  issueFreeKey(
    fingerprint: string,
    now = Date.now(),
    opts: { presentedKeyHash?: string; network?: string } = {},
  ): { rawKey: string; monthlyPremiumCalls: number; reissued: boolean; carriedOver: KeyDataCounts | null } {
    // One transaction: a failed move must not leave a new key behind or the old one gone.
    const issue = this.db.transaction(() => {
      const prior = getFreeKeyGrant(this.db, fingerprint);
      if (prior && now - prior.grantedAt < FREE_KEY_REISSUE_COOLDOWN_MS) {
        const minutes = Math.ceil((prior.grantedAt + FREE_KEY_REISSUE_COOLDOWN_MS - now) / 60_000);
        throw new ToolError(
          "free_key_cooldown",
          `A free key was issued to you less than an hour ago. Use that key, or retry in ${minutes} min.`,
        );
      }
      if (!prior && opts.network && countNetworkGrants(this.db, opts.network) >= MAX_KEYS_PER_NETWORK) {
        throw new ToolError(
          "free_key_network_limit",
          `Your network (IPv6 /48) already holds ${MAX_KEYS_PER_NETWORK} free keys, the most one network can have. ` +
            `Use one of those keys, or get Pro: ${PRICING_URL}`,
        );
      }
      if (!prior && countFreeKeyGrants(this.db) >= MAX_SELF_SERVE_KEYS) {
        const released = releaseIdleFreeKeys(this.db, now);
        log.info("idle free keys released at the ceiling", { released });
        if (released === 0) {
          throw new ToolError(
            "free_keys_exhausted",
            `Self-serve free keys are exhausted (${MAX_SELF_SERVE_KEYS} issued). Contact the operator for a key.`,
          );
        }
      }
      const rawKey = `hs_free_${randomBytes(24).toString("base64url")}`;
      const keyHash = this.hash(rawKey);
      upsertKey(this.db, keyHash, "free", "self-serve");
      const { replaced, carriedOver } = recordFreeKeyGrant(this.db, fingerprint, keyHash, now, opts);
      log.info("self-serve free key issued", { reissued: replaced, grants: (prior?.grants ?? 0) + 1, carriedOver });
      return { rawKey, monthlyPremiumCalls: TIERS.free.monthlyPremiumCalls ?? 0, reissued: replaced, carriedOver };
    });
    return issue.immediate();
  }

  /** Premium calls already used this period by the key behind `fingerprint`. */
  freeKeyUsage(fingerprint: string): number | null {
    const grant = getFreeKeyGrant(this.db, fingerprint);
    return grant ? monthlyTotal(this.db, grant.keyHash, this.period()) : null;
  }

  /** An uncounted call is still use: without this a key that only reads its alerts would be released as idle. */
  markKeyUsed(keyHash: string): void {
    markPaidCall(this.db, keyHash);
  }

  /** Stable per-key owner id for per-subject resources (alerts). "anon" if no valid key. */
  subjectFor(auth: RequestAuth): string {
    if (!auth.apiKey) return "anon";
    const row = getKey(this.db, this.hash(auth.apiKey));
    return row && !row.disabled ? row.keyHash : "anon";
  }

  /**
   * Build a per-request authorize() closure. It returns what it charged: a key's
   * or trial's usage is counted now and refunded if the tool fails; an x402
   * payment is reserved now and settled only once the tool has delivered.
   */
  authorizerFor(auth: RequestAuth): (toolName: string, opts?: AuthorizeOptions) => Promise<Charge> {
    return async (toolName, opts = {}) => {
      const payment = opts.payment !== undefined ? opts.payment : auth.xPayment;
      // A purchase is paid for over x402, whatever keys or quota the caller holds.
      if (opts.priceUsdc !== undefined) {
        // Before any invoice: a mistyped key would otherwise be sold a new one instead of being renewed.
        if (auth.apiKey && this.subjectFor(auth) === "anon") {
          const nextStep = "check the key to renew it, or retry without a key to buy a new one";
          throw new ToolError("auth_required", `${toolName}: ${INVALID_KEY} Nothing was charged. Next step: ${nextStep}.`, {
            reason: "invalid_api_key",
            nextStep,
          });
        }
        return this.purchaseCharge(payment, toolName, opts.priceUsdc);
      }

      // A payment that was sent decides the call: quietly using the key or a
      // trial instead would hide from the payer that it was refused.
      if (payment !== undefined && this.x402Ready) {
        const paid = await this.paymentCharge(payment, toolName);
        if ("refund" in paid) {
          try {
            markPaidCall(this.db, this.subjectFor(auth));
          } catch (err) {
            paid.refund(); // not settled yet, so nothing is taken for a call that ends here
            throw err;
          }
          return paid;
        }
        const step = auth.apiKey ? "pay again, or retry without a payment to use your key" : FREE_KEY_STEP;
        throw this.refusal(toolName, `the payment was not accepted (${paid.reason}).`, step, paid.reason);
      }

      const keyRow = auth.apiKey ? getKey(this.db, this.hash(auth.apiKey)) : undefined;
      const period = this.period();
      const problem = this.keyProblem(auth.apiKey, keyRow, period);
      if (keyRow && !problem) {
        incrementUsage(this.db, keyRow.keyHash, period, toolName);
        const fingerprint = fingerprintOf(this.db, keyRow.keyHash);
        return {
          refund: () => {
            // A key replaced during the call took its count along to the new one.
            const moved = fingerprint !== undefined && !getKey(this.db, keyRow.keyHash);
            const holder = moved ? getFreeKeyGrant(this.db, fingerprint)?.keyHash : undefined;
            decrementUsage(this.db, holder ?? keyRow.keyHash, period, toolName);
          },
        };
      }

      const mayTry = Boolean(opts.trialEligible && auth.clientIp && this.trialCalls > 0);
      if (problem === "no_api_key" && mayTry && auth.clientIp) {
        const trialId = TRIAL_PREFIX + this.hash(ipBucket(auth.clientIp));
        const limits = { perCaller: this.trialCalls, total: MAX_TRIAL_CALLS_TOTAL };
        const used = takeTrialCall(this.db, trialId, period, toolName, limits);
        if (used !== undefined) {
          return {
            refund: () => decrementUsage(this.db, trialId, period, toolName),
            notice: `Trial call ${used} of ${this.trialCalls} this month, no key needed. To keep going, ${FREE_KEY_STEP}.`,
          };
        }
      }

      switch (problem) {
        case "key_expired": {
          const renew = `hl_buy_pro ($${TIERS.pro.priceUsdMonth} USDC for ${PRO_TERM_DAYS} more days)`;
          const ended = new Date(keyRow?.expiresAt ?? 0).toISOString().slice(0, 10);
          throw this.refusal(toolName, `your Pro key expired on ${ended}.`, `renew it with ${renew}`, problem);
        }
        case "quota_exhausted":
          // No free key here: a re-issued one carries this month's usage over.
          throw this.refusal(
            toolName,
            `this key's ${TIERS.free.monthlyPremiumCalls} free premium calls for the month are used up.`,
            "upgrade to Pro, or wait for the next calendar month (UTC)",
            problem,
          );
        case "invalid_api_key":
          throw this.refusal(toolName, INVALID_KEY, `check the key, or ${FREE_KEY_STEP}`, problem);
        default:
          throw this.refusal(
            toolName,
            mayTry ? "it needs an API key: this month's trial calls are used up." : "it needs an API key.",
            FREE_KEY_STEP,
            "no_api_key",
          );
      }
    };
  }

  /** Why the caller's key does not cover a premium call; undefined when it does. */
  private keyProblem(apiKey: string | undefined, row: KeyRow | undefined, period: string): KeyProblem | undefined {
    if (!apiKey) return "no_api_key";
    if (!row || row.disabled) return "invalid_api_key";
    if (row.expiresAt !== null && row.expiresAt <= Date.now()) return "key_expired";
    const allowance = tierFor(row.tier).monthlyPremiumCalls;
    // Pro (null) is unlimited, but still counted for analytics.
    return allowance === null || monthlyTotal(this.db, row.keyHash, period) < allowance ? undefined : "quota_exhausted";
  }

  /**
   * A refusal must carry a usable next step: advertising a free tier with no
   * way to obtain it is a dead end, and that is where every new user is lost.
   */
  private refusal(toolName: string, why: string, nextStep: string, reason: string | undefined): PaymentRequiredError {
    const { pricePerCallUsdc, asset, network } = this.config.x402;
    return new PaymentRequiredError(
      `Premium tool "${toolName}": ${why} Next step: ${nextStep}. ` +
        `Pro is unlimited at $${TIERS.pro.priceUsdMonth}/mo; how to get it: ${PRICING_URL}` +
        (this.x402Ready ? `. Or pay for this call alone over x402: ${pricePerCallUsdc} ${asset} on ${network}.` : ""),
      {
        ...(this.x402Ready ? buildPaymentRequired(this.config, toolName) : {}),
        toolName,
        reason,
        nextStep,
        tiers: TIERS,
      },
    );
  }

  /** Verify and reserve a payment; settled only once the tool has delivered. */
  private async paymentCharge(payment: unknown, toolName: string, priceUsdc?: number): Promise<Charge | { reason?: string }> {
    const requirements = buildPaymentRequired(this.config, toolName, priceUsdc).x402;
    const result = await verifyPayment(this.config, this.db, payment, requirements);
    if (result.reason === "payment_replayed") {
      // No invoice: its first settlement may have moved the money, and an
      // invoice here would have the client pay twice.
      throw new PaymentRequiredError(
        `${toolName}: this payment signature was already used, and its transfer may have gone through. ` +
          "Do not pay again for the same call.",
        { toolName, reason: result.reason },
      );
    }
    if (!result.ok || !result.charge) return { reason: result.reason };
    log.info("x402 payment verified and reserved", { toolName });
    const { charge } = result;
    return { refund: () => charge.release(), settle: () => charge.settle() };
  }

  /** The Pro price in USDC: the tier price unless the operator overrides it. */
  private proPriceUsdc(): number {
    return this.config.x402.proPriceUsdc ?? TIERS.pro.priceUsdMonth;
  }

  /** x402 charge for a purchase: reserved now, settled once the tool has delivered. */
  private async purchaseCharge(payment: unknown, toolName: string, priceUsdc: number): Promise<Charge> {
    if (!this.x402Ready) {
      throw new ToolError(
        "purchases_unavailable",
        `Buying Pro here needs x402 payments, which this server does not have switched on. How to get Pro: ${PRICING_URL}`,
      );
    }
    const paid = await this.paymentCharge(payment, toolName, priceUsdc);
    if ("refund" in paid) return paid;
    throw new PaymentRequiredError(
      `${toolName} costs ${priceUsdc} ${this.config.x402.asset} on ${this.config.x402.network}, paid over x402. ` +
        `Pay and retry with the payment in _meta["x402/payment"] (x402 v2) or the X-PAYMENT header (v1). How to pay: ${PRICING_URL}`,
      { ...buildPaymentRequired(this.config, toolName, priceUsdc), toolName, reason: paid.reason },
    );
  }

  /** Refuse, before any payment, a key a purchase cannot apply to (it never runs out, or the operator owns it). */
  assertProPurchasable(subject: string): void {
    const row = subject === "anon" ? undefined : getKey(this.db, subject);
    if (!row) return;
    // Judged by what the key is, not by its label: a hand-made key may carry any label.
    if (row.tier === "pro" && row.expiresAt === null) {
      throw new ToolError("already_unlimited", "This Pro key has no end date: there is nothing to buy.");
    }
    if (row.label?.endsWith("-bootstrap")) {
      throw new ToolError(
        "operator_key",
        `This key was issued by the operator and cannot be bought up. How to get Pro: ${PRICING_URL}`,
      );
    }
  }

  /**
   * Work out a Pro purchase for `subject` (a key hash, or "anon" for a new key).
   * A new key is stored now: its raw value leaves only in the result, which is
   * withheld if the payment does not settle, so an unsettled one stays unusable.
   * A renewal is applied by `commit`, after settlement: the old key is known to
   * the caller, so extending it earlier would hand out time for a failed payment.
   */
  planProPurchase(subject: string, now = Date.now()): ProPurchasePlan {
    const termMs = PRO_TERM_DAYS * DAY_MS;
    const amountAtomic = Math.round(this.proPriceUsdc() * 1_000_000);
    const row = subject === "anon" ? undefined : getKey(this.db, subject);
    const reference = randomBytes(4).toString("hex");
    // The bookkeeping row must never undo a purchase that has been paid for.
    const record = (keyHash: string, renewed: boolean) => {
      try {
        recordProPurchase(this.db, keyHash, PRO_TERM_DAYS, amountAtomic, renewed);
      } catch (err) {
        log.error("pro purchase not recorded", { reference, keyHash, err: String(err) });
      }
    };
    if (!row) {
      const rawKey = `hs_pro_${randomBytes(24).toString("base64url")}`;
      const keyHash = this.hash(rawKey);
      const expiresAt = now + termMs;
      grantProKey(this.db, keyHash, expiresAt);
      log.info("pro purchase pending", { reference, keyHash, renewed: false });
      return {
        rawKey,
        renewed: false,
        expiresAt,
        reference,
        commit: () => {
          record(keyHash, false);
          return expiresAt;
        },
        discard: () => discardProKey(this.db, keyHash),
      };
    }
    log.info("pro purchase pending", { reference, keyHash: row.keyHash, renewed: true });
    return {
      renewed: true,
      expiresAt: Math.max(now, row.expiresAt ?? 0) + termMs,
      reference,
      commit: () => {
        const end = extendProKey(this.db, row.keyHash, termMs);
        record(row.keyHash, true);
        return end;
      },
      discard: () => undefined,
    };
  }
}
