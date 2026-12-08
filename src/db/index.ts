import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema";

const DB_PATH = path.resolve(process.cwd(), "data", "ivancampus.db");

function createSqliteConnection() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  const sqlite = new Database(DB_PATH);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  return sqlite;
}

const globalForDb = globalThis as unknown as {
  __ivancampusSqlite?: Database.Database;
};

const sqlite = globalForDb.__ivancampusSqlite ?? createSqliteConnection();
if (process.env.NODE_ENV !== "production") {
  globalForDb.__ivancampusSqlite = sqlite;
}

export const db = drizzle(sqlite, { schema });
export { DB_PATH, sqlite };
