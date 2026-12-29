/** x402 payments over MCP (v2 in `_meta`, v1 in the X-PAYMENT header). No network: the facilitator is a stub. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Config } from "../src/config.js";
import { getDb } from "../src/billing/db.js";
import { BillingService, type RequestAuth } from "../src/billing/service.js";
import { ALL_TOOLS } from "../src/tools/index.js";
import { buyPro } from "../src/tools/free/buyPro.js";
import { registerTool, type ToolContext, type ToolDef } from "../src/tools/registry.js";

const PAY_TO = "0x000000000000000000000000000000000000bEEF";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const dbPath = join(mkdtempSync(join(tmpdir(), "hypersignal-payments-")), "test.db");
const config = {
  dbPath,
  x402: {
    enabled: true, payTo: PAY_TO, network: "base", asset: "USDC",
    facilitatorUrl: "http://facilitator.test", pricePerCallUsdc: 0.01,
  },
} as unknown as Config;

const hex = (bytes: number) => `0x${randomBytes(bytes).toString("hex")}`;
const authorization = (value = "10000") => ({
  from: hex(20), to: PAY_TO, value, validAfter: "0", validBefore: "9999999999", nonce: hex(32),
});
type Authorization = ReturnType<typeof authorization>;

const ACCEPTED = {
  scheme: "exact", network: "eip155:8453", amount: "10000", asset: BASE_USDC, payTo: PAY_TO,
  maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" },
};
const v2 = (auth: Authorization, accepted: Record<string, unknown> = ACCEPTED) => ({
  x402Version: 2, resource: { url: "mcp://tool/hl_test" }, accepted, payload: { signature: "0xsig", authorization: auth },
});
const v1Header = (auth: Authorization) =>
  Buffer.from(
    JSON.stringify({ x402Version: 1, scheme: "exact", network: "base", payload: { signature: "0xsig", authorization: auth } }),
  ).toString("base64");

const SETTLED = { success: true, transaction: "0xtx", network: "eip155:8453", payer: "0xpayer" };

/** Runs `body` against a facilitator that accepts every payment and answers /settle with `settle`. */
async function withFacilitator<T>(
  body: (calls: { verify: any[]; settle: any[] }) => Promise<T>,
  settle: { status: number; body: string } = { status: 200, body: JSON.stringify(SETTLED) },
): Promise<T> {
  const calls = { verify: [] as any[], settle: [] as any[] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init: { body: string }) => {
    const isSettle = String(url).endsWith("/settle");
    calls[isSettle ? "settle" : "verify"].push(JSON.parse(init.body));
    return isSettle ? new Response(settle.body, { status: settle.status }) : new Response(JSON.stringify({ isValid: true }));
  }) as unknown as typeof fetch;
  try {
    return await body(calls);
  } finally {
    globalThis.fetch = realFetch;
  }
}

const premium = (run: ToolDef["run"] = async () => ({ summary: "the goods", data: { value: 1 } })): ToolDef => ({
  name: "hl_test", tier: "premium", title: "t", description: "d", inputSchema: {}, outputSchema: { value: z.number() },
  annotations: { readOnlyHint: true }, run,
});

const contextFor = (billing: BillingService, auth: RequestAuth, cfg = config) =>
  ({ mode: "http", config: cfg, billing, subject: billing.subjectFor(auth), authorize: billing.authorizerFor(auth) }) as unknown as ToolContext;

