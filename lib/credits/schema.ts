import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

import { apikey, user } from "@/lib/auth/schema";
import { jobs } from "@/lib/jobs/schema";

export const creditLedger = pgTable(
  "credit_ledger",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
    guestIpHash: text("guest_ip_hash"),
    apiKeyId: text("api_key_id").references(() => apikey.id, { onDelete: "set null" }),
    jobId: text("job_id").references(() => jobs.id, { onDelete: "set null" }),
    delta: integer("delta").notNull(),
    reason: text("reason").notNull(),
    balanceAfter: integer("balance_after").notNull(),
    idempotencyKey: text("idempotency_key").unique(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("credit_ledger_user_created_idx").on(table.userId, table.createdAt),
    index("credit_ledger_guest_created_idx").on(table.guestIpHash, table.createdAt),
    index("credit_ledger_job_idx").on(table.jobId),
    check("credit_ledger_balance_non_neg", sql`${table.balanceAfter} >= 0`),
    check(
      "credit_ledger_actor_present",
      sql`${table.userId} IS NOT NULL OR ${table.guestIpHash} IS NOT NULL`,
    ),
    check(
      "credit_ledger_reason_check",
      sql`${table.reason} IN ('download_precharge', 'download_refund', 'mission_github_star', 'mission_github_star_comfy_colab_kit', 'mission_github_star_project_xiaochun', 'mission_hd_upgrade', 'mission_x_follow', 'daily_reset', 'admin_adjust')`,
    ),
  ],
);

export const userMissions = pgTable(
  "user_missions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    missionKey: text("mission_key").notNull(),
    status: text("status").notNull().default("completed"),
    creditsAwarded: integer("credits_awarded").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>(),
    completedAt: timestamp("completed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique("user_missions_user_mission_unique").on(table.userId, table.missionKey),
    check(
      "user_missions_key_check",
      sql`${table.missionKey} IN ('github_star', 'github_star_comfy_colab_kit', 'github_star_project_xiaochun', 'hd_upgrade', 'x_follow')`,
    ),
    check("user_missions_credits_non_neg", sql`${table.creditsAwarded} >= 0`),
  ],
);

export const downloadLogs = pgTable(
  "download_logs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    apiKeyId: text("api_key_id").references(() => apikey.id, { onDelete: "set null" }),
    jobId: text("job_id").references(() => jobs.id, { onDelete: "set null" }),
    source: text("source").notNull(),
    platform: text("platform").notNull(),
    urlHash: text("url_hash").notNull(),
    quality: text("quality").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    durationMs: integer("duration_ms"),
    creditDelta: integer("credit_delta").notNull().default(0),
    cacheHit: boolean("cache_hit").notNull().default(false),
    errorCode: text("error_code"),
    clientIpHash: text("client_ip_hash").notNull(),
    cleanupAt: timestamp("cleanup_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("download_logs_user_created_idx").on(table.userId, table.createdAt),
    index("download_logs_ip_created_idx").on(table.clientIpHash, table.createdAt),
    index("download_logs_created_idx").on(table.createdAt),
  ],
);
