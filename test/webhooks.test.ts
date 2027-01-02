import { test } from "node:test";
import assert from "node:assert/strict";
import BetterSqlite3 from "better-sqlite3";
import { assertPublicHttpsUrl, isPrivateAddress, WebhookSender, WebhookStore, type Lookup } from "../src/webhook/webhooks.js";

test("every form of an internal address is refused", async () => {
  for (const ip of [
    "::ffff:7f00:1", "::ffff:127.0.0.1", "0:0:0:0:0:ffff:a00:1", "::ffff:1.1.1.1", "::127.0.0.1", "::", "::1",
    "64:ff9b::7f00:1", "64:ff9b::101:101", "64:ff9b:1::1", "2002:7f00:1::", "2001::1",
    "fc00::1", "fd00::1", "fe80::1", "fe80::1%en0", "fec0::1", "feff::1", "ff02::1",
    "0.0.0.0", "127.0.0.1", "10.0.0.1", "172.31.0.1", "192.168.0.1", "169.254.169.254", "100.64.0.1", "224.0.0.1",
    "192.0.0.1", "198.18.0.1", "198.19.255.255", "255.255.255.255", "not an address",
  ]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["1.1.1.1", "93.184.216.34", "192.0.1.1", "198.17.255.255", "198.20.0.1", "2606:4700:4700::1111", "2001:4860:4860::8888"]) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test("an internal address in URL brackets is refused without a DNS lookup", async () => {
  const lookup: Lookup = async () => assert.fail("an address literal needs no lookup");
  for (const host of ["[::ffff:127.0.0.1]", "[::ffff:169.254.169.254]", "[64:ff9b::127.0.0.1]", "[::1]", "0x7f.1"]) {
    await assert.rejects(assertPublicHttpsUrl(`https://${host}/hook`, lookup), { code: "bad_webhook_url" }, host);
  }
  await assertPublicHttpsUrl("https://[2606:4700:4700::1111]/hook", lookup);
});

const URL_WITH_SECRETS = "https://example.com/hook/s3cret-path?token=abc";
const PUBLIC = [{ address: "93.184.216.34", family: 4 }];

/**
 * Sends one event while `fetch` answers with `replies` in turn (the last one
 * repeats): a status code, or an error to throw.
 */
async function deliver(replies: Array<number | Error>, lookup: Lookup = async () => PUBLIC, events = 1) {
  const store = new WebhookStore(new BetterSqlite3(":memory:"));
  store.set("key-1", URL_WITH_SECRETS);
  const pauses: number[] = [];
  const sender = new WebhookSender(store, lookup, async (ms) => void pauses.push(ms));
  let posts = 0;
  let log = "";
  const realFetch = globalThis.fetch;
  const realWrite = process.stderr.write;
  globalThis.fetch = (async () => {
    const reply = replies[Math.min(posts++, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    return new Response(null, { status: reply });
  }) as typeof fetch;
  process.stderr.write = ((chunk: unknown) => ((log += String(chunk)), true)) as typeof process.stderr.write;
  const delivered: boolean[] = [];
  try {
    for (let i = 0; i < events; i++) delivered.push(await sender.notify("key-1", { message: "alert" }));
  } finally {
    globalThis.fetch = realFetch;
    process.stderr.write = realWrite;
  }
  return { delivered, posts, pauses, log };
}

test("a delivery that fails twice with 500 succeeds on the third attempt", async () => {
  let lookups = 0;
  const run = await deliver([500, 500, 200], async () => (lookups++, PUBLIC));

  assert.deepEqual(run.delivered, [true]);
  assert.equal(run.posts, 3);
  assert.equal(lookups, 3, "the address is checked before every attempt");
  assert.equal(run.pauses.length, 2);
});

test("408, 429 and network errors are retried up to three attempts", async () => {
  for (const reply of [408, 429, new TypeError("fetch failed")]) {
    const run = await deliver([reply]);
    assert.deepEqual([run.posts, run.delivered[0]], [3, false], String(reply));
  }
});

test("other 4xx and redirects are not retried", async () => {
  for (const status of [404, 401, 302]) {
    const run = await deliver([status]);
    assert.deepEqual([run.posts, run.delivered[0]], [1, false], String(status));
  }
});

test("an address that turns internal between attempts gets no further POST", async () => {
  let lookups = 0;
  const run = await deliver([500], async () => (lookups++ ? [{ address: "10.0.0.5", family: 4 }] : PUBLIC));

  assert.equal(run.posts, 1);
  assert.deepEqual(run.delivered, [false]);
});

test("a failed DNS lookup is retried", async () => {
  let lookups = 0;
  const run = await deliver([200], async () => {
    if (!lookups++) throw Object.assign(new Error("getaddrinfo"), { code: "EAI_AGAIN" });
    return PUBLIC;
  });

  assert.deepEqual(run.delivered, [true]);
});

test("failures are logged with host, code and attempt, never the URL path or query", async () => {
  const cause = Object.assign(new Error(`connect ${URL_WITH_SECRETS}`), { code: "ECONNREFUSED" });
  const run = await deliver([503, new TypeError(`bad request ${URL_WITH_SECRETS}`, { cause }), 500]);

  assert.match(run.log, /example\.com/);
  assert.match(run.log, /503/);
  assert.match(run.log, /ECONNREFUSED/);
  assert.match(run.log, /"attempt":3/);
  assert.match(run.log, /gave up/);
  assert.doesNotMatch(run.log, /s3cret-path|token|abc/);
});

test("the hourly cap counts events, not attempts", async () => {
  const run = await deliver([500], undefined, 31);

  assert.equal(run.posts, 30 * 3);
});

test("notify never rejects", async () => {
  const store = { get: () => assert.fail("database is closed") } as unknown as WebhookStore;

  assert.equal(await new WebhookSender(store).notify("key-1", {}), false);
});

test("an accepted delivery is not re-sent when discarding the response body fails", async () => {
  const store = new WebhookStore(new BetterSqlite3(":memory:"));
  store.set("key-1", URL_WITH_SECRETS);
  const sender = new WebhookSender(store, async () => PUBLIC, async () => {});
  let posts = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    posts++;
    return new Response(new ReadableStream({ cancel: () => Promise.reject(new Error("socket reset")) }));
  }) as typeof fetch;
  try {
    assert.equal(await sender.notify("key-1", {}), true);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(posts, 1);
});
