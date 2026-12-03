import { randomBytes } from "node:crypto";

import { and, desc, eq, gte, sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { downloadLogs } from "@/lib/credits/schema";
import { getServerConfig } from "@/lib/env";
import type { DownloadLogInput } from "@/lib/jobs/quota-hook";
import { jobs } from "@/lib/jobs/schema";
import { computeUniqueStorageBytes, ensureStorageBaseDir } from "@/lib/storage/manager";

export async function recordDownloadLog(input: DownloadLogInput): Promise<void> {
  try {
    await getDb()
      .insert(downloadLogs)
      .values({
        id: `dl_${randomBytes(12).toString("base64url")}`,
        userId: input.actor.userId ?? null,
        apiKeyId: input.actor.apiKeyId ?? null,
        jobId: input.jobId,
        source: input.source,
        platform: input.platform,
        urlHash: input.urlHash,
        quality: input.quality,
        sizeBytes: input.sizeBytes ?? null,
        durationMs: input.durationMs ?? null,
        creditDelta: input.creditDelta,
        cacheHit: input.cacheHit,
        errorCode: input.errorCode ?? null,
        clientIpHash: input.actor.ipHash,
      });
  } catch {
    // Do not fail user-facing media flows on audit log insert failure
  }
}

export interface UserDownloadLogItem {
  id: string;
  jobId: string | null;
  source: string;
  platform: string;
  quality: string;
  sizeBytes: number | null;
  durationMs: number | null;
  creditDelta: number;
  cacheHit: boolean;
  errorCode: string | null;
  cleanupAt: string | null;
  createdAt: string;
}

export async function getUserDownloadLogs(
  userId: string,
  limit = 20,
): Promise<UserDownloadLogItem[]> {
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit)));
  const rows = await getDb()
    .select()
    .from(downloadLogs)
    .where(eq(downloadLogs.userId, userId))
    .orderBy(desc(downloadLogs.createdAt))
    .limit(safeLimit);

  return rows.map((row) => ({
    id: row.id,
    jobId: row.jobId,
    source: row.source,
    platform: row.platform,
    quality: row.quality,
    sizeBytes: row.sizeBytes,
    durationMs: row.durationMs,
    creditDelta: row.creditDelta,
    cacheHit: row.cacheHit,
    errorCode: row.errorCode,
    cleanupAt: row.cleanupAt ? row.cleanupAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  }));
}

export interface AdminLogsQuery {
  limit?: number;
  offset?: number;
  platform?: string;
  source?: string;
  errorCode?: string;
}

export interface AdminLogsSnapshot {
  logs: Array<{
    id: string;
    userId: string | null;
    apiKeyId: string | null;
    jobId: string | null;
    source: string;
    platform: string;
    urlHash: string;
    quality: string;
    sizeBytes: number | null;
    durationMs: number | null;
    creditDelta: number;
    cacheHit: boolean;
    errorCode: string | null;
    clientIpHash: string;
    cleanupAt: string | null;
    createdAt: string;
  }>;
  pagination: {
    total: number;
    limit: number;
    offset: number;
  };
  anomalousIps: Array<{
    clientIpHash: string;
    totalRequests: number;
    errorRequests: number;
    lastSeenAt: string;
  }>;
  storage: {
    dataTmpDir: string;
    usedBytes: number;
    maxStorageBytes: number;
    activeJobs: number;
    completedJobs: number;
    failedJobs: number;
    totalJobs: number;
  };
}

export async function getAdminLogsSnapshot(query: AdminLogsQuery = {}): Promise<AdminLogsSnapshot> {
  const db = getDb();
  const cfg = getServerConfig();
  const rawLimit =
    typeof query.limit === "number" && Number.isFinite(query.limit) ? query.limit : 50;
  const limit = Math.min(200, Math.max(1, Math.trunc(rawLimit)));
  const rawOffset =
    typeof query.offset === "number" && Number.isFinite(query.offset) ? query.offset : 0;
  const offset = Math.min(1_000_000, Math.max(0, Math.trunc(rawOffset)));

  const conditions = [];
  if (query.platform) {
    conditions.push(eq(downloadLogs.platform, query.platform));
  }
  if (query.source) {
    conditions.push(eq(downloadLogs.source, query.source));
  }
  if (query.errorCode) {
    conditions.push(eq(downloadLogs.errorCode, query.errorCode));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [countRow] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(downloadLogs)
    .where(whereClause);

  const logRows = await db
    .select()
    .from(downloadLogs)
    .where(whereClause)
    .orderBy(desc(downloadLogs.createdAt))
    .limit(limit)
    .offset(offset);

  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const ipStats = await db
    .select({
      clientIpHash: downloadLogs.clientIpHash,
      totalRequests: sql<number>`count(*)::int`,
      errorRequests: sql<number>`count(*) filter (where ${downloadLogs.errorCode} is not null)::int`,
      lastSeenAt: sql<Date>`max(${downloadLogs.createdAt})`,
    })
    .from(downloadLogs)
    .where(gte(downloadLogs.createdAt, since24h))
    .groupBy(downloadLogs.clientIpHash)
    .having(
      sql`count(*) >= 10 OR count(*) filter (where ${downloadLogs.errorCode} is not null) >= 5`,
    )
    .orderBy(desc(sql`count(*)`))
    .limit(20);

  const [jobStats] = await db
    .select({
      activeJobs: sql<number>`count(*) filter (where ${jobs.status} in ('queued', 'probing', 'downloading', 'merging', 'uploading') and ${jobs.deletedAt} is null)::int`,
      completedJobs: sql<number>`count(*) filter (where ${jobs.status} = 'completed' and ${jobs.deletedAt} is null)::int`,
      failedJobs: sql<number>`count(*) filter (where ${jobs.status} = 'failed')::int`,
      totalJobs: sql<number>`count(*)::int`,
    })
    .from(jobs);

  let usedBytes = 0;
  try {
    const baseDir = await ensureStorageBaseDir(cfg.dataTmpDir);
    usedBytes = await computeUniqueStorageBytes(baseDir);
  } catch {
    usedBytes = 0;
  }

  return {
    logs: logRows.map((row) => ({
      id: row.id,
      userId: row.userId,
      apiKeyId: row.apiKeyId,
      jobId: row.jobId,
      source: row.source,
      platform: row.platform,
      urlHash: row.urlHash,
      quality: row.quality,
      sizeBytes: row.sizeBytes,
      durationMs: row.durationMs,
      creditDelta: row.creditDelta,
      cacheHit: row.cacheHit,
      errorCode: row.errorCode,
      clientIpHash: row.clientIpHash,
      cleanupAt: row.cleanupAt ? row.cleanupAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    })),
    pagination: {
      total: countRow?.total ?? 0,
      limit,
      offset,
    },
    anomalousIps: ipStats.map((row) => ({
      clientIpHash: row.clientIpHash,
      totalRequests: row.totalRequests,
      errorRequests: row.errorRequests,
      lastSeenAt:
        row.lastSeenAt instanceof Date
          ? row.lastSeenAt.toISOString()
          : new Date(row.lastSeenAt).toISOString(),
    })),
    storage: {
      dataTmpDir: cfg.dataTmpDir,
      usedBytes,
      maxStorageBytes: cfg.maxStorageBytes,
      activeJobs: jobStats?.activeJobs ?? 0,
      completedJobs: jobStats?.completedJobs ?? 0,
      failedJobs: jobStats?.failedJobs ?? 0,
      totalJobs: jobStats?.totalJobs ?? 0,
    },
  };
}
