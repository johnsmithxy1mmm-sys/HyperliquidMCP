/** Settings the server cannot read stop it at startup; they never turn into a default. */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _resetConfigForTests, loadConfig } from "../src/config.js";
import { BillingService } from "../src/billing/service.js";

const NUMERIC = [
  "HL_REQUEST_TIMEOUT_MS", "HL_MAX_RETRIES", "HL_RATE_WEIGHT_PER_MIN", "PORT", "HL_BUILDER_FEE_TENTHS_BPS",
  "HL_MAX_ORDER_NOTIONAL_USD", "X402_PRICE_PER_CALL_USDC", "X402_PRO_PRICE_USDC", "HL_TRIAL_CALLS",
  "ALERT_INTERVAL_SEC", "HTTP_RATE_LIMIT_PER_MIN", "HL_WHALE_SNAPSHOT_MIN", "HL_COHORT_REFRESH_MIN",
  "HL_COHORT_MIN_EQUITY", "HL_COHORT_SIZE", "HL_SCORE_SAMPLE_INTERVAL_HOURS", "HL_SCORE_SAMPLE_DELAY_SEC",
  "HL_SCORE_SAMPLE_SIZE",
];
const OTHERS = ["HL_NETWORK", "HYPERSIGNAL_DB_PATH", "HL_AGENT_PRIVATE_KEY"];

let before: NodeJS.ProcessEnv;
beforeEach(() => {
  before = { ...process.env };
  for (const name of [...NUMERIC, ...OTHERS]) delete process.env[name];
  _resetConfigForTests();
});
afterEach(() => {
  process.env = before;
  _resetConfigForTests();
});
const load = (env: Record<string, string>) => {
  Object.assign(process.env, env);
  _resetConfigForTests();
  return loadConfig();
};
const refusal = (env: Record<string, string>): string => {
  try {
    load(env);
  } catch (err) {
    return (err as Error).message;
  } finally {
    for (const name of Object.keys(env)) delete process.env[name];
  }
  return "";
};

test("HL_NETWORK ignores case and spaces, is mainnet when empty, and anything else is refused", () => {
  for (const [value, network] of [[" MainNet ", "mainnet"], ["Testnet", "testnet"], ["testnet ", "testnet"], ["", "mainnet"], [" ", "mainnet"]]) {
    const config = load({ HL_NETWORK: value });
    assert.equal(config.network, network, JSON.stringify(value));
    assert.equal(config.exchangeBaseUrl.includes("testnet"), network === "testnet");
  }
  assert.match(refusal({ HL_NETWORK: "prod" }), /HL_NETWORK.*mainnet.*testnet/);
});

test("every numeric setting refuses what is not a plain number, by name", () => {
  for (const name of NUMERIC) {
    for (const value of ["$500", "1,000", "10k", "NaN", "Infinity", "0x10", "1e999"]) {
      assert.match(refusal({ [name]: value }), new RegExp(name), `${name}=${value}`);
    }
    assert.equal(refusal({ [name]: " " }), "", `${name} left empty`);
    assert.equal(refusal({ [name]: " 7 " }), "", `${name}=7`);
  }
});

test("one message names every bad setting and prints no value", () => {
  const secret = "hunter2-secret";
  const message = refusal({ HL_NETWORK: secret, HL_MAX_ORDER_NOTIONAL_USD: secret, HL_SCORE_SAMPLE_SIZE: secret, HL_AGENT_PRIVATE_KEY: "0xdeadbeef" });

  for (const name of ["HL_NETWORK", "HL_MAX_ORDER_NOTIONAL_USD", "HL_SCORE_SAMPLE_SIZE"]) assert.ok(message.includes(name), name);
  assert.ok(!message.includes(secret) && !message.includes("deadbeef") && !message.includes("HL_AGENT_PRIVATE_KEY"));
});

test("numbers out of bounds are still clamped", () => {
  const config = load({ HL_REQUEST_TIMEOUT_MS: "0", HL_MAX_RETRIES: "-1", HL_BUILDER_FEE_TENTHS_BPS: "500", X402_PRO_PRICE_USDC: "0" });
  assert.deepEqual(
    [config.requestTimeoutMs, config.maxRetries, config.builder.feeTenthsBps, config.x402.proPriceUsdc, config.maxOrderNotionalUsd],
    [500, 0, 100, 0.01, 10_000],
  );
  assert.equal(load({ X402_PRO_PRICE_USDC: "" }).x402.proPriceUsdc, undefined);
});

test("an empty HYPERSIGNAL_DB_PATH means the default file; an in-memory base must be asked for", () => {
  for (const value of ["", "   "]) assert.equal(load({ HYPERSIGNAL_DB_PATH: value }).dbPath, "./data/hypersignal.db");
  assert.equal(load({ HYPERSIGNAL_DB_PATH: ":memory:" }).dbPath, ":memory:");
  assert.equal(new BillingService(loadConfig()).trialCalls, 5);
});

test("both servers refuse to start on a setting they would read only later, before touching the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "hypersignal-env-"));
  for (const entry of ["src/server-http.ts", "src/server-stdio.ts"]) {
    const dbPath = join(dir, "never.db");
    const run = spawnSync(process.execPath, ["--import", "tsx", entry], {
      env: { PATH: process.env.PATH, HYPERSIGNAL_DB_PATH: dbPath, HL_SCORE_SAMPLE_SIZE: "10k", HL_TRIAL_CALLS: "2.5", HL_NETWORK: "prod" },
      timeout: 30_000, encoding: "utf8", input: "",
    });
    assert.equal(run.status, 1, entry);
    for (const name of ["HL_SCORE_SAMPLE_SIZE", "HL_TRIAL_CALLS", "HL_NETWORK"]) assert.ok(run.stderr.includes(name), `${entry}: ${name}`);
    assert.equal(existsSync(dbPath), false);
  }
});
