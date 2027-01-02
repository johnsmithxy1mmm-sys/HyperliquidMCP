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
import { ToolError } from "../core/errors.js";
import { log } from "../logger.js";

/** "partial": it ran to the end, but not every slice is known to have filled whole. */
export type PlanStatus = "planned" | "running" | "completed" | "partial" | "failed" | "cancelled" | "interrupted";

export interface ChildResult {
  index: number;
  size: number;
  /** "submitted": filled whole. "unknown": sent, and nobody confirmed what became of it. */
  status: "pending" | "sending" | "submitted" | "partial" | "unknown" | "error";
  /** What the exchange said it filled. */
  filledSz?: number;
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

/** Consecutive failed or unconfirmed slices after which a live plan stops firing the rest. */
const MAX_CONSECUTIVE_CHILD_ERRORS = 3;

/** A slice later than this was held up by a sleeping machine, not by a slow answer: the plan stops. */
const MAX_SLICE_DELAY_MS = 30_000;
const LATE_NOTE =
  "A slice came due more than 30 s late (the computer slept, or the exchange took that long to answer), so the plan stopped: the slices left were timed for another market. " +
  "Check positions before starting a new one.";

/** A live plan of this process. */
interface Run {
  plan: ExecutionPlan;
  order: Omit<OrderParams, "sz" | "tif">;
  children: ChildOrder[];
  next: number;
  errors: number;
  /** When the last slice went out. */
  sentAt: number;
  timer?: NodeJS.Timeout;
}

export class ExecutionRunner {
  /** Positions hl_copy_wallet opened. */
  readonly copied: CopyLedger;
  /** Plans this process started; the others are read from the DB when asked for. */
  private readonly plans = new Map<string, ExecutionPlan>();
  private readonly runs = new Map<string, Run>();
  private readonly inFlight = new Set<Promise<void>>();
  private stopping = false;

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
      -- Apart from the plan: only its own process writes that row.
      CREATE TABLE IF NOT EXISTS execution_cancels (plan_id TEXT PRIMARY KEY);
    `);
    this.list(); // marks the plans whose process died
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

  private interrupt(plan: ExecutionPlan, note = INTERRUPTED_NOTE): void {
    plan.status = "interrupted";
    plan.note = note;
    this.save(plan);
  }

  /** A plan another process wrote, as it stands now. */
  private fromRow(row: { plan: string; owner_pid: number }): ExecutionPlan {
    const plan = JSON.parse(row.plan) as ExecutionPlan;
    if (row.owner_pid === process.pid || !isAlive(row.owner_pid)) {
      // Its process is gone: nobody will record what became of a slice it was sending.
      const lost = plan.children.filter((c) => c.status === "sending");
      for (const c of lost) c.status = "unknown";
      if (plan.status === "running") this.interrupt(plan);
      else if (lost.length > 0) this.save(plan);
    } else if (plan.status === "running" && this.cancelRequested(plan.id)) {
      plan.status = "cancelled"; // its process looks before every slice
    }
    return plan;
  }

  private cancelRequested(id: string): boolean {
    return this.db?.prepare(`SELECT 1 FROM execution_cancels WHERE plan_id = ?`).get(id) !== undefined;
  }

  get(id: string): ExecutionPlan | undefined {
    const own = this.plans.get(id);
    if (own) return own;
    const row = this.db?.prepare(`SELECT plan, owner_pid FROM execution_plans WHERE id = ?`).get(id);
    return row ? this.fromRow(row as { plan: string; owner_pid: number }) : undefined;
  }

  list(): ExecutionPlan[] {
    const rows = (this.db?.prepare(`SELECT id, plan, owner_pid FROM execution_plans`).all() ?? []) as Array<{
      id: string;
      plan: string;
      owner_pid: number;
    }>;
    const others = rows.filter((row) => !this.plans.has(row.id)).map((row) => this.fromRow(row));
    return [...this.plans.values(), ...others].sort((a, b) => b.createdAt - a.createdAt);
  }

  cancel(id: string): boolean {
    const plan = this.get(id);
    if (!plan) return false;
    if (!this.plans.has(id)) {
      if (plan.status === "running") this.db?.prepare(`INSERT OR IGNORE INTO execution_cancels (plan_id) VALUES (?)`).run(id);
      return true;
    }
    this.end(plan, plan.status === "planned" || plan.status === "running" ? "cancelled" : plan.status);
    return true;
  }

  /** No further slice of the plan goes out; one in flight still records its result. */
  private end(plan: ExecutionPlan, status: PlanStatus): void {
    clearTimeout(this.runs.get(plan.id)?.timer);
    this.runs.delete(plan.id);
    plan.status = status;
    this.save(plan);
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
    if (args.live && this.stopping) throw new ToolError("shutting_down", "The server is stopping; nothing was scheduled.");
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

    const { coin, isBuy, reduceOnly } = args;
    const run: Run = { plan, order: { coin, isBuy, reduceOnly }, children: args.children, next: 0, errors: 0, sentAt: 0 };
    this.runs.set(id, run);
    this.arm(run);
    return plan;
  }

  /** One timer at a time: after a sleep a timer per slice would fire them all at once. */
  private arm(run: Run): void {
    const offset = run.children[run.next].atOffsetMs;
    const gap = run.next > 0 ? offset - run.children[run.next - 1].atOffsetMs : 0;
    // A slice held up by a slow answer pushes the next one back: their distance is a limit, not a wish.
    const due = Math.max(run.plan.createdAt + offset, run.sentAt + gap);
    // Deliberately NOT unref'd: an unref'd timer lets the process exit with
    // child orders still pending. server-stdio stops the plans when the client leaves.
    run.timer = setTimeout(() => {
      const fired = this.fireNext(run, due).catch((err: unknown) => {
        log.error("execution plan stopped on an internal error", { plan: run.plan.id, err: String(err) });
        this.end(run.plan, "failed");
      });
      this.inFlight.add(fired);
      void fired.then(() => this.inFlight.delete(fired));
    }, Math.max(0, due - Date.now()));
  }

  private async fireNext(run: Run, due: number): Promise<void> {
    const { plan, children } = run;
    if (plan.status !== "running") return;
    if (Date.now() - due > MAX_SLICE_DELAY_MS) {
      plan.note = LATE_NOTE;
      this.end(plan, "interrupted");
      log.warn("execution plan stopped: slice late", { plan: plan.id, lateMs: Date.now() - due });
      return;
    }
    const child = children[run.next++];
    run.sentAt = Date.now();
    const slot = plan.children.find((s) => s.index === child.index) as ChildResult;
    // Saved before looking for a cancel: whoever cancels sees this slice as sent, or stops it.
    slot.status = "sending";
    this.save(plan);
    if (this.cancelRequested(plan.id)) {
      slot.status = "pending";
      this.end(plan, "cancelled");
      return;
    }
    const sent = await this.send(run.order, child.size);
    Object.assign(slot, sent);
    const failed = sent.status === "error" || sent.status === "unknown";
    if (failed) log.warn("execution child failed", { plan: plan.id, index: child.index, err: slot.detail });
    // Cancelled or interrupted while this slice was in flight: only its result is news.
    if ((plan.status as PlanStatus) !== "running") return this.save(plan);

    // The same rejection (margin, blocked, bad market) usually repeats for
    // every slice; stop instead of firing the rest of the plan into it.
    run.errors = failed ? run.errors + 1 : 0;
    if (run.errors >= MAX_CONSECUTIVE_CHILD_ERRORS) {
      this.end(plan, "failed");
      log.warn("execution plan stopped after consecutive failures", { plan: plan.id, errors: run.errors });
      return;
    }
    if (run.next < children.length) {
      this.save(plan);
      this.arm(run);
      return;
    }
    const all = plan.children.map((c) => c.status);
    this.end(plan, all.every((st) => st === "submitted") ? "completed" : all.every((st) => st === "error") ? "failed" : "partial");
  }

  private async send(order: Run["order"], sz: number): Promise<Pick<ChildResult, "status" | "filledSz" | "detail">> {
    try {
      const res = await this.trading.placeOrder({ ...order, sz, tif: "Ioc" }, { confirm: true, dryRun: false });
      if (res.mode !== "submitted") return { status: "error", detail: res.reason };
      if (!res.fill) return { status: "submitted" };
      const { filledSz } = res.fill;
      if (filledSz === null) return { status: "unknown", detail: "The exchange took the order but did not say how much it filled." };
      return { status: filledSz < sz ? "partial" : "submitted", filledSz };
    } catch (err) {
      const unknown = err instanceof ToolError && err.code === "submission_unknown";
      return { status: unknown ? "unknown" : "error", detail: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Plans with child orders still scheduled. */
  pending(): ExecutionPlan[] {
    return [...this.plans.values()].filter(
      (p) => p.status === "running" && p.children.some((c) => c.status === "pending"),
    );
  }

  /**
   * Stop every plan and report what was left unfilled; no live plan starts after this.
   *
   * Called on shutdown: the already-submitted children are real positions on
   * the exchange, so the operator has to be told what the plan did NOT finish.
   * The plan is stored as interrupted, not cancelled: the user did not stop it.
   */
  cancelAllPending(): Array<{ id: string; coin: string; side: string; submitted: number; inFlight: number; unfilled: number }> {
    this.stopping = true;
    return this.pending().map((plan) => {
      const count = (...statuses: Array<ChildResult["status"]>): number => plan.children.filter((c) => statuses.includes(c.status)).length;
      plan.note = INTERRUPTED_NOTE;
      this.end(plan, "interrupted");
      return {
        id: plan.id,
        coin: plan.coin,
        side: plan.side,
        submitted: count("submitted", "partial", "unknown"),
        inFlight: count("sending"),
        unfilled: count("pending"),
      };
    });
  }

  /** Resolves once the slices already sent have their result. */
  async settled(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled(this.inFlight);
  }
}
