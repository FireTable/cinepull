import { createHmac, timingSafeEqual } from "node:crypto";

import { getServerConfig } from "@/lib/env";
import { assertValidJobId } from "@/lib/security/exec";

export interface DownloadTokenPayload {
  jobId: string;
  expiresAt: number | Date;
  nonce: string;
}

export interface HmacOptions {
  secret?: string;
  nowMs?: number;
}

export type VerifyTokenResult =
  | { valid: true }
  | {
      valid: false;
      reason: "INVALID_PAYLOAD" | "INVALID_FORMAT" | "SIGNATURE_MISMATCH" | "EXPIRED";
    };

export class HmacConfigError extends Error {
  readonly code = "HMAC_NOT_CONFIGURED" as const;

  constructor(message: string) {
    super(message);
    this.name = "HmacConfigError";
  }
}

const NONCE_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;
const TOKEN_REGEX = /^[A-Za-z0-9_-]+$/;

function resolveSecret(opts?: HmacOptions): string {
  const secret = opts?.secret ?? getServerConfig().downloadHmacSecret;
  if (!secret || secret.trim().length === 0) {
    throw new HmacConfigError("DOWNLOAD_HMAC_SECRET (or BETTER_AUTH_SECRET) must be configured");
  }
  return secret;
}

function buildCanonicalPayload(payload: DownloadTokenPayload): {
  canonical: string;
  expMs: number;
} {
  assertValidJobId(payload.jobId);

  const rawExp =
    payload.expiresAt instanceof Date ? payload.expiresAt.getTime() : payload.expiresAt;
  if (!Number.isSafeInteger(rawExp) || rawExp <= 0) {
    throw new Error("Invalid expiresAt timestamp");
  }

  if (typeof payload.nonce !== "string" || !NONCE_REGEX.test(payload.nonce)) {
    throw new Error("Invalid nonce");
  }

  return {
    canonical: `v1:${payload.jobId}:${rawExp}:${payload.nonce}`,
    expMs: rawExp,
  };
}

export function signDownloadToken(payload: DownloadTokenPayload, opts?: HmacOptions): string {
  const secret = resolveSecret(opts);
  const { canonical } = buildCanonicalPayload(payload);
  return createHmac("sha256", secret).update(canonical).digest("base64url");
}

export function verifyDownloadTokenDetailed(
  token: string,
  payload: DownloadTokenPayload,
  opts?: HmacOptions,
): VerifyTokenResult {
  // Resolve secret first so missing secret configuration always surfaces loudly
  const secret = resolveSecret(opts);

  if (typeof token !== "string" || token.length === 0 || !TOKEN_REGEX.test(token)) {
    return { valid: false, reason: "INVALID_FORMAT" };
  }

  let canonical: string;
  let expMs: number;
  try {
    ({ canonical, expMs } = buildCanonicalPayload(payload));
  } catch {
    return { valid: false, reason: "INVALID_PAYLOAD" };
  }

  const expected = createHmac("sha256", secret).update(canonical).digest("base64url");
  const actualBuf = Buffer.from(token, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");

  if (actualBuf.length !== expectedBuf.length) {
    return { valid: false, reason: "SIGNATURE_MISMATCH" };
  }

  if (!timingSafeEqual(actualBuf, expectedBuf)) {
    return { valid: false, reason: "SIGNATURE_MISMATCH" };
  }

  const nowMs = opts?.nowMs ?? Date.now();
  if (nowMs > expMs) {
    return { valid: false, reason: "EXPIRED" };
  }

  return { valid: true };
}

export function verifyDownloadToken(
  token: string,
  payload: DownloadTokenPayload,
  opts?: HmacOptions,
): boolean {
  return verifyDownloadTokenDetailed(token, payload, opts).valid;
}

/**
 * RFC 9110 §13.1.5 strong comparison for If-Range entity-tags.
 * Weak validators (W/ or w/) MUST fail strong comparison.
 */
export function matchesStrongIfRange(ifRangeHeader: string | null, expectedEtag: string): boolean {
  if (!ifRangeHeader) return false;
  const trimmed = ifRangeHeader.trim();
  if (!trimmed || trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
    return false;
  }
  return trimmed === expectedEtag;
}
