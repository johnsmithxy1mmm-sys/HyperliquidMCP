import { z } from "zod";
import type { ToolDef, ToolContext } from "../registry.js";
import { ToolError } from "../../core/errors.js";
import { resolveMarket, getMarketRows, dexOf, type MarketRow } from "../../hl/markets.js";
import { accountEquityFor, type AccountEquity } from "../../hl/unifiedAccount.js";
import type { NormalizedPosition } from "../../hl/account.js";
import { assertAddress, round } from "../../core/format.js";
import { planTwap, planMirror, type MirrorOrder } from "../../execution/plan.js";
import { MIN_ORDER_USD, assertTradable, marketOrderUsd, type TradingService } from "../../trading/exchange.js";
import type { CopyLedger } from "../../execution/copyLedger.js";
import { log } from "../../logger.js";

const EXEC_DISCLAIMER =
  "⚠️ Executes REAL child orders on your agent wallet when confirm=true & dryRun=false (builder code attached). " +
  "Dry-run by default. Irreversible; not investment advice. Test on testnet first.";

function requireExecution(ctx: ToolContext) {
  if (!ctx.execution || !ctx.trading) {
    throw new ToolError("execution_unavailable", "Execution tools are only available in local stdio mode.");
  }
  return { execution: ctx.execution, trading: ctx.trading };
}

/** Closer together the slices are one big market order, which is what a TWAP is meant to avoid. */
const MIN_SLICE_GAP_S = 30;

