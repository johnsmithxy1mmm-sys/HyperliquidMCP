/**
 * Background execution runner (stdio / local trading ONLY). Drives a planned
 * schedule of child orders through TradingService, attaching the builder code
 * to each. Live submission is gated (trading enabled + agent key + confirm);
 * otherwise plans stay in "planned" state as previews.
 *
 * Plans are kept in SQLite when a DB is given, so a restart still shows what a
 * plan sent. A plan the restart cut short comes back "interrupted" and is never
 * resumed: its remaining slices were timed for a market that has since moved.
 * Testnet-first — verify before mainnet.
 */
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { TradingService, OrderParams } from "../trading/exchange.js";
import type { ChildOrder } from "./plan.js";
import { CopyLedger } from "./copyLedger.js";
import { log } from "../logger.js";

export type PlanStatus = "planned" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface ChildResult {
  index: number;
  size: number;
  status: "pending" | "submitted" | "error";
  detail?: string;
}

export interface ExecutionPlan {
  id: string;
  kind: "twap" | "iceberg" | "mirror";
  coin: string;
  side: "buy" | "sell";
  status: PlanStatus;
  createdAt: number;
  children: ChildResult[];
  live: boolean;
  note?: string;
}

const INTERRUPTED_NOTE =
  "The server stopped before this plan finished; its pending slices were not sent and will not be. " +
  "A slice in flight at that moment may still have filled: check positions before re-running.";

// shortcut: a PID reused by an unrelated process hides that plan until it exits; store a boot id if that matters.
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Consecutive failed slices after which a live plan stops firing the rest. */
const MAX_CONSECUTIVE_CHILD_ERRORS = 3;

export class ExecutionRunner {
  /** Positions hl_copy_wallet opened. */
  readonly copied: CopyLedger;
  private readonly plans = new Map<string, ExecutionPlan>();
  private readonly timers = new Map<string, NodeJS.Timeout[]>();
  private readonly consecutiveErrors = new Map<string, number>();

  constructor(
    private readonly trading: TradingService,
    private readonly db?: Database.Database,
  ) {
    this.copied = new CopyLedger(db);
    if (!db) return;
    db.exec(`
      CREATE TABLE IF NOT EXISTS execution_plans (
        id         TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        owner_pid  INTEGER NOT NULL,
        plan       TEXT NOT NULL
      );
    `);
    const rows = db.prepare(`SELECT plan, owner_pid FROM execution_plans`).all() as Array<{ plan: string; owner_pid: number }>;
    for (const row of rows) {
      const plan = JSON.parse(row.plan) as ExecutionPlan;
      if (plan.status === "running") {
        // Another stdio server on the same DB is still sending it: not ours to touch.
        if (row.owner_pid !== process.pid && isAlive(row.owner_pid)) continue;
        // Its process died mid-plan.
        this.interrupt(plan);
      }
      this.plans.set(plan.id, plan);
    }
  }

  private save(plan: ExecutionPlan): void {
    // A failed write must not crash the process between two live slices.
    try {
      this.db
        ?.prepare(`INSERT OR REPLACE INTO execution_plans (id, created_at, owner_pid, plan) VALUES (?, ?, ?, ?)`)
        .run(plan.id, plan.createdAt, process.pid, JSON.stringify(plan));
    } catch (err) {
      log.warn("execution plan not saved", { plan: plan.id, err: String(err) });
    }
  }

  private interrupt(plan: ExecutionPlan): void {
    plan.status = "interrupted";
    plan.note = INTERRUPTED_NOTE;
    this.save(plan);
  }

  get(id: string): ExecutionPlan | undefined {
    return this.plans.get(id);
  }

