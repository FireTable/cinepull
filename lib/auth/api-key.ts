import { APIError } from "better-auth";
import { eq, sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { getAuth } from "@/lib/auth/config";
import { apikey, user } from "@/lib/auth/schema";

export const API_KEY_PREFIX = "cp_live_";
export const MAX_API_KEYS_PER_USER = 5;

export class AuthError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
  }
}

export type ExtractedApiKeyHeader =
  | { kind: "bearer" | "x-api-key"; token: string }
  | { kind: "malformed"; token: "" };

export function extractBearerOrApiKey(req: Request): ExtractedApiKeyHeader | null {
  const authHeader = req.headers.get("authorization");
  if (authHeader !== null) {
    const trimmed = authHeader.trim();
    const match = /^Bearer\s*(.*)$/i.exec(trimmed);
    if (!match) {
      return { kind: "malformed", token: "" };
    }
    return { kind: "bearer", token: (match[1] ?? "").trim() };
  }

  const xApiKey = req.headers.get("x-api-key");
  if (xApiKey !== null) {
    return { kind: "x-api-key", token: xApiKey.trim() };
  }

  return null;
}

export type UserRow = typeof user.$inferSelect;

export interface VerifiedApiKeyContext {
  user: UserRow;
  apiKey: {
    id: string;
    name: string | null;
    start: string | null;
    prefix: string | null;
    referenceId: string;
    enabled: boolean | null;
    expiresAt: Date | null;
  };
}

export async function verifyApiKeyAndUser(rawKey: string): Promise<VerifiedApiKeyContext> {
  if (!rawKey || !rawKey.startsWith(API_KEY_PREFIX) || rawKey.length < 16) {
    throw new AuthError("INVALID_API_KEY", 401, "Invalid API key");
  }

  const verified = await getAuth().api.verifyApiKey({
    body: { key: rawKey },
  });

  if (!verified.valid || !verified.key) {
    const rawMsg = verified.error?.message;
    const message = typeof rawMsg === "string" ? rawMsg : "Invalid or expired API key";
    throw new AuthError("INVALID_API_KEY", 401, message);
  }

  const [u] = await getDb()
    .select()
    .from(user)
    .where(eq(user.id, verified.key.referenceId))
    .limit(1);

  if (!u) {
    throw new AuthError("INVALID_API_KEY", 401, "API key user not found");
  }
  if (u.banned) {
    throw new AuthError("USER_BANNED", 403, "User is banned");
  }

  return {
    user: u,
    apiKey: {
      id: verified.key.id,
      name: verified.key.name,
      start: verified.key.start,
      prefix: verified.key.prefix,
      referenceId: verified.key.referenceId,
      enabled: verified.key.enabled,
      expiresAt: verified.key.expiresAt,
    },
  };
}

export interface MaskedApiKey {
  id: string;
  name: string | null;
  start: string | null;
  prefix: string | null;
  enabled: boolean | null;
  expiresAt: string | null;
  lastRequest: string | null;
  createdAt: string;
  updatedAt: string;
  metadata: Record<string, unknown> | null;
}

export interface CreatedApiKey extends MaskedApiKey {
  key: string;
}

function toIsoOrNull(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function toIsoRequired(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function mapBetterAuthError(err: unknown): never {
  if (err instanceof AuthError) {
    throw err;
  }
  if (err instanceof APIError) {
    const body = err.body as { code?: string; message?: string } | undefined;
    const code = body?.code ?? "AUTH_ERROR";
    const status = typeof err.statusCode === "number" ? err.statusCode : 400;
    throw new AuthError(code, status, body?.message ?? err.message);
  }
  throw err;
}

async function requireSessionUserFromHeaders(headers: Headers): Promise<UserRow> {
  const session = await getAuth().api.getSession({ headers });
  if (!session?.user) {
    throw new AuthError("UNAUTHORIZED", 401, "Authentication required");
  }
  const [u] = await getDb().select().from(user).where(eq(user.id, session.user.id)).limit(1);
  if (!u) {
    throw new AuthError("UNAUTHORIZED", 401, "User not found");
  }
  if (u.banned) {
    throw new AuthError("USER_BANNED", 403, "User is banned");
  }
  return u;
}

const MAX_CONCURRENT_API_KEY_TX = 4;
let activeApiKeyTx = 0;
const apiKeyTxWaiters: Array<() => void> = [];

async function withApiKeyTxSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeApiKeyTx >= MAX_CONCURRENT_API_KEY_TX) {
    await new Promise<void>((resolve) => apiKeyTxWaiters.push(resolve));
  }
  activeApiKeyTx += 1;
  try {
    return await fn();
  } finally {
    activeApiKeyTx -= 1;
    const next = apiKeyTxWaiters.shift();
    if (next) next();
  }
}

export async function createUserApiKey(
  headers: Headers,
  name: string,
  expiresIn?: number,
): Promise<CreatedApiKey> {
  const u = await requireSessionUserFromHeaders(headers);

  return withApiKeyTxSlot(() =>
    getDb().transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(('x' || substr(md5(${`apikey-create:${u.id}`}), 1, 16))::bit(64)::bigint)`,
      );

      const [countRow] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(apikey)
        .where(eq(apikey.referenceId, u.id));

      if ((countRow?.count ?? 0) >= MAX_API_KEYS_PER_USER) {
        throw new AuthError(
          "MAX_API_KEYS_REACHED",
          400,
          `Maximum of ${MAX_API_KEYS_PER_USER} active API keys reached`,
        );
      }

      try {
        const created = await getAuth().api.createApiKey({
          headers,
          body: {
            name,
            ...(expiresIn !== undefined ? { expiresIn } : {}),
          },
        });

        return {
          id: created.id,
          name: created.name,
          start: created.start,
          prefix: created.prefix,
          enabled: created.enabled,
          expiresAt: toIsoOrNull(created.expiresAt),
          lastRequest: toIsoOrNull(created.lastRequest),
          createdAt: toIsoRequired(created.createdAt),
          updatedAt: toIsoRequired(created.updatedAt),
          metadata: created.metadata,
          key: created.key,
        };
      } catch (err) {
        mapBetterAuthError(err);
      }
    }),
  );
}

export async function listMaskedApiKeys(headers: Headers): Promise<MaskedApiKey[]> {
  await requireSessionUserFromHeaders(headers);

  try {
    const res = await getAuth().api.listApiKeys({ headers });
    return res.apiKeys.map((item) => ({
      id: item.id,
      name: item.name,
      start: item.start,
      prefix: item.prefix,
      enabled: item.enabled,
      expiresAt: toIsoOrNull(item.expiresAt),
      lastRequest: toIsoOrNull(item.lastRequest),
      createdAt: toIsoRequired(item.createdAt),
      updatedAt: toIsoRequired(item.updatedAt),
      metadata: item.metadata,
    }));
  } catch (err) {
    mapBetterAuthError(err);
  }
}

export async function revokeUserApiKey(headers: Headers, keyId: string): Promise<boolean> {
  await requireSessionUserFromHeaders(headers);

  try {
    const res = await getAuth().api.deleteApiKey({
      headers,
      body: { keyId },
    });
    return res.success;
  } catch (err) {
    mapBetterAuthError(err);
  }
}
