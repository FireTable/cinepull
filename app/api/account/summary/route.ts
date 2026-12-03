import { NextResponse } from "next/server";

import { ensureM3QuotaPolicy, getAccountSummary, resolveActor } from "@/lib/credits/quotas";
import { MediaEngineError } from "@/lib/engine/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  ensureM3QuotaPolicy();

  try {
    const actor = await resolveActor(req);
    const summary = await getAccountSummary(actor);
    return NextResponse.json(summary, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    if (err instanceof MediaEngineError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    return NextResponse.json(
      {
        error: {
          code: "ACCOUNT_SUMMARY_FAILED",
          message: err instanceof Error ? err.message : "Failed to load account summary",
        },
      },
      { status: 500 },
    );
  }
}
