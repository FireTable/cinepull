import { NextResponse } from "next/server";
import { z } from "zod";

import { ensureM3QuotaPolicy } from "@/lib/credits/quotas";
import { MediaEngineError, normalizeQualityForMode } from "@/lib/engine/types";
import { createAndRunJob } from "@/lib/jobs/runner";
import { assertValidFormatId, SafeExecError } from "@/lib/security/exec";
import { applyRateLimitHeaders, RateLimitError } from "@/lib/security/rate-limit";
import { SsrfBlockedError } from "@/lib/security/ssrf";
import { startStorageSweeper } from "@/lib/storage/sweeper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CreateJobSchema = z.object({
  url: z.string().trim().min(1, "URL is required").max(16384, "Input is too long"),
  mode: z.enum(["video", "audio"]).default("video"),
  quality: z.string().optional(),
  formatId: z.string().optional(),
  source: z.enum(["web", "mcp", "api"]).optional(),
  turnstileToken: z.string().trim().max(2048).optional(),
});

export async function POST(req: Request) {
  ensureM3QuotaPolicy();
  startStorageSweeper();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      { status: 400 },
    );
  }

  const parsed = CreateJobSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_REQUEST",
          message: parsed.error.issues[0]?.message ?? "Invalid request",
        },
      },
      { status: 400 },
    );
  }

  if (parsed.data.formatId !== undefined) {
    try {
      assertValidFormatId(parsed.data.formatId);
    } catch (err) {
      if (err instanceof SafeExecError) {
        return NextResponse.json(
          { error: { code: "INVALID_FORMAT_ID", message: "Invalid formatId" } },
          { status: 400 },
        );
      }
      throw err;
    }
  }

  try {
    normalizeQualityForMode(parsed.data.mode, parsed.data.quality);
  } catch (err) {
    if (err instanceof MediaEngineError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    throw err;
  }

  try {
    const result = await createAndRunJob({
      req,
      url: parsed.data.url,
      mode: parsed.data.mode,
      quality: parsed.data.quality,
      formatId: parsed.data.formatId,
      source: parsed.data.source,
      turnstileToken: parsed.data.turnstileToken,
    });

    const response = NextResponse.json(
      {
        jobId: result.job.id,
        status: result.job.status,
        mode: result.job.mode,
        quality: result.job.quality,
        formatLabel: result.job.formatLabel,
        cacheHit: result.job.cacheHit,
        creditCost: result.reused ? 0 : result.job.creditCost,
        expiresAt: result.job.expiresAt.toISOString(),
        jobToken: result.jobToken,
        ...(result.downloadUrl ? { downloadUrl: result.downloadUrl } : {}),
      },
      {
        status: result.job.cacheHit ? 200 : 202,
        headers: { "cache-control": "no-store" },
      },
    );

    if (result.setCookieHeader) {
      response.headers.append("set-cookie", result.setCookieHeader);
    }
    return applyRateLimitHeaders(response, result.rateLimit);
  } catch (err) {
    if (err instanceof RateLimitError) {
      return applyRateLimitHeaders(
        NextResponse.json(
          { error: { code: err.code, message: err.message } },
          { status: err.status },
        ),
        err.rateLimit,
      );
    }
    if (err instanceof SsrfBlockedError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    if (err instanceof MediaEngineError || err instanceof SafeExecError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    return NextResponse.json(
      {
        error: {
          code: "JOB_CREATE_FAILED",
          message: err instanceof Error ? err.message : "Failed to create job",
        },
      },
      { status: 500 },
    );
  }
}
