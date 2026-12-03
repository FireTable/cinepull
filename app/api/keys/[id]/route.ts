import { NextResponse } from "next/server";

import { AuthError, revokeUserApiKey } from "@/lib/auth/api-key";
import { withAuth } from "@/lib/auth/with-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const DELETE = withAuth<{ id: string }>(async (req, ctx) => {
  const keyId = ctx.params.id?.trim();
  if (!keyId) {
    return NextResponse.json(
      { error: { code: "INVALID_REQUEST", message: "API key ID is required" } },
      { status: 400 },
    );
  }

  try {
    const success = await revokeUserApiKey(req.headers, keyId);
    return NextResponse.json(
      { deleted: success, success },
      { status: 200, headers: { "cache-control": "no-store" } },
    );
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    return NextResponse.json(
      {
        error: {
          code: "KEY_REVOKE_FAILED",
          message: err instanceof Error ? err.message : "Failed to revoke API key",
        },
      },
      { status: 500 },
    );
  }
});
