---
name: cinepull
description: Probe web videos, extract 0-credit Markdown/SRT transcripts, and download MP4/audio from YouTube, Bilibili, Douyin/TikTok, X, Instagram, or HLS/M3U8 links via Cinepull's Streamable HTTP MCP server or REST API.
---

# Cinepull Skill

Use this skill when the user wants to inspect a video link or messy share text, fetch video transcripts/subtitles, or download video/audio through a running Cinepull instance.

## Default Behavior & Workflow

Follow this decision order whenever this skill is invoked:

1. **URL only, unspecified action (e.g., `/cinepull <url>`), or explicit video download**:
   - First call `cinepull_probe({ url })` (`0` credits) to inspect available stream options and the caller's `userLimits` (`maxQuality`, `totalRemaining`, `dailyLimit`).
   - Do **not** stop to list options or ask for confirmation—immediately call `cinepull_download` (`mode: "video"`) for the highest MP4 quality allowed by both the available stream options and `userLimits.maxQuality` (`4k_mp4` > `1080p_mp4` > `720p_mp4`).
   - If `userLimits.totalRemaining !== null` and remaining credits cannot cover that tier, automatically fall back to the highest affordable MP4 tier (or explain the credit shortfall if none is affordable).
   - Wait for completion (`waitForCompletion: true`, polling `cinepull_job_status` only if still processing) and return the signed `downloadUrl` (saving to disk via `curl` when the user asks for a local file).
2. **Explicit audio-only request**: Immediately call `cinepull_download` (`mode: "audio"`) with the requested `m4a` or `mp3_320k` quality without asking for confirmation.
3. **Transcripts, subtitles, copy, or summary request**: Call `cinepull_transcript({ url, lang?, format? })` (`0` credits) first without spending download credits.
4. **When to stop without downloading**: Only stop to list formats or quota guidance when the user explicitly asks to inspect metadata/formats without downloading, or when `userLimits.totalRemaining` is too low for every eligible format.

## Configuration

Store credentials locally in `~/.agents/.env` (never hardcode or commit API keys in files or prompts):

```bash
CINEPULL_URL=http://localhost:3000
CINEPULL_API_KEY=cp_live_your_key_here
```

- When the target Cinepull instance runs with `PUBLIC_MODE=false` (default self-host), no `CINEPULL_API_KEY` is required.
- When `PUBLIC_MODE=true`, `Authorization: Bearer $CINEPULL_API_KEY` (`cp_live_...`) is required on `/api/mcp`.

## MCP Client Configuration (Streamable HTTP)

Connect any MCP client that supports Streamable HTTP to `${CINEPULL_URL}/api/mcp`:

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

## Available MCP Tools

1. **`cinepull_probe({ url })`** — Distills messy share copy (e.g., Douyin/Bilibili text), enforces SSRF protection, and returns title, author, duration, available qualities, and current quota limits (`0` credits).
2. **`cinepull_transcript({ url, lang?, format? })`** — Extracts captions into clean Markdown (`format: "md"`) or `srt` at **`0` credits**. Prefer this whenever the user only needs text, summaries, or subtitles.
3. **`cinepull_download({ url, mode?, quality?, waitForCompletion?, timeoutMs? })`** — Queues or reuses a deduplicated download job (`mode`: `"video"` | `"audio"`, `quality`: `"4k_mp4"` | `"1080p_mp4"` | `"720p_mp4"` | `"m4a"` | `"mp3_320k"`). By default waits up to `timeoutMs` (`60000`) and returns an absolute signed `downloadUrl`.
4. **`cinepull_job_status({ jobId, jobToken? })`** — Checks progress and retrieves the signed `downloadUrl` when `waitForCompletion: false` or when polling an active job.

## REST / `curl` Fallback

Always include `Accept: application/json, text/event-stream` on `POST /api/mcp`:

```bash
# 1. List MCP tools
curl -sS -X POST "${CINEPULL_URL:-http://localhost:3000}/api/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer ${CINEPULL_API_KEY:-}" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# 2. Extract 0-credit Markdown transcript via REST
curl -sS -X POST "${CINEPULL_URL:-http://localhost:3000}/api/transcript" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${CINEPULL_API_KEY:-}" \
  -d '{"url":"https://www.youtube.com/watch?v=...","format":"md","source":"mcp"}'

# 3. Probe media via REST
curl -sS -X POST "${CINEPULL_URL:-http://localhost:3000}/api/probe" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer ${CINEPULL_API_KEY:-}" \
  -d '{"url":"https://www.youtube.com/watch?v=..."}'
```

## Credit Tiers & Error Codes

- **Credits (`PUBLIC_MODE=true`)**: `markdown`/`srt` = `0`; downloads start at `m4a`/`mp3_320k`/`720p_mp4` = `1`, `1080p_mp4` = `2`, `4k_mp4` = `4`, plus size surcharge (`+0` < `100 MB`, `+1` for `100–500 MB`, `+2` for `500 MB–1.5 GB`, `+4` > `1.5 GB`).
- **Tiers**: Guest (`1/day`, up to `720p`), Signed-in (`2/day`, up to `1080p`), 3 GitHub Star missions (`FireTable/cinepull`, `FireTable/comfy-colab-kit`, `FireTable/project-xiaochun` at `+1` each) + 4K upgrade milestone (`+1` extra -> `+4` total bonus, `6/day`, `4k_mp4` unlocked, concurrency `2`).
- **Common Error Codes**:
  - `SSRF_BLOCKED`: Target URL resolved to a private/loopback/metadata IP.
  - `INSUFFICIENT_CREDITS`: Daily + bonus credits exhausted.
  - `QUALITY_NOT_ALLOWED`: Requested quality (e.g. `4k_mp4`) requires GitHub Star unlock.
  - `NO_SUBTITLES`: Video has no accessible caption tracks.
  - `RATE_LIMITED`: IP/account/API-key/queue rate limit hit; retry after `retry-after`.
  - `UNAUTHORIZED` / `INVALID_API_KEY` / `USER_BANNED`: Check `CINEPULL_API_KEY`.
