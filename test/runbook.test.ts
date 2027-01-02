import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { BillingService } from "../src/billing/service.js";
import { loadConfig } from "../src/config.js";
import { redact } from "../src/logger.js";
import { FREE_TOOLS, PREMIUM_TOOLS } from "../src/tools/index.js";

const root = resolve(import.meta.dirname, "..");
const runbook = readFileSync(join(root, "docs/RUNBOOK.md"), "utf8");
// What the hosted HTTP server registers: no trading, no local-only tools.
const hosted = [...FREE_TOOLS, ...PREMIUM_TOOLS].filter((t) => !t.localOnly);

test("RUNBOOK states the real number of hosted tools", () => {
  const stated = [...runbook.matchAll(/должно быть (\d+)|tools\/list = (\d+)/g)].map((m) => Number(m[1] ?? m[2]));
  assert.deepEqual(stated, [hosted.length, hosted.length]);
  assert.ok(runbook.includes(`${hosted.filter((t) => t.tier === "free").length} free tools`));
});

test("RUNBOOK names the app from fly.toml and not the old one", () => {
  const app = /^app = "([^"]+)"/m.exec(readFileSync(join(root, "fly.toml"), "utf8"))![1]!;
  assert.ok(runbook.includes(`https://${app}.fly.dev/healthz`));
  for (const m of runbook.matchAll(/(?:--app |fly apps (?:create|restart) )([\w-]+)/g)) assert.equal(m[1], app);
  assert.ok(!runbook.includes("hypersignal-mcp-ns8x"));
});

test("RUNBOOK is for 1.18.0 and documents /admin/stats", () => {
  assert.match(runbook, /"version":"1\.18\.0"/);
  assert.match(runbook, /healthz = 1\.18\.0/);
  assert.ok(runbook.includes("/admin/stats"));
});

test("RUNBOOK backs up with the command and restores without stale -wal and -shm", () => {
  assert.ok(runbook.includes("node /app/dist/backup.js"));
  assert.match(runbook, /rm -f hypersignal\.db-wal hypersignal\.db-shm && mv /);
  assert.doesNotMatch(runbook, /sftp get \/app\/data\/hypersignal\.db /);
});

test("the keys RUNBOOK and LAUNCH generate are accepted by the server and masked inside a log line", async () => {
  const launch = readFileSync(join(root, "docs/LAUNCH.md"), "utf8");
  const commandsIn = (text: string) =>
    [...text.matchAll(/node -e "[^"]*randomBytes\(24\)[^"]*"|(?:echo "[^"\n]*)?openssl rand -hex 24(?:\)")?/g)].map(([command]) => command);
  const commands = [...commandsIn(runbook), ...commandsIn(launch)];
  assert.deepEqual([commandsIn(runbook).length, commandsIn(launch).length], [2, 3]); // 2.1 and 7.2; step 2 twice and issuing a key
  const keys = commands.flatMap((command) => execSync(command, { encoding: "utf8" }).trim().split("\n"));
  assert.deepEqual(keys.map((k) => k.slice(0, k.lastIndexOf("_") + 1)), ["hs_pro_", "hs_pro_", "hs_pro_", "hs_free_", "hs_free_", "hs_pro_", "hs_pro_", "hs_pro_", "hs_pro_"]);
  for (const key of keys) assert.equal(redact(`key ${key} was refused`), "key «redacted» was refused");

  Object.assign(process.env, {
    HYPERSIGNAL_DB_PATH: ":memory:",
    HYPERSIGNAL_PRO_KEYS: keys.filter((k) => k.startsWith("hs_pro_")).join(","),
    HYPERSIGNAL_FREE_KEYS: keys.filter((k) => k.startsWith("hs_free_")).join(","),
  });
  const billing = new BillingService(loadConfig());
  for (const apiKey of keys) assert.ok(await billing.authorizerFor({ apiKey })("hl_portfolio_risk"));
});

test("every document states the real number of eval questions", () => {
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const count = [...read("evals/eval.xml").matchAll(/<qa_pair>/g)].length;
  const stated = [...[runbook, read("README.md"), read("docs/LAUNCH.md")].join("\n").matchAll(
    /все (\d+) вопрос|(\d+)\/(\d+) evals|задайте (\d+) вопрос|(\d+) read-only, time-stable eval/g,
  )].flatMap((m) => m.slice(1).filter(Boolean).map(Number));
  assert.deepEqual(stated, Array(7).fill(count));
});
