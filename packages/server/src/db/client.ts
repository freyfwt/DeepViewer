import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from './schema.js';
import { ensureAppDataDir } from '../config/paths.js';
import { runMigrations } from './migrate.js';

export type DeepViewerDb = BetterSQLite3Database<typeof schema>;

let sqlite: Database.Database | null = null;
let drizzleDb: DeepViewerDb | null = null;

function openSqlite(): Database.Database {
  const dir = ensureAppDataDir();
  const dbPath = path.join(dir, 'deepviewer.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  runMigrations(db);
  return db;
}

export function getSqlite(): Database.Database {
  if (!sqlite) sqlite = openSqlite();
  return sqlite;
}

export function getDb(): DeepViewerDb {
  if (!drizzleDb) drizzleDb = drizzle(getSqlite(), { schema });
  return drizzleDb;
}

/** 关闭连接（进程退出 / 测试重置时调用） */
export function closeDb(): void {
  if (sqlite) {
    try {
      sqlite.close();
    } catch {
      // ignore double-close
    }
  }
  sqlite = null;
  drizzleDb = null;
}
