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
import { scoreTolerangeMs, type ScoreSource } from "../store/signalStore.js";
import type { SignalSigner } from "../signals/signer.js";
import { getMarketRows, dexOf } from "../hl/markets.js";
import { fetchCohortAccounts, aggregateByCoin } from "../hl/whales.js";
import { resolveCohort } from "../hl/cohort.js";
import { latestPnl, pnlOverWindow } from "../smartmoney/calibration.js";
import { evaluateAlert, type EvalInputs } from "./evaluate.js";
import type { ToolContext } from "../tools/registry.js";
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

export class AlertEngine {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private lastTickAt: number | null = null;
  private lastTickError: string | null = null;

  constructor(
    private readonly hl: HyperliquidClient,
    private readonly store: Warehouse,
    private readonly signer: SignalSigner,
    /** Minimal ctx for cohort resolution (whale alerts). */
    private readonly ctxForCohort: ToolContext,
    /** Push a fired alert to its owner (Telegram), if configured. */
    private readonly notify?: (subject: string, message: string, payload: Record<string, unknown>) => void,
  ) {}

  start(intervalMs = Number(process.env.ALERT_INTERVAL_SEC ?? 60) * 1000): void {
    if (this.timer) return;
    // NaN-safe: a malformed ALERT_INTERVAL_SEC must not become setInterval(NaN)
    // (which fires continuously — a busy loop).
    const safe = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : 60_000;
    const period = Math.max(15_000, safe);
    this.timer = setInterval(() => void this.tick(), period);
    this.timer.unref?.();
    log.info("alert engine started", { periodMs: period });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** When the last tick finished and why it failed, for /healthz: tick() swallows its errors. */
  status(): { lastTickAt: number | null; lastTickError: string | null } {
    return { lastTickAt: this.lastTickAt, lastTickError: this.lastTickError };
  }

  /** One evaluation pass. Exposed for manual poll/testing. Returns fired count. */
  async tick(now = Date.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      this.lastTickError = null;
      const alerts = this.store.alerts.listActive();
      // Signals must keep getting scored even when every alert has been
      // deleted — otherwise the track record freezes. Only skip the network
      // round-trip when there is truly nothing to do.
      const due = this.store.signals.dueForScoring(now);
      if (alerts.length === 0 && due.length === 0) {
        // Calibration outcomes need neither alerts nor market rows; skipping
        // them here froze every observation on a server with no alerts.
        await this.resolveDueScoreOutcomes(now);
        return 0;
      }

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
      const marketByCoin = new Map(rows.map((r) => [r.coin, r]));

      // Record price snapshots for coins under price_move alerts.
      for (const a of alerts) {
        if (a.type === "price_move" && a.params.coin) {
          const m = marketByCoin.get(a.params.coin);
          if (m) this.store.snapshots.record(PRICE_NS, a.params.coin, { px: m.markPx }, now);
        }
      }

      // Precompute whale net notional per (cohort,coin) once.
      const whaleNet = await this.computeWhaleNet(alerts, marketByCoin, now);

      let fired = 0;
      for (const a of alerts) {
        if (a.lastFiredAt && now - a.lastFiredAt < a.cooldownMinutes * 60_000) continue;
        const m = a.params.coin ? marketByCoin.get(a.params.coin) : undefined;
        const inp: EvalInputs = { now, markPx: m?.markPx, fundingApr: m?.fundingApr };

        if (a.type === "price_move" && a.params.coin) {
          const prior = this.store.snapshots.nearest(
            PRICE_NS,
            a.params.coin,
            (a.params.windowMinutes ?? 60) * 60_000,
            (a.params.windowMinutes ?? 60) * 60_000 * 0.5,
          );
          inp.priorPx = prior ? (prior.value as { px: number }).px : undefined;
        }
        if (a.type === "whale_net_flip" && a.params.coin) {
          const net = whaleNet.get(`${whaleKey(a.params.cohort)}:${a.params.coin}`);
          inp.whaleNetNtlUsd = net?.ntlUsd;
          inp.whaleCohortKey = net?.cohortKey;
        }

        const res = evaluateAlert(a, inp);
        if (res.state !== undefined || res.fired) {
          this.store.alerts.updateState(a.id, res.state ?? a.lastState, res.fired ? now : a.lastFiredAt);
        }
        if (res.fired && res.message) {
          fired++;
          let signature: string | undefined;
          if (res.signal) {
            const signed = this.signer.sign(res.signal, now);
            signature = signed.signature;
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
          this.notify?.(a.subject, res.message, {
            alertId: a.id, type: a.type, message: res.message, at: now, ...(res.signal ?? {}), signature,
          });
          this.store.alerts.recordFired(a.id, a.subject, now, res.message, {
            type: a.type,
            ...(res.signal ?? {}),
            signature,
          });
        }
      }

      await this.scoreDueSignals(marketByCoin, now);
      await this.resolveDueScoreOutcomes(now);
      return fired;
    } catch (err) {
      this.lastTickError = err instanceof Error ? err.message : String(err);
      log.warn("alert tick failed", { err: this.lastTickError });
      return 0;
    } finally {
      this.lastTickAt = now;
      this.running = false;
    }
  }

  private async computeWhaleNet(
    alerts: ReturnType<Warehouse["alerts"]["listActive"]>,
    marketByCoin: Map<string, { markPx: number }>,
    _now: number,
  ): Promise<Map<string, { ntlUsd: number; cohortKey: string }>> {
    const out = new Map<string, { ntlUsd: number; cohortKey: string }>();
    // Per cohort, only the dexes its alerts' coins live on (undefined = main dex).
    const cohorts = new Map<string, { cohort: string[] | undefined; dexes: Set<string | undefined> }>();
    for (const a of alerts) {
      if (a.type !== "whale_net_flip") continue;
      const key = whaleKey(a.params.cohort);
      const entry = cohorts.get(key) ?? { cohort: a.params.cohort, dexes: new Set<string | undefined>() };
      entry.dexes.add(a.params.coin ? dexOf(a.params.coin) : undefined);
      cohorts.set(key, entry);
    }
    for (const [key, { cohort, dexes }] of cohorts) {
      try {
        const resolved = await resolveCohort(this.ctxForCohort, cohort, 100);
        const cohortKey = whaleKey(resolved.addresses);
        for (const dex of dexes) {
          // A delisted dex must not stop the same cohort's alerts on other dexes.
          const accounts = await fetchCohortAccounts(this.ctxForCohort, resolved.addresses, dex).catch((err: unknown) => {
            log.warn("whale alert dex failed", { dex, err: String(err) });
            return undefined;
          });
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
          const agg = aggregateByCoin(accounts);
          for (const [coin, c] of agg) out.set(`${key}:${coin}`, { ntlUsd: c.netNtlUsd, cohortKey });
        }
      } catch (err) {
        log.warn("whale alert cohort failed", { err: String(err) });
      }
    }
    void marketByCoin;
    return out;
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
  private async scoreDueSignals(marketByCoin: Map<string, { markPx: number }>, now: number): Promise<void> {
    const due = this.store.signals.dueForScoring(now);
    for (const s of due) {
      if (!(s.refPx > 0)) {
        this.store.signals.markStale(s.id, now);
        continue;
      }
      const dueAt = s.ts + s.horizonMinutes * 60_000;
      const late = now - dueAt;

      let px: number | undefined;
      let source: ScoreSource = "live";
      if (late <= scoreTolerangeMs(s.horizonMinutes)) {
        px = marketByCoin.get(s.coin)?.markPx;
      } else {
        px = await this.priceAt(s.coin, dueAt);
        source = "historical";
      }

      if (px === undefined || !(px > 0)) {
        // Only give up once the horizon is far enough past that a price is
        // never going to arrive; otherwise leave it for the next tick.
        if (late > MAX_SCORING_LAG_MS) this.store.signals.markStale(s.id, now);
        continue;
      }
      const raw = (px - s.refPx) / s.refPx;
      // Direction-adjusted forward return: a correct short on a drop scores positive.
      const adj = s.direction === "short" ? -raw : raw;
      this.store.signals.setScore(s.id, px, adj, now, source);
    }
  }

  /** Close price of the 1m candle covering `at`, or undefined if unavailable. */
  private async priceAt(coin: string, at: number): Promise<number | undefined> {
    try {
      const candles = await this.hl.candles(coin, "1m", at - 5 * 60_000, at + 5 * 60_000);
      if (!Array.isArray(candles) || candles.length === 0) return undefined;
      // The candle whose open time is closest to (but not after) the horizon.
      let best: { t: number; c: string } | undefined;
      for (const c of candles) {
        if (c.t <= at && (best === undefined || c.t > best.t)) best = c;
      }
      const px = Number((best ?? candles[0]).c);
      return Number.isFinite(px) && px > 0 ? px : undefined;
    } catch (err) {
      log.warn("historical price lookup failed", { coin, at, err: String(err) });
      return undefined;
    }
  }
}

function whaleKey(cohort: string[] | undefined): string {
  if (!cohort || cohort.length === 0) return "env";
  return shortHash(cohort.slice().sort().join(","));
}
