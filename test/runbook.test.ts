import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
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
