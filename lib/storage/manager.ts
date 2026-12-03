import { createHash, randomBytes } from "node:crypto";
import { copyFile, link, lstat, mkdir, readdir, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";

import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { downloadLogs } from "@/lib/credits/schema";
import { getServerConfig, type DeliveryMode } from "@/lib/env";
import { jobs } from "@/lib/jobs/schema";
import { assertValidJobId } from "@/lib/security/exec";
import { copyR2Object, deleteR2Object, headR2Object, type R2ClientOptions } from "@/lib/storage/r2";

export const ALLOWED_ARTIFACT_EXTENSIONS: ReadonlySet<string> = new Set([
  "mp4",
  "webm",
  "mkv",
  "m4a",
  "mp3",
  "flac",
  "opus",
  "srt",
  "vtt",
  "md",
]);

export class StoragePathError extends Error {
  readonly code = "STORAGE_PATH_INVALID" as const;
  readonly status = 400 as const;

  constructor(message: string) {
    super(message);
    this.name = "StoragePathError";
  }
}

export function generateJobId(): string {
  return `cpj_${randomBytes(12).toString("base64url")}`;
}

export function generateNonce(prefix?: string): string {
  const rand = randomBytes(12).toString("base64url");
  if (!prefix) return rand;
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  return cleanPrefix.length > 0 ? `${cleanPrefix}_${rand}` : rand;
}

export function rotateNoncePreservingTag(currentNonce: string): string {
  if (currentNonce.startsWith("gt_") && currentNonce.length >= 21 && currentNonce[19] === "_") {
    return generateNonce(currentNonce.slice(0, 19));
  }
  if (currentNonce.length >= 18 && currentNonce[16] === "_") {
    return generateNonce(currentNonce.slice(0, 16));
  }
  return generateNonce();
}

export function hashUrl(canonicalUrl: string): string {
  return createHash("sha256").update(canonicalUrl).digest("hex");
}

export function normalizeArtifactExtension(ext: string): string {
  const cleaned = ext.trim().toLowerCase().replace(/^\./, "");
  if (!ALLOWED_ARTIFACT_EXTENSIONS.has(cleaned)) {
    throw new StoragePathError(`Unsupported artifact extension: ${ext}`);
  }
  return cleaned;
}

export function sanitizeDisplayFilename(title: string | null | undefined, ext: string): string {
  const safeExt = normalizeArtifactExtension(ext);
  let base = (title ?? "").replace(/[\r\n\0"/\\;:<>|?*]/g, " ");
  // Strip remaining C0/DEL control chars
  let cleaned = "";
  for (let i = 0; i < base.length; i++) {
    const code = base.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) {
      cleaned += base[i];
    }
  }
  base = cleaned.replace(/\s+/g, " ").trim().slice(0, 120).trim();
  if (!base || base === "." || base === "..") {
    base = "cinepull_media";
  }
  return `${base}.${safeExt}`;
}

export function mimeTypeForExt(ext: string): string {
  const safeExt = normalizeArtifactExtension(ext);
  switch (safeExt) {
    case "mp4":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "mkv":
      return "video/x-matroska";
    case "m4a":
      return "audio/mp4";
    case "mp3":
      return "audio/mpeg";
    case "flac":
      return "audio/flac";
    case "opus":
      return "audio/opus";
    case "srt":
      return "application/x-subrip; charset=utf-8";
    case "vtt":
      return "text/vtt; charset=utf-8";
    case "md":
      return "text/markdown; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

export function getArtifactRelativePath(jobId: string, ext: string): string {
  assertValidJobId(jobId);
  const safeExt = normalizeArtifactExtension(ext);
  return `${jobId}/artifact.${safeExt}`;
}

export function getR2ObjectKey(jobId: string, ext: string): string {
  assertValidJobId(jobId);
  const safeExt = normalizeArtifactExtension(ext);
  return `jobs/${jobId}/artifact.${safeExt}`;
}

export async function ensureStorageBaseDir(dataTmpDir?: string): Promise<string> {
  const target = path.resolve(dataTmpDir ?? getServerConfig().dataTmpDir);
  await mkdir(target, { recursive: true });
  return realpath(target);
}

export async function resolveJobDir(jobId: string, dataTmpDir?: string): Promise<string> {
  assertValidJobId(jobId);
  const realBase = await ensureStorageBaseDir(dataTmpDir);
  const candidate = path.resolve(realBase, jobId);
  if (candidate !== path.join(realBase, jobId)) {
    throw new StoragePathError("Job directory escaped storage root");
  }

  try {
    const st = await lstat(candidate);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new StoragePathError("Job directory is a symlink or non-directory");
    }
    const realCandidate = await realpath(candidate);
    if (realCandidate !== candidate) {
      throw new StoragePathError("Job directory realpath mismatch");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  return candidate;
}

export async function ensureJobDir(jobId: string, dataTmpDir?: string): Promise<string> {
  const dir = await resolveJobDir(jobId, dataTmpDir);
  await mkdir(dir, { recursive: true });
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new StoragePathError("Job directory is not a regular directory");
  }
  const real = await realpath(dir);
  if (real !== dir) {
    throw new StoragePathError("Job directory realpath mismatch");
  }
  return dir;
}

export async function resolveJobFilePath(
  jobId: string,
  relOrName: string,
  dataTmpDir?: string,
): Promise<string> {
  assertValidJobId(jobId);
  if (typeof relOrName !== "string" || relOrName.length === 0 || relOrName.includes("\0")) {
    throw new StoragePathError("Invalid artifact filename");
  }
  if (relOrName.includes("..")) {
    throw new StoragePathError("Path traversal is not allowed in artifact path");
  }

  const normalized = relOrName.replace(/\\/g, "/");
  let fileName: string;
  if (normalized.includes("/")) {
    const parts = normalized.split("/");
    if (parts.length !== 2 || parts[0] !== jobId || !parts[1]) {
      throw new StoragePathError("Artifact relative path does not match jobId");
    }
    fileName = parts[1];
  } else {
    fileName = normalized;
  }

  if (!fileName || fileName === "." || fileName === "..") {
    throw new StoragePathError("Invalid artifact basename");
  }

  const jobDir = await resolveJobDir(jobId, dataTmpDir);
  const abs = path.resolve(jobDir, fileName);
  if (!abs.startsWith(jobDir + path.sep)) {
    throw new StoragePathError("Artifact path escapes job directory");
  }

  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new StoragePathError("Artifact file must be a regular file, not a symlink");
    }
    const realAbs = await realpath(abs);
    if (!realAbs.startsWith(jobDir + path.sep)) {
      throw new StoragePathError("Artifact realpath escapes job directory");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  return abs;
}

export async function computeUniqueStorageBytes(rootDir: string): Promise<number> {
  const seenInodes = new Set<string>();

  async function walk(dir: string): Promise<number> {
    let total = 0;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return 0;
      throw err;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += await walk(fullPath);
      } else if (entry.isFile()) {
        try {
          const st = await lstat(fullPath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          const inodeKey = `${st.dev}:${st.ino}`;
          if (seenInodes.has(inodeKey)) continue;
          seenInodes.add(inodeKey);
          total += st.size;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }
      }
    }
    return total;
  }

  return walk(rootDir);
}

export type JobRow = typeof jobs.$inferSelect;

export interface ActorIdentity {
  userId?: string;
  ipHash: string;
}

export function isSameActorJob(
  actor: ActorIdentity,
  job: Pick<JobRow, "userId" | "clientIpHash">,
): boolean {
  if (actor.userId) {
    return job.userId === actor.userId;
  }
  return job.userId === null && job.clientIpHash === actor.ipHash;
}

const IN_FLIGHT_JOB_STATUSES = [
  "queued",
  "probing",
  "downloading",
  "merging",
  "uploading",
] as const;

export async function findSameActorActiveJob(params: {
  tx?: unknown;
  userId?: string;
  ipHash: string;
  urlHash: string;
  mode: string;
  quality: string;
  expectedFormatLabel?: string;
  storageMode: DeliveryMode;
}): Promise<JobRow | null> {
  const runner = (params.tx ?? getDb()) as { select?: unknown };
  if (typeof runner?.select !== "function") {
    return null;
  }

  const actorCond = params.userId
    ? eq(jobs.userId, params.userId)
    : and(isNull(jobs.userId), eq(jobs.clientIpHash, params.ipHash));

  const conditions = [
    actorCond,
    eq(jobs.urlHash, params.urlHash),
    eq(jobs.mode, params.mode),
    eq(jobs.quality, params.quality),
    eq(jobs.storageMode, params.storageMode),
    inArray(jobs.status, [...IN_FLIGHT_JOB_STATUSES]),
    isNull(jobs.deletedAt),
    gt(jobs.expiresAt, new Date()),
  ];
  if (params.expectedFormatLabel) {
    conditions.push(eq(jobs.formatLabel, params.expectedFormatLabel));
  }

  const baseQuery = (runner as ReturnType<typeof getDb>)
    .select()
    .from(jobs)
    .where(and(...conditions)) as unknown as {
    orderBy?: (col: unknown) => { limit: (n: number) => Promise<JobRow[]> };
  };

  if (typeof baseQuery.orderBy !== "function") {
    return null;
  }

  const rows = await baseQuery.orderBy(desc(jobs.createdAt)).limit(1);
  return rows[0] ?? null;
}

export interface DedupCandidateMatch {
  candidate: JobRow;
  ext: string;
  localFileAbs?: string;
}

export async function findDedupCandidate(params: {
  urlHash: string;
  mode: string;
  quality: string;
  expectedFormatLabel?: string;
  storageMode: DeliveryMode;
  preferActor?: ActorIdentity;
  dataTmpDir?: string;
  r2Opts?: R2ClientOptions;
}): Promise<DedupCandidateMatch | null> {
  const conditions = [
    eq(jobs.urlHash, params.urlHash),
    eq(jobs.mode, params.mode),
    eq(jobs.quality, params.quality),
    eq(jobs.storageMode, params.storageMode),
    eq(jobs.status, "completed"),
    isNull(jobs.deletedAt),
    gt(jobs.expiresAt, new Date()),
  ];
  if (params.expectedFormatLabel) {
    conditions.push(eq(jobs.formatLabel, params.expectedFormatLabel));
  }

  const candidates = await getDb()
    .select()
    .from(jobs)
    .where(and(...conditions))
    .orderBy(desc(jobs.createdAt))
    .limit(5);

  const ordered = params.preferActor
    ? [...candidates].sort((a, b) => {
        const aMatch = isSameActorJob(params.preferActor!, a) ? 0 : 1;
        const bMatch = isSameActorJob(params.preferActor!, b) ? 0 : 1;
        return aMatch - bMatch;
      })
    : candidates;

  for (const candidate of ordered) {
    if (!candidate.filePath) continue;
    const rawExt = path.extname(candidate.filePath).slice(1).toLowerCase();
    if (!ALLOWED_ARTIFACT_EXTENSIONS.has(rawExt)) continue;

    if (params.storageMode === "local") {
      try {
        const abs = await resolveJobFilePath(candidate.id, candidate.filePath, params.dataTmpDir);
        const st = await stat(abs);
        if (st.isFile() && st.size > 0) {
          return { candidate, ext: rawExt, localFileAbs: abs };
        }
      } catch {
        continue;
      }
    } else {
      try {
        const exists = await headR2Object(candidate.filePath, params.r2Opts);
        if (exists) {
          return { candidate, ext: rawExt };
        }
      } catch {
        continue;
      }
    }
  }

  return null;
}

export async function isolateDedupArtifact(params: {
  match: DedupCandidateMatch;
  newJobId: string;
  storageMode: DeliveryMode;
  dataTmpDir?: string;
  r2Opts?: R2ClientOptions;
}): Promise<{ filePath: string; fileSizeBytes: number }> {
  const { match, newJobId, storageMode } = params;
  if (storageMode === "local") {
    if (!match.localFileAbs) {
      throw new StoragePathError("Missing local source artifact for dedup isolation");
    }
    await ensureJobDir(newJobId, params.dataTmpDir);
    const rel = getArtifactRelativePath(newJobId, match.ext);
    const dstAbs = await resolveJobFilePath(newJobId, rel, params.dataTmpDir);
    try {
      await link(match.localFileAbs, dstAbs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EXDEV" || code === "EPERM" || code === "EMLINK" || code === "EEXIST") {
        await copyFile(match.localFileAbs, dstAbs);
      } else {
        throw err;
      }
    }
    const st = await stat(dstAbs);
    return { filePath: rel, fileSizeBytes: st.size };
  }

  const sourceKey = match.candidate.filePath;
  if (!sourceKey) {
    throw new StoragePathError("Missing R2 key for dedup isolation");
  }
  const destKey = getR2ObjectKey(newJobId, match.ext);
  await copyR2Object(sourceKey, destKey, params.r2Opts);
  return { filePath: destKey, fileSizeBytes: match.candidate.fileSizeBytes ?? 0 };
}

export async function acquireJobStream(
  jobId: string,
  opts: { incrementDownload: boolean },
): Promise<JobRow | null> {
  const now = new Date();
  const condition = opts.incrementDownload
    ? and(
        eq(jobs.id, jobId),
        eq(jobs.status, "completed"),
        isNull(jobs.deletedAt),
        gt(jobs.expiresAt, now),
        sql`${jobs.downloadCount} < ${jobs.maxDownloads}`,
      )
    : and(
        eq(jobs.id, jobId),
        eq(jobs.status, "completed"),
        isNull(jobs.deletedAt),
        gt(jobs.expiresAt, now),
        sql`${jobs.downloadCount} >= 1 AND ${jobs.downloadCount} <= ${jobs.maxDownloads}`,
      );

  const [updated] = await getDb()
    .update(jobs)
    .set({
      ...(opts.incrementDownload ? { downloadCount: sql`${jobs.downloadCount} + 1` } : {}),
      activeStreams: sql`${jobs.activeStreams} + 1`,
      lastAccessedAt: now,
      updatedAt: now,
    })
    .where(condition)
    .returning();

  return updated ?? null;
}

export async function cleanupJobArtifact(
  job: Pick<JobRow, "id" | "storageMode" | "filePath">,
  opts?: { dataTmpDir?: string; r2Opts?: R2ClientOptions },
): Promise<void> {
  if (job.storageMode === "r2" && job.filePath) {
    try {
      await deleteR2Object(job.filePath, opts?.r2Opts);
    } catch {
      // Best-effort cleanup when R2 is unconfigured or already deleted
    }
  }

  try {
    const jobDir = await resolveJobDir(job.id, opts?.dataTmpDir);
    await rm(jobDir, { recursive: true, force: true });
  } catch {
    // Ignore invalid/non-existent dirs during cleanup
  }

  await getDb()
    .update(downloadLogs)
    .set({ cleanupAt: new Date() })
    .where(and(eq(downloadLogs.jobId, job.id), isNull(downloadLogs.cleanupAt)));
}

export async function releaseJobStream(
  jobId: string,
  opts?: { dataTmpDir?: string; r2Opts?: R2ClientOptions },
): Promise<JobRow | null> {
  const [updated] = await getDb()
    .update(jobs)
    .set({
      activeStreams: sql`GREATEST(0, ${jobs.activeStreams} - 1)`,
      updatedAt: new Date(),
    })
    .where(eq(jobs.id, jobId))
    .returning();

  if (!updated) return null;

  if (
    updated.activeStreams === 0 &&
    (updated.status === "deleted" || updated.status === "expired" || updated.deletedAt !== null)
  ) {
    await cleanupJobArtifact(updated, opts);
    await getDb()
      .update(jobs)
      .set({ filePath: null, updatedAt: new Date() })
      .where(and(eq(jobs.id, updated.id), eq(jobs.activeStreams, 0)));
  }

  return updated;
}

export async function markJobDeletedAndCleanup(
  jobId: string,
  opts?: {
    dataTmpDir?: string;
    r2Opts?: R2ClientOptions;
    abortJob?: (jobId: string) => Promise<void> | void;
  },
): Promise<{ found: boolean; deleted: boolean; deferred: boolean; job?: JobRow }> {
  if (opts?.abortJob) {
    await opts.abortJob(jobId);
  }

  const [existingBefore] = await getDb()
    .select({ hmacNonce: jobs.hmacNonce })
    .from(jobs)
    .where(eq(jobs.id, jobId))
    .limit(1);

  const now = new Date();
  const rotatedNonce = rotateNoncePreservingTag(existingBefore?.hmacNonce ?? "");
  const [updated] = await getDb()
    .update(jobs)
    .set({
      status: "deleted",
      deletedAt: now,
      hmacNonce: rotatedNonce,
      updatedAt: now,
    })
    .where(and(eq(jobs.id, jobId), isNull(jobs.deletedAt)))
    .returning();

  if (!updated) {
    const [existing] = await getDb().select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
    if (!existing) {
      return { found: false, deleted: false, deferred: false };
    }
    if (existing.activeStreams > 0) {
      return { found: true, deleted: true, deferred: true, job: existing };
    }
    if (existing.filePath) {
      await cleanupJobArtifact(existing, opts);
      await getDb()
        .update(jobs)
        .set({ filePath: null, updatedAt: new Date() })
        .where(and(eq(jobs.id, existing.id), eq(jobs.activeStreams, 0)));
    }
    return { found: true, deleted: true, deferred: false, job: existing };
  }

  if (updated.activeStreams > 0) {
    return { found: true, deleted: true, deferred: true, job: updated };
  }

  await cleanupJobArtifact(updated, opts);
  const [cleared] = await getDb()
    .update(jobs)
    .set({ filePath: null, updatedAt: new Date() })
    .where(and(eq(jobs.id, updated.id), eq(jobs.activeStreams, 0)))
    .returning();

  return { found: true, deleted: true, deferred: false, job: cleared ?? updated };
}
