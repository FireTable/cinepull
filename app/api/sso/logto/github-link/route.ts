import { NextResponse } from "next/server";

import { sanitizeReturnTo } from "@/lib/auth/logto";
import { withAuth } from "@/lib/auth/with-auth";
import { getServerConfig } from "@/lib/env";
import { resolveRequestOrigin } from "@/lib/mcp/origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" } as const;
const CONNECTOR_CACHE_TTL_MS = 5 * 60 * 1000;
const CONNECTOR_ID_RE = /^[a-zA-Z0-9_-]+$/;

interface ConnectorCacheEntry {
  connectorId: string;
  expiresAt: number;
}

declare global {
  var __cinepullLogtoGithubConnectorCache: Map<string, ConnectorCacheEntry> | undefined;
}

function getConnectorCache(): Map<string, ConnectorCacheEntry> {
  if (!globalThis.__cinepullLogtoGithubConnectorCache) {
    globalThis.__cinepullLogtoGithubConnectorCache = new Map<string, ConnectorCacheEntry>();
  }
  return globalThis.__cinepullLogtoGithubConnectorCache;
}

function isSafeConnectorId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && CONNECTOR_ID_RE.test(value);
}

interface SignInExpConnector {
  id?: unknown;
  target?: unknown;
  platform?: unknown;
  name?: unknown;
}

function connectorNameMentionsGithub(name: unknown): boolean {
  if (typeof name === "string") {
    return name.toLowerCase().includes("github");
  }
  if (name && typeof name === "object") {
    return Object.values(name as Record<string, unknown>).some(
      (v) => typeof v === "string" && v.toLowerCase().includes("github"),
    );
  }
  return false;
}

function pickGithubConnectorId(connectors: unknown): string | null {
  if (!Array.isArray(connectors)) return null;
  const candidates = connectors.filter(
    (item): item is SignInExpConnector =>
      typeof item === "object" &&
      item !== null &&
      isSafeConnectorId((item as SignInExpConnector).id),
  );

  const universalGithub = candidates.find(
    (c) =>
      typeof c.target === "string" &&
      c.target.toLowerCase() === "github" &&
      typeof c.platform === "string" &&
      c.platform.toLowerCase() === "universal",
  );
  if (universalGithub && isSafeConnectorId(universalGithub.id)) {
    return universalGithub.id;
  }

  const targetGithub = candidates.find(
    (c) => typeof c.target === "string" && c.target.toLowerCase() === "github",
  );
  if (targetGithub && isSafeConnectorId(targetGithub.id)) {
    return targetGithub.id;
  }

  const universalNamed = candidates.find(
    (c) =>
      typeof c.platform === "string" &&
      c.platform.toLowerCase() === "universal" &&
      connectorNameMentionsGithub(c.name),
  );
  if (universalNamed && isSafeConnectorId(universalNamed.id)) {
    return universalNamed.id;
  }

  return null;
}

async function discoverGithubConnectorId(endpoint: string): Promise<string | null> {
  const cache = getConnectorCache();
  const cached = cache.get(endpoint);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.connectorId;
  }

  try {
    const res = await fetch(`${endpoint}/api/.well-known/sign-in-exp`, {
      method: "GET",
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const data = (await res.json().catch(() => null)) as { socialConnectors?: unknown } | null;
      const discovered = pickGithubConnectorId(data?.socialConnectors);
      if (discovered) {
        cache.set(endpoint, {
          connectorId: discovered,
          expiresAt: Date.now() + CONNECTOR_CACHE_TTL_MS,
        });
        return discovered;
      }
    }
  } catch (err) {
    console.error(
      "[sso/logto/github-link] failed to fetch Logto sign-in-exp:",
      err instanceof Error ? err.message : err,
    );
  }

  const envFallback = process.env.LOGTO_GITHUB_CONNECTOR_ID?.trim();
  return isSafeConnectorId(envFallback) ? envFallback : null;
}

function resolveSafeRedirectOrigin(req: Request, betterAuthUrl: string): string {
  const origin = resolveRequestOrigin(req);
  try {
    const parsed = new URL(origin);
    if (parsed.hostname !== "0.0.0.0") {
      return parsed.origin;
    }
  } catch {
    // Fall through to betterAuthUrl
  }
  try {
    return new URL(betterAuthUrl).origin;
  } catch {
    return "http://localhost:3000";
  }
}

const authedGet = withAuth(async (req) => {
  const cfg = getServerConfig();
  if (!cfg.logto) {
    return NextResponse.json(
      { error: "LOGTO_DISABLED", message: "FireTable ID sign-in is not configured." },
      { status: 404, headers: NO_STORE },
    );
  }

  const connectorId = await discoverGithubConnectorId(cfg.logto.endpoint);
  if (!connectorId) {
    return NextResponse.json(
      {
        error: {
          code: "LOGTO_GITHUB_CONNECTOR_UNAVAILABLE",
          message: "GitHub connector is not configured on FireTable ID.",
        },
      },
      { status: 503, headers: NO_STORE },
    );
  }

  const url = new URL(req.url);
  const returnTo = sanitizeReturnTo(url.searchParams.get("returnTo"));
  const reqOrigin = resolveSafeRedirectOrigin(req, cfg.betterAuthUrl);
  const redirectAbsUrl = new URL(returnTo, reqOrigin).toString();
  const target = `${cfg.logto.endpoint}/account/social/${encodeURIComponent(connectorId)}?redirect=${encodeURIComponent(redirectAbsUrl)}`;

  return NextResponse.redirect(target, { status: 302, headers: NO_STORE });
});

/**
 * GET /api/sso/logto/github-link?returnTo=/path
 *
 * Redirects an authenticated Cinepull user to Logto Account Center's single-task
 * social linking route (`/account/social/<connectorId>?redirect=...`) so GitHub
 * is attached to their active FireTable ID without splitting accounts.
 */
export async function GET(req: Request): Promise<Response> {
  const cfg = getServerConfig();
  if (!cfg.logto) {
    return NextResponse.json(
      { error: "LOGTO_DISABLED", message: "FireTable ID sign-in is not configured." },
      { status: 404, headers: NO_STORE },
    );
  }

  const res = await authedGet(req);
  if (!res.headers.has("cache-control")) {
    try {
      res.headers.set("cache-control", "no-store");
    } catch {
      // Ignore immutable header errors if any
    }
  }
  return res;
}
