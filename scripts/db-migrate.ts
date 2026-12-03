import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import postgres from "postgres";

try {
  const mod = (await import("@next/env")) as {
    loadEnvConfig?: (dir: string) => unknown;
    default?: { loadEnvConfig?: (dir: string) => unknown };
  };
  const loadEnvConfig = mod.loadEnvConfig ?? mod.default?.loadEnvConfig;
  loadEnvConfig?.(process.cwd());
} catch {
  // @next/env is devDependency-only; standalone containers inject env vars directly
}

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

function resolveMigrationUrl(): string {
  const url =
    process.env.NODE_ENV === "test"
      ? process.env.DATABASE_URL_TEST?.trim() || process.env.DATABASE_URL?.trim()
      : process.env.DATABASE_URL?.trim();

  if (!url) {
    console.error("DATABASE_URL is required");
    process.exit(1);
  }
  return url;
}

async function main(): Promise<void> {
  const databaseUrl = resolveMigrationUrl();
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });

  try {
    const dir = join(process.cwd(), "db", "migrations");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      process.stdout.write(`→ ${file} ... `);
      const content = readFileSync(join(dir, file), "utf-8");
      await applyContent(sql, content);
      process.stdout.write("ok\n");
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

await main();
