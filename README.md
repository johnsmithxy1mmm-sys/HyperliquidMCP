# HyperSignal MCP

[![CI](https://github.com/johnsmithxy1mmm-sys/HyperliquidMCP/actions/workflows/ci.yml/badge.svg)](https://github.com/johnsmithxy1mmm-sys/HyperliquidMCP/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-20%20%7C%2022-brightgreen)](https://nodejs.org)
[![HyperliquidMCP MCP server](https://glama.ai/mcp/servers/johnsmithxy1mmm-sys/HyperliquidMCP/badges/card.svg)](https://glama.ai/mcp/servers/johnsmithxy1mmm-sys/HyperliquidMCP)

**Monetized [MCP](https://modelcontextprotocol.io) server for Hyperliquid analytics & signals.**
Gives AI agents (Claude, Cursor, ChatGPT, autonomous trading agents) the Hyperliquid analytics
that free open-source MCP servers don't have — whale-cohort signals, liquidation maps, funding
screeners, HIP-3 analytics, and ready-made risk reports — plus an optional local trading tier
that attaches a builder code to orders.

> ⚠️ **Analytics, not investment advice.** Trading tools place real orders and are irreversible.

---

## Tiers & tools

### Free (open-source parity — the hook)
| Tool | What it returns |
|---|---|
| `hl_get_markets` | Perp markets: mark/oracle price, hourly + annualized funding, OI, 24h volume; filter/sort |
| `hl_get_orderbook` | L2 book (top-N levels), spread, mid |
| `hl_get_candles` | OHLCV candles by interval/range or lookback, newest page first; says whether the last candle is still open |
| `hl_get_funding_history` | Funding history + avg/cumulative over the newest 5,000 hours of the window at most; says when older hours were left out |
| `hl_get_account` | Positions, equity, margin, liquidation prices for any address, with the real equity of unified and portfolio-margin accounts |
| `hl_get_open_orders` | Open resting orders for any address; a HIP-3 coin is looked up on its own dex |

### Premium (the differentiator — metered)
| Tool | What it returns |
|---|---|
| `hl_whale_positions` | Aggregated cohort positioning by coin: net long/short, wavg entry, what the same wallets bought or sold over 1h/24h, full exits |
| `hl_whale_flow_alerts` | Recent large cohort trades above a USD threshold (position size changes; a price move alone is not a flow) |
| `hl_liquidation_map` | Liquidation clusters (notional-at-risk by distance from mark), nearest cascades, and which wallets it is built on |
| `hl_funding_screener` | Main-dex perps (no HIP-3) screened by annualized funding, 15% APR and up by default, + cross-venue spreads of live coins |
| `hl_hip3_analytics` | HIP-3 (builder-deployed / RWA / equity) perp metrics + external basis |
| `hl_portfolio_risk` | Liquidation distance, effective leverage, concentration, stress scenarios both ways (±5/±10/±20% by default, or your own shifts) with the worst one named (for a short, a rise), PnL Sharpe by order. Counts the spot collateral of unified and portfolio-margin accounts |
| `hl_vault_screener` | Vaults by APR, max drawdown, Sharpe/Sortino, age, TVL (the vault's whole equity), leader share |
| `hl_trader_report` | Wallet breakdown: winrate and avg R by order, PnL curve, scalp/swing style, top coins. Reads the latest 2,000 fills; `fullHistory: true` walks all that Hyperliquid serves (about 10,000 or more) |

### Agent-native (v0.3) — the differentiators
| Tool | Tier | What it does |
|---|---|---|
| `hl_create_alert` | premium | Register a **standing alert** (funding threshold, price move, whale net-flip). The server evaluates it on a schedule — it watches the market for your agent. Up to 20 alerts per key, and 100 different wallet + dex pairs across its whale alerts. |
| `hl_list_alerts` / `hl_delete_alert` | free for the key's owner | See and remove your alerts. Needs the API key that owns them, does not count as a premium call, and works after a Pro key expires or a free key runs out. |
| `hl_poll_alerts` | free for the key's owner | Retrieve fired alert events since your last poll (at-least-once with `reliable: true`), each with a signed signal payload. Same access as `hl_list_alerts`. |
| `hl_signal_track_record` | premium | Transparent, **verifiable performance** of emitted signals: hit-rate and avg/median direction-adjusted forward return per signal type. |
| `hl_request_free_key` | free | **Self-serve API key** — one call, no signup, grants 100 premium calls/month. Send it as `X-API-Key`. This is the intended first call for any new agent: premium tools point at it by name when they need a key. |
| `hl_buy_pro` | paid ($29, x402) | **Buy 30 days of Pro** over x402 (USDC on Base): a new key, or the key in `X-API-Key` renewed (a free key is upgraded in place; a key that is not valid is refused before any payment). Remote server only. |
| `hl_signal_pubkey` | free | Ed25519 public key to independently **verify** any signal's authenticity + timestamp. |
| `hl_admin_stats` | free (own gate) | **Operator only** — requires `adminSecret` matching `HYPERSIGNAL_ADMIN_SECRET`. Per-key usage this billing period, top tools, active alerts, signal track record, x402 payment counts. |
| `hl_smart_money_score` | premium | Rank a cohort by a **smart-money screening score** (risk-adjusted perf + winrate + reward/risk + size + activity) with behavioral **labels** (whale, sharp, scalper, market_maker_like, high_conviction, …). The server's own whales are profiled daily in the background (each row carries the profile's age); up to 8 other wallets are analyzed per call and the answer says how many were left out. `periodStart` in each row says since when its trades are counted. A descriptive screener over past results — see `hl_score_calibration` before treating it as a forecast. |
| `hl_score_calibration` | free | **Out-of-sample evidence** for the smart-money score: Spearman rank correlation between score and the return each wallet went on to earn over the next 30 days (perp PnL, realized and unrealized, over account value when sampled), p-value, and mean forward return per score quartile. Free on purpose — a claim about predictive power should be checkable before you pay for it. The server scores its own cohort daily, so this fills in whether or not anyone is calling the paid tool. Observations start with v1.17.0, which changed how trades and outcomes are measured. |
| `hl_coordination_scan` | premium | Find wallets holding near-identical exposure (cosine similarity) — likely the **same entity / copy-bot / coordinated group**; returns clusters + strongest pairs. |
| `hl_polymarket_divergence` | premium | Compare **Polymarket** price-threshold odds against the probability implied by Hyperliquid price + realized vol (and funding as drift, if asked) across the 1,500 most traded markets — a cross-market mispricing edge no other MCP offers. Also audits the market's own price ladder for **logically impossible orderings** (a further threshold priced above a nearer one), collapses duplicate contract listings, reports each estimate's **volatility-sensitivity range**, and flags extreme tails where a diffusion model is blind to jump risk. |

Every emitted signal is **cryptographically signed** and scored against forward price — a track record that can't be cherry-picked. Persistence (alerts, positioning snapshots, signals) is SQLite-backed and survives restarts.

**Public proof, no key needed:** the hosted server runs its own standing alerts (funding extremes on the top 10 perps by open interest, whale-cohort flips on BTC/ETH) and publishes their track record together with the score calibration and the signing key at [`/track-record`](https://hypersmash.fly.dev/track-record) ([JSON](https://hypersmash.fly.dev/track-record.json)). The same data is available to MCP clients as resources (`hypersignal://about`, `://track-record`, `://calibration`, `://signal-pubkey`), plus three prompts: `whale_briefing`, `wallet_risk_check`, `funding_carry_scan`.

### Whose positions the whale tools read

By default, the 60 wallets with the largest open positions: their peak total notional over the last 24 hours,
so a whale that closed everything an hour ago is still there and its exit shows. The server takes them from a
pool of about 300 leaderboard wallets (largest, most profitable, most active) plus `HL_WHALE_ADDRESSES`, records
the pool's main-dex positions every 15 minutes (by default) and re-ranks hourly. Any tool also accepts your own `cohort`.

On a first start, or after more than a day down, the whale tools answer `cohort_collecting` for a few minutes, until
the leaderboard has loaded and the pool has been read once. With `HL_WHALE_ADDRESSES` set they use that list meanwhile.
If the leaderboard stays unreachable, a cohort up to 7 days old is served as `source: "auto_stale"`.

Changes compare the same wallets then and now: the answer carries how many were compared and the real age of the
baseline. Until a snapshot is old enough the change is `null` with a note, not 0; so is the change of a coin held only
by wallets without such a snapshot. For HIP-3 dexes and for wallets
you pass in, positions are recorded only when the tool is called (`snapshots: "on_call"`).

### Alert delivery by webhook

Fired alerts can be POSTed to your https URL. Addresses inside a private network are refused, in IPv6 spellings
too, and the address is checked before every attempt. A network error, 5xx, 408 or 429 is retried, up to 3 attempts;
other 3xx/4xx answers are not. Every failure is logged with the host, status and attempt number only.

### Trading (optional, **local stdio only**, builder code, maximum warnings)
| Tool | What it does |
|---|---|
| `hl_place_order` | Limit/market order via your agent wallet, builder code attached |
| `hl_cancel_order` | Cancel by coin + order id |
| `hl_close_position` | Reduce-only market close |
| `hl_approve_builder_fee_guide` | **Read-only** — generates the `approveBuilderFee` payload/instructions for your main wallet |
| `hl_twap_order` | Slice a position into evenly-spaced child orders (TWAP) to minimize impact, builder code on each child |
| `hl_copy_wallet` | Mirror a target wallet's positioning scaled to your equity (copy-trading), builder code attached. Touches only positions it opened itself |
| `hl_execution_status` | Progress of running TWAP/execution plans |
| `hl_cancel_execution` | Stop a running plan; slices not yet fired are dropped. A plan also stops by itself after 3 failed slices in a row |

Trading defaults to **dry-run** (previews the exact signed action without sending). Submitting
requires `HL_ENABLE_TRADING=true` + `HL_AGENT_PRIVATE_KEY` (env only) + `confirm=true` + `dryRun=false`.
Every non-reduce-only order, each copy-trade leg and each TWAP plan **as a whole** is capped at `HL_MAX_ORDER_NOTIONAL_USD`
(default $10,000), which only the operator can raise.

- **Which account.** When the key is an API wallet, `HL_ACCOUNT_ADDRESS` is required: the account it trades for, or a
  subaccount or vault of that account. The server checks this with Hyperliquid before sending, and sends nothing if the two
  do not match or it cannot tell.
- **Lost answers.** Orders are never sent twice. If the exchange does not confirm one, the server looks it up; if that fails
  too, you get `submission_unknown`: check positions and open orders before repeating it.
- **Copying.** Positions you opened or added to yourself are left alone and listed in `skipped`, also when the source holds the
  same coin. What copying opened is kept in the local database, so keep that file. `maxLeverage` bounds all positions
  of the account after the copy, your own included. Copy one wallet at a time.
- **TWAP.** The cap values the plan at the price when it is scheduled. Slices are at least 30 seconds apart. The plan runs while your client stays connected: if it disconnects or the
  computer sleeps through a slice, the plan stops as `interrupted` and is not resumed.

HIP-3 coins (`xyz:XYZ100`) trade on their builder dex, which keeps its own collateral (enable the unified account
or transfer collateral to it) and may charge higher fees. Opening on HIP-3 live also needs `HL_ENABLE_HIP3_TRADING=true`
(closing and cancelling do not): turn it on after a testnet run. Copy-trading mirrors main-dex positions only.
**Trading tools are never exposed on the remote HTTP server.**

---

## Try it on the hosted server

Nothing to install. Free tools work without a key, and so do 5 trial calls of the read-only premium tools a
month. After that, call `hl_request_free_key` once: it returns a key with 100 premium calls a month, no signup.

Claude Code:
```bash
claude mcp add --transport http hypersignal https://hypersmash.fly.dev/mcp --header "X-API-Key: <your key>"
```

Cursor (`.cursor/mcp.json`):
```json
{ "mcpServers": { "hypersignal": { "url": "https://hypersmash.fly.dev/mcp", "headers": { "X-API-Key": "<your key>" } } } }
```

Without a key the free tools and the trial calls still work; add the key after `hl_request_free_key` has issued one.

---

## Install

### Requirements
Node **20 or 22 LTS** (Node 24 has no prebuilt `better-sqlite3` binaries and requires a C++ toolchain — use LTS).
`npm install && npm run build`.

### Local (stdio) — free + trading, for Claude Desktop / Claude Code / Cursor

Claude Desktop (`claude_desktop_config.json`), from npm:
```json
{
  "mcpServers": {
    "hypersignal": {
      "command": "npx",
      "args": ["-y", "hypersignal-mcp"],
      "env": {
        "HL_NETWORK": "mainnet",
        "HL_BUILDER_ADDRESS": "0xYourBuilderAddress",
        "HL_ENABLE_TRADING": "false"
      }
    }
  }
}
```

The database is `./data/hypersignal.db`, or `~/.hypersignal/hypersignal.db` when the client starts the server in a folder it
cannot write to, as Claude Desktop does. Set `HYPERSIGNAL_DB_PATH` to choose another.

From a clone instead: `"command": "node"`, `"args": ["/absolute/path/to/HyperliquidMCP/dist/server-stdio.js"]`.
Cursor (`.cursor/mcp.json`) uses the same `command`/`args`/`env` shape.

Inspect locally:
```bash
npm run build && npm run inspect     # @modelcontextprotocol/inspector
```

### Remote (Streamable HTTP) — free + premium, monetized
```bash
cp .env.example .env      # fill in keys / builder / x402
docker compose up -d      # serves POST /mcp on :8080, GET /healthz
```
Point an MCP HTTP client at `https://your-host/mcp` and send `X-API-Key: <key>` (or `Authorization: Bearer <key>`).

> Node's built-in `fetch` only honors `HTTPS_PROXY` when `NODE_USE_ENV_PROXY=1` (Node ≥ 22.21).
> Behind an egress proxy, set that env var.

---

## Pricing

| Tier | Limit | Price |
|---|---|---|
| anonymous (no key) | free tools + 5 trial premium calls/month | — |
| free key | 100 premium calls/month | $0 |
| pro key | unlimited premium calls | $29 per 30 days |
| x402 pay-per-call | per premium call | $0.01 USDC on Base |

**How to get each**
- **Trial:** just call a read-only premium tool without a key. 5 calls per calendar month (UTC) per IP address;
  each answer says how many you have used. Alerts and `hl_buy_pro` are not included. A call that fails on our side is not counted.
- **Free key:** call `hl_request_free_key`. Instant, no signup.
- **x402 pay-per-call:** on the hosted server a premium call with no key, trial or quota left answers with x402 v2
  payment requirements (0.01 USDC on Base, exact scheme) in `structuredContent`; an x402-capable client signs
  the payment and repeats the call with it in `_meta["x402/payment"]`, and the receipt comes back in
  `_meta["x402/payment-response"]`. Older x402 v1 clients still work: their requirements are in the `x402`
  field and the payment goes in the `X-PAYMENT` header. The payment is settled only after the tool has delivered,
  so a failed call costs nothing.
- **Pro:** call `hl_buy_pro`. It answers with x402 payment requirements ($29 in USDC on Base); an
  x402-capable client pays the same way as per call, and the answer carries your Pro key,
  valid for 30 days (shown once: keep it). Call it again with your key in `X-API-Key` to add 30 days
  to its end; a free key is upgraded in place and keeps its alerts. The key is activated before the
  payment is settled and a renewal only after, so a payment that fails costs nothing. Payments are final,
  there are no automatic refunds: if something went wrong, open an
  [issue](https://github.com/johnsmithxy1mmm-sys/HyperliquidMCP/issues/new?title=Pro+payment+problem)
  with the time of the payment. Without an x402 client, open an issue titled "Pro key request" instead
  and say how to reach you; never post a key in an issue.
  When a Pro key runs out it works like no key (free tools, x402 per call) and the error says how to
  renew; its alerts keep running for now, and you can still list, read and delete them with that key.

**For operators**
- **API keys:** provision via `HYPERSIGNAL_PRO_KEYS` / `HYPERSIGNAL_FREE_KEYS` (comma-separated raw
  keys, hashed before storage in SQLite; they never expire). Bought keys live in the same table with an
  end date, and every purchase is recorded in `pro_purchases`. Usage counters are per key, per month. A key removed from
  these lists is revoked on the next start, as long as at least one key stays listed: two empty
  lists read as a lost secret and revoke nothing.
- **Trial calls:** `HL_TRIAL_CALLS` (default 5 a month per IP, 0 turns them off), with a server-wide cap of 5,000 a
  month. IPs are stored only as hashes. Behind a proxy set `TRUST_PROXY=true`, or all clients share one allowance.
- **Whale cohort:**

  | Variable | Default | What it does |
  |---|---|---|
  | `HL_LEADERBOARD_URL` | unset | Source of the candidate pool (unofficial endpoint). Unset: only `HL_WHALE_ADDRESSES` are tracked; with neither, callers must pass `cohort`. |
  | `HL_WHALE_ADDRESSES` | empty | Wallets always tracked and considered for the cohort, comma-separated. |
  | `HL_COHORT_STRATEGY` | `openPositions` | `accountValue`, `pnlMonth` or `pnlAllTime` pick the cohort by the leaderboard instead. |
  | `HL_COHORT_SIZE` | 60 | Wallets in the cohort. |
  | `HL_COHORT_MIN_EQUITY` | 50000 | Smallest account (USD) taken from the leaderboard. |
  | `HL_COHORT_REFRESH_MIN` | 60 | How often the leaderboard is read, minutes (at least 15). A failed read is retried after 2 to 15 minutes. |
  | `HL_WHALE_SNAPSHOT_MIN` | 15 | How often positions are recorded, minutes (5 to 60). |

  Snapshots are kept in full for 26 hours, then one per wallet per day for 90 days. Wallets that only a caller
  asked about are kept for 26 hours.
- **Score calibration:** `HL_SCORE_SAMPLE_SIZE` (default 60, the whole cohort), `HL_SCORE_SAMPLE_INTERVAL_HOURS` (24),
  `HL_SCORE_SAMPLE_DELAY_SEC` (300), `HL_SCORE_SAMPLE_ENABLED` (true). The same daily pass fills the profiles
  `hl_smart_money_score` serves. An outcome can be read for about 30 days after its window ends, so an outage or
  downtime shorter than that loses none.
- **x402:** when a request has no key, trial or quota left and `X402_ENABLED=true`, premium tools return an x402
  payment-required response with requirements; after facilitator verification+settlement the call
  runs. Without a facilitator it fails closed (never fabricates a payment).
- **Apify:** `apify-actor/` re-exports the best-selling premium tools as a pay-per-event Actor.
  It is private for now.

---

## Unreleased: trading tools (local only)

- Copying the same wallet again no longer doubles the position, sizes unified accounts by their real capital, follows a source
  that closed everything, and leaves your own positions alone. Positions copied by earlier versions count as your own: close
  them yourself.
- `maxLeverage` bounds what the account holds after the copy; before, it bounded what one call traded.
- `HL_MAX_ORDER_NOTIONAL_USD` counts a sell at the market price when its limit is lower, and a TWAP plan as a whole.
- Orders report `fill` (`requestedSz`, `filledSz`, `avgPx`, `resting`); TWAP slices can be `partial` or `unknown`, plans `partial`.
- Sizes are cut to whole lots, never rounded up. Orders under $10, delisted coins and unknown arguments are refused.
- An API wallet key without `HL_ACCOUNT_ADDRESS`, or with the address of another account, no longer sends orders.
- A TWAP stops when the client disconnects, and other local servers on the same database can see and cancel it.

---

## What changed in 1.18.0

**Numbers that were wrong**
- `hl_get_account` and `hl_portfolio_risk` read the account mode. On a unified account equity is the spot balance of the
  dex's collateral token, in portfolio margin the collateral tokens less debt; before, both showed the perp balance only.
  New fields: `accountMode` (`standard`, `unified`, `portfolio_margin`), `availableAfterMaintenance`, `portfolioMarginRatio`,
  `otherDexMarginReserved`. If the mode or the spot balance cannot be read, the call is an error.
- These can now be `null`: `withdrawable` in portfolio margin; `marginUtilization`, `effectiveLeverage` and `equityChangePct`
  when positions are open without capital; `newEquityUsd`, `equityChangePct` and `wipeout` in portfolio margin, where a price
  move also changes the collateral. A scenario that takes the whole margin of an isolated position has `isolatedPositionsLost`.
- `realizedPnlSharpe` counts orders, not fills, like `hl_trader_report`.
- `hl_get_candles` starts with the newest candles: without `offset` you get the last `limit` of them, oldest first within the
  page, and `nextOffset` leads into the past. New fields: `lastCandleClosed`, and `endTime` to pass back while paging. A bad
  window, or one of more than 5,000 candles, is refused with `invalid_range`.
- `hl_get_funding_history` returns the newest 5,000 hours of a longer window instead of the oldest, with `truncated`,
  `windowStart` and `windowEnd`. For an empty window the averages are `null`.
- `hl_get_open_orders` finds the orders of `xyz:TSLA` without `dex`; a `dex` that contradicts the coin is a `dex_mismatch` error.
- `hl_polymarket_divergence` reads up to 1,500 markets instead of 100, uses drift in "touch" probabilities
  (`useFundingDrift` changes them too), and no longer takes teams, people or fund flows for coin prices.
- `hl_funding_screener` covers the main dex, as its description now says, lists 15% APR and up by default (was 5%), and
  leaves delisted coins out of the spreads.

**Errors instead of empty answers**
- When Polymarket, the HIP-3 dexes, predicted funding or every vault asked about does not answer, the tool returns
  `upstream_unavailable` and the call is not counted. If only a part is missing, the answer says which.
- Cohort tools report wallets that did not load in `walletsFailed`; if none loaded, the call is an error and is not counted.
- `server_busy` with `retryAfterSeconds`: too many requests are waiting for Hyperliquid, yours or everybody's. Not counted;
  retry after that time.
- JSON-RPC batches (arrays) are refused with HTTP 400: send one message per request.

**Alerts and keys**
- `hl_list_alerts`, `hl_delete_alert` and `hl_poll_alerts` do not count as premium calls and work with an expired or used-up key.
- `hl_request_free_key` called with your current key in `X-API-Key` moves alerts, events, Telegram and webhook to the new key
  (`carriedOver`). Called without it, they are deleted with the old key; the month's call count stays either way.
- One IPv6 /48 network gets at most 20 free keys (`free_key_network_limit`). When all 5,000 free keys are taken, keys unused
  since before last month, with no Telegram or webhook, are released.
- `hl_create_alert` refuses a delisted coin (`market_delisted`), a `movePct` above 1, and more than 100 wallet + dex pairs
  per key (`too_many_wallets`). An alert on a move that reverses sign fires again.

**For operators**
- Settings are read strictly: an unknown `HL_NETWORK` or a number like `$500`, `1,000` or `10k` stops the start, and one message
  lists every bad variable. An empty value still means the default; an empty `HYPERSIGNAL_DB_PATH` no longer opens a
  temporary database.
- At start, alerts of keys that no longer exist are switched off, not deleted.

---

## 🔌 Builder code (connect our terminal config)

Route your Hyperliquid orders through HyperSignal's builder code to support the project:
set `HL_BUILDER_ADDRESS` and (optionally) `HL_BUILDER_FEE_TENTHS_BPS` (tenths of a bp; default `5` = 0.5 bp,
Hyperliquid perp cap is 10 bp). One-time approval from your **main** wallet:

```
hl_approve_builder_fee_guide   →  gives you the exact approveBuilderFee payload + steps
```

The server never sees your main key; you sign the approval yourself.

---

## Architecture

```
src/
  core/       Hyperliquid Info client, WS mids feed (+REST fallback), LRU+TTL cache, rate limiter, retries
  hl/         typed endpoints, market/account/whale normalization, cohort resolution
  tools/      one file per tool (Zod input + outputSchema + annotations); free / premium / trading
  billing/    SQLite keys + monthly counters, tiers, x402 (fail-closed)
  trading/    L1 action signing (viem + msgpack), dry-run-first exchange service
  server-core.ts   builds an McpServer for a tier set + billing gate
  server-stdio.ts  local entrypoint  (free + trading)
  server-http.ts   remote entrypoint (free + premium, stateless JSON)
apify-actor/  thin pay-per-event wrapper
evals/        11 read-only, time-stable eval questions
docs/         PHASE0 research report, GTM checklist
```

Design rules enforced: no secrets outside `.env`; trading never remote; every external call has a
timeout + 3 exponential retries + graceful degradation; responses are aggregated/paginated/truncated;
premium/trading tools carry financial disclaimers; only Hyperliquid endpoints verified in Phase 0.

---

## Development

```bash
npm run dev:stdio     # tsx, no build
npm run dev:http
npm run typecheck     # strict, no `any`
npm test              # offline unit tests (signing, stats, aggregation, cache)
npm run build
```

## License
MIT. Not affiliated with Hyperliquid. Use at your own risk.