  list(): ExecutionPlan[] {
    return [...this.plans.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  cancel(id: string): boolean {
    const plan = this.plans.get(id);
    if (!plan) return false;
    for (const t of this.timers.get(id) ?? []) clearTimeout(t);
    this.timers.delete(id);
    if (plan.status === "planned" || plan.status === "running") plan.status = "cancelled";
    this.save(plan);
    return true;
  }

  /**
   * Schedule a set of child orders. When live=false the plan is recorded as a
   * preview (no orders sent). When live=true each child fires at its offset.
   */
  schedule(args: {
    kind: ExecutionPlan["kind"];
    coin: string;
    isBuy: boolean;
    reduceOnly: boolean;
    children: ChildOrder[];
    live: boolean;
  }): ExecutionPlan {
    const id = randomUUID();
    const plan: ExecutionPlan = {
      id,
      kind: args.kind,
      coin: args.coin,
      side: args.isBuy ? "buy" : "sell",
      status: args.live ? "running" : "planned",
      createdAt: Date.now(),
      children: args.children.map((c) => ({ index: c.index, size: c.size, status: "pending" })),
      live: args.live,
    };
    this.plans.set(id, plan);
    this.save(plan);
    if (!args.live) return plan;

    const timers: NodeJS.Timeout[] = [];
    for (const child of args.children) {
      // Deliberately NOT unref'd. An unref'd timer lets the process exit with
      // child orders still pending, leaving a half-filled position and no
      // record of it — the plan lives only in memory. A live execution must
      // hold the process open until it finishes or is cancelled.
      timers.push(setTimeout(() => void this.fireChild(plan, child, args), child.atOffsetMs));
    }
    this.timers.set(id, timers);
    return plan;
  }

  private async fireChild(
    plan: ExecutionPlan,
    child: ChildOrder,
    args: { coin: string; isBuy: boolean; reduceOnly: boolean },
  ): Promise<void> {
    if (plan.status === "cancelled") return;
    // Look up by index property, not array position — robust to any planner
    // that filters/reorders children.
    const slot = plan.children.find((s) => s.index === child.index);
    if (!slot) return;
    const params: OrderParams = {
      coin: args.coin,
      isBuy: args.isBuy,
      sz: child.size,
      reduceOnly: args.reduceOnly,
      tif: "Ioc",
    };
    try {
      const res = await this.trading.placeOrder(params, { confirm: true, dryRun: false });
      slot.status = res.mode === "submitted" ? "submitted" : "error";
      slot.detail = res.mode === "submitted" ? undefined : res.reason;
    } catch (err) {
      slot.status = "error";
      slot.detail = err instanceof Error ? err.message : String(err);
      log.warn("execution child failed", { plan: plan.id, index: child.index, err: slot.detail });
    }
    // The same rejection (margin, blocked, bad market) usually repeats for
    // every slice; stop instead of firing the rest of the plan into it.
    const errors = slot.status === "error" ? (this.consecutiveErrors.get(plan.id) ?? 0) + 1 : 0;
    this.consecutiveErrors.set(plan.id, errors);
    if (errors >= MAX_CONSECUTIVE_CHILD_ERRORS && plan.status === "running") {
      this.cancel(plan.id);
      plan.status = "failed";
      this.save(plan);
      log.warn("execution plan stopped after consecutive failures", { plan: plan.id, errors });
      return;
    }
    // finalize when all children resolved
    if (plan.children.every((c) => c.status !== "pending")) {
      plan.status = plan.children.some((c) => c.status === "error") ? "failed" : "completed";
      // Release the handles so a finished plan no longer holds the process open.
      for (const t of this.timers.get(plan.id) ?? []) clearTimeout(t);
      this.timers.delete(plan.id);
    }
    this.save(plan);
  }

  /** Plans with child orders still scheduled. */
  pending(): ExecutionPlan[] {
    return [...this.plans.values()].filter(
      (p) => p.status === "running" && p.children.some((c) => c.status === "pending"),
    );
  }

  /**
   * Cancel every in-flight plan and report what was left unfilled.
   *
   * Called on shutdown: the already-submitted children are real positions on
   * the exchange, so the operator has to be told what the plan did NOT finish.
   * The plan is stored as interrupted, not cancelled: the user did not stop it.
   */
  cancelAllPending(): Array<{ id: string; coin: string; side: string; submitted: number; unfilled: number }> {
    const out = [];
    for (const plan of this.pending()) {
      const submitted = plan.children.filter((c) => c.status === "submitted").length;
      const unfilled = plan.children.filter((c) => c.status === "pending").length;
      this.cancel(plan.id);
      this.interrupt(plan);
      out.push({ id: plan.id, coin: plan.coin, side: plan.side, submitted, unfilled });
    }
    return out;
  }
}
