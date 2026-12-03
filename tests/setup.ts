import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import nextEnv from "@next/env";
import postgres from "postgres";

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

const SWALLOW = new Set(["42P07", "42710", "42P06", "42701"]);

async function applyContent(sql: postgres.Sql, content: string): Promise<void> {
  for (const chunk of content.split(/--> statement-breakpoint/g)) {
    const text = chunk.trim();
    if (!text) continue;
    try {
      await sql.unsafe(text);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (!code || !SWALLOW.has(code)) {
        throw err;
      }
    }
  }
}

export default async function setup(): Promise<void> {
  const testUrl = process.env.DATABASE_URL_TEST?.trim() || process.env.DATABASE_URL?.trim();
  if (!testUrl) {
    throw new Error("DATABASE_URL_TEST is required for integration tests");
  }

  process.env.DATABASE_URL = testUrl;

  const dbName = new URL(testUrl).pathname.replace(/^\//, "");
  const serverUrl = testUrl.replace(/\/[^/?]+(\?.*)?$/, "/postgres$1");
  const bootstrap = postgres(serverUrl, { max: 1, onnotice: () => {} });

  try {
    await bootstrap.unsafe(`CREATE DATABASE "${dbName}"`);
  } catch (err) {
    const msg = (err as Error).message ?? "";
    if (!/already exists/i.test(msg)) {
      throw err;
    }
  } finally {
    await bootstrap.end({ timeout: 5 });
  }

  const sql = postgres(testUrl, { max: 1, onnotice: () => {} });
  try {
    const dir = join(process.cwd(), "db", "migrations");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      const content = readFileSync(join(dir, file), "utf-8");
      await applyContent(sql, content);
    }

    // Reset transient test rows from prior integration runs while preserving seeded `role` rows
    await sql.unsafe(
      'TRUNCATE TABLE "credit_ledger", "download_logs", "user_missions", "jobs", "apikey", "session", "account", "verification", "user" CASCADE',
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}
