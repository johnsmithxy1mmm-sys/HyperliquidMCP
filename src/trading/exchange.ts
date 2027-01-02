/**
 * Trading service (local/stdio only). Builds Hyperliquid Exchange actions with
 * the customer's builder code attached, previews them in dry-run by default,
 * and only submits when ALL gates pass: trading enabled + agent key present +
 * confirm=true. The remote HTTP server never constructs this (hard rule #2).
 */
import type { Config } from "../config.js";
import type { HyperliquidClient } from "../core/hlClient.js";
import { resolveMarket, dexOf, type MarketRow } from "../hl/markets.js";
import type { UserRole } from "../hl/types.js";
import { postJson } from "../core/http.js";
import { ToolError, UpstreamError } from "../core/errors.js";
import { isAddress, num, round } from "../core/format.js";
import { signL1Action, addressForKey, formatSize, formatPrice, feeRateToPercentString } from "./signing.js";
import { log } from "../logger.js";
import { randomBytes } from "node:crypto";

export interface OrderParams {
  coin: string;
  isBuy: boolean;
  sz: number;
  limitPx?: number; // omitted => market (IOC against a slippage-protected price)
  reduceOnly: boolean;
  tif: "Gtc" | "Ioc" | "Alo";
  slippageBps?: number; // for market orders
}

export interface ExecOptions {
  confirm: boolean;
  dryRun: boolean;
}

interface OrderWire {
  a: number;
  b: boolean;
  p: string;
  s: string;
  r: boolean;
  t: { limit: { tif: string } };
  /** Client order id: the only way to find the order when the answer to it is lost. */
  c: string;
}

/** What the exchange did with an order. */
export interface Fill {
  requestedSz: number;
  /** Null when the exchange did not say. */
  filledSz: number | null;
  avgPx: number | null;
  /** The order, or what is left of it, waits on the book. */
  resting: boolean;
}

export interface ExecResult {
  mode: "dry_run" | "submitted" | "blocked";
  reason?: string;
  action: unknown;
  builderAttached: { b: string; f: number } | null;
  agentAddress?: string;
  response?: unknown;
  /** Submitted orders only. */
  fill?: Fill;
  /** For a HIP-3 coin: the dex and asset id the order goes to. */
  hip3?: { dex: string; assetId: number; note: string };
}

const HIP3_NOTE =
  "Builder-deployed (HIP-3) market: its dex keeps its own collateral, and its deployer may charge up to 3x the usual fees.";

/** A HIP-3 dex margins from its own balance: say how to fund it when an order is refused for margin. */
function withHip3MarginHint(err: unknown): unknown {
  if (!(err instanceof ToolError) || err.code !== "order_rejected" || !/margin|collateral|balance/i.test(err.message)) return err;
  return new ToolError(
    err.code,
    `${err.message} HIP-3 dexes margin from their own balance: enable the unified account in the Hyperliquid app, ` +
      `or transfer collateral to this dex.`,
    err.details,
  );
}

const SLIPPAGE_BPS = 50;
/** Hyperliquid's own minimum for an order that is not reduce-only. */
export const MIN_ORDER_USD = 10;

/** The price a market order is sent at: as far from the mid as the slippage allows. */
export function marketOrderPx(market: MarketRow, isBuy: boolean, slippageBps = SLIPPAGE_BPS): number {
  const slip = slippageBps / 10_000;
  return (market.midPx ?? market.markPx) * (isBuy ? 1 + slip : 1 - slip);
}

/**
 * What an order may be worth when it fills. A sell limit far below the market still
 * fills at the market, so the mark counts when it is higher; a buy never pays above its price.
 */
export function orderNotionalUsd(market: MarketRow, isBuy: boolean, sz: number, px: number): number {
  return sz * (isBuy ? px : Math.max(px, market.markPx));
}

/** The same for a market order, at the very price it is sent at. */
export function marketOrderUsd(market: MarketRow, isBuy: boolean, sz: number): number {
  return orderNotionalUsd(market, isBuy, sz, Number(formatPrice(marketOrderPx(market, isBuy), market.szDecimals, true)));
}

