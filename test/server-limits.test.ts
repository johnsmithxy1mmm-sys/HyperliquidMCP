/** What the HTTP server refuses before any tool runs: batches, floods, oversized bodies. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/config.js";
import { BillingService } from "../src/billing/service.js";
import { buildHttpApp } from "../src/http/app.js";
import { Core } from "../src/server-core.js";

process.env.TRUST_PROXY = "true"; // lets each test pick its client address
process.env.MCP_CORS_ORIGIN = "https://client.test";
process.env.HYPERSIGNAL_ADMIN_SECRET = "test-admin";

const config = {
  dbPath: join(mkdtempSync(join(tmpdir(), "hypersignal-limits-")), "test.db"),
  httpPath: "/mcp", network: "mainnet", infoBaseUrl: "http://hl.test/info",
  requestTimeoutMs: 30_000, maxRetries: 0, rateWeightPerMin: 1100, whaleAddresses: [], x402: { enabled: false },
} as unknown as Config;

const realFetch = globalThis.fetch;
let upstreamCalls = 0;
let hungStarted = () => {};
let hungAborted = () => {};
globalThis.fetch = (async (url: any, init: any) => {
  if (!String(url).startsWith("http://hl.test")) return realFetch(url, init);
  upstreamCalls++;
  if (JSON.parse(init.body).type === "frontendOpenOrders") {
    return new Promise<Response>((_resolve, reject) => {
      init.signal.addEventListener("abort", () => { hungAborted(); reject(new DOMException("aborted", "AbortError")); });
      hungStarted();
    });
  }
  return new Response(JSON.stringify([{ universe: [] }, []]), { status: 200 });
}) as typeof fetch;

const app = buildHttpApp({
  core: new Core(config), billing: new BillingService(config), engine: { status: () => ({ lastTickAt: null, lastTickError: null }) },
});
const server = app.listen(0);
after(() => {
  globalThis.fetch = realFetch;
  server.closeAllConnections();
  server.close();
});
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const post = (body: string, ip: string, contentType = "application/json") =>
  fetch(`${base}/mcp`, {
    method: "POST", body,
    headers: { "content-type": contentType, accept: "application/json, text/event-stream", "x-forwarded-for": ip },
  });
const get = (path: string, ip: string) => fetch(base + path, { headers: { "x-forwarded-for": ip } });
const toolCall = (id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "hl_get_markets", arguments: {} } });

/** Statuses of `n` requests, each from the next address of `ips`. */
async function statuses(n: number, ips: (i: number) => string, send: (ip: string) => Promise<Response>): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const res = await send(ips(i));
    await res.arrayBuffer();
    out.push(res.status);
  }
  return out;
}

test("a JSON-RPC batch is refused whole, whatever its size, and runs no tool", async () => {
  for (const size of [100, 1]) {
    const res = await post(JSON.stringify(Array.from({ length: size }, (_, i) => toolCall(i))), "198.51.100.1");

    assert.equal(res.status, 400);
    const { error } = (await res.json()) as any;
    assert.deepEqual(error, { code: -32600, message: "Batch requests are not supported; send one message per request." });
  }
  await post(JSON.stringify([toolCall(1)]), "198.51.100.1", "text/plain; x=application/json");
  assert.equal(upstreamCalls, 0);

  const single = await post(JSON.stringify(toolCall(1)), "198.51.100.1");
  assert.equal(single.status, 200);
  assert.equal(upstreamCalls, 1);
});

test("malformed bodies spend the rate limit: the 121st in a minute gets 429, with CORS headers", async () => {
  const codes = await statuses(120, () => "198.51.100.2", (ip) => post("{broken", ip));
  assert.deepEqual([...new Set(codes)], [400]);

  const refused = await post("{broken", "198.51.100.2");

  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get("access-control-allow-origin"), "https://client.test");
});

test("a body over 2 MB is refused with 413 as JSON-RPC", async () => {
  const res = await post(JSON.stringify({ pad: "x".repeat(2 * 1024 * 1024) }), "198.51.100.3");

  assert.equal(res.status, 413);
  const reply = (await res.json()) as any;
  assert.equal(reply.jsonrpc, "2.0");
  assert.match(reply.error.message, /2 MB/);
});

test("one IPv6 /64 and one IPv4 address in either notation are one client on every limited path", async () => {
  const v6 = (net: string) => (i: number) => `2001:db8:0:${net}::${(i + 1).toString(16)}`;
  const v4 = (i: number) => (i % 2 ? "::ffff:198.51.100.4" : "198.51.100.4");
  for (const [limit, send] of [
    [120, (ip: string) => post("{broken", ip)],
    [10, (ip: string) => get("/admin/stats", ip)],
    [60, (ip: string) => get("/track-record.json", ip)],
    [60, (ip: string) => get("/track-record", ip)],
  ] as const) {
    for (const ips of [v6("a"), v4]) {
      const codes = await statuses(limit + 1, ips, send);
      assert.equal(codes.indexOf(429), limit);
    }
    assert.notEqual((await send(v6("b")(0))).status, 429, "the next /64 is another client");
  }
});

test("a client that disconnects takes its request to Hyperliquid with it", { timeout: 5_000 }, async () => {
  const started = new Promise<void>((resolve) => { hungStarted = resolve; });
  const aborted = new Promise<void>((resolve) => { hungAborted = resolve; });
  const client = new AbortController();
  const res = fetch(`${base}/mcp`, {
    method: "POST", signal: client.signal,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-forwarded-for": "198.51.100.9" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hl_get_open_orders", arguments: { address: `0x${"1".repeat(40)}` } } }),
  });
  res.catch(() => {});
  await started;

  client.abort();

  await aborted;
});
