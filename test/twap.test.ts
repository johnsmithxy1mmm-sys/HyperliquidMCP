/** hl_twap_order and its runner against a stand-in exchange: limits, lateness, cancelling, honest results. */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import BetterSqlite3 from "better-sqlite3";
import { ToolError } from "../src/core/errors.js";
import { ExecutionRunner } from "../src/execution/runner.js";
import type { ToolContext } from "../src/tools/registry.js";
import { cancelExecution, executionStatus, twapOrder } from "../src/tools/trading/execution.js";
import { down, restoreFetch, type Body } from "./fake-exchange.js";
import { AGENT_KEY, venue, ME, LIVE } from "./fake-venue.js";

const realNow = Date.now;
afterEach(() => {
  restoreFetch();
  Date.now = realNow;
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const code = (wanted: string, message = /./) => (err: unknown) => err instanceof ToolError && err.code === wanted && message.test(err.message);

function setup(options: Parameters<typeof venue>[0] = {}) {
  const v = venue(options);
  const db = new BetterSqlite3(":memory:");
  const runner = new ExecutionRunner(v.trading, db);
  const ctx = { hl: v.hl, config: v.config, trading: v.trading, execution: runner, mode: "stdio" } as unknown as ToolContext;
  const twap = async (args: object) =>
    (await twapOrder.run({ coin: "BTC", side: "buy", totalSize: 0.1, slices: 2, durationMinutes: 10, reduceOnly: false, confirm: false, dryRun: true, ...args }, ctx)).data as Body;
  /** Slices of 0.01 BTC, `gapMs` apart. */
  const run = (slices: number, gapMs: number, reduceOnly = false) =>
    runner.schedule({
      kind: "twap", coin: "BTC", isBuy: true, reduceOnly, live: true,
      children: Array.from({ length: slices }, (_, index) => ({ index, size: 0.01, atOffsetMs: index * gapMs })),
    });
  return { v, db, runner, ctx, twap, run };
}

// ---- Т4: limits on the whole plan ---------------------------------------------

test("the notional cap holds for the whole plan, not for a slice", async () => {
  const { twap } = setup();

  await assert.rejects(twap({ totalSize: 0.3, slices: 10 }), code("order_too_large", /whole plan/)); // $15k in $1.5k slices
  assert.equal((await twap({ totalSize: 0.19, slices: 10 })).children.length, 10); // ~$9.5k
  assert.equal((await twap({ totalSize: 0.3, slices: 10, side: "sell", reduceOnly: true })).children.length, 10);
});

test("a plan at the edge of the cap is refused up front, not slice by slice", async () => {
  // $9,975 at the mark, but a market buy is sent 0.5% above it: $10,025.
  await assert.rejects(setup().twap({ totalSize: 0.1995, slices: 1 }), code("order_too_large"));
});

test("slices are at least 30 seconds apart", async () => {
  const { twap } = setup();

  await assert.rejects(twap({ slices: 10, durationMinutes: 0 }), code("bad_plan", /30 seconds/));
  await assert.rejects(twap({ slices: 4, durationMinutes: 1 }), code("bad_plan", /30 seconds/));
  assert.equal((await twap({ slices: 3, durationMinutes: 1 })).children.length, 3);
  assert.equal((await twap({ slices: 1, durationMinutes: 0 })).children.length, 1);
});

test("slices below $10 and delisted coins are refused up front", async () => {
  const { twap } = setup();

  await assert.rejects(twap({ totalSize: 0.0009, slices: 5 }), code("order_too_small")); // $9 a slice
  await assert.rejects(twap({ coin: "DEAD", totalSize: 10 }), code("market_delisted"));
});

test("the size of a plan is never rounded up", async () => {
  const { children } = await setup().twap({ coin: "LIT", totalSize: 3.9, slices: 1 });

  assert.equal(children[0].size, 3);
});

test("reducing a HIP-3 position by TWAP needs no HL_ENABLE_HIP3_TRADING", async () => {
  const { twap, runner } = setup({ dexs: ["xyz"] });
  const plan = { coin: "xyz:AAA", totalSize: 1, slices: 2, ...LIVE };

  const opening = await twap(plan);
  const reducing = await twap({ ...plan, side: "sell", reduceOnly: true });
  runner.cancelAllPending();

  assert.deepEqual([opening.mode, reducing.mode], ["blocked", "scheduled"]);
});

// ---- Т9: a process that slept -----------------------------------------------------

test("slices that came due while the machine slept are not sent in a volley: the plan stops", async () => {
  const { v, run } = setup();
  const plan = run(6, 40);
  await sleep(20); // the first one is out
  Date.now = () => realNow() + 3_600_000;
  await sleep(300);

  assert.equal(v.submitted.length, 1);
  assert.equal(plan.status, "interrupted");
  assert.match(String(plan.note), /late/);
});

test("a slow answer never lets two slices of a plan be in flight together", async () => {
  const { v, run } = setup();
  let open = 0;
  let most = 0;
  v.onOrder = async (_order, apply) => {
    most = Math.max(most, ++open);
    await sleep(40);
    open--;
    return apply();
  };

  const plan = run(4, 5);
  await sleep(350);

  assert.equal(most, 1);
  assert.equal(plan.status, "completed");
});

test("a slice held up does not make the next one follow it at once", async () => {
  const { v, run } = setup();
  const sentAt: number[] = [];
  v.onOrder = async (_order, apply) => {
    sentAt.push(realNow());
    if (sentAt.length === 1) await sleep(380);
    return apply();
  };

  run(3, 200); // due at 0, 200 and 400; the second can only go at 380
  await sleep(900);

  assert.equal(sentAt.length, 3);
  // Arrival is measured, not sending: a busy machine shifts it by some ms. Without the push-back it is ~20 ms.
  assert.ok(sentAt[2] - sentAt[1] >= 100, `only ${sentAt[2] - sentAt[1]} ms apart`);
});

// ---- Т10: what was filled ----------------------------------------------------------

test("a slice filled in part shows how much, and the plan is not 'completed'", async () => {
  const { v, run } = setup();
  v.onOrder = (_order, apply) => apply(0.004);

  const plan = run(2, 5);
  await sleep(100);

  assert.deepEqual(plan.children.map((c) => [c.status, c.filledSz]), [["partial", 0.004], ["partial", 0.004]]);
  assert.equal(plan.status, "partial");
});

test("slices nobody confirmed are 'unknown', and three in a row stop the plan", async () => {
  const { v, run } = setup();
  v.onOrder = (_order, apply) => { apply(); return down(); };
  v.onInfo = (body) => (body.type === "orderStatus" ? down() : undefined);

  const plan = run(5, 5);
  await sleep(250);

  assert.deepEqual(plan.children.map((c) => c.status), ["unknown", "unknown", "unknown", "pending", "pending"]);
  assert.equal(plan.status, "failed");
  assert.equal(v.submitted.length, 3);
});

test("an accepted slice without a stated fill is 'unknown', not filled whole", async () => {
  const { v, run } = setup();
  v.onOrder = () => ({ status: "ok", response: { type: "order" } });

  const plan = run(1, 0);
  await sleep(50);

  assert.equal(plan.children[0].status, "unknown");
  assert.equal(plan.status, "partial");
});

// ---- cancelling ---------------------------------------------------------------------

test("cancelling counts the slice on its way as in flight, not as dropped, and its result is kept", async () => {
  const { v, ctx, run } = setup();
  v.onOrder = async (_order, apply) => { await sleep(60); return apply(); };
  const plan = run(3, 10_000);
  await sleep(20);

  const { data, summary } = await cancelExecution.run({ planId: plan.id }, ctx);
  await sleep(100);

  assert.deepEqual(data, { planId: plan.id, status: "cancelled", submitted: 0, inFlight: 1, unknown: 0, dropped: 2 });
  assert.match(summary, /in flight/);
  assert.equal(plan.status, "cancelled");
  assert.deepEqual(plan.children.map((c) => c.status), ["submitted", "pending", "pending"]);
});

// ---- Т8: another process, and a client that left --------------------------------------

test("a plan run by another process is visible, and can be cancelled from here", async () => {
  const { v, db, run } = setup();
  const plan = run(3, 120);
  db.prepare("UPDATE execution_plans SET owner_pid = ?").run(process.ppid); // as if its owner were another live process
  const other = new ExecutionRunner(v.trading, db);
  const ctx = { execution: other, trading: v.trading } as unknown as ToolContext;
  const seen = (await executionStatus.run({}, ctx)).data as { plans: Array<{ id: string; status: string }> };

  const { data } = await cancelExecution.run({ planId: plan.id }, ctx);
  await sleep(400);

  assert.deepEqual(seen.plans.map((p) => [p.id, p.status]), [[plan.id, "running"]]);
  assert.equal((data as Body).status, "cancelled");
  assert.ok(v.submitted.length <= 1, "the owner sees the cancel before its next slice");
  assert.equal(plan.status, "cancelled");
  assert.equal(other.get(plan.id)?.status, "cancelled");
});

test("a slice on its way when its process was killed is 'unknown' afterwards, not in flight for good", async () => {
  const { v, db, runner, run } = setup();
  v.onOrder = async (_order, apply) => { await sleep(100); return apply(); };
  const plan = run(2, 10_000);
  await sleep(20);
  runner.cancelAllPending(); // stopping, and the client kills the process before the answer comes

  const after = new ExecutionRunner(v.trading, db).get(plan.id);
  await sleep(120);

  assert.equal(after?.status, "interrupted");
  assert.deepEqual(after?.children.map((c) => c.status), ["unknown", "pending"]);
});

/** The exchange inside the child process: BTC at $50,000, every order filled whole after 500 ms. */
const EXCHANGE = `
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const ctx = { funding: "0", openInterest: "1", prevDayPx: "1", dayNtlVlm: "1", premium: "0", oraclePx: "50000", markPx: "50000", midPx: "50000", impactPxs: null };
    let value = [];
    if (body.type === "metaAndAssetCtxs") value = [{ universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] }, [ctx]];
    if (body.type === "perpDexs") value = [null];
    if (body.type === "userRole") value = body.user === "${ME}" ? { role: "user" } : { role: "agent", data: { user: "${ME}" } };
    if (body.action) {
      process.stderr.write("ORDER-SENT\\n");
      await new Promise((r) => setTimeout(r, 500));
      value = { status: "ok", response: { type: "order", data: { statuses: [{ filled: { totalSz: body.action.orders[0].s, avgPx: "50000", oid: 1 } }] } } };
    }
    return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  };`;

for (const ending of ["the client disconnects", "SIGTERM"] as const) {
  test(`when ${ending}, a running TWAP stops, keeps the result of the slice on its way and the process exits`, { timeout: 30_000 }, async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "hypersignal-twap-")), "test.db");
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(EXCHANGE)}`, "src/server-stdio.ts"],
      {
        env: {
          PATH: process.env.PATH, HYPERSIGNAL_DB_PATH: dbPath, HL_NETWORK: "testnet",
          HL_ENABLE_TRADING: "true", HL_AGENT_PRIVATE_KEY: AGENT_KEY, HL_ACCOUNT_ADDRESS: ME,
        },
        stdio: ["pipe", "ignore", "pipe"],
      },
    );
    let output = "";
    child.stderr.on("data", (chunk) => { output += chunk; });
    const exited = once(child, "exit");
    const seen = async (text: string) => {
      while (!output.includes(text)) {
        assert.equal(child.exitCode ?? child.signalCode, null, `stopped before "${text}": ${output}`);
        await Promise.race([once(child.stderr, "data"), exited]);
      }
    };
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    try {
      await seen("stdio ready");
      send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
      send({ method: "notifications/initialized" });
      send({
        id: 2, method: "tools/call",
        params: { name: "hl_twap_order", arguments: { coin: "BTC", side: "buy", totalSize: 0.002, slices: 2, durationMinutes: 1, confirm: true, dryRun: false } },
      });
      await seen("ORDER-SENT");

      const at = Date.now();
      if (ending === "SIGTERM") child.kill("SIGTERM");
      else child.stdin.end();

      assert.deepEqual(await exited, [0, null]);
      assert.ok(Date.now() - at < 10_000, "it does not wait for the next slice");
      const row = new BetterSqlite3(dbPath).prepare("SELECT plan FROM execution_plans").get() as { plan: string };
      const plan = JSON.parse(row.plan);
      assert.equal(plan.status, "interrupted");
      assert.deepEqual(plan.children.map((c: Body) => c.status), ["submitted", "pending"]);
      assert.equal(output.split("ORDER-SENT").length - 1, 1);
    } finally {
      child.kill("SIGKILL");
    }
  });
}

test("without HYPERSIGNAL_DB_PATH, a server started where it cannot write keeps its database in the home folder", { timeout: 30_000 }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "hypersignal-readonly-"));
  const home = mkdtempSync(join(tmpdir(), "hypersignal-home-"));
  chmodSync(cwd, 0o555); // Claude Desktop starts servers in "/"
  const child = spawn(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), "--import", `data:text/javascript,${encodeURIComponent(EXCHANGE)}`, fileURLToPath(new URL("../src/server-stdio.ts", import.meta.url))],
    { cwd, env: { PATH: process.env.PATH, HOME: home, HL_NETWORK: "testnet" }, stdio: ["pipe", "ignore", "pipe"] },
  );
  let output = "";
  child.stderr.on("data", (chunk) => {
    output += chunk;
    if (output.includes("stdio ready")) child.stdin.end();
  });
  try {
    assert.deepEqual(await once(child, "exit"), [0, null], output);
    assert.ok(existsSync(join(home, ".hypersignal", "hypersignal.db")));
  } finally {
    child.kill("SIGKILL");
    chmodSync(cwd, 0o755);
  }
});