export function assertTradable(market: MarketRow): void {
  if (market.isDelisted) {
    throw new ToolError("market_delisted", `${market.coin} is delisted on Hyperliquid and no longer trades.`, { coin: market.coin });
  }
}

/** Hints for a refusal the caller can do something about. */
function withBuilderHint(err: unknown): unknown {
  if (!(err instanceof ToolError) || !["order_rejected", "exchange_rejected"].includes(err.code) || !/builder/i.test(err.message)) return err;
  return new ToolError(
    err.code,
    `${err.message} Every order fails until the builder fee is approved once from the main wallet: ` +
      `see hl_approve_builder_fee_guide, or unset HL_BUILDER_ADDRESS.`,
    err.details,
  );
}

/** True when the exchange may have acted although no clear answer came. A 4xx (bad request, rate limit) is a clear no. */
function mayHaveLanded(err: unknown): boolean {
  if (!(err instanceof UpstreamError)) return false;
  const status = err.details?.status;
  return typeof status !== "number" || status >= 500 || status === 408;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Pauses before each look for an order whose answer was lost: it may take a moment to appear. */
const STATUS_DELAYS_MS = [500, 1_500, 3_000];

interface ExchangeApiResponse {
  status?: string;
  response?: { type?: string; data?: { statuses?: unknown[] } };
}

/**
 * Hyperliquid returns HTTP 200 even for REJECTED actions: either a top-level
 * `status: "err"`, or per-order `{ error: "..." }` entries inside
 * response.data.statuses. Treating any 200 as success would report "submitted"
 * for orders the exchange refused — so both layers are checked here.
 */
export function assertExchangeOk(raw: unknown): void {
  if (raw === null || typeof raw !== "object") {
    throw new UpstreamError("Empty or non-object response from the exchange endpoint.");
  }
  const r = raw as ExchangeApiResponse;
  if (r.status !== "ok" && r.status !== "err") {
    throw new UpstreamError("The exchange answered without saying whether it accepted the action.");
  }
  if (r.status === "err") {
    throw new ToolError("exchange_rejected", `Hyperliquid rejected the action: ${JSON.stringify(raw).slice(0, 300)}`);
  }
  const statuses = r.response?.data?.statuses ?? [];
  const errors = statuses
    .filter((s): s is { error: unknown } => typeof s === "object" && s !== null && "error" in s)
    .map((s) => String(s.error));
  if (errors.length > 0) {
    throw new ToolError("order_rejected", `Order rejected by Hyperliquid: ${errors.join("; ")}`, { errors });
  }
}

/** The fill in the exchange's answer to one order. */
function fillOf(raw: unknown, order: OrderWire): Fill {
  const status = (raw as ExchangeApiResponse).response?.data?.statuses?.[0] as
    | { filled?: { totalSz?: string; avgPx?: string }; resting?: unknown }
    | undefined;
  const requestedSz = Number(order.s);
  const filledSz = status?.filled?.totalSz === undefined ? null : num(status.filled.totalSz);
  return {
    requestedSz,
    filledSz,
    avgPx: status?.filled?.avgPx === undefined ? null : num(status.filled.avgPx),
    resting: Boolean(status?.resting) || (filledSz !== null && filledSz < requestedSz && order.t.limit.tif === "Gtc"),
  };
}

export class TradingService {
  private queue: Promise<unknown> = Promise.resolve();
  /** Last nonce issued — keeps nonces strictly increasing even within one ms. */
  private lastNonce = 0;

  constructor(
    private readonly config: Config,
    private readonly hl: HyperliquidClient,
    private readonly statusDelaysMs: readonly number[] = STATUS_DELAYS_MS,
  ) {}

  /**
   * Runs one read-then-trade at a time: two at once would both size their orders from the same positions.
   * shortcut: within this process only; two servers trading one account can still collide.
   */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private builder(): { b: string; f: number } | null {
    const addr = this.config.builder.address;
    if (!addr) return null;
    if (!isAddress(addr)) {
      throw new ToolError(
        "invalid_builder_address",
        `HL_BUILDER_ADDRESS "${addr}" is not a valid 0x address; fix the env var or unset it.`,
      );
    }
    return { b: addr.toLowerCase(), f: this.config.builder.feeTenthsBps };
  }

  private nextNonce(): number {
    const nonce = Math.max(Date.now(), this.lastNonce + 1);
    this.lastNonce = nonce;
    return nonce;
  }

  /**
   * Resolve a coin for an order with its exchange asset id. A HIP-3 coin's id is
   * 100000 + perp_dex_index * 10000 + index_in_meta: its in-dex index alone
   * would trade the main-dex asset that shares it.
   */
  private async tradableMarket(coin: string): Promise<{ market: MarketRow; asset: number; dex?: string }> {
    const market = await resolveMarket(this.hl, coin);
    const dex = dexOf(market.coin);
    if (!dex) return { market, asset: market.index };
    const dexIndex = (await this.hl.perpDexs()).findIndex((d) => d?.name === dex);
    if (dexIndex < 1) throw new ToolError("unknown_dex", `Perp dex "${dex}" is not listed.`, { coin: market.coin });
    return { market, asset: 100_000 + dexIndex * 10_000 + market.index, dex };
  }

  /** `newHip3Exposure`: the order would open on a HIP-3 dex. Closing and cancelling there need no switch. */
  canSubmit(newHip3Exposure: boolean): { ok: boolean; reason?: string } {
    if (!this.config.tradingEnabled) return { ok: false, reason: "trading_disabled (set HL_ENABLE_TRADING=true)" };
    if (!this.config.agentPrivateKey) return { ok: false, reason: "no_agent_key (set HL_AGENT_PRIVATE_KEY)" };
    if (newHip3Exposure && !this.config.hip3TradingEnabled) {
      return { ok: false, reason: "hip3_trading_disabled (set HL_ENABLE_HIP3_TRADING=true after a testnet run)" };
    }
    return { ok: true };
  }

  async placeOrder(params: OrderParams, opts: ExecOptions): Promise<ExecResult> {
    const { market, asset, dex } = await this.tradableMarket(params.coin);
    assertTradable(market);
    const isPerp = true;

    // Determine limit price. Market orders use IOC with a slippage-bounded price.
    const px = params.limitPx ?? marketOrderPx(market, params.isBuy, params.slippageBps);
    const tif = params.limitPx === undefined ? "Ioc" : params.tif;

    const order: OrderWire = {
      a: asset,
      b: params.isBuy,
      p: formatPrice(px, market.szDecimals, isPerp),
      s: formatSize(params.sz, market.szDecimals),
      r: params.reduceOnly,
      t: { limit: { tif } },
      c: `0x${randomBytes(16).toString("hex")}`,
    };

    // Reject orders that degrade to nonsense after wire formatting.
    if (!(Number(order.s) > 0)) {
      throw new ToolError(
        "size_too_small",
        `Size ${params.sz} rounds to 0 at ${market.szDecimals} size decimals for ${market.coin}. Increase the size.`,
        { coin: market.coin, szDecimals: market.szDecimals },
      );
    }
    if (!(Number(order.p) > 0)) {
      throw new ToolError("invalid_price", `Computed price "${order.p}" for ${market.coin} is not positive.`, {
        coin: market.coin,
      });
    }
    // Wire formatting (5 sig figs, decimal caps) must not silently move the
    // price: >1% drift means the requested price is incompatible with the
    // market's tick rules and would execute far from intent.
    if (Math.abs(Number(order.p) - px) / px > 0.01) {
      throw new ToolError(
        "price_precision_loss",
        `Price ${px} formats to ${order.p} under ${market.coin} tick rules (szDecimals=${market.szDecimals}); ` +
          `pick a price representable at this precision.`,
        { requested: px, formatted: order.p, szDecimals: market.szDecimals },
      );
    }

    // Operator cap, checked in preview too: confirm/dryRun come from the model,
    // so a prompt-injected agent must not be able to size an order freely.
    // Reduce-only is exempt so a position can always be closed.
    const notionalUsd = orderNotionalUsd(market, params.isBuy, Number(order.s), Number(order.p));
    if (!params.reduceOnly && notionalUsd > this.config.maxOrderNotionalUsd) {
      throw new ToolError(
        "order_too_large",
        `Order notional $${Math.round(notionalUsd)} exceeds the $${this.config.maxOrderNotionalUsd} per-order cap ` +
          `(HL_MAX_ORDER_NOTIONAL_USD). Reduce the size.`,
        { notionalUsd, capUsd: this.config.maxOrderNotionalUsd },
      );
    }
    if (!params.reduceOnly && notionalUsd < MIN_ORDER_USD) {
      throw new ToolError(
        "order_too_small",
        `Order notional $${round(notionalUsd, 2)} is below Hyperliquid's $${MIN_ORDER_USD} minimum. Increase the size.`,
        { notionalUsd, minUsd: MIN_ORDER_USD },
      );
    }

    const builder = this.builder();
    // Key order matters for msgpack determinism: type, orders, grouping, [builder].
    const action: Record<string, unknown> = { type: "order", orders: [order], grouping: "na" };
    if (builder) action.builder = builder;

    const hip3 = dex && { dex, assetId: asset, note: HIP3_NOTE };
    try {
      const result = await this.execute(action, builder, opts, { newHip3Exposure: Boolean(dex) && !params.reduceOnly, order });
      return hip3 ? { ...result, hip3 } : result;
    } catch (err) {
      const hinted = withBuilderHint(err);
      throw hip3 ? withHip3MarginHint(hinted) : hinted;
    }
  }

  async cancelOrder(coin: string, oid: number, opts: ExecOptions): Promise<ExecResult> {
    const { asset } = await this.tradableMarket(coin);
    const action = { type: "cancel", cancels: [{ a: asset, o: oid }] };
    return this.execute(action, null, opts);
  }

  /**
   * The account orders execute on and whose positions/equity to read:
   * HL_ACCOUNT_ADDRESS when the agent key is an API wallet, else the key's own
   * address. An API wallet only signs; querying it returns an empty account.
   */
  tradingAccount(): string | undefined {
    const configured = this.config.accountAddress;
    if (configured) {
      if (!isAddress(configured)) {
        throw new ToolError("bad_account_address", `HL_ACCOUNT_ADDRESS "${configured}" is not a 0x address.`);
      }
      return configured;
    }
    return this.config.agentPrivateKey ? addressForKey(this.config.agentPrivateKey) : undefined;
  }

  /**
   * The vaultAddress an action must carry to reach the trading account. Without
   * one an action goes to the account the key trades for, so that has to be the
   * account everything was sized from: otherwise positions never show up in what
   * is read, and every repeat adds to them.
   */
  private async vaultAddress(): Promise<string | null> {
    const signer = addressForKey(this.config.agentPrivateKey as string).toLowerCase();
    const account = (this.tradingAccount() ?? signer).toLowerCase();
    const wrong = (message: string): ToolError => new ToolError("bad_account_address", `${message} Nothing was sent.`);
    const [key, own] = await Promise.all([this.roleOf(signer), account === signer ? null : this.roleOf(account)]);
    const master = key.role === "agent" ? key.data?.user?.toLowerCase() : signer;
    if (!master) throw this.roleUnknown();
    if (!own) {
      if (master === account) return null;
      throw wrong(`HL_AGENT_PRIVATE_KEY is an API wallet: set HL_ACCOUNT_ADDRESS to the account it trades for, ${master}.`);
    }
    switch (own.role) {
      case "user":
        if (master === account) return null;
        throw wrong(`HL_ACCOUNT_ADDRESS is ${account}, but HL_AGENT_PRIVATE_KEY trades for ${master}.`);
      case "subAccount":
        if (own.data?.master && own.data.master.toLowerCase() !== master) {
          throw wrong(`HL_ACCOUNT_ADDRESS is a subaccount of ${own.data.master}, but HL_AGENT_PRIVATE_KEY trades for ${master}.`);
        }
        return account;
      case "vault":
        return account;
      case "agent":
        throw wrong("HL_ACCOUNT_ADDRESS is an API wallet, which only signs. Set it to the account the wallet trades for.");
      case "missing":
        throw wrong("HL_ACCOUNT_ADDRESS is not an account Hyperliquid knows. Check the address and HL_NETWORK.");
      default:
        throw this.roleUnknown();
    }
  }

  private async roleOf(address: string): Promise<UserRole> {
    try {
      const role = await this.hl.userRole(address);
      if (typeof role?.role === "string") return role;
    } catch (err) {
      log.warn("account role not read", { err: String(err) });
    }
    throw this.roleUnknown();
  }

  private roleUnknown(): ToolError {
    return new ToolError(
      "account_role_unknown",
      "Hyperliquid did not say what kind of account HL_ACCOUNT_ADDRESS is or whom HL_AGENT_PRIVATE_KEY trades for, so nothing was sent. Try again.",
    );
  }

  /** Close a position by submitting a reduce-only IOC market order for its full size. */
  async closePosition(coin: string, opts: ExecOptions, address?: string): Promise<ExecResult> {
    // A submitted order ALWAYS executes on the trading account, so sizing it
    // from a different address's position would send a wrong-sized order.
    // Foreign addresses are allowed for dry-run previews only.
    const account = this.tradingAccount();
    if (address && opts.confirm && !opts.dryRun && account) {
      if (address.toLowerCase() !== account.toLowerCase()) {
        throw new ToolError(
          "address_mismatch",
          `Submitting closes only the trading account's own positions (${account.slice(0, 10)}…). ` +
            `Omit 'address' to close your own position, or keep dryRun=true to preview another wallet.`,
          { tradingAccount: account, requestedAddress: address },
        );
      }
    }
    const who = address ?? account;
    if (!who) throw new ToolError("no_address", "Provide `address`, or set HL_AGENT_PRIVATE_KEY to infer it.");
    const { market } = await this.tradableMarket(coin);
    this.hl.forgetAccount(who);
    // A HIP-3 position lives in that dex's account, not the main one.
    const state = await this.hl.clearinghouseState(who, dexOf(market.coin));
    const pos = state.assetPositions.find((p) => p.position.coin === market.coin);
    const szi = pos ? Number(pos.position.szi) : 0;
    if (!pos || szi === 0) {
      throw new ToolError("no_position", `No open ${market.coin} position for ${who.slice(0, 8)}… to close.`);
    }
    return this.placeOrder(
      { coin: market.coin, isBuy: szi < 0, sz: Math.abs(szi), reduceOnly: true, tif: "Ioc" },
      opts,
    );
  }

  private async execute(
    action: Record<string, unknown>,
    builder: { b: string; f: number } | null,
    opts: ExecOptions,
    { newHip3Exposure = false, order }: { newHip3Exposure?: boolean; order?: OrderWire } = {},
  ): Promise<ExecResult> {
    // Dry-run (default) or unconfirmed => preview only, never signs or sends.
    if (opts.dryRun || !opts.confirm) {
      return {
        mode: "dry_run",
        reason: !opts.confirm ? "confirm_false" : "dry_run",
        action,
        builderAttached: builder,
      };
    }

    const gate = this.canSubmit(newHip3Exposure);
    if (!gate.ok) {
      return { mode: "blocked", reason: gate.reason, action, builderAttached: builder };
    }

    const vaultAddress = await this.vaultAddress();
    const nonce = this.nextNonce();
    const isMainnet = this.config.network === "mainnet";
    const signature = await signL1Action(this.config.agentPrivateKey as string, action, nonce, isMainnet, vaultAddress);
    const agentAddress = addressForKey(this.config.agentPrivateKey as string);

    const payload = { action, nonce, signature, vaultAddress };
    log.info("submitting exchange action", { type: action.type, agentAddress });
    const done = { mode: "submitted" as const, action, builderAttached: builder, agentAddress };
    try {
      const response = await postJson<unknown>(this.config.exchangeBaseUrl, payload, {
        timeoutMs: this.config.requestTimeoutMs,
        // NEVER retry submissions: a timeout may mean the order actually landed,
        // and a retry would double-submit. Its status is looked up instead.
        maxRetries: 0,
      });
      // 200 OK does NOT mean accepted — inspect the exchange's own status fields.
      assertExchangeOk(response);
      return { ...done, response, ...(order ? { fill: fillOf(response, order) } : {}) };
    } catch (err) {
      if (!mayHaveLanded(err)) throw err;
      log.warn("submission not confirmed", { type: action.type, cloid: order?.c, err: String(err) });
      if (!order) {
        throw new ToolError(
          "submission_unknown",
          "The exchange did not confirm the cancel, and it may have gone through. Check hl_get_open_orders; cancelling the same order again is safe.",
        );
      }
      return { ...done, ...(await this.findOrder(order)) };
    } finally {
      // Whoever looks at the account next must see what this did.
      const account = this.tradingAccount();
      if (account) this.hl.forgetAccount(account);
    }
  }

  /** What became of an order whose answer was lost. Throws unless the exchange knows the order and took it. */
  private async findOrder(order: OrderWire): Promise<{ response: unknown; fill: Fill }> {
    const account = this.tradingAccount() as string;
    for (const delay of this.statusDelaysMs) {
      await sleep(delay);
      const found = await this.hl.orderStatus(account, order.c).catch((err: unknown) => {
        log.warn("order status not read", { cloid: order.c, err: String(err) });
        return null;
      });
      if (found?.status !== "order" || !found.order) continue;
      const { status, order: known } = found.order;
      // `sz` is what is left of `origSz`.
      const gone = round(num(known.origSz) - num(known.sz), 8);
      const filledSz = status === "filled" && gone <= 0 ? num(known.origSz) : gone;
      if (/rejected$/i.test(status) && filledSz <= 0) {
        throw new ToolError("order_rejected", `Order rejected by Hyperliquid: ${status}`, { errors: [status], cloid: order.c });
      }
      return { response: found, fill: { requestedSz: Number(order.s), filledSz, avgPx: null, resting: status === "open" } };
    }
    throw new ToolError(
      "submission_unknown",
      `The exchange did not confirm the order, and it may have gone through or may still do so. Do not send it again before ` +
        `checking the positions (hl_get_account) and open orders (hl_get_open_orders) of ${account}. Client order id ${order.c}.`,
      { cloid: order.c, account },
    );
  }

  /** Read-only: the exact approveBuilderFee action payload the USER signs with their main wallet. */
  approveBuilderFeeGuide(): {
    action: Record<string, unknown>;
    maxFeeRate: string;
    builderAddress: string;
    endpoint: string;
    instructions: string[];
  } {
    const builder = this.builder();
    if (!builder) {
      throw new ToolError(
        "no_builder_configured",
        "No builder address configured. Set HL_BUILDER_ADDRESS to generate the approveBuilderFee payload.",
      );
    }
    // f is tenths-of-a-bp; percent string built exactly (no float artifacts).
    const maxFeeRate = feeRateToPercentString(builder.f);
    const mainnet = this.config.network === "mainnet";
    const action = {
      type: "approveBuilderFee",
      hyperliquidChain: mainnet ? "Mainnet" : "Testnet",
      // The chain the wallet signs on (Arbitrum); any chain is accepted.
      signatureChainId: mainnet ? "0xa4b1" : "0x66eee",
      maxFeeRate,
      builder: builder.b,
      nonce: this.nextNonce(),
    };
    return {
      action,
      maxFeeRate,
      builderAddress: builder.b,
      endpoint: this.config.exchangeBaseUrl,
      instructions: [
        `Approve builder ${builder.b} up to ${maxFeeRate} using your MAIN wallet (one-time).`,
        "Sign the approveBuilderFee action with your main account (not the agent wallet).",
        "This authorizes HyperSignal's builder code on your orders; you can revoke by re-approving 0%.",
        "Do this on the official Hyperliquid app or with your own signer — this tool never sees your main key.",
      ],
    };
  }
}
