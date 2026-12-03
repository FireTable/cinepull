import { NextResponse } from "next/server";

import { withAuth } from "@/lib/auth/with-auth";
import { claimGithubStarMission } from "@/lib/credits/missions";
import { MediaEngineError } from "@/lib/engine/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth(async (_req, ctx) => {
  try {
    const result = await claimGithubStarMission(ctx.user.id);
    return NextResponse.json(result, {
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
          code: "MISSION_FAILED",
          message: err instanceof Error ? err.message : "Failed to verify GitHub star mission",
        },
      },
      { status: 500 },
    );
  }
});
