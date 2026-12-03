import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./schema";

type SqlClient = ReturnType<typeof postgres>;
type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;

export type DB = DrizzleDb;

declare global {
  var __cinepullPg: SqlClient | undefined;
  var __cinepullDb: DrizzleDb | undefined;
}

function resolveDatabaseUrl(): string {
  const url =
    process.env.NODE_ENV === "test"
      ? process.env.DATABASE_URL_TEST?.trim() || process.env.DATABASE_URL?.trim()
      : process.env.DATABASE_URL?.trim();

  if (!url) {
    throw new Error("DATABASE_URL is required");
  }
  return url;
}

function getSql(): SqlClient {
  if (!globalThis.__cinepullPg) {
    const url = resolveDatabaseUrl();
    globalThis.__cinepullPg = postgres(url, {
      max: 10,
      onnotice: () => {},
    });
  }
  return globalThis.__cinepullPg;
}

export function getDb(): DB {
  if (!globalThis.__cinepullDb) {
    globalThis.__cinepullDb = drizzle(getSql(), { schema });
  }
  return globalThis.__cinepullDb;
}

export async function closeDb(): Promise<void> {
  const pg = globalThis.__cinepullPg;
  globalThis.__cinepullPg = undefined;
  globalThis.__cinepullDb = undefined;
  if (pg) {
    await pg.end({ timeout: 5 });
  }
}

export const db: DB = new Proxy({} as DB, {
  get(_target, prop, receiver) {
    return Reflect.get(getDb(), prop, receiver);
  },
});
