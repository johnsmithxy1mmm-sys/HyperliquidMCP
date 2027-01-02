/** Cohort tools when wallets fail to load: an error when none did, a named shortfall when some did. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../src/config.js";
import { ToolError, UpstreamError } from "../src/core/errors.js";
import { buildTraderProfile } from "../src/smartmoney/profile.js";
import { Warehouse } from "../src/store/warehouse.js";
import { liquidationMap } from "../src/tools/premium/liquidationMap.js";
import { coordinationScan, smartMoneyScore } from "../src/tools/premium/smartMoney.js";
import { whaleFlowAlerts } from "../src/tools/premium/whaleFlowAlerts.js";
import { whalePositions } from "../src/tools/premium/whalePositions.js";
import { registerTool, type ToolContext, type ToolDef } from "../src/tools/registry.js";
import { z } from "zod";

const config = { dbPath: join(mkdtempSync(join(tmpdir(), "hypersignal-cohort-")), "test.db"), whaleAddresses: [] } as unknown as Config;
const store = new Warehouse(config);
const TOOLS: ToolDef[] = [smartMoneyScore, coordinationScan, whalePositions, whaleFlowAlerts, liquidationMap];

/** 12 wallets of their own for each call, so nothing stored by one test reaches another. */
let group = 0;
const wallets = () => {
  group++;
  return Array.from({ length: 12 }, (_, i) => `0x${String(group).padStart(20, "0")}${String(i).padStart(20, "0")}`);
};
const margin = { accountValue: "1000", totalNtlPos: "0", totalRawUsd: "0", totalMarginUsed: "0" };
const state = {
  marginSummary: margin, crossMarginSummary: margin, crossMaintenanceMarginUsed: "0", withdrawable: "0", assetPositions: [], time: 1,
};
const busy = () => new ToolError("server_busy", "The server is busy; not charged.", { retryAfterSeconds: 30 });
const down = () => new UpstreamError("Hyperliquid did not answer within 20 s (last attempt: timed out)");

/** Calls `def` over `cohort` through the registry; `load` decides each wallet's fate. */
async function run(def: ToolDef, cohort: string[], load: (index: number) => unknown, signal?: AbortSignal) {
  const asked = new Set<string>();
  let refunds = 0;
  const hl = {
    metaAndAssetCtxs: async () => [{ universe: [{ name: "BTC", szDecimals: 3, maxLeverage: 40 }] }, [{ markPx: "1" }]],
    perpDexs: async () => [null],
    userFills: async () => [],
    clearinghouseState: async (user: string) => {
      asked.add(user);
      await new Promise((resolve) => setImmediate(resolve));
      const failure = load(cohort.indexOf(user));
      if (failure) throw failure;
      return state;
    },
  };
  let handler!: (args: object, extra: object) => Promise<any>;
  const server = { registerTool: (_n: string, _c: unknown, h: typeof handler) => { handler = h; } } as unknown as McpServer;
  registerTool(server, def, {
    mode: "http", subject: "client-a", config, store, hl, authorize: async () => ({ refund: () => { refunds++; } }),
  } as unknown as ToolContext);
  const args = z.object(def.inputSchema).parse({ cohort, ...("coin" in def.inputSchema ? { coin: "BTC" } : {}) });
  const result = await handler(args, { signal });
  return { result, data: result.structuredContent, text: result.content.at(-1).text as string, asked: asked.size, refunds };
}

for (const def of TOOLS) {
  test(`${def.name}: no wallet loaded is the error itself, uncharged, and no further wallet is asked for`, async () => {
    for (const [failure, code] of [[busy, "server_busy"], [down, "upstream_error"]] as const) {
      const { result, data, asked, refunds } = await run(def, wallets(), failure);

      assert.equal(result.isError, true);
      assert.equal(data.error, code);
      assert.equal(refunds, 1);
      assert.ok(asked <= 5, `${asked} wallets asked`);
    }
  });

  test(`${def.name}: a partial answer says how many wallets are missing and why`, async () => {
    const { result, data, text } = await run(def, wallets(), (i) => (i === 1 ? busy() : i === 2 ? down() : undefined));

    assert.notEqual(result.isError, true, text);
    assert.equal(data.walletsFailed, 2);
    assert.match(text, /2 of (8|12) wallets did not load/);
    assert.match(text, /1 because the server was busy/);
    assert.match(text, /1 because Hyperliquid did not answer/);
    assert.doesNotMatch(text, /not charged/);
  });

  test(`${def.name}: a whole answer reports no missing wallets`, async () => {
    const { data, text } = await run(def, wallets(), () => undefined);

    assert.equal(data.walletsFailed, 0);
    assert.doesNotMatch(text, /did not load/);
  });

  test(`${def.name}: a client that left gets no partial answer, and the rest of the cohort is not asked for`, async () => {
    const client = new AbortController();
    const { data, asked, refunds } = await run(def, wallets(), (i) => {
      if (i === 1) client.abort();
      return i === 1 ? new ToolError("cancelled", "cancelled") : undefined;
    }, client.signal);

    assert.equal(data.error, "cancelled");
    assert.equal(refunds, 1);
    assert.ok(asked <= 5, `${asked} wallets asked`);
  });
}

test("when Hyperliquid stops answering midway, the wallets not reached are counted as missing", async () => {
  const { data, asked } = await run(whalePositions, wallets(), (i) => (i >= 1 ? down() : undefined));

  assert.equal(data.walletsQueried, 1);
  assert.equal(data.walletsFailed, 11);
  assert.ok(asked <= 10, `${asked} wallets asked`);
});

test("hl_smart_money_score blames the per-call limit only for wallets it did not try", async () => {
  const cohort = wallets();
  const profile = (address: string) =>
    buildTraderProfile(address, { fills: [], truncated: false } as never, { accountValue: 1000, positions: [] } as never);
  store.scores.saveProfile(profile(cohort[0]), 30);
  const { result, data, text } = await run(smartMoneyScore, cohort.slice(0, 5), busy);

  assert.notEqual(result.isError, true, text);
  assert.equal(data.analyzed, 1);
  assert.equal(data.walletsFailed, 4);
  assert.doesNotMatch(text, /per call/);
  assert.match(text, /4 because the server was busy/);
});