/** A real SDK client that has listed the tools, so it checks every answer against the declared schemas. */
async function clientFor(def: ToolDef, auth: RequestAuth = {}) {
  const server = new McpServer({ name: "test", version: "0" });
  registerTool(server, def, contextFor(new BillingService(config), auth));
  const client = new Client({ name: "test-client", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  await client.listTools();
  return (payment?: unknown): Promise<any> =>
    client.callTool({ name: def.name, arguments: {}, ...(payment === undefined ? {} : { _meta: { "x402/payment": payment } }) });
}

test("an SDK client that listed the tools gets the x402 v2 invoice as a result, with v1 alongside", async () => {
  const call = await clientFor(premium());

  const result = await call();

  assert.equal(result.isError, true);
  const bill = result.structuredContent;
  assert.equal(bill.x402Version, 2);
  assert.equal(bill.error, "payment_required");
  assert.deepEqual(bill.accepts, [ACCEPTED]);
  assert.equal(bill.resource.url, "mcp://tool/hl_test");
  assert.equal(bill.resource.mimeType, "application/json");
  assert.ok(bill.resource.description);
  assert.deepEqual(JSON.parse(result.content[0].text), bill);
  assert.equal(result.content[1].text, bill.message);
  // Clients of the v1 format keep finding theirs where it was.
  assert.equal(bill.x402.x402Version, 1);
  assert.equal(bill.x402.accepts[0].maxAmountRequired, "10000");
  assert.equal(bill.x402.accepts[0].network, "base");
});

test("any tool's error reaches an SDK client: no declared output schema requires fields or forbids extra ones", async () => {
  const server = new McpServer({ name: "test", version: "0" });
  for (const def of ALL_TOOLS) registerTool(server, def, { mode: "http" } as unknown as ToolContext);
  const client = new Client({ name: "test-client", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);

  const { tools } = await client.listTools();

  assert.equal(tools.length, ALL_TOOLS.length);
  for (const { name, outputSchema } of tools) {
    assert.deepEqual(outputSchema?.required ?? [], [], name);
    assert.notEqual((outputSchema as Record<string, unknown>).additionalProperties, false, name);
    assert.ok(Object.keys(outputSchema?.properties ?? {}).length > 0, `${name} still describes its fields`);
  }
});

test("a v2 payment in _meta is verified and settled on the server's terms and answered with a receipt", async () => {
  const auth = authorization();
  await withFacilitator(async (calls) => {
    const call = await clientFor(premium());

    // Same terms, other spelling of the addresses and a client-made timeout.
    const result = await call(v2(auth, { ...ACCEPTED, payTo: PAY_TO.toLowerCase(), maxTimeoutSeconds: 9999 }));

    assert.notEqual(result.isError, true);
    assert.deepEqual(result.structuredContent, { value: 1 });
    assert.deepEqual(result._meta["x402/payment-response"], SETTLED);
    assert.equal(calls.settle.length, 1);
    assert.deepEqual(calls.settle[0], calls.verify[0]);
    assert.equal(calls.verify[0].x402Version, 2);
    assert.deepEqual(calls.verify[0].paymentRequirements, ACCEPTED);
    assert.deepEqual(calls.verify[0].paymentPayload.accepted, ACCEPTED);
    assert.deepEqual(calls.verify[0].paymentPayload.payload, { signature: "0xsig", authorization: auth });
  });
});

test("a receipt names the payer and network even when the facilitator leaves them out", async () => {
  const auth = authorization();
  const result = await withFacilitator(
    async () => (await clientFor(premium()))(v2(auth)),
    { status: 200, body: JSON.stringify({ success: true, transaction: "0xtx" }) },
  );

  assert.deepEqual(result._meta["x402/payment-response"], {
    success: true, transaction: "0xtx", network: "eip155:8453", payer: auth.from,
  });
});

test("a payment for other terms than the server's is refused without asking the facilitator", async () => {
  const other = { scheme: "upto", network: "eip155:84532", amount: "1", asset: hex(20), payTo: hex(20) };
  await withFacilitator(async (calls) => {
    const call = await clientFor(premium(), { clientIp: "198.51.100.1" });
    for (const [field, value] of Object.entries(other)) {
      const result = await call(v2(authorization(), { ...ACCEPTED, [field]: value }));

      assert.equal(result.isError, true, field);
      assert.equal(result.structuredContent.reason, "payment_mismatch", field);
      assert.equal(result.structuredContent.accepts[0].amount, "10000", field);
    }
    assert.equal(calls.verify.length + calls.settle.length, 0);
  });
});

test("a malformed payment is refused with an invoice and never reaches the facilitator", async () => {
  const auth = authorization();
  const malformed: unknown[] = [
    null, {}, { ...v2(auth), x402Version: 1 }, { ...v2(auth), accepted: undefined },
    v2({ ...auth, nonce: undefined as unknown as string }), v2({ ...auth, from: "0xPayer" }),
  ];
  await withFacilitator(async (calls) => {
    const call = await clientFor(premium(), { clientIp: "198.51.100.2" });
    for (const payment of malformed) {
      const result = await call(payment);
      assert.equal(result.structuredContent.reason, "malformed_payment", JSON.stringify(payment));
      assert.ok(result.structuredContent.accepts);
    }
    const nullHeader = Buffer.from("null").toString("base64");
    const viaHeader = await (await clientFor(premium(), { xPayment: nullHeader }))();
    assert.equal(viaHeader.structuredContent.reason, "malformed_payment_header");
    assert.equal(calls.verify.length, 0);
  });
});

test("one signature pays for one call, whichever channels it is sent through", async () => {
  for (const [first, second] of [["meta", "meta"], ["meta", "header"], ["header", "meta"], ["header", "header"]]) {
    const auth = authorization();
    // The IP still has its trial calls: a refused payment must not be served as one.
    const pay = async (channel: string, sent: Authorization) =>
      channel === "meta"
        ? (await clientFor(premium(), { clientIp: "198.51.100.3" }))(v2(sent))
        : (await clientFor(premium(), { clientIp: "198.51.100.3", xPayment: v1Header(sent) }))();
    await withFacilitator(async (calls) => {
      const paid = await pay(first, auth);
      const replayed = await pay(second, { ...auth, nonce: auth.nonce.toUpperCase().replace("0X", "0x") });

      assert.notEqual(paid.isError, true, `${first} then ${second}`);
      assert.equal(paid._meta["x402/payment-response"].transaction, "0xtx");
      assert.equal(replayed.isError, true, `${first} then ${second}`);
      assert.equal(replayed.structuredContent.reason, "payment_replayed");
      assert.equal(calls.settle.length, 1);
    });
  }
});

test("with a payment in both places the one in _meta is used", async () => {
  const [inHeader, inMeta] = [authorization(), authorization()];
  await withFacilitator(async (calls) => {
    const call = await clientFor(premium(), { xPayment: v1Header(inHeader) });

    await call(v2(inMeta));

    assert.deepEqual(calls.settle.map((c) => c.paymentPayload.payload.authorization.nonce), [inMeta.nonce]);
  });
});

test("a refused settlement answers with a v2 invoice and without the tool's result", async () => {
  const result = await withFacilitator(
    async () => (await clientFor(premium()))(v2(authorization())),
    { status: 200, body: JSON.stringify({ success: false, errorReason: "insufficient_funds", transaction: "" }) },
  );

  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.reason, "settlement_failed");
  assert.equal(result.structuredContent.x402Version, 2);
  assert.deepEqual(result.structuredContent.accepts, [ACCEPTED]);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.ok(!JSON.stringify(result).includes("the goods"));
});

test("an unknown settlement outcome sends no new invoice and keeps the signature reserved", async () => {
  const auth = authorization();
  await withFacilitator(async () => {
    const call = await clientFor(premium());

    const unknown = await call(v2(auth));
    const retry = await call(v2(auth));

    assert.equal(unknown.structuredContent.reason, "settlement_unconfirmed");
    assert.equal(unknown.structuredContent.accepts, undefined);
    assert.equal(unknown.structuredContent.x402, undefined);
    assert.ok(!JSON.stringify(unknown).includes("the goods"));
    assert.equal(retry.structuredContent.reason, "payment_replayed");
  }, { status: 502, body: "<html>Bad Gateway</html>" });
});

test("repeating a payment whose settlement is unknown brings no new invoice, for a call and for Pro", async () => {
  const { rawKey } = new BillingService(config).issueFreeKey("replay-after-502");
  await withFacilitator(async (calls) => {
    const proTerms = { ...ACCEPTED, amount: "29000000" };
    for (const [name, def, auth, accepted, value] of [
      ["call", premium(), {}, ACCEPTED, "10000"],
      ["call with a key", premium(), { apiKey: rawKey }, ACCEPTED, "10000"],
      ["hl_buy_pro", buyPro, {}, proTerms, "29000000"],
    ] as const) {
      const signed = authorization(value);
      const call = await clientFor(def, auth);
      const viaHeader = await clientFor(def, { ...auth, xPayment: v1Header(signed) });
      assert.equal((await call(v2(signed, accepted))).structuredContent.reason, "settlement_unconfirmed", name);

      for (const retry of [await call(v2(signed, accepted)), await viaHeader()]) {
        const { reason, message, accepts, x402, nextStep } = retry.structuredContent;
        assert.equal(retry.isError, true, name);
        assert.equal(reason, "payment_replayed", name);
        assert.deepEqual([accepts, x402, nextStep], [undefined, undefined, undefined], name);
        assert.match(message, /already used.*may have gone through.*do not pay again/i, name);
        assert.doesNotMatch(message.replace(/do not pay again/i, ""), /\bpay\b/i, name);
        assert.deepEqual(retry.content.map((c: { text: string }) => c.text), [message], name);
      }
    }
    assert.equal(calls.settle.length, 3);
  }, { status: 502, body: "<html>Bad Gateway</html>" });
});

test("a result that breaks the tool's schema is not charged: no settlement, quota and trial given back", async () => {
  const broken = premium(async () => ({ summary: "the goods", data: { value: "not a number" } }));
  const billing = new BillingService(config);
  const { rawKey } = billing.issueFreeKey("schema-mismatch");
  const auth = authorization();
  await withFacilitator(async (calls) => {
    const paid = await (await clientFor(broken))(v2(auth));
    const onKey = await (await clientFor(broken, { apiKey: rawKey }))();
    const onTrial = await (await clientFor(broken, { clientIp: "198.51.100.4" }))();

    for (const result of [paid, onKey, onTrial]) {
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.error, "internal_error");
      assert.ok(!JSON.stringify(result).includes("the goods"));
    }
    assert.equal(calls.settle.length, 0);
    assert.equal(billing.freeKeyUsage("schema-mismatch"), 0);
    const trialUse = getDb(dbPath).prepare(`SELECT COALESCE(SUM(count), 0) AS n FROM usage_counters WHERE key_hash LIKE 'trial:%'`).get();
    assert.deepEqual(trialUse, { n: 0 });
    // The payment was released, so it still buys a call that works.
    assert.notEqual((await (await clientFor(premium()))(v2(auth))).isError, true);
  });
});

test("hl_buy_pro is bought through _meta, and still through the v1 header", async () => {
  await withFacilitator(async (calls) => {
    const bill = (await (await clientFor(buyPro))()).structuredContent;
    assert.equal(bill.accepts[0].amount, "29000000");
    assert.equal(bill.resource.url, "mcp://tool/hl_buy_pro");

    const viaMeta = await (await clientFor(buyPro))(v2(authorization("29000000"), bill.accepts[0]));
    const cheap = await (await clientFor(buyPro))(v2(authorization()));
    const viaHeader = await (await clientFor(buyPro, { xPayment: v1Header(authorization("29000000")) }))();

    for (const bought of [viaMeta, viaHeader]) {
      assert.match(bought.structuredContent.apiKey, /^hs_pro_/);
      assert.equal(bought._meta["x402/payment-response"].success, true);
    }
    assert.equal(cheap.structuredContent.reason, "payment_mismatch");
    assert.equal(calls.settle.length, 2);
  });
});

test("hl_buy_pro with a wrong key is refused before any invoice or payment; an expired Pro key is still renewed", async () => {
  await withFacilitator(async (calls) => {
    const payment = v2(authorization("29000000"), { ...ACCEPTED, amount: "29000000" });
    const wrong = await clientFor(buyPro, { apiKey: "hs_pro_mistyped" });
    const viaHeader = await clientFor(buyPro, { apiKey: "hs_pro_mistyped", xPayment: v1Header(authorization("29000000")) });

    for (const refused of [await wrong(), await wrong(payment), await viaHeader()]) {
      assert.equal(refused.isError, true);
      assert.equal(refused.structuredContent.reason, "invalid_api_key");
      assert.equal(refused.structuredContent.accepts, undefined);
      assert.equal(refused.structuredContent.x402, undefined);
      assert.match(refused.structuredContent.message, /not valid/);
    }
    assert.deepEqual([calls.verify.length, calls.settle.length], [0, 0]);

    const { rawKey } = new BillingService(config).issueFreeKey("buy-pro-expired");
    getDb(dbPath)
      .prepare(`UPDATE api_keys SET tier='pro', label='pro-x402', expires_at=? WHERE key_hash = (SELECT key_hash FROM free_key_grants WHERE fingerprint=?)`)
      .run(Date.now() - 1000, "buy-pro-expired");
    const renewed = await (await clientFor(buyPro, { apiKey: rawKey }))(payment);
    assert.equal(renewed.structuredContent.renewed, true, "the refused payment was not used up either");
  });
});

test("the payment script pays over v2 while trial calls remain, and does not take an unpaid answer for success", async () => {
  const cfg = { ...config, x402: { ...config.x402, network: "base-sepolia" } } as Config;
  const seen: any[] = [];
  let dropReceipt = false;
  const http = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (req.url !== "/mcp") {
      seen.push({ url: req.url, ...body });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url === "/verify" ? { isValid: true } : { ...SETTLED, network: "eip155:84532" }));
      return;
    }
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const billing = new BillingService({ ...cfg, x402: { ...cfg.x402, facilitatorUrl: base } } as Config);
    const server = new McpServer({ name: "test", version: "0" });
    const def = { ...premium(), name: "hl_funding_screener", inputSchema: { limit: z.number() } };
    const ctx = contextFor(billing, { clientIp: "198.51.100.5" }, cfg);
    // An answer served for free although a payment was sent, as a server that ignores payments would.
    registerTool(server, def, dropReceipt && body.params._meta?.["x402/payment"]?.payload ? { ...ctx, authorize: async () => undefined } : ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const script = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/x402-test-payment.ts", ...args]);
  const key = join(mkdtempSync(join(tmpdir(), "hypersignal-script-")), "testnet.key");
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  try {
    await script("--new-key", key);

    const { stdout } = await script("--key", key, "--server", url);

    assert.match(stdout, /Paid call succeeded.*0xtx/s);
    assert.deepEqual(seen.map((s) => [s.url, s.x402Version]), [["/verify", 2], ["/settle", 2]]);
    assert.equal(seen[0].paymentRequirements.network, "eip155:84532");

    dropReceipt = true;
    await assert.rejects(script("--key", key, "--server", url), /receipt/i);
  } finally {
    http.close();
  }
});
