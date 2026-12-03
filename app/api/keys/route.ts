import { NextResponse } from "next/server";
import { z } from "zod";

import { AuthError, createUserApiKey, listMaskedApiKeys } from "@/lib/auth/api-key";
import { withAuth } from "@/lib/auth/with-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CreateKeySchema = z.object({
  name: z.string().trim().min(1, "Key name is required").max(32, "Key name too long"),
  expiresIn: z.number().int().positive().optional(),
});

export const GET = withAuth(async (req) => {
  try {
    const keys = await listMaskedApiKeys(req.headers);
    return NextResponse.json({ keys }, { status: 200, headers: { "cache-control": "no-store" } });
  } catch (err) {
    if (err instanceof AuthError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: err.status },
      );
    }
    return NextResponse.json(
      { error: { code: "KEYS_LIST_FAILED", message: "Failed to list API keys" } },
      { status: 500 },
    );
  }
});

export const POST = withAuth(async (req) => {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      { status: 400 },
    );
  }

  const parsed = CreateKeySchema.safeParse(body);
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
    const created = await createUserApiKey(req.headers, parsed.data.name, parsed.data.expiresIn);
    return NextResponse.json(created, {
      status: 201,
      headers: { "cache-control": "no-store" },
    });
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
          code: "KEY_CREATE_FAILED",
          message: err instanceof Error ? err.message : "Failed to create API key",
        },
      },
      { status: 500 },
    );
  }
});
