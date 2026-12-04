import { NextResponse } from "next/server";

import { getServerConfig } from "@/lib/env";
import { resolveRequestOrigin } from "@/lib/mcp/origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const origin = resolveRequestOrigin(req);
  const cfg = getServerConfig();

  const spec = {
    openapi: "3.1.0",
    info: {
      title: "Cinepull API",
      version: "0.1.0",
      description:
        "Self-hostable and public-capable web video downloader, 0-credit transcript extractor, and Streamable HTTP MCP service.",
      license: {
        name: "MIT",
      },
    },
    servers: [{ url: origin }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "cp_live_...",
          description:
            "Cinepull API key (cp_live_...) created from the web UI or POST /api/keys. Required in PUBLIC_MODE=true for /api/mcp and authenticated REST actions.",
        },
        cookieAuth: {
          type: "apiKey",
          in: "cookie",
          name: "better-auth.session_token",
        },
      },
      schemas: {
        ErrorResponse: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string" },
                message: { type: "string" },
              },
            },
          },
        },
      },
    },
    paths: {
      "/api/health": {
        get: {
          summary: "Health and dependency check",
          responses: {
            "200": {
              description: "Service healthy",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "503": { description: "Database or required binaries unavailable" },
          },
        },
      },
      "/api/probe": {
        post: {
          summary: "Distill URL/share text and probe media formats",
          security: cfg.publicMode ? [{ bearerAuth: [] }, { cookieAuth: [] }] : [],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["url"],
                  properties: {
                    url: { type: "string", maxLength: 16384 },
                    turnstileToken: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Media metadata, available quality options, and caller quota limits",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "400": { description: "Invalid URL or request body" },
            "403": { description: "SSRF_BLOCKED or TURNSTILE_FAILED" },
            "429": { description: "RATE_LIMITED" },
          },
        },
      },
      "/api/transcript": {
        post: {
          summary: "Extract Markdown or SRT subtitles at 0 credits",
          security: cfg.publicMode ? [{ bearerAuth: [] }, { cookieAuth: [] }] : [],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["url"],
                  properties: {
                    url: { type: "string", maxLength: 16384 },
                    lang: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,16}$" },
                    format: { type: "string", enum: ["md", "srt"], default: "md" },
                    source: { type: "string", enum: ["web", "mcp", "api"] },
                    turnstileToken: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Extracted Markdown/SRT transcript (creditCost: 0)",
              content: { "application/json": { schema: { type: "object" } } },
            },
            "404": { description: "NO_SUBTITLES" },
          },
        },
      },
      "/api/jobs": {
        post: {
          summary: "Create a video or audio download job",
          description:
            "Size-tiered credits (PUBLIC_MODE=true): base 1 (audio/720p), 2 (1080p), 4 (4K) plus file-size surcharge (+0 < 100 MB, +1 for 100-500 MB, +2 for 500 MB-1.5 GB, +4 > 1.5 GB).",
          security: cfg.publicMode ? [{ bearerAuth: [] }, { cookieAuth: [] }] : [],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["url"],
                  properties: {
                    url: { type: "string", maxLength: 16384 },
                    mode: { type: "string", enum: ["video", "audio"], default: "video" },
                    quality: {
                      type: "string",
                      enum: ["4k_mp4", "1080p_mp4", "720p_mp4", "m4a", "mp3_320k"],
                    },
                    source: { type: "string", enum: ["web", "mcp", "api"] },
                    turnstileToken: { type: "string" },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Deduplicated cacheHit completed immediately" },
            "202": { description: "Queued download job" },
            "402": { description: "INSUFFICIENT_CREDITS" },
            "403": { description: "QUALITY_NOT_ALLOWED or SSRF_BLOCKED" },
            "429": { description: "RATE_LIMITED" },
          },
        },
      },
      "/api/jobs/{id}": {
        get: {
          summary: "Get job status and signed download URL",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "jobToken", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "Job metadata and downloadUrl" },
            "403": { description: "FORBIDDEN" },
            "404": { description: "JOB_NOT_FOUND" },
          },
        },
        delete: {
          summary: "Delete a job and purge temporary storage (deferred if active_streams > 0)",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "Deletion status ({ deleted, deferred })" },
            "403": { description: "FORBIDDEN" },
            "404": { description: "JOB_NOT_FOUND" },
          },
        },
      },
      "/api/jobs/{id}/events": {
        get: {
          summary: "Stream real-time SSE job progress events",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "jobToken", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "text/event-stream SSE progress stream",
              content: { "text/event-stream": { schema: { type: "string" } } },
            },
          },
        },
      },
      "/api/jobs/{id}/download": {
        get: {
          summary:
            "Download completed artifact via HMAC-signed URL (HTTP Range supported, max 3 downloads)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "token", in: "query", required: true, schema: { type: "string" } },
            { name: "exp", in: "query", required: true, schema: { type: "integer" } },
          ],
          responses: {
            "200": { description: "Full media stream" },
            "206": { description: "Partial media stream (HTTP Range)" },
            "302": { description: "Presigned R2 redirect when DELIVERY_MODE=r2" },
            "403": { description: "INVALID_SIGNATURE / EXPIRED_LINK" },
            "410": { description: "MAX_DOWNLOADS_REACHED / JOB_DELETED / JOB_EXPIRED" },
          },
        },
      },
      "/api/account/summary": {
        get: {
          summary:
            "Get current actor tier (Guest 1/day, Signed in 2/day, Starred 6/day), quotas, bonus credits, missions, and recent logs",
          responses: {
            "200": { description: "Account summary payload" },
          },
        },
      },
      "/api/keys": {
        get: {
          summary: "List masked cp_live_ API keys for the signed-in user",
          security: [{ cookieAuth: [] }],
          responses: {
            "200": { description: "List of masked API keys" },
            "401": { description: "UNAUTHORIZED" },
          },
        },
        post: {
          summary: "Create a new cp_live_ API key (max 5 per user)",
          security: [{ cookieAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["name"],
                  properties: {
                    name: { type: "string", minLength: 1, maxLength: 32 },
                    expiresIn: { type: "integer", minimum: 1 },
                  },
                },
              },
            },
          },
          responses: {
            "201": { description: "Created API key (plaintext shown once)" },
            "400": { description: "MAX_API_KEYS_REACHED or INVALID_REQUEST" },
            "401": { description: "UNAUTHORIZED" },
          },
        },
      },
      "/api/keys/{id}": {
        delete: {
          summary: "Revoke an owned API key",
          security: [{ cookieAuth: [] }],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "Revocation result" },
            "401": { description: "UNAUTHORIZED" },
          },
        },
      },
      "/api/missions/github-star": {
        post: {
          summary:
            "Verify a GitHub Star mission (+1 bonus credit per repo; completing all 3 unlocks 4K & 6/day)",
          security: [{ cookieAuth: [] }],
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    missionId: {
                      type: "string",
                      enum: ["cinepull", "comfy_colab_kit", "project_xiaochun"],
                      default: "cinepull",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Mission verification result" },
            "400": { description: "GITHUB_NOT_LINKED, NOT_STARRED, or INVALID_REQUEST" },
            "401": { description: "UNAUTHORIZED or LOGTO_REAUTH_REQUIRED" },
          },
        },
      },
      "/api/missions/hd-upgrade": {
        post: {
          summary:
            "Claim 4K upgrade milestone (+1 bonus credit, 6/day, 4K unlock after completing all 3 GitHub Star missions)",
          security: [{ cookieAuth: [] }],
          responses: {
            "200": { description: "4K upgrade mission result" },
            "400": { description: "PREREQUISITE_NOT_MET" },
            "401": { description: "UNAUTHORIZED" },
          },
        },
      },
      "/api/admin/logs": {
        get: {
          summary: "Inspect recent download logs, anomalous IPs, and storage usage (admin only)",
          security: [{ cookieAuth: [] }],
          parameters: [
            { name: "limit", in: "query", required: false, schema: { type: "integer" } },
            { name: "offset", in: "query", required: false, schema: { type: "integer" } },
            { name: "platform", in: "query", required: false, schema: { type: "string" } },
            { name: "source", in: "query", required: false, schema: { type: "string" } },
            { name: "errorCode", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: {
            "200": { description: "Admin logs and storage usage snapshot" },
            "401": { description: "UNAUTHORIZED" },
            "403": { description: "FORBIDDEN" },
          },
        },
      },
      "/api/admin/sweep": {
        post: {
          summary: "Trigger manual TTL expiration and 5 GiB LRU storage sweep (admin only)",
          security: [{ cookieAuth: [] }],
          responses: {
            "200": { description: "Sweep execution summary ({ deletedCount, totalBytesAfter })" },
            "401": { description: "UNAUTHORIZED" },
            "403": { description: "FORBIDDEN" },
          },
        },
      },
      "/api/mcp": {
        post: {
          summary: "Streamable HTTP MCP JSON-RPC endpoint",
          security: cfg.publicMode ? [{ bearerAuth: [] }] : [],
          responses: {
            "200": { description: "JSON-RPC 2.0 response" },
            "202": { description: "JSON-RPC notification accepted" },
            "401": { description: "UNAUTHORIZED / INVALID_API_KEY (PUBLIC_MODE=true)" },
            "403": { description: "USER_BANNED" },
            "406": {
              description: "Accept header must include application/json and text/event-stream",
            },
          },
        },
        get: {
          summary: "Streamable HTTP MCP SSE endpoint",
          security: cfg.publicMode ? [{ bearerAuth: [] }] : [],
          responses: {
            "200": { description: "text/event-stream MCP stream" },
            "401": { description: "UNAUTHORIZED (PUBLIC_MODE=true)" },
          },
        },
        delete: {
          summary: "Streamable HTTP MCP session close (stateless no-op)",
          security: cfg.publicMode ? [{ bearerAuth: [] }] : [],
          responses: {
            "200": { description: "Closed" },
            "401": { description: "UNAUTHORIZED (PUBLIC_MODE=true)" },
          },
        },
      },
    },
  };

  return NextResponse.json(spec, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
