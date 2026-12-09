import { readFileSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Node's built-in SQLite (no native build step, works on any OS with Node 22.13+).
// It prints a one-time "experimental" warning; silence just that one.
const emit = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
  const msg = typeof warning === "string" ? warning : warning.message;
  if (msg.includes("SQLite is an experimental feature")) return;
  return (emit as any)(warning, ...rest);
}) as typeof process.emitWarning;

const { DatabaseSync } = await import("node:sqlite");

export type DB = InstanceType<typeof DatabaseSync>;

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Opens the transactional database and applies the schema.
 * The app saves to data/skyconnect.db so records survive a restart; tests use ":memory:".
 */
export function openDatabase(path = ":memory:"): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec(readFileSync(join(here, "schema.sql"), "utf8"));
  return db;
}

/** True when the database has no flights yet (first run or after a reset). */
export const isEmpty = (db: DB) => (db.prepare(`SELECT COUNT(*) n FROM flight`).get() as any).n === 0;

/** Close and delete a file database (used by "Reset demo"). */
export function deleteDatabase(db: DB, path: string) {
  db.close();
  if (path === ":memory:") return;
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
}

const depth = new WeakMap<DB, number>();

/**
 * Run a function inside one ACID transaction (all-or-nothing).
 * Nested calls become savepoints, so a service can call another service safely.
 */
export function tx<T>(db: DB, fn: () => T): T {
  const level = depth.get(db) ?? 0;
  const sp = `sp_${level}`;
  db.exec(level === 0 ? "BEGIN" : `SAVEPOINT ${sp}`);
  depth.set(db, level + 1);
  try {
    const out = fn();
    db.exec(level === 0 ? "COMMIT" : `RELEASE ${sp}`);
    return out;
  } catch (e) {
    db.exec(level === 0 ? "ROLLBACK" : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
    throw e;
  } finally {
    depth.set(db, level);
  }
}
