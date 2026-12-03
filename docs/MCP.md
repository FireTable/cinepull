# Streamable HTTP MCP & Agent Discovery

Cinepull ships a built-in stateless **Streamable HTTP MCP server** at `/api/mcp` powered by `@modelcontextprotocol/sdk` (`WebStandardStreamableHTTPServerTransport`), plus standard AI discovery files.

## MCP Endpoint & Headers

- **URL**: `http://<host>/api/mcp` (`POST`, `GET`, `DELETE`)
- **Required `Accept` Header on `POST`**: `application/json, text/event-stream`
- **Auth**:
  - `PUBLIC_MODE=false`: no `Authorization` header required.
  - `PUBLIC_MODE=true`: `Authorization: Bearer cp_live_<key>` (or `x-api-key`) required.

### Client Configuration (Claude / Cursor / Codex / OpenCode)

```json
{
  "mcpServers": {
    "cinepull": {
      "type": "http",
      "url": "http://localhost:3000/api/mcp",
      "headers": {
        "Authorization": "Bearer ${CINEPULL_API_KEY}"
      }
    }
  }
}
```

## Registered MCP Tools (`lib/mcp/server.ts`)

| Tool                  | Inputs                                                     | Behavior & Credit Cost                                                                                                                                                                                                                                  |
| :-------------------- | :--------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cinepull_probe`      | `{ url }`                                                  | Distills share text/URL, checks SSRF & rate limits, returns metadata, quality options, and `userLimits` (**0 credits**).                                                                                                                                |
| `cinepull_download`   | `{ url, mode?, quality?, waitForCompletion?, timeoutMs? }` | Queues or reuses a deduplicated job (`source: "mcp"`). When `waitForCompletion` is `true` (default), subscribes to job events before checking DB and awaits completion up to `timeoutMs` (default `60000`), returning an absolute signed `downloadUrl`. |
| `cinepull_transcript` | `{ url, lang?, format? }`                                  | Extracts Markdown (`md`) or `srt` subtitles at **0 credits**, recording an audit entry in `download_logs` (`source: "mcp"`).                                                                                                                            |
| `cinepull_job_status` | `{ jobId, jobToken? }`                                     | Validates job ownership (`userId` match for user/API-key jobs; `jobToken`/cookie/self-host IP for guest jobs) and returns progress + absolute `downloadUrl` when ready.                                                                                 |

All tool errors preserve machine-readable codes (`SSRF_BLOCKED`, `INSUFFICIENT_CREDITS`, `QUALITY_NOT_ALLOWED`, `RATE_LIMITED`, `NO_SUBTITLES`, `JOB_NOT_FOUND`, `FORBIDDEN`) with `isError: true`.

## Discovery Endpoints & Skill

- `GET /llms.txt` — Dynamic origin-aware AI-readable capability index.
- `GET /openapi.json` — Dynamic OpenAPI 3.1.0 specification.
- `GET /.well-known/mcp.json` — MCP discovery card with tool metadata and auth requirements.
- `glama.json` — Glama MCP registry manifest (`maintainers: ["FireTable"]`).
- `skills/cinepull/SKILL.md` — Installable Agent Skill documenting MCP setup and `curl` fallbacks.
