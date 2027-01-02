/**
 * Standing-alert engine. On a timer it evaluates every active alert against
 * fresh market context, records fired events (for the agent to poll) and a
 * signed signal (for the track record), respecting per-alert cooldowns. Also
 * periodically scores due signals against forward price.
 *
 * Runs in both entrypoints; degrades gracefully if Hyperliquid is unreachable.
 */
import type { HyperliquidClient } from "../core/hlClient.js";
import type { Warehouse } from "../store/warehouse.js";
import { scoreTolerangeMs, type ScoreSource, type SignalRow } from "../store/signalStore.js";
import type { SignalSigner } from "../signals/signer.js";
import { getMarketRows, dexOf, type MarketRow } from "../hl/markets.js";
import { fetchCohortAccounts, aggregateByCoin, type CohortAccount } from "../hl/whales.js";
import { resolveCohort } from "../hl/cohort.js";
import { latestPnl, pnlOverWindow } from "../smartmoney/calibration.js";
import { evaluateAlert, type EvalInputs } from "./evaluate.js";
import type { AlertRecord } from "./types.js";
import { overWalletLimit } from "./walletLimit.js";
import type { ToolContext } from "../tools/registry.js";
import { envNum } from "../core/env.js";
import { shortHash } from "../core/format.js";
import { log } from "../logger.js";
import { HOUSE_SUBJECT } from "./house.js";

const PRICE_NS = "alertPrice";

/**
 * How long past its horizon a signal may stay unscored before it is abandoned.
 * Hyperliquid's candle history is finite, so a signal that goes unpriced for
 * this long is never going to be priceable.
 */
const MAX_SCORING_LAG_MS = 7 * 86_400_000;

/** A little more than the ~30.4 days the perpMonth history spans. */
const PNL_MONTH_MS = 31 * 86_400_000;
const OUTCOME_RETRY_MS = 15 * 60_000;

/** Late signals priced per pass: each costs up to three candle requests. */
const MAX_LATE_PER_PASS = 20;
/** Finest first: the exchange keeps minute candles for days only, coarser ones for longer. */
const CANDLE_MINUTES = [1, 5, 15];
/** The exchange serves the latest 5,000 candles of an interval, so past this even the coarsest is gone. */
const CANDLE_REACH_MS = 5_000 * 15 * 60_000;

type Job = "prices" | "whales" | "scoring";
/** Notes a failure that did not end the job, for /healthz. */
type Report = (err: unknown) => void;

export class AlertEngine {
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;
  private readonly busy = new Set<Job>();
  private readonly errors = new Map<Job, string>();
  private lastTickAt: number | null = null;
  /** The latest market rows and when they were loaded: a whale flip is timed and priced by them. */
  private market: { at: number; byCoin: Map<string, MarketRow> } | undefined;
  /** Late signals no price was found for, and when to look again; without it they would block the ones behind them. */
  private readonly priceRetryAt = new Map<string, number>();

  constructor(
    private readonly hl: HyperliquidClient,
    private readonly store: Warehouse,
    private readonly signer: SignalSigner,
    /** Minimal ctx for cohort resolution (whale alerts). */
    private readonly ctxForCohort: ToolContext,
    /** Push a fired alert to its owner (Telegram), if configured. */
    private readonly notify?: (subject: string, message: string, payload: Record<string, unknown>) => void,
  ) {}

