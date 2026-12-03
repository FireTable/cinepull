import { NextResponse } from "next/server";
import { z } from "zod";

import { ensureM3QuotaPolicy, getActorLimits } from "@/lib/credits/quotas";
import { probeMedia } from "@/lib/engine/probe";
import { MediaEngineError } from "@/lib/engine/types";
import { getQuotaPolicy } from "@/lib/jobs/quota-hook";
import { SafeExecError } from "@/lib/security/exec";
import { applyRateLimitHeaders, checkRateLimit, RateLimitError } from "@/lib/security/rate-limit";
import { SsrfBlockedError } from "@/lib/security/ssrf";
import { assertTurnstileIfRequired } from "@/lib/security/turnstile";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ProbeRequestSchema = z.object({
  url: z.string().trim().min(1, "URL is required").max(16384, "Input is too long"),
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

  const parsed = ProbeRequestSchema.safeParse(body);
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

  try {
    const actor = await getQuotaPolicy().resolveActor(req);
    await assertTurnstileIfRequired(actor, req, parsed.data.turnstileToken);
    const rateLimit = checkRateLimit(actor);

    const [result, userLimits] = await Promise.all([
      probeMedia({ url: parsed.data.url }),
      getActorLimits(actor),
    ]);

    return applyRateLimitHeaders(
      NextResponse.json(
        { ...result, userLimits },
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
          code: "PROBE_FAILED",
          message: err instanceof Error ? err.message : "Failed to probe media",
        },
      },
      { status: 500 },
    );
  }
}
