/** A stand-in Hyperliquid that keeps accounts and fills orders, behind the real client and the real trading service. */
import type { Config } from "../src/config.js";
import { HyperliquidClient } from "../src/core/hlClient.js";
import { addressForKey } from "../src/trading/signing.js";
import { TradingService } from "../src/trading/exchange.js";
import { fakeNetwork, market, meta, type Body } from "./fake-exchange.js";

export const AGENT_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // Hardhat #0 (test-only)
export const AGENT = addressForKey(AGENT_KEY).toLowerCase();
export const ME = `0x${"1".repeat(40)}`;
export const WHALE = `0x${"2".repeat(40)}`;

export interface FakeAccount {
  /** Perp account value. */
  equity: number;
  positions: Record<string, number>;
  role?: unknown;
  mode?: string;
  /** USDC in spot: the capital of a unified account. */
  spotUsdc?: number;
}

export type Submit = (order: Body, apply: (size?: number) => Body) => unknown;

interface Options {
  accounts?: Record<string, FakeAccount>;
  coins?: Array<ReturnType<typeof market>>;
  config?: Partial<Config>;
  /** Builder dexes, all with one market "<dex>:AAA" at $100. */
  dexs?: string[];
}

export interface Venue {
  hl: HyperliquidClient;
  config: Config;
  trading: TradingService;
  accounts: Record<string, FakeAccount>;
  /** Bodies posted to the exchange endpoint. */
  submitted: Body[];
  /** Everything asked of the Info endpoint. */
  asked: Body[];
  /** Replaces how an order is answered; `apply(size)` fills it and returns the exchange's own answer. */
  onOrder?: Submit;
  /** Replaces the answer of an Info request; undefined keeps the usual one. */
  onInfo?: (body: Body) => unknown;
}

export const ok = (status: unknown): Body => ({ status: "ok", response: { type: "order", data: { statuses: [status] } } });

/** BTC at $50,000 (5 size decimals), ETH at $2,000 (4), LIT at $20 (0), DEAD delisted. */
export const COINS = [
  market("BTC", "50000"), market("ETH", "2000"), market("LIT", "20"), market("DEAD", "50", { isDelisted: true }),
].map(([m, c], i) => [{ ...m, szDecimals: [5, 4, 0, 2][i] }, c] as ReturnType<typeof market>);

export function venue(options: Options = {}): Venue {
  const coins = options.coins ?? COINS;
  const dexs = options.dexs ?? [];
  const config = {
    tradingEnabled: true, hip3TradingEnabled: false, agentPrivateKey: AGENT_KEY, accountAddress: ME, network: "testnet",
    builder: { address: undefined, feeTenthsBps: 5 }, maxOrderNotionalUsd: 10_000,
    infoBaseUrl: "http://hl.test/info", exchangeBaseUrl: "http://hl.test/exchange",
    requestTimeoutMs: 1_000, maxRetries: 0, rateWeightPerMin: 1_000_000,
    ...options.config,
  } as unknown as Config;
  const hl = new HyperliquidClient(config);
  const v: Venue = {
    hl, config, accounts: options.accounts ?? { [ME]: { equity: 10_000, positions: {} } }, submitted: [], asked: [],
    trading: new TradingService(config, hl, [0, 0]),
  };
  const statuses = new Map<string, Body>();
  const pxOf = (coin: string): number => (coin.includes(":") ? 100 : Number(coins.find(([m]) => m.name === coin)![1].markPx));
  const coinOf = (asset: number): string => (asset >= 100_000 ? `${dexs[Math.floor((asset - 100_000) / 10_000) - 1]}:AAA` : coins[asset][0].name);

  const state = (user: string, dex = ""): Body => {
    const a = v.accounts[user] ?? { equity: 0, positions: {} };
    const sums = { accountValue: String(dex ? 0 : a.equity), totalNtlPos: "0", totalRawUsd: "0", totalMarginUsed: "0" };
    return {
      marginSummary: sums, crossMarginSummary: sums, crossMaintenanceMarginUsed: "0", withdrawable: "0", time: 1,
      assetPositions: Object.entries(a.positions)
        .filter(([coin, szi]) => szi !== 0 && (coin.includes(":") ? coin.split(":")[0] : "") === dex)
        .map(([coin, szi]) => ({
          type: "oneWay",
          position: {
            coin, szi: String(szi), entryPx: "1", positionValue: String(Math.abs(szi) * pxOf(coin)), unrealizedPnl: "0",
            returnOnEquity: "0", leverage: { type: "cross", value: 1 }, liquidationPx: null, marginUsed: "0", maxLeverage: 40,
          },
        })),
    };
  };

  const info = (body: Body): unknown => {
    const user = String(body.user ?? "").toLowerCase();
    switch (body.type) {
      case "metaAndAssetCtxs": return body.dex ? meta([market(`${body.dex}:AAA`, "100")]) : meta(coins);
      case "perpDexs": return [null, ...dexs.map((name) => ({ name }))];
      case "clearinghouseState": return state(user, body.dex);
      case "userAbstraction": return v.accounts[user]?.mode ?? "default";
      case "spotClearinghouseState": {
        const total = String(v.accounts[user]?.spotUsdc ?? 0);
        return { balances: [{ coin: "USDC", token: 0, total, hold: "0", entryNtl: "0" }], tokenToAvailableAfterMaintenance: [[0, total]] };
      }
      case "userRole": return v.accounts[user]?.role ?? (user === AGENT ? { role: "agent", data: { user: ME } } : { role: "user" });
      case "orderStatus": return statuses.get(String(body.oid)) ?? { status: "unknownOid" };
      default: throw new Error(`unexpected Info request ${String(body.type)}`);
    }
  };

  const exchange = (body: Body): unknown => {
    v.submitted.push(body);
    if (body.action.type !== "order") return { status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } };
    const order = body.action.orders[0] as Body;
    const apply = (size = Number(order.s)): Body => {
      const account = (v.accounts[body.vaultAddress ?? ME] ??= { equity: 0, positions: {} });
      const coin = coinOf(order.a);
      account.positions[coin] = Math.round(((account.positions[coin] ?? 0) + (order.b ? size : -size)) * 1e8) / 1e8;
      const left = Math.round((Number(order.s) - size) * 1e8) / 1e8;
      statuses.set(String(order.c), {
        status: "order",
        order: { order: { coin, oid: 7, sz: String(left), origSz: order.s, cloid: order.c }, status: left > 0 ? "canceled" : "filled", statusTimestamp: 1 },
      });
      return ok({ filled: { totalSz: String(size), avgPx: String(pxOf(coin)), oid: 7 } });
    };
    return v.onOrder ? v.onOrder(order, apply) : apply();
  };

  fakeNetwork((body) => {
    if (body.action) return exchange(body);
    v.asked.push(body);
    return v.onInfo?.(body) ?? info(body);
  });
  return v;
}

export const LIVE = { confirm: true, dryRun: false };
export const PREVIEW = { confirm: false, dryRun: true };
