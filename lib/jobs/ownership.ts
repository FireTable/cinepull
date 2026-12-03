import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { getServerConfig } from "@/lib/env";
import type { ResolvedActor } from "@/lib/jobs/quota-hook";
import type { JobRow } from "@/lib/storage/manager";

export const GUEST_COOKIE_NAME = "cp_guest";
export const JOB_TOKEN_HEADER = "x-cinepull-job-token";

const TOKEN_SAFE_RE = /^[A-Za-z0-9_-]{8,128}$/;

function resolveSigningSecret(): string {
  const cfg = getServerConfig();
  return cfg.downloadHmacSecret ?? cfg.betterAuthSecret ?? "cinepull-dev-fallback-secret";
}

function safeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function parseCookies(cookieHeader: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) {
      try {
        map.set(name, decodeURIComponent(val));
      } catch {
        map.set(name, val);
      }
    }
  }
  return map;
}

function signGuestId(guestId: string, secret: string): string {
  return createHmac("sha256", secret).update(`guest:v1:${guestId}`).digest("base64url");
}

export function computeGuestTag(guestId: string): string {
  const secret = resolveSigningSecret();
  return createHmac("sha256", secret)
    .update(`guest-tag:v1:${guestId}`)
    .digest("base64url")
    .slice(0, 16);
}

export function verifyGuestCookieValue(raw: string | undefined): string | null {
  if (!raw) return null;
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;
  const guestId = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!TOKEN_SAFE_RE.test(guestId) || !TOKEN_SAFE_RE.test(sig)) {
    return null;
  }
  const expected = signGuestId(guestId, resolveSigningSecret());
  return safeEqualString(sig, expected) ? guestId : null;
}

export function resolveOrCreateGuestCookie(req: Request): {
  guestId: string;
  guestTag: string;
  setCookieHeader?: string;
} {
  const cookies = parseCookies(req.headers.get("cookie"));
  const existingId = verifyGuestCookieValue(cookies.get(GUEST_COOKIE_NAME));
  if (existingId) {
    return {
      guestId: existingId,
      guestTag: computeGuestTag(existingId),
    };
  }

  const secret = resolveSigningSecret();
  const guestId = randomBytes(12).toString("base64url");
  const sig = signGuestId(guestId, secret);
  const isHttps =
    getServerConfig().betterAuthUrl.startsWith("https://") ||
    req.headers.get("x-forwarded-proto") === "https";
  const setCookieHeader = `${GUEST_COOKIE_NAME}=${guestId}.${sig}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${isHttps ? "; Secure" : ""}`;

  return {
    guestId,
    guestTag: computeGuestTag(guestId),
    setCookieHeader,
  };
}

export function signJobAccessToken(jobId: string, createdAtMs: number): string {
  const secret = resolveSigningSecret();
  return createHmac("sha256", secret)
    .update(`job-access:v1:${jobId}:${createdAtMs}`)
    .digest("base64url");
}

export function verifyJobAccessToken(
  token: string | null | undefined,
  jobId: string,
  createdAtMs: number,
): boolean {
  if (!token || !TOKEN_SAFE_RE.test(token)) return false;
  const expected = signJobAccessToken(jobId, createdAtMs);
  return safeEqualString(token, expected);
}

export function extractJobTokenFromRequest(req: Request): string | null {
  const headerToken = req.headers.get(JOB_TOKEN_HEADER)?.trim();
  if (headerToken) return headerToken;
  try {
    const url = new URL(req.url);
    const q = url.searchParams.get("jobToken")?.trim();
    if (q) return q;
  } catch {
    // Ignore malformed URL
  }
  return null;
}

export function assertJobAccess(req: Request, actor: ResolvedActor, job: JobRow): boolean {
  if (actor.roleId === "admin") {
    return true;
  }

  if (job.userId !== null) {
    return actor.userId === job.userId;
  }

  const jobToken = extractJobTokenFromRequest(req);
  if (verifyJobAccessToken(jobToken, job.id, job.createdAt.getTime())) {
    return true;
  }

  const cookies = parseCookies(req.headers.get("cookie"));
  const guestId = verifyGuestCookieValue(cookies.get(GUEST_COOKIE_NAME));
  if (guestId) {
    const guestTag = computeGuestTag(guestId);
    if (job.hmacNonce.startsWith(`gt_${guestTag}_`) || job.hmacNonce.startsWith(`${guestTag}_`)) {
      return true;
    }
  }

  if (!getServerConfig().publicMode && job.clientIpHash === actor.ipHash) {
    return true;
  }

  return false;
}
