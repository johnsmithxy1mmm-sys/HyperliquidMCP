import assert from "node:assert/strict";
import { test } from "node:test";
import { log, redact } from "../src/logger.js";

// Invented values in the real formats.
const PRO = `hs_pro_${"Ab1_".repeat(7)}Ab1-`;
const FREE = `hs_free_${"Zy9-".repeat(8)}`;
const BOT = `123456789:${"AAx_".repeat(8)}AA-`;

function logged(fn: () => void): string {
  const write = process.stderr.write.bind(process.stderr);
  let out = "";
  process.stderr.write = ((chunk: string) => ((out += chunk), true)) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = write;
  }
  return out;
}

test("keys and the bot token are masked in the message and in nested fields", () => {
  const line = logged(() =>
    log.error(`bad key ${PRO}, retrying`, {
      detail: { list: [`url https://api.telegram.org/bot${BOT}/sendMessage`, `${FREE}.`] },
    }),
  );
  for (const secret of [PRO, FREE, BOT]) assert.ok(!line.includes(secret), line);
  assert.match(line, /bad key «redacted», retrying/);
  assert.match(line, /bot«redacted»\/sendMessage/);
  assert.match(line, /"«redacted»\."/);
});

test("the text of an Error is logged, with keys masked", () => {
  const err = Object.assign(new TypeError(`fetch ${BOT} failed`), { code: "E_NET", cause: new Error(`with ${PRO}`) });
  const out = redact({ err }) as { err: { name: string; message: string; code: string; cause: { message: string } } };
  assert.equal(out.err.name, "TypeError");
  assert.equal(out.err.message, "fetch «redacted» failed");
  assert.equal(out.err.code, "E_NET");
  assert.equal(out.err.cause.message, "with «redacted»");
});

test("ordinary strings are left alone", () => {
  for (const s of [
    "2026-12-31T23:59:59.000Z",
    "http://localhost:8080/healthz",
    "keys start with hs_pro_ or hs_free_",
    "1735689600000: xyz:TSLA position 0x1234567890abcdef1234567890abcdef12345678",
  ]) {
    assert.equal(redact(s), s);
  }
});
