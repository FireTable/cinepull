import type { Dirent } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import path from "node:path";

import { and, asc, eq, inArray, isNotNull, isNull, lte, notInArray, or } from "drizzle-orm";

import { getDb } from "@/db/client";
import { getServerConfig } from "@/lib/env";
import { jobs } from "@/lib/jobs/schema";
import { type R2ClientOptions } from "@/lib/storage/r2";
import {
  cleanupJobArtifact,
  computeUniqueStorageBytes,
  ensureStorageBaseDir,
  rotateNoncePreservingTag,
} from "@/lib/storage/manager";

export interface SweepOptions {
  dataTmpDir?: string;
  maxStorageBytes?: number;
  orphanGraceMs?: number;
  orphanPrefixes?: string[];
  now?: Date;
  r2Opts?: R2ClientOptions;
}

export interface SweepResult {
  expiredCleaned: number;
  orphansCleaned: number;
  lruEvicted: number;
  totalBytesAfter: number;
}

interface SweeperGlobalState {
  timer?: ReturnType<typeof setInterval>;
  inFlight?: Promise<SweepResult>;
}

declare global {
  var __cinepullSweeper: SweeperGlobalState | undefined;
}

function getSweeperState(): SweeperGlobalState {
  if (!globalThis.__cinepullSweeper) {
    globalThis.__cinepullSweeper = {};
  }
  return globalThis.__cinepullSweeper;
}

async function runSweepOnce(opts: SweepOptions = {}): Promise<SweepResult> {
  const config = getServerConfig();
  const dataTmpDir = opts.dataTmpDir ?? config.dataTmpDir;
  const maxStorageBytes = opts.maxStorageBytes ?? config.maxStorageBytes;
  const orphanGraceMs = opts.orphanGraceMs ?? 15 * 60 * 1000;
  const orphanPrefixes = opts.orphanPrefixes ?? ["cpj_", "tx_"];
  const now = opts.now ?? new Date();
  const db = getDb();

  const realBase = await ensureStorageBaseDir(dataTmpDir);

  let expiredCleaned = 0;
  let orphansCleaned = 0;
  let lruEvicted = 0;

  // 1. Clean expired jobs and deleted/expired jobs still holding a file_path when active_streams = 0
  const expiredCandidates = await db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.activeStreams, 0),
        or(
          and(lte(jobs.expiresAt, now), notInArray(jobs.status, ["deleted", "expired"])),
          and(inArray(jobs.status, ["deleted", "expired"]), isNotNull(jobs.filePath)),
        ),
      ),
    );

  for (const job of expiredCandidates) {
    const nextStatus =
      job.status === "deleted" || job.deletedAt !== null ? "deleted" : ("expired" as const);
    const [updated] = await db
      .update(jobs)
      .set({
        status: nextStatus,
        hmacNonce: rotateNoncePreservingTag(job.hmacNonce),
        filePath: null,
        updatedAt: now,
      })
      .where(and(eq(jobs.id, job.id), eq(jobs.activeStreams, 0)))
      .returning();

    if (updated) {
      await cleanupJobArtifact(job, { dataTmpDir: realBase, r2Opts: opts.r2Opts });
      expiredCleaned += 1;
    }
  }

  // 2. Clean orphaned job/transcript temp directories matching safe prefixes past grace period
  let entries: Dirent[] = [];
  try {
    entries = await readdir(realBase, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const candidateDirs: { name: string; fullPath: string }[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!orphanPrefixes.some((prefix) => entry.name.startsWith(prefix))) continue;
    const fullPath = path.join(realBase, entry.name);
    try {
      const st = await lstat(fullPath);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (now.getTime() - st.mtimeMs < orphanGraceMs) continue;
      candidateDirs.push({ name: entry.name, fullPath });
    } catch {
      // Ignore concurrent deletion
    }
  }

  if (candidateDirs.length > 0) {
    const dirNames = candidateDirs.map((d) => d.name);
    const existingRows = await db
      .select({
        id: jobs.id,
        status: jobs.status,
        activeStreams: jobs.activeStreams,
      })
      .from(jobs)
      .where(inArray(jobs.id, dirNames));

    const rowById = new Map(existingRows.map((r) => [r.id, r]));
    for (const dir of candidateDirs) {
      const row = rowById.get(dir.name);
      const isOrphan =
        !row || ((row.status === "deleted" || row.status === "expired") && row.activeStreams === 0);
      if (isOrphan) {
        await rm(dir.fullPath, { recursive: true, force: true });
        orphansCleaned += 1;
      }
    }
  }

  // 3. Enforce maxStorageBytes LRU eviction on local completed jobs with active_streams = 0
  let totalBytesAfter = await computeUniqueStorageBytes(realBase);
  while (totalBytesAfter > maxStorageBytes) {
    const lruBatch = await db
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.status, "completed"),
          eq(jobs.storageMode, "local"),
          isNull(jobs.deletedAt),
          eq(jobs.activeStreams, 0),
        ),
      )
      .orderBy(asc(jobs.lastAccessedAt), asc(jobs.createdAt))
      .limit(20);

    if (lruBatch.length === 0) break;

    let evictedInBatch = 0;
    for (const candidate of lruBatch) {
      if (totalBytesAfter <= maxStorageBytes) break;

      const [updated] = await db
        .update(jobs)
        .set({
          status: "expired",
          hmacNonce: rotateNoncePreservingTag(candidate.hmacNonce),
          filePath: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(jobs.id, candidate.id),
            eq(jobs.activeStreams, 0),
            isNull(jobs.deletedAt),
            eq(jobs.status, "completed"),
          ),
        )
        .returning();

      if (updated) {
        await cleanupJobArtifact(candidate, { dataTmpDir: realBase, r2Opts: opts.r2Opts });
        lruEvicted += 1;
        evictedInBatch += 1;
        totalBytesAfter = await computeUniqueStorageBytes(realBase);
      }
    }

    if (evictedInBatch === 0) break;
  }

  return {
    expiredCleaned,
    orphansCleaned,
    lruEvicted,
    totalBytesAfter,
  };
}

export async function sweepExpiredAndEvict(opts: SweepOptions = {}): Promise<SweepResult> {
  const state = getSweeperState();
  while (state.inFlight) {
    await state.inFlight.catch(() => {});
  }

  const run = runSweepOnce(opts).finally(() => {
    if (state.inFlight === run) {
      state.inFlight = undefined;
    }
  });
  state.inFlight = run;
  return run;
}

export function startStorageSweeper(intervalMs = 300_000): void {
  if (process.env.NODE_ENV === "test" || process.env.NEXT_PHASE === "phase-production-build") {
    return;
  }
  const state = getSweeperState();
  if (state.timer) return;

  const timer = setInterval(() => {
    void sweepExpiredAndEvict().catch(() => {});
  }, intervalMs);
  timer.unref?.();
  state.timer = timer;
}

export function stopStorageSweeper(): void {
  const state = getSweeperState();
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = undefined;
  }
}
