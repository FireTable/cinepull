import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { NextResponse } from "next/server";

import { extractBearerOrApiKey } from "@/lib/auth/api-key";
import { ensureM3QuotaPolicy, resolveActor } from "@/lib/credits/quotas";
import { MediaEngineError } from "@/lib/engine/types";
import { getServerConfig } from "@/lib/env";
import type { ResolvedActor } from "@/lib/jobs/quota-hook";
import { resolveRequestOrigin } from "@/lib/mcp/origin";
import { createCinepullMcpServer } from "@/lib/mcp/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type McpAuthResult = { ok: true; actor: ResolvedActor } | { ok: false; response: NextResponse };

async function authenticateMcpRequest(req: Request): Promise<McpAuthResult> {
  ensureM3QuotaPolicy();
  const cfg = getServerConfig();

  if (cfg.publicMode) {
    const extracted = extractBearerOrApiKey(req);
    if (!extracted) {
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: {
              code: "UNAUTHORIZED",
              message: "Authorization: Bearer cp_live_... API key required",
            },
          },
          {
            status: 401,
            headers: {
              "www-authenticate": 'Bearer realm="cinepull"',
              "cache-control": "no-store",
            },
          },
        ),
      };
    }

    if (extracted.kind === "malformed" || !extracted.token) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: { code: "INVALID_API_KEY", message: "Invalid API key" } },
          {
            status: 401,
            headers: {
              "www-authenticate": 'Bearer realm="cinepull"',
              "cache-control": "no-store",
            },
          },
        ),
      };
    }
  }

  try {
    const actor = await resolveActor(req);
    return { ok: true, actor };
  } catch (err) {
    if (err instanceof MediaEngineError) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: { code: err.code, message: err.message } },
          {
            status: err.status,
            headers: {
              ...(err.status === 401 ? { "www-authenticate": 'Bearer realm="cinepull"' } : {}),
              "cache-control": "no-store",
            },
          },
        ),
      };
    }
    return {
      ok: false,
      response: NextResponse.json(
        { error: { code: "UNAUTHORIZED", message: "Authentication failed" } },
        { status: 401, headers: { "cache-control": "no-store" } },
      ),
    };
  }
}

async function handleMcp(req: Request): Promise<Response> {
  const authResult = await authenticateMcpRequest(req);
  if (!authResult.ok) {
    return authResult.response;
  }

  const origin = resolveRequestOrigin(req);
  const server = createCinepullMcpServer({
    actor: authResult.actor,
    req,
    origin,
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);

  try {
    const response = await transport.handleRequest(req);
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType.includes("text/event-stream")) {
      req.signal.addEventListener(
        "abort",
        () => {
          void server.close().catch(() => {});
        },
        { once: true },
      );
    } else {
      void server.close().catch(() => {});
    }
    return response;
  } catch (err) {
    await server.close().catch(() => {});
    return NextResponse.json(
      {
        error: {
          code: "MCP_REQUEST_FAILED",
          message: err instanceof Error ? err.message : "Failed to process MCP request",
        },
      },
      { status: 500, headers: { "cache-control": "no-store" } },
    );
  }
}

export async function POST(req: Request): Promise<Response> {
  return handleMcp(req);
}

export async function GET(req: Request): Promise<Response> {
  return handleMcp(req);
}

export async function DELETE(req: Request): Promise<Response> {
  return handleMcp(req);
}