  start(period = envNum("ALERT_INTERVAL_SEC") * 1000): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), period);
    this.timer.unref?.();
    log.info("alert engine started", { periodMs: period });
  }

  /** Ends the timer and any whale sweep or scoring still going. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** When the last price pass finished and what failed in it or in the latest sweep, for /healthz: tick() swallows errors. */
  status(): { lastTickAt: number | null; lastTickError: string | null } {
    return { lastTickAt: this.lastTickAt, lastTickError: [...this.errors.values()][0] ?? null };
  }

  /**
   * One pass: price and funding alerts first, then the whale sweep and the
   * scoring. Those two can outlast the period, so each runs beside the next
   * pass's prices and never over itself. Exposed for manual poll/testing.
   * Returns the fired count, of the sweep it started included.
   */
  async tick(now = Date.now()): Promise<number> {
    const fired = await this.exclusive("prices", async (report) => {
      try {
        return await this.pricePass(now, report);
      } finally {
        this.lastTickAt = now;
      }
    });
    if (fired === undefined) return 0;
    const [whales] = await Promise.all([
      this.exclusive("whales", (report) => this.whalePass(report)),
      this.exclusive("scoring", async () => {
        await this.scoreDueSignals(now);
        // Needs neither alerts nor market rows, so it runs on a server without any.
        if (!this.stopped) await this.resolveDueScoreOutcomes(now);
      }),
    ]);
    return fired + (whales ?? 0);
  }

  /** Runs `work` unless its previous run is still going; undefined then, and when it failed. */
  private async exclusive<T>(job: Job, work: (report: Report) => Promise<T>): Promise<T | undefined> {
    if (this.busy.has(job)) return undefined;
    this.busy.add(job);
    let problem: string | undefined;
    const report: Report = (err) => {
      problem ??= err instanceof Error ? err.message : String(err);
    };
    try {
      return await work(report);
    } catch (err) {
      report(err);
      log.warn("alert engine pass failed", { job, err: problem });
      return undefined;
    } finally {
      if (problem === undefined) this.errors.delete(job);
      else this.errors.set(job, problem);
      this.busy.delete(job);
    }
  }

  private readableAlerts(): AlertRecord[] {
    return this.store.alerts.listActive().filter((a) => !a.broken);
  }

  private async pricePass(now: number, report: Report): Promise<number> {
    const alerts = this.readableAlerts();
    // Signals must keep getting scored even when every alert has been
    // deleted — otherwise the track record freezes. Only skip the network
    // round-trip when there is truly nothing to do.
    if (alerts.length > 0 || this.store.signals.dueForScoring(now).length > 0) {
      this.market = { at: now, byCoin: await this.loadMarkets(alerts) };
    }

    // Read again after the wait, and evaluated without another one: an alert
    // deleted (or moved to a new key) meanwhile must not fire as it was.
    const current = this.store.alerts.listActive();
    const broken = current.filter((a) => a.broken).map((a) => a.id);
    if (broken.length > 0) {
      log.warn("alerts with unreadable params skipped", { alertIds: broken });
      report(`${broken.length} alert(s) with unreadable params skipped`);
    }
    let fired = 0;
    for (const a of current) {
      if (!a.broken && a.type !== "whale_net_flip" && this.check(a, {}, report)) fired++;
    }
    return fired;
  }

  private async loadMarkets(alerts: AlertRecord[]): Promise<Map<string, MarketRow>> {
    const rows = await getMarketRows(this.hl);
    // Alerts on HIP-3 coins ("xyz:XYZ100") need their builder dex's market rows too.
    const alertDexs = new Set(alerts.flatMap((a) => (a.params.coin ? [dexOf(a.params.coin)] : [])).filter((d): d is string => !!d));
    for (const dex of alertDexs) {
      try {
        rows.push(...(await getMarketRows(this.hl, dex)));
      } catch (err) {
        log.warn("alert dex markets unavailable", { dex, err: String(err) });
      }
    }
    return new Map(rows.map((r) => [r.coin, r]));
  }

  /** Evaluate one alert and record it if it fired. Its failure stays its own: the others go on. */
  private check(a: AlertRecord, whale: Pick<EvalInputs, "whaleNetNtlUsd" | "whaleCohortKey">, report: Report): boolean {
    if (!this.market || this.stopped) return false;
    const { at: now, byCoin } = this.market;
    try {
      const m = a.params.coin ? byCoin.get(a.params.coin) : undefined;
      const inp: EvalInputs = { now, markPx: m?.markPx, fundingApr: m?.fundingApr, ...whale };
      if (a.type === "price_move" && a.params.coin) {
        if (m) this.store.snapshots.record(PRICE_NS, a.params.coin, { px: m.markPx }, now);
        const windowMs = (a.params.windowMinutes ?? 60) * 60_000;
        const prior = this.store.snapshots.nearest(PRICE_NS, a.params.coin, windowMs, windowMs * 0.5, now);
        inp.priorPx = prior ? (prior.value as { px: number }).px : undefined;
      }

      const res = evaluateAlert(a, inp);
      if (!res.fired || !res.message) {
        if (res.state !== undefined) this.store.alerts.updateState(a.id, res.state, a.lastFiredAt);
        return false;
      }
      // Held back by the cooldown: the state stays unwritten, so what is still true when it ends is still news.
      if (a.lastFiredAt && now - a.lastFiredAt < a.cooldownMinutes * 60_000) return false;

      const signature = res.signal && this.signer.sign(res.signal, now).signature;
      // The event before the state: a failure in between repeats it instead of losing it.
      this.store.alerts.recordFired(a.id, a.subject, now, res.message, { type: a.type, ...(res.signal ?? {}), signature });
      this.store.alerts.updateState(a.id, res.state ?? a.lastState, now);
      this.notify?.(a.subject, res.message, {
        alertId: a.id, type: a.type, message: res.message, at: now, ...(res.signal ?? {}), signature,
      });
      if (res.signal) {
        this.store.signals.record({
          type: res.signal.type,
          coin: res.signal.coin,
          direction: res.signal.direction,
          refPx: res.signal.refPx,
          horizonMinutes: 1440,
          signature,
          ts: now,
          origin: a.subject === HOUSE_SUBJECT ? "house" : "user",
        });
      }
      return true;
    } catch (err) {
      log.warn("alert failed", { alertId: a.id, err: String(err) });
      report(err);
      return false;
    }
  }

  /** Load every cohort's positions and evaluate its alerts as soon as they are in. */
  private async whalePass(report: Report): Promise<number> {
    // Alert ids per cohort and, in it, per dex their coins live on (undefined = main dex).
    const cohorts = new Map<string, { cohort: string[] | undefined; dexes: Map<string | undefined, Set<string>> }>();
    const alerts = this.readableAlerts().filter((a) => a.type === "whale_net_flip");
    const over = overWalletLimit(alerts);
    for (const a of alerts) {
      if (over.has(a.id)) continue;
      const key = whaleKey(a.params.cohort);
      const entry = cohorts.get(key) ?? { cohort: a.params.cohort, dexes: new Map<string | undefined, Set<string>>() };
      const dex = a.params.coin ? dexOf(a.params.coin) : undefined;
      const ids = entry.dexes.get(dex) ?? new Set<string>();
      entry.dexes.set(dex, ids.add(a.id));
      cohorts.set(key, entry);
    }
    const loaded = new Map<string, CohortAccount | undefined>();
    let fired = 0;
    for (const { cohort, dexes } of cohorts.values()) {
      try {
        const resolved = await resolveCohort(this.ctxForCohort, cohort, 100);
        const cohortKey = whaleKey(resolved.addresses);
        for (const [dex, ids] of dexes) {
          // A delisted dex must not stop the same cohort's alerts on other dexes.
          const accounts = await this.loadWallets(resolved.addresses, dex, loaded).catch((err: unknown) => {
            log.warn("whale alert dex failed", { dex, err: String(err) });
            return undefined;
          });
          // With every wallet already loaded nothing above really waits: let requests and price alerts in.
          await new Promise((resolve) => setImmediate(resolve));
          if (this.stopped) return fired;
          if (!accounts) continue;
          // A wallet that failed to load would read as an exit and could flip the
          // cohort's sign into a signed signal; skip this dex this tick instead.
          if (accounts.length < resolved.addresses.length) {
            log.warn("whale alert cohort incomplete; skipped this tick", {
              dex,
              fetched: accounts.length,
              requested: resolved.addresses.length,
            });
            continue;
          }
          const byCoin = aggregateByCoin(accounts);
          // Read again after the wait, these alerts only: what was deleted meanwhile must not fire.
          for (const a of this.store.alerts.listActive([...ids])) {
            const net = ids.has(a.id) && a.params.coin ? byCoin.get(a.params.coin) : undefined;
            if (net && this.check(a, { whaleNetNtlUsd: net.netNtlUsd, whaleCohortKey: cohortKey }, report)) fired++;
          }
        }
      } catch (err) {
        log.warn("whale alert cohort failed", { err: String(err) });
      }
    }
    return fired;
  }

  /** `addresses` on `dex`, each requested once per sweep however many cohorts share it; failed ones are left out. */
  private async loadWallets(
    addresses: string[],
    dex: string | undefined,
    loaded: Map<string, CohortAccount | undefined>,
  ): Promise<CohortAccount[]> {
    const keyOf = (address: string): string => `${address}|${dex ?? ""}`;
    const missing = addresses.filter((a) => !loaded.has(keyOf(a)));
    if (missing.length > 0) {
      const got = new Map((await fetchCohortAccounts(this.ctxForCohort, missing, dex)).map((c) => [c.address, c]));
      for (const a of missing) loaded.set(keyOf(a), got.get(a));
    }
    return addresses.flatMap((a) => loaded.get(keyOf(a)) ?? []);
  }

  /**
   * Fill in forward outcomes for score snapshots whose horizon has elapsed.
   *
   * The outcome is the wallet's all-time perp PnL now, less what the month's
   * history says it made after the window, less the all-time PnL stored with the
   * score. It is deposit-immune, unlike equity change, and complete, unlike fills,
   * and it reads the same whether the server was up at the end of the window or
   * weeks later. Bounded to a few wallets per tick so this never competes with
   * alert evaluation for the rate-limit budget.
   */
  private async resolveDueScoreOutcomes(now: number): Promise<void> {
    const due = this.store.scores.due(3, now);
    for (const snap of due) {
      const windowEnd = snap.ts + snap.horizonDays * 86_400_000;
      // Without a stored all-time PnL the month's history must span the whole window.
      const neededFrom = snap.allTimePnl === null ? snap.ts : windowEnd;
      const giveUp = (reason: string): void => {
        this.store.scores.abandon(snap.id);
        log.warn("score outcome abandoned", { address: snap.address, reason });
      };
      try {
        const periods = new Map(await this.hl.portfolio(snap.address));
        const month = periods.get("perpMonth")?.pnlHistory;
        if (!month?.length) throw new Error("no perpMonth history");
        // The month only slides forward: what has left it never comes back.
        if (month[0][0] > neededFrom) {
          giveUp("window no longer covered");
          continue;
        }
        let forwardPnl: number | null;
        if (snap.allTimePnl === null) {
          forwardPnl = pnlOverWindow(month, snap.ts, windowEnd);
        } else {
          const sinceEnd = pnlOverWindow(month, windowEnd, month[month.length - 1][0]);
          forwardPnl = sinceEnd === null ? null : latestPnl(periods.get("perpAllTime")) - sinceEnd - snap.allTimePnl;
        }
        if (forwardPnl === null || !Number.isFinite(forwardPnl)) throw new Error("PnL history does not cover the window");
        this.store.scores.setOutcome(snap.id, forwardPnl, now);
      } catch (err) {
        if (this.stopped) return; // cut off by the shutdown, not by the exchange
        // A failed request says nothing about the outcome, so the row waits for
        // its next turn until the month cannot reach back to it any more.
        if (now - neededFrom > PNL_MONTH_MS) giveUp(String(err));
        else {
          this.store.scores.defer(snap.id, now + OUTCOME_RETRY_MS);
          log.warn("score outcome resolution failed", { address: snap.address, err: String(err) });
        }
      }
    }
  }

  /**
   * Score signals whose horizon has elapsed, AT their horizon.
   *
   * Using the current tick price is only honest when the tick is on time. A
   * signal that came due while the process was down (or while Hyperliquid was
   * unreachable, since tick() swallows those errors) would otherwise be priced
   * days later, publishing an arbitrary multi-day move as its 24h forward
   * return. Late signals are therefore priced from the candle at their horizon;
   * if that price cannot be obtained, the signal is marked stale and excluded
   * from the track record rather than measured against the wrong moment.
   */
  private async scoreDueSignals(now: number): Promise<void> {
    const due = this.store.signals.dueForScoring(now);
    const dueAt = (s: SignalRow): number => s.ts + s.horizonMinutes * 60_000;
    const late: SignalRow[] = [];
    // The ones on time first: they need no request, and waiting would make them late.
    for (const s of due) {
      if (!(s.refPx > 0)) this.store.signals.markStale(s.id, now);
      else if (now - dueAt(s) > scoreTolerangeMs(s.horizonMinutes)) late.push(s);
      else this.setScore(s, this.market?.byCoin.get(s.coin)?.markPx, "live", now);
    }
    const ready = late.filter((s) => (this.priceRetryAt.get(s.id) ?? 0) <= now);
    for (const s of ready.slice(0, MAX_LATE_PER_PASS)) {
      const lagMs = now - dueAt(s);
      // Only give up once the horizon is far enough past that a price is
      // never going to arrive; otherwise leave it for a later pass.
      let giveUp = lagMs > MAX_SCORING_LAG_MS;
      let px: number | undefined;
      try {
        px = await this.priceAt(s.coin, dueAt(s));
      } catch (err) {
        // A failed request does not mean there is no price.
        giveUp = lagMs > CANDLE_REACH_MS;
        log.warn("historical price lookup failed", { coin: s.coin, at: dueAt(s), err: String(err) });
      }
      if (this.stopped) return;
      this.priceRetryAt.delete(s.id);
      if (this.setScore(s, px, "historical", now)) continue;
      if (giveUp) this.store.signals.markStale(s.id, now);
      else this.priceRetryAt.set(s.id, now + OUTCOME_RETRY_MS);
    }
  }

  private setScore(s: SignalRow, px: number | undefined, source: ScoreSource, now: number): boolean {
    if (px === undefined || !(px > 0)) return false;
    const raw = (px - s.refPx) / s.refPx;
    // Direction-adjusted forward return: a correct short on a drop scores positive.
    this.store.signals.setScore(s.id, px, s.direction === "short" ? -raw : raw, now, source);
    return true;
  }

  /**
   * Price at `at`, from the finest candle that covers it: its open or its close,
   * whichever is nearer in time. Undefined if there is none; a failed request throws.
   */
  private async priceAt(coin: string, at: number): Promise<number | undefined> {
    for (const minutes of CANDLE_MINUTES) {
      const span = minutes * 60_000;
      const candles = await this.hl.candles(coin, `${minutes}m`, at - 2 * span, at);
      const covering = Array.isArray(candles) ? candles.find((c) => c.t <= at && at < c.t + span) : undefined;
      if (!covering) continue;
      const px = Number(at - covering.t <= span / 2 ? covering.o : covering.c);
      if (Number.isFinite(px) && px > 0) return px;
    }
    return undefined;
  }
}

function whaleKey(cohort: string[] | undefined): string {
  if (!cohort || cohort.length === 0) return "env";
  return shortHash(cohort.slice().sort().join(","));
}
