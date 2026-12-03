import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { getDb } from "@/db/client";
import { ensureM3QuotaPolicy, getActorLimits } from "@/lib/credits/quotas";
import { distillShareText } from "@/lib/distill";
import { probeMedia } from "@/lib/engine/probe";
import { extractTranscript, NoSubtitlesError } from "@/lib/engine/transcript";
import { MediaEngineError } from "@/lib/engine/types";
import { buildJobDownloadUrl, subscribeJobEvents, type JobSseEvent } from "@/lib/jobs/events";
import { assertJobAccess, verifyJobAccessToken } from "@/lib/jobs/ownership";
import { getQuotaPolicy, type ResolvedActor } from "@/lib/jobs/quota-hook";
import { createAndRunJob } from "@/lib/jobs/runner";
import { jobs } from "@/lib/jobs/schema";
import { toAbsoluteUrl } from "@/lib/mcp/origin";
import { assertValidJobId, SafeExecError } from "@/lib/security/exec";
import { checkRateLimit, RateLimitError } from "@/lib/security/rate-limit";
import { SsrfBlockedError } from "@/lib/security/ssrf";
import { hashUrl, type JobRow } from "@/lib/storage/manager";
import { startStorageSweeper } from "@/lib/storage/sweeper";

export interface CinepullMcpContext {
  actor: ResolvedActor;
  req: Request;
  origin: string;
}

function toolOk(payload: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

function extractErrorDetails(
  err: unknown,
  fallbackCode: string,
): { code: string; message: string } {
  if (
    err instanceof RateLimitError ||
    err instanceof SsrfBlockedError ||
    err instanceof NoSubtitlesError ||
    err instanceof MediaEngineError ||
    err instanceof SafeExecError
  ) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof Error) {
    return { code: fallbackCode, message: err.message };
  }
  return { code: fallbackCode, message: "Tool execution failed" };
}

function toolErr(
  err: unknown,
  fallbackCode: string,
  extraFields?: Record<string, unknown>,
): CallToolResult {
  const details = extractErrorDetails(err, fallbackCode);
  const payload = {
    error: details,
    ...extraFields,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: true,
  };
}

function isTerminalStatus(status: string): boolean {
  return (
    status === "completed" || status === "failed" || status === "deleted" || status === "expired"
  );
}

async function waitForJobTerminalOrTimeout(params: {
  jobId: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<
  { kind: "event"; event: JobSseEvent } | { kind: "row"; job: JobRow } | { kind: "timeout" }
> {
  let settled = false;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  return await new Promise((resolve) => {
    let onAbort: (() => void) | undefined;

    const finish = (
      outcome:
        | { kind: "event"; event: JobSseEvent }
        | { kind: "row"; job: JobRow }
        | { kind: "timeout" },
    ) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (unsubscribe) unsubscribe();
      if (params.signal && onAbort) {
        params.signal.removeEventListener("abort", onAbort);
      }
      resolve(outcome);
    };

    onAbort = () => finish({ kind: "timeout" });

    // Subscribe BEFORE querying DB so fast transitions cannot be missed
    unsubscribe = subscribeJobEvents(params.jobId, (ev) => {
      if (isTerminalStatus(ev.status)) {
        finish({ kind: "event", event: ev });
      }
    });

    if (params.signal) {
      if (params.signal.aborted) {
        finish({ kind: "timeout" });
        return;
      }
      params.signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      finish({ kind: "timeout" });
    }, params.timeoutMs);
    timer.unref?.();

    void getDb()
      .select()
      .from(jobs)
      .where(eq(jobs.id, params.jobId))
      .limit(1)
      .then(([fresh]) => {
        if (fresh && isTerminalStatus(fresh.status)) {
          finish({ kind: "row", job: fresh });
        }
      })
      .catch(() => {
        // Keep waiting for event or timeout if transient read fails
      });
  });
}

