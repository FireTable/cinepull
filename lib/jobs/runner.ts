import { rm } from "node:fs/promises";
import path from "node:path";

import { and, eq, inArray, isNull } from "drizzle-orm";
import PQueue from "p-queue";

import { getDb } from "@/db/client";
import { distillShareText } from "@/lib/distill";
import { downloadWithAria2 } from "@/lib/engine/aria2";
import { downloadWithBilibili } from "@/lib/engine/bilibili";
import { downloadWithDouyin } from "@/lib/engine/douyin";
import { downloadWithFfmpeg, probeWithFfprobe } from "@/lib/engine/ffmpeg";
import { getCachedProbeResult, probeMedia } from "@/lib/engine/probe";
import {
  formatLabelForQuality,
  MediaEngineError,
  normalizeQualityForMode,
  resolveOptionSizeBytes,
  type EngineDownloadResult,
  type JobMode,
  type JobSource,
  type MediaProgressEvent,
  type ProbeResult,
  type QualityTier,
} from "@/lib/engine/types";
import { downloadWithYtdlp } from "@/lib/engine/ytdlp";
import { getServerConfig } from "@/lib/env";
import { ensureM3QuotaPolicy } from "@/lib/credits/quotas";
import { buildJobDownloadUrl, emitJobEvent } from "@/lib/jobs/events";
import { resolveOrCreateGuestCookie, signJobAccessToken } from "@/lib/jobs/ownership";
import {
  computeCreditCost,
  getQuotaPolicy,
  type RateLimitHeadersInfo,
  type ResolvedActor,
} from "@/lib/jobs/quota-hook";
import { jobs } from "@/lib/jobs/schema";
import { assertValidFormatId, SafeExecError } from "@/lib/security/exec";
import { checkRateLimit, RateLimitError } from "@/lib/security/rate-limit";
import { assertSafeUrl, SsrfBlockedError } from "@/lib/security/ssrf";
import { assertTurnstileIfRequired } from "@/lib/security/turnstile";
import {
  cleanupJobArtifact,
  ensureJobDir,
  findDedupCandidate,
  findSameActorActiveJob,
  generateJobId,
  generateNonce,
  getArtifactRelativePath,
  getR2ObjectKey,
  hashUrl,
  isSameActorJob,
  isolateDedupArtifact,
  mimeTypeForExt,
  sanitizeDisplayFilename,
  type JobRow,
} from "@/lib/storage/manager";
import { uploadFileToR2 } from "@/lib/storage/r2";

declare global {
  var __cinepullJobQueue: PQueue | undefined;
  var __cinepullActiveAborts: Map<string, AbortController> | undefined;
}

function getJobQueue(): PQueue {
  const concurrency = getServerConfig().maxGlobalConcurrency;
  if (!globalThis.__cinepullJobQueue) {
    globalThis.__cinepullJobQueue = new PQueue({ concurrency });
  } else if (globalThis.__cinepullJobQueue.concurrency !== concurrency) {
    globalThis.__cinepullJobQueue.concurrency = concurrency;
  }
  return globalThis.__cinepullJobQueue;
}

function getAbortMap(): Map<string, AbortController> {
  if (!globalThis.__cinepullActiveAborts) {
    globalThis.__cinepullActiveAborts = new Map<string, AbortController>();
  }
  return globalThis.__cinepullActiveAborts;
}

export function abortActiveJob(jobId: string): void {
  const map = getAbortMap();
  const controller = map.get(jobId);
  if (controller) {
    controller.abort();
    map.delete(jobId);
  }
}

export interface CreateJobInput {
  req: Request;
  url: string;
  mode: JobMode;
  quality?: string;
  formatId?: string;
  source?: JobSource;
  turnstileToken?: string;
  actor?: ResolvedActor;
}

export interface CreateJobOutput {
  job: JobRow;
  jobToken: string;
  downloadUrl?: string;
  setCookieHeader?: string;
  rateLimit?: RateLimitHeadersInfo | null;
  reused?: boolean;
}

function clampPct(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  return Math.min(100, Math.max(0, Math.round(pct)));
}

function extractErrorInfo(err: unknown): { code: string; message: string } {
  if (err instanceof SsrfBlockedError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof MediaEngineError || err instanceof SafeExecError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof Error) {
    return { code: "JOB_FAILED", message: err.message };
  }
  return { code: "JOB_FAILED", message: "Download failed" };
}

