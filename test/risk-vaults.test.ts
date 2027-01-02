import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import type { ToolContext } from "../src/tools/registry.js";
import { portfolioRisk } from "../src/tools/premium/portfolioRisk.js";
import { vaultScreener } from "../src/tools/premium/vaultScreener.js";

const ADDRESS = `0x${"1".repeat(40)}`;

type Scenario = { shockPct: number; newEquityUsd: number };

/** One BTC position of `szi` at 100 on a $1000 account. */
function riskCtx(szi: string): ToolContext {
  const state = {
    marginSummary: { accountValue: "1000", totalNtlPos: "500", totalMarginUsed: "100" },
    crossMaintenanceMarginUsed: "10",
    withdrawable: "900",
    assetPositions: [{ position: { coin: "BTC", szi, entryPx: "100", positionValue: "500", leverage: { value: 5 } } }],
  };
  return { hl: { userAbstraction: async () => "default", clearinghouseState: async () => state, userFills: async () => [] } } as unknown as ToolContext;
}

async function stress(szi: string, shocks?: number[]) {
  const args = z.object(portfolioRisk.inputSchema).parse({ address: ADDRESS, shocks });
  const { summary, data } = await portfolioRisk.run(args, riskCtx(szi));
  return { summary, scenarios: (data as { stressScenarios: Scenario[] }).stressScenarios };
}

test("by default the stress test goes both ways, and a short's worst case is a rise", async () => {
  const { summary, scenarios } = await stress("-5");

  assert.deepEqual(scenarios.map((s) => s.shockPct).sort((a, b) => a - b), [-20, -10, -5, 5, 10, 20]);
  assert.match(summary, /Worst stress \+20% → equity \$900 /);
});

test("a long's worst case is a fall", async () => {
  assert.match((await stress("5")).summary, /Worst stress -20% → equity \$900 /);
});

test("a custom shock list is used as given", async () => {
  const { summary, scenarios } = await stress("-5", [0.5, -0.01]);

  assert.deepEqual(scenarios.map((s) => s.shockPct), [50, -1]);
  assert.match(summary, /Worst stress \+50% /);
});

async function screen(details: Record<string, unknown>, minTvlUsd?: number) {
  const ctx = { hl: { rawInfo: async () => details } } as unknown as ToolContext;
  const { data } = await vaultScreener.run({ vaults: [ADDRESS], minTvlUsd }, ctx);
  return (data as { vaults: Array<{ tvlUsd: number | null; leaderSharePct: number | null }> }).vaults;
}

// The API returns at most 100 followers: their sum (2000) is not the vault's size.
const FOLLOWERS = Array.from({ length: 100 }, (_, i) => ({ user: i ? `0x${i}` : "0xlead", vaultEquity: "20" }));

test("vault TVL is the last point of the capital history, and the leader's share is of it", async () => {
  const [vault] = await screen({
    leader: "0xlead",
    followers: FOLLOWERS,
    portfolio: [["allTime", { accountValueHistory: [[1, "100"], [2, "8000"]], pnlHistory: [] }]],
  });

  assert.equal(vault.tvlUsd, 8000);
  assert.equal(vault.leaderSharePct, 0.25);
});

test("a vault without capital history has an unknown TVL, and fails a TVL floor", async () => {
  const details = { leader: "0xlead", followers: FOLLOWERS, portfolio: [] };

  const [vault] = await screen(details);
  assert.equal(vault.tvlUsd, null);
  assert.equal(vault.leaderSharePct, null);
  assert.deepEqual(await screen(details, 1), []);
});
