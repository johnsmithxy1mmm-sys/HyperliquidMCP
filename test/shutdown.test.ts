/** A deploy stops the server: answers in progress arrive first, idle connections do not hold it. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import http from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTool, type ToolContext } from "../src/tools/registry.js";

/** Hyperliquid inside the child process: one market, and an order book that takes 700 ms. */
const EXCHANGE = `
  globalThis.fetch = async (_url, init) => {
    const { type } = JSON.parse(init.body);
    const ctx = { funding: "0", openInterest: "1", prevDayPx: "1", dayNtlVlm: "1", premium: "0", oraclePx: "1", markPx: "1", midPx: "1", impactPxs: null };
    let value = [];
    if (type === "metaAndAssetCtxs") value = [{ universe: [{ name: "BTC", szDecimals: 3, maxLeverage: 40 }] }, [ctx]];
    if (type === "perpDexs") value = [null];
    if (type === "l2Book") {
      process.stderr.write("BOOK-REQUESTED\\n");
      await new Promise((r) => setTimeout(r, 700));
      value = { coin: "BTC", time: 1, levels: [[{ px: "99", sz: "1", n: 1 }], [{ px: "101", sz: "1", n: 1 }]] };
    }
    return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
  };`;

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  return port;
}

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  test(`${signal} lets the running call answer, takes no new connections and exits with 0`, { timeout: 20_000 }, async () => {
    const port = await freePort();
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(EXCHANGE)}`, "src/server-http.ts"],
      {
        env: { PATH: process.env.PATH, PORT: String(port), HYPERSIGNAL_DB_PATH: join(mkdtempSync(join(tmpdir(), "hypersignal-stop-")), "test.db") },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let output = "";
    child.stderr.on("data", (chunk) => { output += chunk; });
    const exited = once(child, "exit");
    const seen = async (text: string) => {
      while (!output.includes(text)) {
        assert.equal(child.exitCode ?? child.signalCode, null, `stopped before "${text}"`);
        await Promise.race([once(child.stderr, "data"), exited]);
      }
    };
    const agent = new http.Agent({ keepAlive: true });
    try {
      await seen("http ready");
      const idle = connect(port, "127.0.0.1").on("error", () => {}); // connected, never asked anything
      await new Promise<void>((resolve, reject) => {
        http.get({ port, host: "127.0.0.1", path: "/healthz", agent }, (res) => res.resume().on("end", resolve)).on("error", reject);
      });
      const answer = fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hl_get_orderbook", arguments: { coin: "BTC" } } }),
      }).then((res) => res.json() as Promise<any>);
      answer.catch(() => {});
      await seen("BOOK-REQUESTED");

      const signalledAt = Date.now();
      child.kill(signal);
      await seen("shutting down");
      child.kill(signal); // a repeated signal changes nothing
      await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`), "new connections are refused");

      assert.equal((await answer).result.structuredContent.midPx, 100);
      assert.deepEqual(await exited, [0, null]);
      assert.ok(Date.now() - signalledAt < 3_000, "idle connections do not hold the exit");
      idle.destroy();
    } finally {
      agent.destroy();
      child.kill("SIGKILL");
    }
  });
}

test("a payment being settled for a client that has already left is waited for", async () => {
  const { gracefulStop } = await import("../src/http/shutdown.js");
  let settled!: () => void;
  let handler!: (args: object) => Promise<unknown>;
  registerTool(
    { registerTool: (_n: string, _c: unknown, h: typeof handler) => { handler = h; } } as unknown as McpServer,
    { name: "hl_test", tier: "premium", title: "t", description: "d", inputSchema: {}, annotations: {}, run: async () => ({ summary: "ok", data: {} }) },
    {
      mode: "http", subject: "a",
      authorize: async () => ({ refund: () => {}, settle: () => new Promise((resolve) => { settled = () => resolve({} as never); }) }),
    } as unknown as ToolContext,
  );
  const server = http.createServer().listen(0);
  await once(server, "listening");
  const stop = gracefulStop(server);
  const call = handler({});
  await new Promise((resolve) => setImmediate(resolve));

  let stopped = false;
  const stopping = stop().then((complete) => { stopped = true; return complete; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopped, false);

  settled();
  await call;
  assert.equal(await stopping, true);
});

test("work that never ends is given up on when the grace period is over", async () => {
  const { gracefulStop } = await import("../src/http/shutdown.js");
  const server = http.createServer(() => {}).listen(0); // never answers
  await once(server, "listening");
  const stop = gracefulStop(server, 50);
  http.get({ port: (server.address() as AddressInfo).port }).on("error", () => {});
  await once(server, "request");

  assert.equal(await stop(), false);
});

test("Fly sends the signal the server handles and waits longer than its grace period", () => {
  const [head] = readFileSync("fly.toml", "utf8").split(/^\[/m); // later keys would belong to a table
  assert.match(head, /^kill_signal = "SIGTERM"$/m);
  assert.match(head, /^kill_timeout = 45$/m);
});