export const twapOrder: ToolDef = {
  name: "hl_twap_order",
  tier: "trading",
  title: "TWAP execution",
  description:
    "Accumulate/reduce a position by slicing it into evenly-spaced child orders over a duration (TWAP), minimizing " +
    "market impact, with the builder code on every child. Dry-run returns the schedule; live schedules it and returns " +
    "a plan id (poll with hl_execution_status). The plan runs only while this client stays connected: if it " +
    "disconnects, the server stops or the computer sleeps through a slice, the slices already sent remain as positions, " +
    "the rest is never sent, and hl_execution_status shows the plan as interrupted. " +
    "HL_MAX_ORDER_NOTIONAL_USD caps the whole plan (not reduce-only ones), and slices are at least 30 seconds apart. " +
    EXEC_DISCLAIMER,
  inputSchema: {
    coin: z.string(),
    side: z.enum(["buy", "sell"]),
    totalSize: z.number().positive(),
    slices: z.number().int().min(1).max(200).default(10),
    durationMinutes: z.number().min(0).max(1440).default(30),
    reduceOnly: z.boolean().default(false),
    confirm: z.boolean().default(false),
    dryRun: z.boolean().default(true),
  },
  outputSchema: {
    mode: z.string(),
    planId: z.string().optional(),
    coin: z.string(),
    side: z.string(),
    children: z.array(z.record(z.string(), z.any())),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  run: async (args, ctx) => {
    const { execution, trading } = requireExecution(ctx);
    const market = await resolveMarket(ctx.hl, String(args.coin));
    assertTradable(market);
    const slices = args.slices as number;
    const children = planTwap({
      totalSize: args.totalSize as number,
      slices,
      durationMs: (args.durationMinutes as number) * 60_000,
      szDecimals: market.szDecimals,
    });
    if (children.length === 0) throw new ToolError("bad_plan", "TWAP produced no child orders; check totalSize/slices.");
    if (children.length < slices) {
      throw new ToolError(
        "bad_plan",
        `${args.totalSize} ${market.coin} is only ${children.length} lots at ${market.szDecimals} size decimals; ` +
          `use at most ${children.length} slices.`,
        { lots: children.length, szDecimals: market.szDecimals },
      );
    }
    const gapS = slices > 1 ? ((args.durationMinutes as number) * 60) / (slices - 1) : Infinity;
    if (gapS < MIN_SLICE_GAP_S) {
      throw new ToolError(
        "bad_plan",
        `${slices} slices over ${args.durationMinutes} minutes are ${round(gapS, 1)} s apart; they must be at least ${MIN_SLICE_GAP_S} seconds apart. ` +
          `Use fewer slices or a longer duration.`,
        { gapSeconds: round(gapS, 1), minGapSeconds: MIN_SLICE_GAP_S },
      );
    }
    // Each slice meets the limits of a single order at fire time; refuse now,
    // at the price it would be sent at, rather than mid-run. The cap holds for
    // the plan as a whole: slicing must not be a way around it.
    const isBuy = args.side === "buy";
    const planUsd = marketOrderUsd(market, isBuy, children.reduce((a, c) => a + c.size, 0));
    const sliceUsd = marketOrderUsd(market, isBuy, Math.min(...children.map((c) => c.size)));
    if (args.reduceOnly !== true && planUsd > ctx.config.maxOrderNotionalUsd) {
      throw new ToolError(
        "order_too_large",
        `The whole plan is ~$${Math.round(planUsd)}, above the $${ctx.config.maxOrderNotionalUsd} cap ` +
          `(HL_MAX_ORDER_NOTIONAL_USD). Use a smaller totalSize.`,
        { planNotionalUsd: planUsd, capUsd: ctx.config.maxOrderNotionalUsd },
      );
    }
    if (args.reduceOnly !== true && sliceUsd < MIN_ORDER_USD) {
      throw new ToolError(
        "order_too_small",
        `A slice is ~$${round(sliceUsd, 2)}, below Hyperliquid's $${MIN_ORDER_USD} minimum per order. Use fewer slices.`,
        { sliceNotionalUsd: sliceUsd, minUsd: MIN_ORDER_USD },
      );
    }

    const live = args.confirm === true && args.dryRun !== true;
    if (!live) {
      return {
        summary: `Dry-run TWAP: ${children.length} slices of ${market.coin} over ${args.durationMinutes}m. Set confirm=true & dryRun=false to run.`,
        data: { mode: "dry_run", coin: market.coin, side: String(args.side), children },
      };
    }
    // Say so now: a plan that cannot submit would report "scheduled" and then
    // fail every slice in the background.
    const gate = trading.canSubmit(Boolean(dexOf(market.coin)) && args.reduceOnly !== true);
    if (!gate.ok) {
      return {
        summary: `TWAP not scheduled: ${gate.reason}.`,
        data: { mode: "blocked", coin: market.coin, side: String(args.side), children },
      };
    }
    const plan = execution.schedule({
      kind: "twap",
      coin: market.coin,
      isBuy,
      reduceOnly: args.reduceOnly === true,
      children,
      live: true,
    });
    return {
      summary: `TWAP scheduled: ${children.length} slices of ${market.coin}. Poll hl_execution_status with planId ${plan.id.slice(0, 8)}….`,
      data: { mode: "scheduled", planId: plan.id, coin: market.coin, side: String(args.side), children: plan.children },
    };
  },
};

type SkipReason = "not_opened_by_copying" | "unconfirmed" | "delisted" | "below_minimum";

const SKIP_TEXT: Record<SkipReason, string> = {
  not_opened_by_copying: "not opened by copying, or changed by hand since",
  unconfirmed: "its last order was not confirmed and may still fill: try again in a minute",
  delisted: "delisted",
  below_minimum: `under the exchange's $${MIN_ORDER_USD} minimum or one lot`,
};

interface CopyPlan {
  orders: MirrorOrder[];
  skipped: Array<{ coin: string; reason: SkipReason }>;
}

const openPositions = (e: AccountEquity | null): NormalizedPosition[] => (e?.account.positions ?? []).filter((p) => p.szi !== 0);

/** The legs that bring copying's own positions in line with the source, those that shrink exposure first. */
function planCopy(args: {
  source: AccountEquity;
  mine: AccountEquity | null;
  myEquity: number;
  scale: number;
  markets: Map<string, MarketRow>;
  isCopied: (p: NormalizedPosition) => boolean;
  awaitsOrder: (coin: string, szi: number) => boolean;
}): CopyPlan {
  const { markets, scale } = args;
  const wanted = openPositions(args.source);
  const held = openPositions(args.mine);
  const skipped = new Map<string, SkipReason>();
  for (const p of held) if (!args.isCopied(p)) skipped.set(p.coin, "not_opened_by_copying");
  const size = new Map(held.map((p) => [p.coin, p.szi]));
  for (const p of [...wanted, ...held]) {
    if (!skipped.has(p.coin) && args.awaitsOrder(p.coin, size.get(p.coin) ?? 0)) skipped.set(p.coin, "unconfirmed");
    if (!skipped.has(p.coin) && markets.get(p.coin)?.isDelisted !== false) skipped.set(p.coin, "delisted");
  }

  const input = (positions: NormalizedPosition[]) =>
    positions
      .filter((p) => !skipped.has(p.coin))
      .map((p) => ({ coin: p.coin, szi: p.szi, markPx: (markets.get(p.coin) as MarketRow).markPx }));
  const mine = input(held);
  const orders = planMirror(input(wanted), args.myEquity, args.source.equity, scale, mine, (coin) => (markets.get(coin) as MarketRow).szDecimals)
    // The exchange takes an order below its minimum only to close a position whole.
    .filter((o) => o.desiredSzi === 0 || marketOrderUsd(markets.get(o.coin) as MarketRow, o.isBuy, o.size) >= MIN_ORDER_USD)
    .sort((a, b) => exposureChange(a) - exposureChange(b));
  // A held coin that is off by less than an order can be is as close as it gets; one never opened is a gap.
  for (const p of wanted) {
    const planned = orders.some((o) => o.coin === p.coin) || mine.some((m) => m.coin === p.coin);
    if (scale > 0 && !planned && !skipped.has(p.coin)) skipped.set(p.coin, "below_minimum");
  }
  return { orders, skipped: [...skipped].map(([coin, reason]) => ({ coin, reason })) };
}

/** USD a leg adds to the account's gross exposure; negative when it shrinks it. */
function exposureChange(o: MirrorOrder): number {
  return o.size === 0 ? 0 : ((Math.abs(o.desiredSzi) - Math.abs(o.currentSzi)) * o.deltaNotionalUsd) / o.size;
}

/** Sends the legs one by one; `room` is how much exposure they may add on the way, counting what earlier legs freed. */
async function submitCopy(
  trading: TradingService,
  copied: CopyLedger,
  ledgerKey: string,
  orders: MirrorOrder[],
  room: number,
): Promise<Array<Record<string, unknown>>> {
  const results: Array<Record<string, unknown>> = [];
  const remember = (write: () => void): void => {
    // The order is out by now: a failed write must not turn it into an error.
    try {
      write();
    } catch (err) {
      log.warn("copied position not recorded", { err: String(err) });
    }
  };
  let left = room;
  for (const o of orders) {
    const leg = { coin: o.coin, side: o.isBuy ? "buy" : "sell", size: o.size };
    const change = exposureChange(o);
    if (change > 0 && change > left + 0.01) {
      results.push({ ...leg, mode: "skipped", reason: "An earlier leg that had to shrink exposure first did not fill, so this one would exceed maxLeverage." });
      continue;
    }
    // One failed leg must not abort the batch: earlier legs are already on
    // the exchange, so every leg's outcome has to be reported.
    try {
      // Before sending: if the answer is lost, the position is still known as copying's.
      copied.set(ledgerKey, o.coin, o.currentSzi, o.desiredSzi);
      const res = await trading.placeOrder(
        { coin: o.coin, isBuy: o.isBuy, sz: o.size, reduceOnly: o.reduceOnly, tif: "Ioc" },
        { confirm: true, dryRun: false },
      );
      if (res.mode !== "submitted") {
        remember(() => copied.set(ledgerKey, o.coin, o.currentSzi));
        results.push({ ...leg, mode: res.mode, reason: res.reason });
        continue;
      }
      const filledSz = res.fill?.filledSz ?? null;
      if (filledSz === null) {
        left -= Math.max(0, change);
        results.push({ ...leg, filledSz, mode: "unknown", reason: "The exchange took the order but did not say how much it filled." });
      } else {
        const now = round(o.currentSzi + (o.isBuy ? filledSz : -filledSz), 8);
        remember(() => copied.set(ledgerKey, o.coin, now));
        left -= exposureChange({ ...o, desiredSzi: now });
        results.push({ ...leg, filledSz, mode: filledSz < o.size ? "partial" : "submitted" });
      }
    } catch (err) {
      const unknown = err instanceof ToolError && err.code === "submission_unknown";
      if (unknown) {
        left -= Math.max(0, change);
        remember(() => copied.awaitOrder(ledgerKey, o.coin, o.currentSzi));
      } else {
        remember(() => copied.set(ledgerKey, o.coin, o.currentSzi));
      }
      results.push({ ...leg, mode: unknown ? "unknown" : "error", reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

async function copyOnce(
  args: { targetAddress: string; myEquityUsd?: number; scale: number; maxLeverage: number; live: boolean },
  ctx: ToolContext,
): Promise<{ summary: string; data: Record<string, unknown> }> {
  const { execution, trading } = requireExecution(ctx);
  const { live, maxLeverage } = args;
  // The account the orders execute on (HL_ACCOUNT_ADDRESS for an API wallet):
  // the agent address itself holds nothing and reads as zero equity.
  const account = trading.tradingAccount()?.toLowerCase();
  // Submitting without knowing what we already hold would mirror the full
  // position again on every call. Refuse instead of guessing.
  if (live && !account) {
    throw new ToolError(
      "positions_unknown",
      "Cannot submit a copy without reading your current positions (needs HL_AGENT_PRIVATE_KEY). " +
        "Without them the mirror cannot be expressed as a delta and repeated calls would compound exposure.",
    );
  }
  if (account) ctx.hl.forgetAccount(account);
  const [source, mine, rows] = await Promise.all([
    accountEquityFor(ctx.hl, args.targetAddress),
    account ? accountEquityFor(ctx.hl, account) : null,
    getMarketRows(ctx.hl),
  ]);

  const myEquity = args.myEquityUsd ?? mine?.equity;
  if (myEquity === undefined) {
    throw new ToolError("no_equity", "Provide myEquityUsd, or set HL_AGENT_PRIVATE_KEY to infer your equity.");
  }
  if (live && mine && myEquity > Math.max(mine.equity, round(mine.equity, 2))) {
    // Sizing from a claimed equity larger than the real one turns a typo into
    // a massively over-leveraged order that the exchange will happily accept.
    throw new ToolError(
      "equity_overstated",
      `myEquityUsd ($${myEquity.toLocaleString()}) exceeds the agent wallet's real equity ` +
        `($${round(mine.equity, 2).toLocaleString()}). Refusing to size orders from an equity you do not have.`,
      { claimed: myEquity, actual: round(mine.equity, 2) },
    );
  }
  // A source without positions is followed out whatever the equity; one with positions needs both to scale by.
  if (openPositions(source).length > 0) {
    if (!(source.equity > 0)) {
      throw new ToolError("target_no_equity", "The target holds positions on no equity, so there is nothing to scale them by. Nothing was sent.");
    }
    if (!(myEquity > 0)) throw new ToolError("no_equity", "Your account has no equity to scale the target's positions to. Nothing was sent.");
  }

  const ledgerKey = `${ctx.config.network}:${account}`;
  const isCopied = (p: NormalizedPosition): boolean => execution.copied.owns(ledgerKey, p.coin, p.szi);
  const awaitsOrder = (coin: string, szi: number): boolean => execution.copied.awaitsOrder(ledgerKey, coin, szi);
  if (live) {
    // What was closed or reduced by hand is not copying's to grow back into,
    // and a position once mixed with the owner's stays theirs.
    const held = new Map(openPositions(mine).map((p) => [p.coin, p]));
    for (const coin of execution.copied.coins(ledgerKey)) {
      const p = held.get(coin);
      if (awaitsOrder(coin, p?.szi ?? 0)) continue;
      execution.copied.set(ledgerKey, coin, p && isCopied(p) ? p.szi : 0);
    }
  }
  const { orders, skipped } = planCopy({
    source, mine, myEquity, scale: args.scale, markets: new Map(rows.map((m) => [m.coin, m])), isCopied, awaitsOrder,
  });

  // Checked before anything is signed: what the account holds afterwards, the
  // owner's own positions included. A copy that only shrinks it always passes.
  // Every dex counts; they are read only when something opens, so that an unwind does not depend on them.
  const opens = orders.some((o) => exposureChange(o) > 0);
  const whole = mine && account && opens ? await accountEquityFor(ctx.hl, account, "all") : mine;
  const exposure = openPositions(whole).reduce((a, p) => a + Math.abs(p.positionValueUsd), 0);
  const added = orders.reduce((a, o) => a + exposureChange(o), 0);
  const capUsd = Math.max(myEquity, whole?.equity ?? 0) * maxLeverage;
  if (added > 0 && exposure + added > capUsd) {
    throw new ToolError(
      "risk_limit_exceeded",
      `After this copy the account would hold $${Math.round(exposure + added).toLocaleString()} of positions, your own included, above the ` +
        `$${Math.round(capUsd).toLocaleString()} cap (equity x maxLeverage ${maxLeverage}). Lower scale, or raise maxLeverage deliberately.`,
      { exposureUsd: round(exposure, 2), exposureAfterUsd: round(exposure + added, 2), capUsd: round(capUsd, 2), maxLeverage },
    );
  }

  const who = `${args.targetAddress.slice(0, 10)}…`;
  const deltaNotional = orders.reduce((a, o) => a + o.deltaNotionalUsd, 0);
  const alreadyInSync = orders.length === 0 && skipped.length === 0;
  const left = skipped.length > 0 ? ` Left alone: ${skipped.map((s) => `${s.coin} (${SKIP_TEXT[s.reason]})`).join(", ")}.` : "";
  const data = {
    targetEquityUsd: round(source.equity, 2),
    myEquityUsd: round(myEquity, 2),
    alreadyInSync,
    deltaNotionalUsd: round(deltaNotional, 2),
    orders,
    skipped,
  };
  if (orders.length === 0) {
    const state = alreadyInSync ? `already in sync with ${who}` : `nothing to trade to follow ${who}`;
    return {
      summary: `${live ? "Copy" : "Dry-run copy"}: ${state}; no orders needed.${left}`,
      data: { ...data, mode: live ? "noop" : "dry_run", ...(live ? { results: [] } : {}) },
    };
  }
  const traded = `$${Math.round(deltaNotional).toLocaleString()}`;
  if (!live) {
    return {
      summary:
        `Dry-run copy: ${orders.length} delta order(s), ${traded} traded, to match ${who} scaled to ` +
        `$${Math.round(myEquity).toLocaleString()}. Set confirm=true & dryRun=false to submit.${left}`,
      data: { ...data, mode: "dry_run" },
    };
  }
  const gate = trading.canSubmit(false);
  if (!gate.ok) {
    return { summary: `Nothing was sent: ${gate.reason}.${left}`, data: { ...data, mode: "blocked", reason: gate.reason } };
  }

  const results = await submitCopy(trading, execution.copied, ledgerKey, orders, Math.max(capUsd - exposure, added));
  const count = (mode: string): number => results.filter((r) => r.mode === mode).length;
  const rest = [["partial", "filled in part"], ["unknown", "not confirmed: check positions before repeating"], ["error", "refused"], ["skipped", "not sent"]]
    .filter(([mode]) => count(mode) > 0)
    .map(([mode, text]) => `, ${count(mode)} ${text}`)
    .join("");
  const sent = count("submitted") + count("partial") + count("unknown") > 0;
  return {
    summary: `Copy ${sent ? "submitted" : "failed"}: ${count("submitted")}/${orders.length} delta orders done${rest} (${traded} planned).${left}`,
    data: { ...data, mode: sent ? "submitted" : "failed", results },
  };
}

export const copyWallet: ToolDef = {
  name: "hl_copy_wallet",
  tier: "trading",
  title: "Copy-trade a wallet",
  description:
    "Bring your perp positioning into line with a target wallet's, scaled to your equity, using the builder code. " +
    "Orders are DELTAS against what you already hold, so calling this repeatedly keeps you in sync instead of " +
    "compounding the position: once matched, a repeat call submits nothing. Copied coins the target has exited are " +
    "unwound. Only positions this tool opened are touched: a coin you opened or added to yourself is left alone and " +
    "listed in `skipped`. Copy one wallet at a time: copying another unwinds the first one's coins. " +
    "maxLeverage (default 3x equity) bounds everything the account holds afterwards, before anything is signed. " +
    "Each leg also meets HL_MAX_ORDER_NOTIONAL_USD. A leg reported `unknown` may have filled: look at the account, " +
    "or call again, which reads it anew. Dry-run returns the plan; live submits it. " +
    EXEC_DISCLAIMER,
  inputSchema: {
    targetAddress: z.string().describe("Wallet to copy (0x)."),
    scale: z.number().min(0).max(10).default(1).describe("Exposure multiple relative to equity-proportional mirror."),
    myEquityUsd: z
      .number()
      .min(0)
      .optional()
      .describe(
        "Override your equity; else inferred from the agent wallet. When submitting, this may not exceed the " +
          "agent wallet's real equity.",
      ),
    maxLeverage: z
      .number()
      .min(0.1)
      .max(20)
      .default(3)
      .describe("Risk cap: after the copy, all positions of the account, your own included, may not exceed its equity x this."),
    confirm: z.boolean().default(false),
    dryRun: z.boolean().default(true),
  },
  outputSchema: {
    mode: z.string(),
    reason: z.string().optional(),
    targetEquityUsd: z.number(),
    myEquityUsd: z.number(),
    alreadyInSync: z.boolean(),
    deltaNotionalUsd: z.number(),
    orders: z.array(z.record(z.string(), z.any())),
    skipped: z.array(z.object({ coin: z.string(), reason: z.string() })),
    results: z.array(z.record(z.string(), z.any())).optional(),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  run: async (args, ctx) => {
    const { trading } = requireExecution(ctx);
    const targetAddress = assertAddress(String(args.targetAddress));
    const live = args.confirm === true && args.dryRun !== true;
    const copy = () =>
      copyOnce(
        {
          targetAddress,
          myEquityUsd: args.myEquityUsd as number | undefined,
          scale: (args.scale as number | undefined) ?? 1,
          maxLeverage: (args.maxLeverage as number | undefined) ?? 3,
          live,
        },
        ctx,
      );
    return live ? trading.exclusive(copy) : copy();
  },
};

export const executionStatus: ToolDef = {
  name: "hl_execution_status",
  tier: "trading",
  title: "Execution status",
  description:
    "Status of TWAP/execution plans, those of other local servers on the same database included. Each child is pending, " +
    "sending, submitted (filled whole), partial (see filledSz), unknown (sent but not confirmed: check positions) or " +
    "error. Pass planId for one plan, or omit to list all.",
  inputSchema: { planId: z.string().optional() },
  outputSchema: { plans: z.array(z.record(z.string(), z.any())) },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: async (args, ctx) => {
    const { execution } = requireExecution(ctx);
    if (args.planId) {
      const plan = execution.get(String(args.planId));
      if (!plan) throw new ToolError("not_found", `No execution plan ${args.planId}.`);
      return { summary: `Plan ${plan.id.slice(0, 8)}…: ${plan.status}.`, data: { plans: [plan] } };
    }
    const plans = execution.list();
    return { summary: `${plans.length} execution plan(s).`, data: { plans } };
  },
};

export const cancelExecution: ToolDef = {
  name: "hl_cancel_execution",
  tier: "trading",
  title: "Cancel execution plan",
  description:
    "Stop a running TWAP/execution plan: slices not yet fired are dropped. Slices already submitted, and one in flight, " +
    "stay on the exchange; close them with hl_close_position if needed.",
  inputSchema: { planId: z.string() },
  outputSchema: {
    planId: z.string(),
    status: z.string(),
    submitted: z.number(),
    inFlight: z.number(),
    unknown: z.number(),
    dropped: z.number(),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  run: async (args, ctx) => {
    const { execution } = requireExecution(ctx);
    const planId = String(args.planId);
    if (!execution.cancel(planId)) throw new ToolError("not_found", `No execution plan ${planId}.`);
    const plan = execution.get(planId);
    const count = (...statuses: string[]): number => plan?.children.filter((c) => statuses.includes(c.status)).length ?? 0;
    const submitted = count("submitted", "partial");
    const inFlight = count("sending");
    const unknown = count("unknown");
    const dropped = count("pending");
    return {
      summary:
        `Plan ${planId.slice(0, 8)}…: ${plan?.status}. ${submitted} slice(s) already submitted, ${dropped} dropped.` +
        (inFlight > 0 ? ` ${inFlight} in flight: it may still fill, see hl_execution_status.` : "") +
        (unknown > 0 ? ` ${unknown} not confirmed: check positions.` : ""),
      data: { planId, status: plan?.status ?? "unknown", submitted, inFlight, unknown, dropped },
    };
  },
};
