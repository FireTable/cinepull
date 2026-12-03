import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

import { apikey, user } from "@/lib/auth/schema";

export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    apiKeyId: text("api_key_id").references(() => apikey.id, { onDelete: "set null" }),
    clientIpHash: text("client_ip_hash").notNull(),
    source: text("source").notNull(),
    platform: text("platform").notNull(),
    originalUrl: text("original_url").notNull(),
    canonicalUrl: text("canonical_url").notNull(),
    urlHash: text("url_hash").notNull(),
    title: text("title"),
    author: text("author"),
    durationSec: integer("duration_sec"),
    mode: text("mode").notNull(),
    quality: text("quality").notNull(),
    formatLabel: text("format_label").notNull(),
    status: text("status").notNull().default("queued"),
    progressPct: integer("progress_pct").notNull().default(0),
    speedText: text("speed_text"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    creditCost: integer("credit_cost").notNull().default(0),
    storageMode: text("storage_mode").notNull().default("local"),
    filePath: text("file_path"),
    fileName: text("file_name"),
    mimeType: text("mime_type"),
    fileSizeBytes: bigint("file_size_bytes", { mode: "number" }),
    cacheHit: boolean("cache_hit").notNull().default(false),
    downloadCount: integer("download_count").notNull().default(0),
    maxDownloads: integer("max_downloads").notNull().default(3),
    activeStreams: integer("active_streams").notNull().default(0),
    hmacNonce: text("hmac_nonce").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastAccessedAt: timestamp("last_accessed_at", { withTimezone: true }).defaultNow().notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [
    index("jobs_dedup_idx").on(
      table.urlHash,
      table.mode,
      table.quality,
      table.status,
      table.expiresAt,
    ),
    index("jobs_sweep_idx").on(table.status, table.expiresAt),
    index("jobs_lru_idx").on(table.status, table.lastAccessedAt),
    index("jobs_user_created_idx").on(table.userId, table.createdAt),
    index("jobs_ip_created_idx").on(table.clientIpHash, table.createdAt),
    check("jobs_source_check", sql`${table.source} IN ('web', 'mcp', 'api')`),
    check("jobs_mode_check", sql`${table.mode} IN ('video', 'audio', 'text')`),
    check(
      "jobs_status_check",
      sql`${table.status} IN ('queued', 'probing', 'downloading', 'merging', 'uploading', 'completed', 'failed', 'deleted', 'expired')`,
    ),
    check("jobs_storage_mode_check", sql`${table.storageMode} IN ('local', 'r2')`),
    check(
      "jobs_progress_pct_check",
      sql`${table.progressPct} >= 0 AND ${table.progressPct} <= 100`,
    ),
    check("jobs_credit_cost_check", sql`${table.creditCost} >= 0`),
    check("jobs_max_downloads_check", sql`${table.maxDownloads} > 0`),
    check(
      "jobs_download_count_check",
      sql`${table.downloadCount} >= 0 AND ${table.downloadCount} <= ${table.maxDownloads}`,
    ),
    check("jobs_active_streams_check", sql`${table.activeStreams} >= 0`),
  ],
);