export function createCinepullMcpServer(ctx: CinepullMcpContext): McpServer {
  const server = new McpServer(
    {
      name: "cinepull",
      version: "0.1.0",
    },
    {
      instructions:
        "Cinepull extracts video, audio, and 0-credit Markdown/SRT transcripts from supported web URLs and share texts. Call cinepull_probe to inspect available qualities, cinepull_transcript for free subtitles, cinepull_download to create/wait for a download job, and cinepull_job_status to poll an in-flight job.",
    },
  );

  server.registerTool(
    "cinepull_probe",
    {
      title: "Probe Video Metadata & Formats",
      description:
        "Distill a URL or messy share text, enforce SSRF safety, and probe media metadata plus available video/audio/transcript options and caller quota limits.",
      inputSchema: {
        url: z
          .string()
          .trim()
          .min(1)
          .max(16384)
          .describe(
            "Video URL or multi-line share text (YouTube, Bilibili, Douyin, X, IG, M3U8, direct MP4).",
          ),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async ({ url }) => {
      try {
        ensureM3QuotaPolicy();
        checkRateLimit(ctx.actor);
        const [probeResult, userLimits] = await Promise.all([
          probeMedia({ url }),
          getActorLimits(ctx.actor),
        ]);
        return toolOk({ ...probeResult, userLimits });
      } catch (err) {
        return toolErr(err, "PROBE_FAILED");
      }
    },
  );

  server.registerTool(
    "cinepull_download",
    {
      title: "Download Video or Audio",
      description:
        "Queue or reuse a deduplicated video/audio download job. By default waits up to timeoutMs for completion and returns an absolute HMAC-signed downloadUrl.",
      inputSchema: {
        url: z.string().trim().min(1).max(16384).describe("Video URL or share text to download."),
        mode: z
          .enum(["video", "audio"])
          .optional()
          .default("video")
          .describe("Download mode: video or audio."),
        quality: z
          .enum(["4k_mp4", "1080p_mp4", "720p_mp4", "m4a", "mp3_320k"])
          .optional()
          .describe("Target quality tier; defaults to 720p_mp4 (video) or m4a (audio)."),
        formatId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Optional validated format selector from cinepull_probe."),
        waitForCompletion: z
          .boolean()
          .optional()
          .default(true)
          .describe("Wait up to timeoutMs for job completion before returning."),
        timeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(120000)
          .optional()
          .default(60000)
          .describe("Maximum time in milliseconds to wait when waitForCompletion is true."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ url, mode, quality, formatId, waitForCompletion, timeoutMs }, extra) => {
      try {
        ensureM3QuotaPolicy();
        startStorageSweeper();

        const created = await createAndRunJob({
          req: ctx.req,
          actor: ctx.actor,
          url,
          mode,
          quality,
          formatId,
          source: "mcp",
        });

        const basePayload = {
          jobId: created.job.id,
          status: created.job.status,
          mode: created.job.mode,
          quality: created.job.quality,
          formatLabel: created.job.formatLabel,
          cacheHit: created.job.cacheHit,
          creditCost: created.job.creditCost,
          expiresAt: created.job.expiresAt.toISOString(),
          jobToken: created.jobToken,
        };

        if (created.job.cacheHit || !waitForCompletion) {
          return toolOk({
            ...basePayload,
            ...(created.job.fileName ? { fileName: created.job.fileName } : {}),
            ...(created.job.fileSizeBytes !== null
              ? { fileSizeBytes: created.job.fileSizeBytes }
              : {}),
            downloadUrl: toAbsoluteUrl(ctx.origin, created.downloadUrl),
          });
        }

        const outcome = await waitForJobTerminalOrTimeout({
          jobId: created.job.id,
          timeoutMs,
          signal: extra.signal,
        });

        if (outcome.kind === "timeout") {
          const [latest] = await getDb()
            .select()
            .from(jobs)
            .where(eq(jobs.id, created.job.id))
            .limit(1);
          const status = latest?.status ?? created.job.status;
          const isDownloadable =
            latest &&
            latest.status === "completed" &&
            latest.deletedAt === null &&
            latest.expiresAt.getTime() > Date.now() &&
            Boolean(latest.filePath);

          if (isDownloadable) {
            return toolOk({
              ...basePayload,
              status: latest.status,
              fileName: latest.fileName,
              fileSizeBytes: latest.fileSizeBytes,
              downloadUrl: toAbsoluteUrl(ctx.origin, buildJobDownloadUrl(latest)),
            });
          }

          return toolOk({
            ...basePayload,
            status,
            progressPct: latest?.progressPct ?? created.job.progressPct,
            downloadUrl: null,
            message: "Job is still processing; poll cinepull_job_status.",
          });
        }

        if (outcome.kind === "event") {
          const ev = outcome.event;
          if (ev.status === "completed") {
            const [fresh] = await getDb()
              .select()
              .from(jobs)
              .where(eq(jobs.id, created.job.id))
              .limit(1);
            const relUrl =
              ev.downloadUrl ?? (fresh && fresh.filePath ? buildJobDownloadUrl(fresh) : null);
            return toolOk({
              ...basePayload,
              status: "completed",
              expiresAt: ev.expiresAt ?? fresh?.expiresAt.toISOString() ?? basePayload.expiresAt,
              fileName: ev.fileName ?? fresh?.fileName ?? null,
              fileSizeBytes: ev.fileSizeBytes ?? fresh?.fileSizeBytes ?? null,
              downloadUrl: toAbsoluteUrl(ctx.origin, relUrl),
            });
          }

          return toolErr(
            new MediaEngineError(
              ev.errorCode ?? ev.status.toUpperCase(),
              500,
              ev.errorMessage ?? `Job ${ev.status}`,
            ),
            ev.errorCode ?? "JOB_FAILED",
            { jobId: created.job.id, status: ev.status },
          );
        }

        const row = outcome.job;
        if (row.status === "completed") {
          return toolOk({
            ...basePayload,
            status: "completed",
            expiresAt: row.expiresAt.toISOString(),
            fileName: row.fileName,
            fileSizeBytes: row.fileSizeBytes,
            downloadUrl: toAbsoluteUrl(ctx.origin, row.filePath ? buildJobDownloadUrl(row) : null),
          });
        }

        return toolErr(
          new MediaEngineError(
            row.errorCode ?? row.status.toUpperCase(),
            500,
            row.errorMessage ?? `Job ${row.status}`,
          ),
          row.errorCode ?? "JOB_FAILED",
          { jobId: created.job.id, status: row.status },
        );
      } catch (err) {
        return toolErr(err, "JOB_CREATE_FAILED");
      }
    },
  );

  server.registerTool(
    "cinepull_transcript",
    {
      title: "Extract Free Markdown / SRT Transcript",
      description:
        "Extract video subtitles as clean Markdown or SRT at 0 credits. Records audit telemetry without deducting credits.",
      inputSchema: {
        url: z
          .string()
          .trim()
          .min(1)
          .max(16384)
          .describe("Video URL, subtitle URL, or share text."),
        lang: z
          .string()
          .trim()
          .regex(/^[a-zA-Z0-9_-]{1,16}$/)
          .optional()
          .describe("Optional preferred subtitle language tag (e.g. en, zh-Hans)."),
        format: z
          .enum(["md", "srt"])
          .optional()
          .default("md")
          .describe("Transcript output format: md (Markdown) or srt."),
      },
      annotations: {
        readOnlyHint: true,
        openWorldHint: true,
      },
    },
    async ({ url, lang, format }) => {
      const startedAt = Date.now();
      try {
        ensureM3QuotaPolicy();
        checkRateLimit(ctx.actor);
        const result = await extractTranscript({ url, lang, format });
        const distilled = distillShareText(url);

        await getQuotaPolicy().recordDownloadLog({
          actor: ctx.actor,
          jobId: null,
          source: "mcp",
          platform: result.platform,
          urlHash: hashUrl(distilled?.cleanUrl ?? url),
          quality: format === "srt" ? "srt" : "markdown",
          sizeBytes: Buffer.byteLength(result.markdown, "utf8"),
          durationMs: Date.now() - startedAt,
          creditDelta: 0,
          cacheHit: false,
        });

        return toolOk({ ...result, creditCost: 0 });
      } catch (err) {
        return toolErr(err, "TRANSCRIPT_FAILED");
      }
    },
  );

  server.registerTool(
    "cinepull_job_status",
    {
      title: "Check Download Job Status",
      description:
        "Inspect job status, progress percentage, file metadata, and absolute signed downloadUrl (when completed).",
      inputSchema: {
        jobId: z.string().trim().min(1).describe("Cinepull job ID (cpj_...)."),
        jobToken: z
          .string()
          .trim()
          .optional()
          .describe("Optional guest access token returned by cinepull_download."),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ jobId, jobToken }) => {
      try {
        ensureM3QuotaPolicy();
        assertValidJobId(jobId);

        const [job] = await getDb().select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
        if (!job) {
          return toolErr(
            new MediaEngineError("JOB_NOT_FOUND", 404, "Job not found"),
            "JOB_NOT_FOUND",
          );
        }

        const hasAccess =
          assertJobAccess(ctx.req, ctx.actor, job) ||
          (job.userId === null &&
            typeof jobToken === "string" &&
            verifyJobAccessToken(jobToken, job.id, job.createdAt.getTime()));

        if (!hasAccess) {
          return toolErr(
            new MediaEngineError("FORBIDDEN", 403, "You do not have access to this job"),
            "FORBIDDEN",
          );
        }

        const isDownloadable =
          job.status === "completed" &&
          job.deletedAt === null &&
          job.expiresAt.getTime() > Date.now() &&
          Boolean(job.filePath);

        return toolOk({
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
          downloadUrl: isDownloadable ? toAbsoluteUrl(ctx.origin, buildJobDownloadUrl(job)) : null,
        });
      } catch (err) {
        return toolErr(err, "JOB_STATUS_FAILED");
      }
    },
  );

  return server;
}
