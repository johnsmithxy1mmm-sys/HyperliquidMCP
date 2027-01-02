/** A fired event can be verified by somebody who has only the event and the text of hl_signal_pubkey. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import Database from "better-sqlite3";
import { AlertEngine } from "../src/alerts/engine.js";
import { SignalSigner } from "../src/signals/signer.js";
import { AlertStore } from "../src/store/alertStore.js";
import { ScoreStore } from "../src/store/scoreStore.js";
import { SignalStore } from "../src/store/signalStore.js";
import { SqliteSnapshotStore } from "../src/store/sqliteSnapshots.js";
import { signalPubkey } from "../src/tools/free/signalPubkey.js";
import type { ToolContext } from "../src/tools/registry.js";

/** Does what `text` says and nothing else: no import from the signer. */
function verifies(text: string, publicKey: string, source: Record<string, unknown>, ts: number): boolean {
  const named = /exactly four fields, \{([^}]+)\}/.exec(text)?.[1].split(", ") ?? Object.keys(source);
  const sorted = (o: Record<string, unknown>) => `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${k === "payload" ? sorted(o[k] as Record<string, unknown>) : JSON.stringify(o[k])}`).join(",")}}`;
  const message = sorted({ ts, payload: Object.fromEntries(named.map((k) => [k, source[k]])) });
  const signed = /sha256 over/.test(text) ? createHash("sha256").update(message).digest() : Buffer.from(message, "utf8");
  const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  return verify(null, signed, key, Buffer.from(String(source.signature), "base64"));
}

test("the text of hl_signal_pubkey is enough to verify a polled event and a webhook body", async () => {
  const db = new Database(":memory:");
  const signer = new SignalSigner();
  const store = { alerts: new AlertStore(db), signals: new SignalStore(db), snapshots: new SqliteSnapshotStore(db), scores: new ScoreStore(db) };
  const hl = {
    metaAndAssetCtxs: async () => [
      { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] },
      [{ markPx: "60000.5", prevDayPx: "1", funding: "0.001", oraclePx: "1", openInterest: "1", dayNtlVlm: "1" }],
    ],
  };
  const ctx = { hl, store, signer } as unknown as ToolContext;
  store.alerts.create("key-1", "funding_apr", { coin: "BTC", aprThreshold: 0.5 }, 60);
  const bodies: Array<Record<string, unknown>> = [];

  await new AlertEngine(ctx.hl, ctx.store, signer, ctx, (_subject, _message, payload) => bodies.push(payload)).tick();

  const { data } = await signalPubkey.run({}, ctx);
  const { canonicalization, publicKey } = data as { canonicalization: string; publicKey: string };
  const [event] = JSON.parse(JSON.stringify(store.alerts.pollUnacked("key-1")));
  const [body] = JSON.parse(JSON.stringify(bodies));
  assert.equal(verifies(canonicalization, publicKey, event.payload, event.at), true);
  assert.equal(verifies(canonicalization, publicKey, body, body.at), true);
  assert.equal(verifies(canonicalization, publicKey, { ...event.payload, refPx: 1 }, event.at), false);
});
