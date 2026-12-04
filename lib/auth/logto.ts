/**
 * Pure helpers for the optional Logto (FireTable ID) OIDC integration.
 *
 * Safe to import from both server and client code: no secrets are read here,
 * callers pass in the environment explicitly.
 */

export const LOGTO_PROVIDER_ID = "logto";
export const LOGTO_SCOPES = ["openid", "profile", "email", "identities", "offline_access"] as const;
export const FIRETABLE_AUTH_CHANNEL = "firetable-auth";
export const LOGTO_START_PATH = "/api/sso/logto";
export const LOGTO_COMPLETE_PATH = "/login/complete";

export type LogtoSignInMethod = "github" | "google" | "email";
export type LogtoDisplay = "popup" | "redirect";

export interface LogtoConfig {
  /** Logto tenant endpoint without trailing slash, e.g. https://auth.example.com */
  endpoint: string;
  /** OIDC issuer, `${endpoint}/oidc` */
  issuer: string;
  discoveryUrl: string;
  appId: string;
  appSecret: string;
}

export interface FiretableAuthMessage {
  type: "firetable-auth:complete";
  ok: boolean;
  error?: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Normalizes LOGTO_ENDPOINT. Accepts the tenant origin with or without a
 * trailing slash or `/oidc` suffix. Plain `http:` is only allowed for loopback
 * hosts. Returns undefined for anything unusable.
 */
export function normalizeLogtoEndpoint(raw: string | undefined): string | undefined {
  const value = nonEmpty(raw);
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash) return undefined;
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  ) {
    return undefined;
  }
  const path = url.pathname.replace(/\/+$/, "").replace(/\/oidc$/, "");
  return `${url.origin}${path}`;
}

/**
 * Builds the Logto config from the environment. Logto is enabled only when
 * LOGTO_ENDPOINT (valid), LOGTO_APP_ID and LOGTO_APP_SECRET are all set.
 */
export function parseLogtoConfig(env: Record<string, string | undefined>): LogtoConfig | undefined {
  const endpoint = normalizeLogtoEndpoint(env.LOGTO_ENDPOINT);
  const appId = nonEmpty(env.LOGTO_APP_ID);
  const appSecret = nonEmpty(env.LOGTO_APP_SECRET);
  if (!endpoint || !appId || !appSecret) return undefined;
  const issuer = `${endpoint}/oidc`;
  return {
    endpoint,
    issuer,
    discoveryUrl: `${issuer}/.well-known/openid-configuration`,
    appId,
    appSecret,
  };
}

export function parseLogtoSignInMethod(raw: string | null | undefined): LogtoSignInMethod {
  return raw === "github" || raw === "google" ? raw : "email";
}

export function parseLogtoDisplay(raw: string | null | undefined): LogtoDisplay {
  return raw === "popup" ? "popup" : "redirect";
}

/**
 * Extra authorization-request params per entry point. GitHub/Google skip the
 * Logto sign-in page via `direct_sign_in`; email uses the regular Logto page.
 */
export function logtoAuthorizationParams(method: LogtoSignInMethod): Record<string, string> {
  if (method === "github") return { direct_sign_in: "social:github" };
  if (method === "google") return { direct_sign_in: "social:google" };
  return {};
}

const SANITIZE_BASE = "http://cinepull.invalid";

/**
 * Accepts only same-origin relative paths (`/foo?bar#baz`). Rejects absolute
 * and protocol-relative URLs, backslash tricks, control characters and the
 * completion page itself (to avoid loops). Falls back to `/`.
 */
export function sanitizeReturnTo(raw: string | null | undefined, fallback = "/"): string {
  if (typeof raw !== "string") return fallback;
  const value = raw.trim();
  if (!value.startsWith("/") || value.startsWith("//")) return fallback;
  // oxlint-disable-next-line no-control-regex
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return fallback;
  let parsed: URL;
  try {
    parsed = new URL(value, SANITIZE_BASE);
  } catch {
    return fallback;
  }
  if (parsed.origin !== SANITIZE_BASE) return fallback;
  if (parsed.pathname === LOGTO_COMPLETE_PATH || parsed.pathname.startsWith("/api/")) {
    return fallback;
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** Same-origin URL that starts the Logto flow (served by app/api/sso/logto). */
export function buildLogtoStartPath(input: {
  method: LogtoSignInMethod;
  display: LogtoDisplay;
  returnTo?: string | null;
}): string {
  const params = new URLSearchParams({
    method: input.method,
    display: input.display,
    returnTo: sanitizeReturnTo(input.returnTo),
  });
  return `${LOGTO_START_PATH}?${params.toString()}`;
}

/** Same-origin page Better Auth redirects to after the OAuth callback. */
export function buildLogtoCompletePath(input: {
  display: LogtoDisplay;
  returnTo?: string | null;
}): string {
  const params = new URLSearchParams({
    display: input.display,
    returnTo: sanitizeReturnTo(input.returnTo),
  });
  return `${LOGTO_COMPLETE_PATH}?${params.toString()}`;
}

export function isFiretableAuthMessage(data: unknown): data is FiretableAuthMessage {
  return (
    typeof data === "object" &&
    data !== null &&
    (data as { type?: unknown }).type === "firetable-auth:complete" &&
    typeof (data as { ok?: unknown }).ok === "boolean"
  );
}