async function isJobDeletedInDb(jobId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ deletedAt: jobs.deletedAt, status: jobs.status })
    .from(jobs)
    .where(eq(jobs.id, jobId))
    .limit(1);
  return !row || row.deletedAt !== null || row.status === "deleted";
}

const ACTIVE_PROGRESS_STATUSES = ["queued", "probing", "downloading", "merging"] as const;
const ACTIVE_PIPELINE_STATUSES = [...ACTIVE_PROGRESS_STATUSES, "uploading"] as const;
const PROGRESS_STAGE_ORDER: Record<"probing" | "downloading" | "merging", number> = {
  probing: 1,
  downloading: 2,
  merging: 3,
};

async function runJobPipeline(params: {
  job: JobRow;
  actor: ResolvedActor;
  quality: QualityTier;
  formatId?: string;
  mode: "video" | "audio";
  source: JobSource;
  controller: AbortController;
  initialProbe?: ProbeResult;
}): Promise<void> {
  const { job, actor, quality, formatId, mode, source, controller, initialProbe } = params;
  const db = getDb();
  const startedAt = Date.now();
  const storageMode = getServerConfig().deliveryMode;
  let cleanupTarget: Pick<JobRow, "id" | "storageMode" | "filePath"> = job;

  let lastSseAt = 0;
  let lastSsePct = -1;
  let lastSseStage: "probing" | "downloading" | "merging" = "downloading";
  let lastDbAt = 0;
  let lastDbPct = -1;
  let lastDbStage: "probing" | "downloading" | "merging" = "downloading";
  let highestStage: "probing" | "downloading" | "merging" = "downloading";
  let highestPct = 5;
  let progressWriteChain: Promise<void> = Promise.resolve();
  let terminalTransitionStarted = false;

  const beginTerminalTransition = async () => {
    terminalTransitionStarted = true;
    await progressWriteChain;
  };

  const reportProgress = (ev: MediaProgressEvent): Promise<void> => {
    if (terminalTransitionStarted || controller.signal.aborted) {
      return progressWriteChain;
    }

    const candidateStage = ev.stage === "uploading" ? "merging" : ev.stage;
    if (PROGRESS_STAGE_ORDER[candidateStage] >= PROGRESS_STAGE_ORDER[highestStage]) {
      highestStage = candidateStage;
    }
    const effectiveStage = highestStage;

    const rawPct = clampPct(ev.pct);
    if (rawPct > highestPct) {
      highestPct = rawPct;
    }
    const pct = highestPct;
    const now = Date.now();
    const speedText = ev.speedText ?? null;

    if (
      effectiveStage !== lastSseStage ||
      now - lastSseAt >= 180 ||
      Math.abs(pct - lastSsePct) >= 2
    ) {
      lastSseAt = now;
      lastSsePct = pct;
      lastSseStage = effectiveStage;
      emitJobEvent(job.id, {
        type: "progress",
        jobId: job.id,
        status: effectiveStage,
        progressPct: pct,
        speedText,
      });
    }

    if (
      effectiveStage !== lastDbStage ||
      now - lastDbAt >= 1000 ||
      Math.abs(pct - lastDbPct) >= 5
    ) {
      lastDbAt = now;
      lastDbPct = pct;
      lastDbStage = effectiveStage;
      progressWriteChain = progressWriteChain
        .then(async () => {
          if (terminalTransitionStarted || controller.signal.aborted) {
            return;
          }
          await db
            .update(jobs)
            .set({
              status: effectiveStage,
              progressPct: pct,
              speedText,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(jobs.id, job.id),
                isNull(jobs.deletedAt),
                inArray(jobs.status, [...ACTIVE_PROGRESS_STATUSES]),
              ),
            );
        })
        .catch((progressErr) => {
          console.error("[cinepull] reportProgress DB update error:", progressErr);
        });
    }

    return progressWriteChain;
  };

  try {
    if (controller.signal.aborted || (await isJobDeletedInDb(job.id))) {
      await cleanupJobArtifact(job);
      return;
    }

    const [probing] = await db
      .update(jobs)
      .set({ status: "probing", progressPct: 2, updatedAt: new Date() })
      .where(and(eq(jobs.id, job.id), isNull(jobs.deletedAt), eq(jobs.status, "queued")))
      .returning({ id: jobs.id });
    if (!probing) {
      await cleanupJobArtifact(job);
      return;
    }
    emitJobEvent(job.id, {
      type: "status",
      jobId: job.id,
      status: "probing",
      progressPct: 2,
    });

    const probed = initialProbe ?? (await probeMedia({ url: job.canonicalUrl }));
    if (controller.signal.aborted || (await isJobDeletedInDb(job.id))) {
      await cleanupJobArtifact(job);
      return;
    }

    const [downloading] = await db
      .update(jobs)
      .set({
        title: probed.title,
        author: probed.author,
        durationSec: probed.durationSec,
        status: "downloading",
        progressPct: 5,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(jobs.id, job.id),
          isNull(jobs.deletedAt),
          inArray(jobs.status, ["queued", "probing"]),
        ),
      )
      .returning({ id: jobs.id });
    if (!downloading) {
      await cleanupJobArtifact(job);
      return;
    }
    emitJobEvent(job.id, {
      type: "status",
      jobId: job.id,
      status: "downloading",
      progressPct: 5,
    });

    const jobDir = await ensureJobDir(job.id);
    let dlResult: EngineDownloadResult;

    const onProgressSync = (ev: MediaProgressEvent) => {
      void reportProgress(ev);
    };

    if (probed.engineHint === "ffmpeg") {
      const outExt = mode === "audio" ? (quality === "mp3_320k" ? "mp3" : "m4a") : "mp4";
      const outPath = path.join(jobDir, `artifact.${outExt}`);
      dlResult = await downloadWithFfmpeg({
        input: probed.canonicalUrl,
        platform: probed.platform,
        mode,
        quality,
        outputPath: outPath,
        isHls: true,
        isRemote: true,
        durationSec: probed.durationSec,
        sourceHeight: probed.sourceHeight ?? probed.options.video[0]?.height ?? null,
        bypassExtractorProxy: probed.bypassExtractorProxy,
        signal: controller.signal,
        onProgress: onProgressSync,
      });
    } else if (probed.engineHint === "aria2") {
      if (mode === "audio") {
        const outExt = quality === "mp3_320k" ? "mp3" : "m4a";
        const outPath = path.join(jobDir, `artifact.${outExt}`);
        dlResult = await downloadWithFfmpeg({
          input: probed.canonicalUrl,
          platform: probed.platform,
          mode: "audio",
          quality,
          outputPath: outPath,
          isHls: false,
          isRemote: true,
          durationSec: probed.durationSec,
          bypassExtractorProxy: probed.bypassExtractorProxy,
          signal: controller.signal,
          onProgress: onProgressSync,
        });
      } else {
        const rawPathExt = path
          .extname(new URL(probed.canonicalUrl).pathname)
          .slice(1)
          .toLowerCase();
        const inferredExt =
          probed.detectedExt === "webm" ||
          probed.detectedExt === "mkv" ||
          probed.detectedExt === "mp4"
            ? probed.detectedExt
            : "mp4";
        const outExt =
          rawPathExt === "webm" || rawPathExt === "mkv" || rawPathExt === "mp4"
            ? rawPathExt
            : inferredExt;
        dlResult = await downloadWithAria2({
          canonicalUrl: probed.canonicalUrl,
          platform: probed.platform,
          jobDir,
          outFileName: `artifact.${outExt}`,
          bypassExtractorProxy: probed.bypassExtractorProxy,
          expectedSizeBytes: probed.options.video[0]?.sizeBytes ?? null,
          signal: controller.signal,
          onProgress: onProgressSync,
        });
        const verified = await probeWithFfprobe(dlResult.absPath);
        if (!verified.streams || verified.streams.length === 0) {
          throw new MediaEngineError("EXEC_FAILED", 502, "Output file has no valid media streams");
        }
      }
    } else if (probed.engineHint === "bilibili") {
      dlResult = await downloadWithBilibili({
        canonicalUrl: probed.canonicalUrl,
        mode,
        quality,
        jobDir,
        signal: controller.signal,
        onProgress: onProgressSync,
      });
    } else if (probed.engineHint === "douyin") {
      dlResult = await downloadWithDouyin({
        canonicalUrl: probed.canonicalUrl,
        mode,
        quality,
        jobDir,
        signal: controller.signal,
        onProgress: onProgressSync,
      });
    } else {
      dlResult = await downloadWithYtdlp({
        canonicalUrl: probed.canonicalUrl,
        platform: probed.platform,
        mode,
        quality,
        formatId,
        jobDir,
        bypassExtractorProxy: probed.bypassExtractorProxy,
        signal: controller.signal,
        onProgress: onProgressSync,
      });
    }

    await beginTerminalTransition();

    if (controller.signal.aborted || (await isJobDeletedInDb(job.id))) {
      await cleanupJobArtifact(job);
      return;
    }

    const displayFileName = sanitizeDisplayFilename(probed.title, dlResult.ext);
    const mimeType = mimeTypeForExt(dlResult.ext);
    let storedPath = getArtifactRelativePath(job.id, dlResult.ext);

    if (storageMode === "r2") {
      const [uploading] = await db
        .update(jobs)
        .set({ status: "uploading", progressPct: 98, updatedAt: new Date() })
        .where(
          and(
            eq(jobs.id, job.id),
            isNull(jobs.deletedAt),
            inArray(jobs.status, [...ACTIVE_PROGRESS_STATUSES]),
          ),
        )
        .returning({ id: jobs.id });
      if (!uploading) {
        await cleanupJobArtifact(job);
        return;
      }
      emitJobEvent(job.id, {
        type: "status",
        jobId: job.id,
        status: "uploading",
        progressPct: 98,
      });

      const r2Key = getR2ObjectKey(job.id, dlResult.ext);
      await uploadFileToR2(dlResult.absPath, r2Key, mimeType);
      storedPath = r2Key;
      cleanupTarget = { id: job.id, storageMode, filePath: storedPath };
      await rm(jobDir, { recursive: true, force: true }).catch(() => {});
    }

    if (controller.signal.aborted || (await isJobDeletedInDb(job.id))) {
      await cleanupJobArtifact(cleanupTarget);
      return;
    }

    const downloadUrl = buildJobDownloadUrl({
      id: job.id,
      expiresAt: job.expiresAt,
      hmacNonce: job.hmacNonce,
    });

    const [completed] = await db
      .update(jobs)
      .set({
        status: "completed",
        progressPct: 100,
        speedText: null,
        storageMode,
        filePath: storedPath,
        fileName: displayFileName,
        mimeType,
        fileSizeBytes: dlResult.sizeBytes,
        durationSec: dlResult.durationSec ?? probed.durationSec,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(jobs.id, job.id),
          isNull(jobs.deletedAt),
          inArray(jobs.status, [...ACTIVE_PIPELINE_STATUSES]),
        ),
      )
      .returning();

    if (!completed) {
      await cleanupJobArtifact(cleanupTarget);
      return;
    }

    try {
      await getQuotaPolicy().recordDownloadLog({
        actor,
        jobId: job.id,
        source,
        platform: probed.platform,
        urlHash: job.urlHash,
        quality,
        sizeBytes: dlResult.sizeBytes,
        durationMs: Date.now() - startedAt,
        creditDelta: -job.creditCost,
        cacheHit: false,
      });
    } catch (logErr) {
      console.error("[cinepull] recordDownloadLog error on completion:", logErr);
    }

    emitJobEvent(job.id, {
      type: "completed",
      jobId: job.id,
      status: "completed",
      progressPct: 100,
      downloadUrl,
      expiresAt: completed.expiresAt.toISOString(),
      fileName: completed.fileName,
      fileSizeBytes: completed.fileSizeBytes,
      cacheHit: false,
    });
  } catch (err) {
    await beginTerminalTransition();

    const deleted = controller.signal.aborted || (await isJobDeletedInDb(job.id));
    await cleanupJobArtifact(cleanupTarget).catch(() => {});

    if (deleted) {
      return;
    }

    const { code, message } = extractErrorInfo(err);
    let refunded = false;
    try {
      const refundRes = await getQuotaPolicy().refundOnFailure({
        actor,
        jobId: job.id,
        creditCost: job.creditCost,
        reason: code,
      });
      refunded = Boolean(refundRes && refundRes.refunded);
    } catch (refundErr) {
      console.error("[cinepull] refundOnFailure error in catch:", refundErr);
    }

    const [failedRow] = await db
      .update(jobs)
      .set({
        status: "failed",
        errorCode: code,
        errorMessage: message,
        speedText: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(jobs.id, job.id),
          isNull(jobs.deletedAt),
          inArray(jobs.status, [...ACTIVE_PIPELINE_STATUSES]),
        ),
      )
      .returning({ id: jobs.id });

    if (!failedRow) {
      return;
    }

    try {
      await getQuotaPolicy().recordDownloadLog({
        actor,
        jobId: job.id,
        source,
        platform: job.platform,
        urlHash: job.urlHash,
        quality,
        durationMs: Date.now() - startedAt,
        creditDelta: 0,
        cacheHit: false,
        errorCode: code,
      });
    } catch (logErr) {
      console.error("[cinepull] recordDownloadLog error in catch:", logErr);
    }

    emitJobEvent(job.id, {
      type: "failed",
      jobId: job.id,
      status: "failed",
      progressPct: 0,
      errorCode: code,
      errorMessage: message,
      ...(refunded ? { refunded: true } : {}),
    });
  } finally {
    getAbortMap().delete(job.id);
  }
}

