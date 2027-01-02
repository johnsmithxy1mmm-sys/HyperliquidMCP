import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";

const root = resolve(import.meta.dirname, "..");
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hs-backup-"));
  dirs.push(dir);
  return dir;
}

function backup(dbPath: string, args: string[], cwd = root) {
  return spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(root, "src/backup.ts"), ...args], {
    cwd,
    env: { ...process.env, HYPERSIGNAL_DB_PATH: dbPath },
    encoding: "utf8",
  });
}

/** A live WAL database whose rows are only in `-wal`; the connection stays open. */
function liveDb(path: string): Database.Database {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("wal_autocheckpoint = 0");
  db.exec("CREATE TABLE a (v TEXT); CREATE TABLE b (v TEXT); INSERT INTO a VALUES ('fresh')");
  return db;
}

test("copy holds the rows that are only in -wal and the live file is untouched", () => {
  const dir = tempDir();
  const src = join(dir, "live.db");
  const live = liveDb(src);
  const before = readFileSync(src);
  const dest = join(tempDir(), "copy.db");

  const run = backup(src, [dest]);

  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(readFileSync(src), before);
  // One self-contained file: nothing beside it to lose on download.
  assert.deepEqual(readdirSync(join(dest, "..")), ["copy.db"]);
  assert.match(run.stdout, new RegExp(`${readFileSync(dest).length} bytes`));
  assert.match(run.stdout, /tables: 2\b/);
  assert.match(run.stdout, /integrity_check: ok/);
  const copy = new Database(dest, { readonly: true });
  assert.deepEqual(copy.prepare("SELECT v FROM a").all(), [{ v: "fresh" }]);
  copy.close();
  live.close();
});

test("an existing destination is not overwritten", () => {
  const dir = tempDir();
  const src = join(dir, "live.db");
  liveDb(src).close();
  const dest = join(dir, "keep.db");
  writeFileSync(dest, "keep me");

  const run = backup(src, [dest]);

  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /already exists/);
  assert.equal(readFileSync(dest, "utf8"), "keep me");
});

test("missing source, missing folder, no argument, broken source: non-zero, reason, nothing created", () => {
  const dir = tempDir();
  const src = join(dir, "live.db");

  const noSource = backup(src, [join(dir, "copy.db")]);
  assert.notEqual(noSource.status, 0);
  assert.match(noSource.stderr, /no database at/);
  assert.deepEqual(readdirSync(dir), []);

  writeFileSync(src, "this is not a database, just some text long enough to be a header".repeat(4));
  const broken = backup(src, [join(dir, "copy.db")]);
  assert.notEqual(broken.status, 0);
  assert.deepEqual(readdirSync(dir), ["live.db"]);

  rmSync(src);
  liveDb(src).close();
  const noFolder = backup(src, [join(dir, "nope", "copy.db")]);
  assert.notEqual(noFolder.status, 0);
  assert.match(noFolder.stderr, /folder does not exist/);

  const noArg = backup(src, []);
  assert.notEqual(noArg.status, 0);
  assert.match(noArg.stderr, /usage/);
});

test("an empty HYPERSIGNAL_DB_PATH means the server default", () => {
  const cwd = tempDir();
  const run = backup("  ", [join(cwd, "copy.db")], cwd);

  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /no database at \.\/data\/hypersignal\.db/);
});
