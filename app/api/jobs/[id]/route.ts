import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import { getDb } from "@/db/client";
import { ensureM3QuotaPolicy } from "@/lib/credits/quotas";
import { MediaEngineError } from "@/lib/engine/types";
import { buildJobDownloadUrl, emitJobEvent } from "@/lib/jobs/events";
import { assertJobAccess } from "@/lib/jobs/ownership";
import { getQuotaPolicy, type ResolvedActor } from "@/lib/jobs/quota-hook";
import { abortActiveJob } from "@/lib/jobs/runner";
import { jobs } from "@/lib/jobs/schema";
import { assertValidJobId, SafeExecError } from "@/lib/security/exec";
import { markJobDeletedAndCleanup } from "@/lib/storage/manager";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  ensureM3QuotaPolicy();
  const { id } = await context.params;
  try {
    assertValidJobId(id);
  } catch (err) {
    if (err instanceof SafeExecError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: 400 },
      );
    }
    throw err;
  }

  const [job] = await getDb().select().from(jobs).where(eq(jobs.id, id)).limit(1);
  if (!job) {
    return NextResponse.json(
      { error: { code: "JOB_NOT_FOUND", message: "Job not found" } },
      { status: 404 },
    );
  }

  let actor: ResolvedActor;
  try {
    actor = await getQuotaPolicy().resolveActor(req);
  } catch (err) {
    if (err instanceof MediaEngineError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    return NextResponse.json(
      { error: { code: "UNAUTHORIZED", message: "Authentication failed" } },
      { status: 401 },
    );
  }

  if (!assertJobAccess(req, actor, job)) {
    return NextResponse.json(
      { error: { code: "FORBIDDEN", message: "You do not have access to this job" } },
      { status: 403 },
    );
  }

  const isDownloadable =
    job.status === "completed" &&
    job.deletedAt === null &&
    job.expiresAt.getTime() > Date.now() &&
    Boolean(job.filePath);

  return NextResponse.json(
    {
      jobId: job.id,
      status: job.status,
      platform: job.platform,
      mode: job.mode,
      quality: job.quality,
      formatLabel: job.formatLabel,
      title: job.title,
      author: job.author,
      durationSec: job.durationSec,
      progressPct: job.progressPct,
      speedText: job.speedText,
      creditCost: job.creditCost,
      cacheHit: job.cacheHit,
      fileName: job.fileName,
      mimeType: job.mimeType,
      fileSizeBytes: job.fileSizeBytes,
      downloadCount: job.downloadCount,
      maxDownloads: job.maxDownloads,
      activeStreams: job.activeStreams,
      expiresAt: job.expiresAt.toISOString(),
      createdAt: job.createdAt.toISOString(),
      errorCode: job.errorCode,
      errorMessage: job.errorMessage,
      downloadUrl: isDownloadable ? buildJobDownloadUrl(job) : null,
    },
    {
      status: 200,
      headers: { "cache-control": "no-store" },
    },
  );
}

export async function DELETE(req: Request, context: { params: Promise<{ id: string }> }) {
  ensureM3QuotaPolicy();
  const { id } = await context.params;
  try {
    assertValidJobId(id);
  } catch (err) {
    if (err instanceof SafeExecError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: 400 },
      );
    }
    throw err;
  }

  const [job] = await getDb().select().from(jobs).where(eq(jobs.id, id)).limit(1);
  if (!job || job.deletedAt !== null || job.status === "deleted") {
    return NextResponse.json(
      { error: { code: "JOB_NOT_FOUND", message: "Job not found" } },
      { status: 404 },
    );
  }

  let actor: ResolvedActor;
  try {
    actor = await getQuotaPolicy().resolveActor(req);
  } catch (err) {
    if (err instanceof MediaEngineError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    return NextResponse.json(
      { error: { code: "UNAUTHORIZED", message: "Authentication failed" } },
      { status: 401 },
    );
  }

  if (!assertJobAccess(req, actor, job)) {
    return NextResponse.json(
      { error: { code: "FORBIDDEN", message: "You do not have access to this job" } },
      { status: 403 },
    );
  }

  const result = await markJobDeletedAndCleanup(id, {
    abortJob: (jobId) => abortActiveJob(jobId),
  });

  emitJobEvent(id, {
    type: "failed",
    jobId: id,
    status: "deleted",
    progressPct: job.progressPct,
    errorCode: "JOB_DELETED",
    errorMessage: "Job was deleted",
  });

  return NextResponse.json(
    { deleted: result.deleted, deferred: result.deferred },
    { status: 200, headers: { "cache-control": "no-store" } },
  );
}
