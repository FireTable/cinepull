import { NextResponse } from "next/server";

import { withAuth } from "@/lib/auth/with-auth";
import { getAdminLogsSnapshot } from "@/lib/credits/logs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = withAuth({ role: "admin" }, async (req) => {
  try {
    const url = new URL(req.url);
    const limitRaw = url.searchParams.get("limit");
    const offsetRaw = url.searchParams.get("offset");
    const platform = url.searchParams.get("platform")?.trim() || undefined;
    const source = url.searchParams.get("source")?.trim() || undefined;
    const errorCode = url.searchParams.get("errorCode")?.trim() || undefined;

    const parsedLimit = limitRaw && /^\d+$/.test(limitRaw) ? Number.parseInt(limitRaw, 10) : 50;
    const parsedOffset = offsetRaw && /^\d+$/.test(offsetRaw) ? Number.parseInt(offsetRaw, 10) : 0;
    const limit = Number.isFinite(parsedLimit) ? Math.min(200, Math.max(1, parsedLimit)) : 50;
    const offset = Number.isFinite(parsedOffset)
      ? Math.min(1_000_000, Math.max(0, parsedOffset))
      : 0;

    const snapshot = await getAdminLogsSnapshot({
      limit,
      offset,
      platform,
      source,
      errorCode,
    });

    return NextResponse.json(snapshot, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    return NextResponse.json(
      {
        error: {
          code: "ADMIN_LOGS_FAILED",
          message: err instanceof Error ? err.message : "Failed to load admin logs",
        },
      },
      { status: 500, headers: { "cache-control": "no-store" } },
    );
  }
});
