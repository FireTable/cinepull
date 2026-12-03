import { NextResponse } from "next/server";
import { z } from "zod";

import { ensureM3QuotaPolicy } from "@/lib/credits/quotas";
import { distillShareText } from "@/lib/distill";
import { extractTranscript, NoSubtitlesError } from "@/lib/engine/transcript";
import { MediaEngineError } from "@/lib/engine/types";
import { getQuotaPolicy } from "@/lib/jobs/quota-hook";
import { SafeExecError } from "@/lib/security/exec";
import { applyRateLimitHeaders, checkRateLimit, RateLimitError } from "@/lib/security/rate-limit";
import { SsrfBlockedError } from "@/lib/security/ssrf";
import { assertTurnstileIfRequired } from "@/lib/security/turnstile";
import { hashUrl } from "@/lib/storage/manager";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TranscriptRequestSchema = z.object({
  url: z.string().trim().min(1, "URL is required").max(16384, "Input is too long"),
  lang: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{1,16}$/)
    .optional(),
  format: z.enum(["md", "srt"]).optional(),
  source: z.enum(["web", "mcp", "api"]).optional(),
  turnstileToken: z.string().trim().max(2048).optional(),
});

export async function POST(req: Request) {
  ensureM3QuotaPolicy();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      { status: 400 },
    );
  }

  const parsed = TranscriptRequestSchema.safeParse(body);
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

  const startedAt = Date.now();
  try {
    const quotaPolicy = getQuotaPolicy();
    const actor = await quotaPolicy.resolveActor(req);
    await assertTurnstileIfRequired(actor, req, parsed.data.turnstileToken);
    const rateLimit = checkRateLimit(actor);

    const result = await extractTranscript({
      url: parsed.data.url,
      lang: parsed.data.lang,
      format: parsed.data.format,
    });

    const distilled = distillShareText(parsed.data.url);
    await quotaPolicy.recordDownloadLog({
      actor,
      jobId: null,
      source: parsed.data.source ?? "web",
      platform: result.platform,
      urlHash: hashUrl(distilled?.cleanUrl ?? parsed.data.url),
      quality: parsed.data.format === "srt" ? "srt" : "markdown",
      sizeBytes: Buffer.byteLength(result.markdown, "utf8"),
      durationMs: Date.now() - startedAt,
      creditDelta: 0,
      cacheHit: false,
    });

    return applyRateLimitHeaders(
      NextResponse.json(
        { ...result, creditCost: 0 },
        {
          status: 200,
          headers: { "cache-control": "no-store" },
        },
      ),
      rateLimit,
    );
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
    if (err instanceof NoSubtitlesError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: 404 },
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
          code: "TRANSCRIPT_FAILED",
          message: err instanceof Error ? err.message : "Failed to extract transcript",
        },
      },
      { status: 500 },
    );
  }
}