const STANDARD_QUALITY_TIER_IDS: ReadonlySet<string> = new Set([
  "best",
  "4k_mp4",
  "1080p_mp4",
  "720p_mp4",
  "m4a",
  "mp3_320k",
  "markdown",
  "srt",
]);

export async function createAndRunJob(input: CreateJobInput): Promise<CreateJobOutput> {
  ensureM3QuotaPolicy();

  if (input.mode === "text") {
    throw new MediaEngineError(
      "UNSUPPORTED_MODE",
      400,
      "Use POST /api/transcript for subtitle/transcript extraction",
    );
  }

  let customFormatId: string | undefined;
  if (input.formatId !== undefined) {
    const validated = assertValidFormatId(input.formatId);
    if (!STANDARD_QUALITY_TIER_IDS.has(validated)) {
      customFormatId = validated;
    }
  }
  const quality = normalizeQualityForMode(input.mode, input.quality);
  const baseFormatLabel = formatLabelForQuality(quality);
  const formatLabel = customFormatId ? `${baseFormatLabel} [${customFormatId}]` : baseFormatLabel;
  const source: JobSource = input.source ?? "web";

  const quotaPolicy = getQuotaPolicy();
  const actor = input.actor ?? (await quotaPolicy.resolveActor(input.req));
  const guestInfo = actor.userId ? null : resolveOrCreateGuestCookie(input.req);

  const config = getServerConfig();
  const storageMode = config.deliveryMode;
  const jobId = generateJobId();

  if (
    config.publicMode &&
    customFormatId &&
    actor.maxQuality !== "4k" &&
    actor.roleId !== "admin"
  ) {
    throw new MediaEngineError(
      "QUALITY_NOT_ALLOWED",
      403,
      `Custom formatId (${customFormatId}) requires 4K tier access (current tier: ${actor.maxQuality})`,
    );
  }

  const pricingQuality: QualityTier =
    config.publicMode && customFormatId && input.mode === "video" ? "4k_mp4" : quality;
  const baseCost = computeCreditCost(input.mode, pricingQuality);
  const queue = getJobQueue();

  let rateLimit: RateLimitHeadersInfo | null = null;
  let legacyPrechargedCost: number | null = null;

  if (quotaPolicy.checkEligibility) {
    const eligibility = await quotaPolicy.checkEligibility(actor, {
      jobId,
      mode: input.mode,
      quality: pricingQuality,
      creditCost: baseCost,
      source,
      turnstileToken: input.turnstileToken,
      req: input.req,
      skipCreditAndConcurrency: true,
    });
    rateLimit = eligibility.rateLimit;
  } else {
    await assertTurnstileIfRequired(actor, input.req, input.turnstileToken);
    rateLimit = checkRateLimit(actor);
    const quotaResult = await quotaPolicy.checkAndPrecharge(actor, {
      jobId,
      mode: input.mode,
      quality: pricingQuality,
      creditCost: baseCost,
      source,
      turnstileToken: input.turnstileToken,
    });
    if (!quotaResult.allowed) {
      throw new MediaEngineError(quotaResult.code, quotaResult.status, quotaResult.message);
    }
    legacyPrechargedCost = quotaResult.creditCost;
  }

  let preInsertSettled = false;

  const refundLegacyPrechargeIfNeeded = async (reason: string) => {
    if (legacyPrechargedCost !== null && legacyPrechargedCost > 0) {
      await quotaPolicy
        .refundOnFailure({
          actor,
          jobId,
          creditCost: legacyPrechargedCost,
          reason,
        })
        .catch(() => {});
    }
  };

  try {
    const distilled = distillShareText(input.url);
    if (!distilled) {
      throw new MediaEngineError("INVALID_URL", 400, "No valid HTTP or HTTPS URL found");
    }

    const db = getDb();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + config.jobTtlSeconds * 1000);
    const hmacNonce = guestInfo ? generateNonce(`gt_${guestInfo.guestTag}`) : generateNonce();

    const tryCompleteFromDedup = async (params: {
      match: Awaited<ReturnType<typeof findDedupCandidate>>;
      canonicalUrl: string;
      urlHash: string;
      checkedCreditAndConc: boolean;
    }): Promise<CreateJobOutput | null> => {
      const {
        match,
        canonicalUrl: matchCanonicalUrl,
        urlHash: matchUrlHash,
        checkedCreditAndConc: alreadyChecked,
      } = params;
      if (!match) return null;

      let isolated: { filePath: string; fileSizeBytes: number } | null = null;
      try {
        isolated = await isolateDedupArtifact({
          match,
          newJobId: jobId,
          storageMode,
        });
      } catch {
        await cleanupJobArtifact({ id: jobId, storageMode, filePath: null }).catch(() => {});
        isolated = null;
      }

      if (!isolated) return null;

      const sameActorReuse = isSameActorJob(actor, match.candidate);
      const dedupCost = computeCreditCost(input.mode, pricingQuality, isolated.fileSizeBytes);
      const chargeCost = sameActorReuse ? 0 : dedupCost;
      if (sameActorReuse) {
        await refundLegacyPrechargeIfNeeded("IDEMPOTENT_CACHE_REUSE");
      } else if (
        quotaPolicy.checkCreditAndConcurrency &&
        (!alreadyChecked || dedupCost > baseCost)
      ) {
        await quotaPolicy.checkCreditAndConcurrency(actor, {
          jobId,
          mode: input.mode,
          quality: pricingQuality,
          creditCost: chargeCost,
          skipConcurrency: true,
        });
      }

      const fileName = sanitizeDisplayFilename(match.candidate.title, match.ext);
      const mimeType = mimeTypeForExt(match.ext);
      const initialCost = sameActorReuse
        ? 0
        : (legacyPrechargedCost ??
          (!config.publicMode || actor.roleId === "admin" ? 0 : chargeCost));

      let inserted: JobRow;
      try {
        inserted = await db.transaction(async (tx) => {
          await quotaPolicy.acquireLockInTx?.(tx, actor);
          const [row] = await tx
            .insert(jobs)
            .values({
              id: jobId,
              userId: actor.userId ?? null,
              apiKeyId: actor.apiKeyId ?? null,
              clientIpHash: actor.ipHash,
              source,
              platform: match.candidate.platform,
              originalUrl: input.url,
              canonicalUrl: matchCanonicalUrl,
              urlHash: matchUrlHash,
              title: match.candidate.title,
              author: match.candidate.author,
              durationSec: match.candidate.durationSec,
              mode: input.mode,
              quality,
              formatLabel,
              status: "completed",
              progressPct: 100,
              creditCost: initialCost,
              storageMode,
              filePath: isolated.filePath,
              fileName,
              mimeType,
              fileSizeBytes: isolated.fileSizeBytes,
              cacheHit: true,
              downloadCount: 0,
              maxDownloads: 3,
              activeStreams: 0,
              hmacNonce,
              expiresAt,
              lastAccessedAt: now,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          if (!sameActorReuse && chargeCost > 0 && quotaPolicy.prechargeInTx) {
            const precharge = await quotaPolicy.prechargeInTx(tx, actor, {
              jobId,
              mode: input.mode,
              quality: pricingQuality,
              creditCost: chargeCost,
              source,
            });
            if (!precharge.allowed) {
              throw new MediaEngineError(precharge.code, precharge.status, precharge.message);
            }
            if (precharge.creditCost !== row.creditCost) {
              const [updatedRow] = await tx
                .update(jobs)
                .set({ creditCost: precharge.creditCost })
                .where(eq(jobs.id, row.id))
                .returning();
              return updatedRow ?? row;
            }
          }

          return row;
        });
      } catch (err) {
        await cleanupJobArtifact({ id: jobId, storageMode, filePath: isolated.filePath }).catch(
          () => {},
        );
        throw err;
      }

      preInsertSettled = true;
      quotaPolicy.releasePendingSlot?.(jobId);

      await quotaPolicy.recordDownloadLog({
        actor,
        jobId: inserted.id,
        source,
        platform: inserted.platform,
        urlHash: matchUrlHash,
        quality,
        sizeBytes: isolated.fileSizeBytes,
        durationMs: 0,
        creditDelta: inserted.creditCost > 0 ? -inserted.creditCost : 0,
        cacheHit: true,
      });

      return {
        job: inserted,
        jobToken: signJobAccessToken(inserted.id, inserted.createdAt.getTime()),
        downloadUrl: buildJobDownloadUrl(inserted),
        setCookieHeader: guestInfo?.setCookieHeader,
        rateLimit,
      };
    };

    // Fast path before any outbound HTTP probe: coalesce/reuse identical actor jobs
    const rawUrlHash = hashUrl(distilled.cleanUrl);
    const rawActiveExisting = await findSameActorActiveJob({
      userId: actor.userId,
      ipHash: actor.ipHash,
      urlHash: rawUrlHash,
      mode: input.mode,
      quality,
      expectedFormatLabel: formatLabel,
      storageMode,
    });
    if (rawActiveExisting) {
      preInsertSettled = true;
      await refundLegacyPrechargeIfNeeded("IDEMPOTENT_ACTIVE_REUSE");
      return {
        job: rawActiveExisting,
        jobToken: signJobAccessToken(rawActiveExisting.id, rawActiveExisting.createdAt.getTime()),
        setCookieHeader: guestInfo?.setCookieHeader,
        rateLimit,
        reused: true,
      };
    }

    const rawDedupMatch = await findDedupCandidate({
      urlHash: rawUrlHash,
      mode: input.mode,
      quality,
      expectedFormatLabel: formatLabel,
      storageMode,
      preferActor: actor,
    });
    if (rawDedupMatch && isSameActorJob(actor, rawDedupMatch.candidate)) {
      const sameActorDedupResult = await tryCompleteFromDedup({
        match: rawDedupMatch,
        canonicalUrl: rawDedupMatch.candidate.canonicalUrl || distilled.cleanUrl,
        urlHash: rawUrlHash,
        checkedCreditAndConc: false,
      });
      if (sameActorDedupResult) {
        return sameActorDedupResult;
      }
    }

    const assertQueueCapacity = () => {
      if (queue.size + queue.pending >= config.maxQueueDepth) {
        const windowMs = config.rateLimitWindowMs;
        throw new RateLimitError("Download queue is full; try again shortly", {
          limit: config.maxQueueDepth,
          remaining: 0,
          resetEpochSeconds: Math.ceil((Date.now() + windowMs) / 1000),
          retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
        });
      }
    };

    // Enforce base credits, concurrency, and queue capacity before performing any outbound SSRF fetch
    let checkedCreditAndConc = false;
    if (quotaPolicy.checkCreditAndConcurrency) {
      await quotaPolicy.checkCreditAndConcurrency(actor, {
        jobId,
        mode: input.mode,
        quality: pricingQuality,
        creditCost: baseCost,
        ...(rawDedupMatch ? { skipConcurrency: true } : {}),
      });
      checkedCreditAndConc = true;
    }
    if (!rawDedupMatch) {
      assertQueueCapacity();
    }

    const safe = await assertSafeUrl(distilled.cleanUrl);
    const canonicalUrl = safe.canonicalUrl;
    const urlHash = hashUrl(canonicalUrl);

    if (canonicalUrl !== distilled.cleanUrl) {
      const activeExisting = await findSameActorActiveJob({
        userId: actor.userId,
        ipHash: actor.ipHash,
        urlHash,
        mode: input.mode,
        quality,
        expectedFormatLabel: formatLabel,
        storageMode,
      });
      if (activeExisting) {
        preInsertSettled = true;
        await refundLegacyPrechargeIfNeeded("IDEMPOTENT_ACTIVE_REUSE");
        return {
          job: activeExisting,
          jobToken: signJobAccessToken(activeExisting.id, activeExisting.createdAt.getTime()),
          setCookieHeader: guestInfo?.setCookieHeader,
          rateLimit,
          reused: true,
        };
      }
    }

    const dedupMatch =
      canonicalUrl === distilled.cleanUrl
        ? rawDedupMatch
        : await findDedupCandidate({
            urlHash,
            mode: input.mode,
            quality,
            expectedFormatLabel: formatLabel,
            storageMode,
            preferActor: actor,
          });

    const dedupResult = await tryCompleteFromDedup({
      match: dedupMatch,
      canonicalUrl,
      urlHash,
      checkedCreditAndConc,
    });
    if (dedupResult) {
      return dedupResult;
    }

    let nominalCost = baseCost;
    let initialProbe: ProbeResult | undefined;
    if (config.publicMode && actor.roleId !== "admin") {
      let probedForPricing =
        getCachedProbeResult(canonicalUrl) ?? getCachedProbeResult(distilled.cleanUrl);
      if (!probedForPricing) {
        try {
          probedForPricing = await probeMedia({ url: canonicalUrl });
          initialProbe = probedForPricing;
        } catch (probeErr) {
          if (probeErr instanceof SsrfBlockedError) {
            throw probeErr;
          }
          // Fall back to baseCost so upstream failures still run through job pipeline & refund cleanly
        }
      }
      if (probedForPricing) {
        const sizeBytes = resolveOptionSizeBytes(probedForPricing, input.mode, pricingQuality);
        nominalCost = computeCreditCost(input.mode, pricingQuality, sizeBytes);
      }
    }

    if (
      quotaPolicy.checkCreditAndConcurrency &&
      (!checkedCreditAndConc || nominalCost > baseCost)
    ) {
      await quotaPolicy.checkCreditAndConcurrency(actor, {
        jobId,
        mode: input.mode,
        quality: pricingQuality,
        creditCost: nominalCost,
        ...(checkedCreditAndConc ? { skipConcurrency: true } : {}),
      });
    }

    assertQueueCapacity();

    const initialCost =
      legacyPrechargedCost ?? (!config.publicMode || actor.roleId === "admin" ? 0 : nominalCost);

    const txResult = await db.transaction(async (tx) => {
      await quotaPolicy.acquireLockInTx?.(tx, actor);

      const concurrentActive = await findSameActorActiveJob({
        tx,
        userId: actor.userId,
        ipHash: actor.ipHash,
        urlHash,
        mode: input.mode,
        quality,
        expectedFormatLabel: formatLabel,
        storageMode,
      });
      if (concurrentActive) {
        return { reused: true as const, row: concurrentActive };
      }

      const [row] = await tx
        .insert(jobs)
        .values({
          id: jobId,
          userId: actor.userId ?? null,
          apiKeyId: actor.apiKeyId ?? null,
          clientIpHash: actor.ipHash,
          source,
          platform: distilled.platform,
          originalUrl: input.url,
          canonicalUrl,
          urlHash,
          mode: input.mode,
          quality,
          formatLabel,
          status: "queued",
          progressPct: 0,
          creditCost: initialCost,
          storageMode,
          cacheHit: false,
          downloadCount: 0,
          maxDownloads: 3,
          activeStreams: 0,
          hmacNonce,
          expiresAt,
          lastAccessedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (quotaPolicy.prechargeInTx) {
        const precharge = await quotaPolicy.prechargeInTx(tx, actor, {
          jobId,
          mode: input.mode,
          quality: pricingQuality,
          creditCost: nominalCost,
          source,
        });
        if (!precharge.allowed) {
          throw new MediaEngineError(precharge.code, precharge.status, precharge.message);
        }
        if (precharge.creditCost !== row.creditCost) {
          const [updatedRow] = await tx
            .update(jobs)
            .set({ creditCost: precharge.creditCost })
            .where(eq(jobs.id, row.id))
            .returning();
          return { reused: false as const, row: updatedRow ?? row };
        }
      }

      return { reused: false as const, row };
    });

    preInsertSettled = true;
    quotaPolicy.releasePendingSlot?.(jobId);

    if (txResult.reused) {
      await refundLegacyPrechargeIfNeeded("IDEMPOTENT_ACTIVE_REUSE");
      return {
        job: txResult.row,
        jobToken: signJobAccessToken(txResult.row.id, txResult.row.createdAt.getTime()),
        setCookieHeader: guestInfo?.setCookieHeader,
        rateLimit,
        reused: true,
      };
    }

    const created = txResult.row;
    const controller = new AbortController();
    getAbortMap().set(created.id, controller);

    void queue
      .add(async () => {
        await runJobPipeline({
          job: created,
          actor,
          quality,
          formatId: customFormatId,
          mode: input.mode as "video" | "audio",
          source,
          controller,
          initialProbe,
        });
      })
      .catch(() => {});

    return {
      job: created,
      jobToken: signJobAccessToken(created.id, created.createdAt.getTime()),
      setCookieHeader: guestInfo?.setCookieHeader,
      rateLimit,
    };
  } catch (err) {
    if (!preInsertSettled && legacyPrechargedCost !== null && legacyPrechargedCost > 0) {
      const { code } = extractErrorInfo(err);
      await quotaPolicy
        .refundOnFailure({
          actor,
          jobId,
          creditCost: legacyPrechargedCost,
          reason: code,
        })
        .catch(() => {});
    }
    throw err;
  } finally {
    quotaPolicy.releasePendingSlot?.(jobId);
  }
}
