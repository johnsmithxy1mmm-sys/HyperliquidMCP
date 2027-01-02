/**
 * Full copy of the live database: `node dist/backup.js <destination>`.
 * A plain file copy misses everything still in `-wal`; SQLite's backup API does not.
 */
import Database from "better-sqlite3";
import { closeSync, existsSync, openSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";

async function backup(source: string, dest: string): Promise<string> {
  if (!existsSync(source)) throw new Error(`no database at ${source} (check HYPERSIGNAL_DB_PATH)`);
  if (!existsSync(dirname(dest))) throw new Error(`destination folder does not exist: ${dirname(dest)}`);
  if (existsSync(dest)) throw new Error(`${dest} already exists, not overwriting`);
  // Reserves the name atomically; the copy holds key hashes, so owner-only.
  closeSync(openSync(dest, "wx", 0o600));
  try {
    const live = new Database(source, { readonly: true, fileMustExist: true });
    try {
      await live.backup(dest);
    } finally {
      live.close();
    }
    const copy = new Database(dest);
    let tables: unknown;
    try {
      const check = copy.pragma("integrity_check", { simple: true });
      if (check !== "ok") throw new Error(`integrity_check failed: ${String(check)}`);
      tables = copy
        .prepare(`SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
        .pluck()
        .get();
      // One self-contained file: no -wal beside it to lose on download. The server turns WAL back on.
      copy.pragma("journal_mode = DELETE");
    } finally {
      copy.close();
    }
    return `backup written: ${dest}\nsize: ${statSync(dest).size} bytes\ntables: ${String(tables)}\nintegrity_check: ok`;
  } catch (err) {
    rmSync(dest, { force: true });
    throw err;
  }
}

const dest = process.argv[2];
try {
  if (!dest) throw new Error("usage: node dist/backup.js <destination file>");
  // Same default as the server: an empty variable is not a path.
  const fromEnv = process.env.HYPERSIGNAL_DB_PATH;
  console.log(await backup(fromEnv?.trim() ? fromEnv : "./data/hypersignal.db", dest));
} catch (err) {
  console.error(`backup failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
