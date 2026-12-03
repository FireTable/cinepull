# Cinepull REST & SSE API Reference

All endpoints run on the Node.js runtime (`dynamic = "force-dynamic"`). The machine-readable OpenAPI 3.1.0 specification is served dynamically at `GET /openapi.json`.

## Error Format

Errors return structured JSON with a machine-readable `code`:

```json
{
  "error": {
    "code": "SSRF_BLOCKED",
    "message": "Target host resolved to a private or blocked IP range"
  }
}
```

## Endpoints

### `GET /api/health`

Returns PostgreSQL connectivity (`SELECT 1`), availability and versions of `yt-dlp`, `deno`, `ffmpeg`, and `aria2c`, plus temporary storage byte usage. Returns `200` when healthy (`ok: true`) or `503` otherwise.

### `POST /api/probe`

Distills messy share text or URL, validates SSRF rules, and probes metadata and quality options.

- **Body**: `{ "url": string, "turnstileToken"?: string }`
- **Response (`200`)**: `{ originalUrl, cleanUrl, canonicalUrl, platform, glyph, title, author, durationSec, durationLabel, thumbnailUrl, options: { video, audio, text }, engineHint, userLimits }`

### `POST /api/transcript`

Extracts WebVTT/SRT captions into Markdown or SRT at **0 credits**.

- **Body**: `{ "url": string, "lang"?: string, "format"?: "md" | "srt", "source"?: "web" | "mcp" | "api", "turnstileToken"?: string }`
- **Response (`200`)**: `{ title, author, platform, language, durationSec, markdown, srt?, creditCost: 0 }`
- **Errors**: `404 NO_SUBTITLES`, `403 SSRF_BLOCKED`, `429 RATE_LIMITED`

### `POST /api/jobs`

Creates (or deduplicates) a video or audio download job.

- **Body**: `{ "url": string, "mode"?: "video" | "audio", "quality"?: "4k_mp4" | "1080p_mp4" | "720p_mp4" | "m4a" | "mp3_320k", "source"?: "web" | "mcp" | "api", "turnstileToken"?: string }`
- **Response**: `200` on instant `cacheHit` (includes `downloadUrl`), `202` when queued:
  `{ jobId, status, mode, quality, formatLabel, cacheHit, creditCost, expiresAt, jobToken, downloadUrl? }`
- **Errors**: `402 INSUFFICIENT_CREDITS`, `403 QUALITY_NOT_ALLOWED`, `403 TURNSTILE_FAILED`, `403 SSRF_BLOCKED`, `429 RATE_LIMITED`

### `GET /api/jobs/{id}` and `DELETE /api/jobs/{id}`

- `GET`: Returns full job state and signed `downloadUrl` (when completed and active). Enforces user ownership or guest `cp_guest` cookie / `X-Cinepull-Job-Token` header / `?jobToken=`.
- `DELETE`: Marks job deleted, rotates `hmac_nonce`, and removes files immediately if `active_streams === 0` (returns `{ deleted: true, deferred: boolean }`).

### `GET /api/jobs/{id}/events`

Streams `text/event-stream` (`status`, `progress`, `completed`, `failed`) frames with `: ping` heartbeats every 15s.

### `GET /api/jobs/{id}/download?token=...&exp=...`

Verifies HMAC-SHA256 signature and expiration (`403` on tamper/expiry, `410` on deleted/expired/`MAX_DOWNLOADS_REACHED`). Supports HTTP `Range` (`206 Partial Content`) without double-counting continuation chunks (`If-Range` ETag or `cp_dl_<id>` cookie). In `DELIVERY_MODE=r2`, issues a `302` redirect to a short-lived R2 presigned URL.

### Auth, Account, Keys, Missions & Admin

- `ALL /api/auth/[...all]`: Better Auth endpoints (sign-up, email verification, sign-in, OAuth callbacks, sign-out).
- `GET /api/account/summary`: Current actor tier, daily/bonus credits, reset timestamp, mission status, and recent logs.
- `GET /api/keys`, `POST /api/keys`, `DELETE /api/keys/{id}`: Manage up to 5 `cp_live_...` API keys per signed-in user.
- `POST /api/missions/github-star`, `POST /api/missions/x-follow`: Idempotent mission claims.
- `GET /api/admin/logs`, `POST /api/admin/sweep`: Admin-only (`roleId === "admin"`) audit logs and manual storage sweep.
- `POST/GET/DELETE /api/mcp`: Streamable HTTP MCP service (see [MCP Guide](MCP.md)).
