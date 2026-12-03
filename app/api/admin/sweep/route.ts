import { NextResponse } from "next/server";

import { withAuth } from "@/lib/auth/with-auth";
import { sweepExpiredAndEvict } from "@/lib/storage/sweeper";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = withAuth({ role: "admin" }, async () => {
  try {
    const result = await sweepExpiredAndEvict();
    const deletedCount = result.expiredCleaned + result.orphansCleaned + result.lruEvicted;

    return NextResponse.json(
      {
        ...result,
        deletedCount,
      },
      {
        status: 200,
        headers: { "cache-control": "no-store" },
      },
    );
  } catch (err) {
    return NextResponse.json(
      {
        error: {
          code: "ADMIN_SWEEP_FAILED",
          message: err instanceof Error ? err.message : "Failed to sweep storage",
        },
      },
      {
        status: 500,
        headers: { "cache-control": "no-store" },
      },
    );
  }
});
