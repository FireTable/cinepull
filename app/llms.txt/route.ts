import { NextResponse } from "next/server";

import { getServerConfig } from "@/lib/env";
import { resolveRequestOrigin } from "@/lib/mcp/origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const origin = resolveRequestOrigin(req);
  const cfg = getServerConfig();

  const body = `# Cinepull

> Self-hostable and public-capable web video downloader, 0-credit Markdown/SRT transcript extractor, and Streamable HTTP MCP server.

## Connection & Mode
- Base URL: ${origin}
- Deployment Mode: ${cfg.publicMode ? "PUBLIC_MODE=true (Bearer cp_live_... API key required on /api/mcp)" : "PUBLIC_MODE=false (self-hosted, zero-auth local access)"}
- Delivery Mode: ${cfg.deliveryMode}

## Streamable HTTP MCP Endpoint
- URL: ${origin}/api/mcp
- Methods: POST (JSON-RPC requests), GET (SSE stream), DELETE (stateless close)
- Required Request Headers on POST:
  - Content-Type: application/json
  - Accept: application/json, text/event-stream
  - ${cfg.publicMode ? "Authorization: Bearer cp_live_<your_api_key>" : "Authorization: Bearer cp_live_<your_api_key> (optional when PUBLIC_MODE=false)"}

## MCP Tools
- \`cinepull_probe({ url })\`: Distill messy share text or URL, enforce SSRF checks, and inspect metadata, available qualities, and caller quota limits.
- \`cinepull_download({ url, mode?, quality?, waitForCompletion?, timeoutMs? })\`: Queue or reuse a deduplicated video/audio job, wait for completion (default true, up to 60s), and return an absolute HMAC-signed \`downloadUrl\`.
- \`cinepull_transcript({ url, lang?, format? })\`: Extract WebVTT/SRT captions into Markdown (\`md\`) or \`srt\` at **0 credits**.
- \`cinepull_job_status({ jobId, jobToken? })\`: Poll job progress, file metadata, and signed \`downloadUrl\`.

## REST HTTP Endpoints
- \`POST ${origin}/api/probe\`: Distill URL or messy share text and probe available video, audio, and subtitle options.
- \`POST ${origin}/api/transcript\`: Extract WebVTT/SRT captions into Markdown (\`md\`) or \`srt\` at **0 credits**.
- \`POST ${origin}/api/jobs\`: Queue or reuse a deduplicated video/audio job (returns \`jobId\`, \`eventsUrl\`, \`jobToken\`, or cached \`downloadUrl\`).
- \`GET ${origin}/api/jobs/{id}\` & \`GET ${origin}/api/jobs/{id}/events\`: Poll job metadata or stream real-time SSE progress events.
- \`GET ${origin}/api/jobs/{id}/download\` & \`DELETE ${origin}/api/jobs/{id}\`: Fetch artifact via HMAC-signed link (HTTP Range supported, max 3 downloads) or delete job.

## Supported Platforms
- YouTube (\`youtube.com\`, \`youtu.be\`)
- Bilibili (\`bilibili.com\`, \`b23.tv\`)
- Douyin & TikTok (\`douyin.com\`, \`iesdouyin.com\`, \`tiktok.com\`, messy oral-copy share texts)
- Xiaohongshu (\`xiaohongshu.com\`, \`xhslink.com\`)
- X / Twitter (\`x.com\`, \`twitter.com\`)
- Instagram (\`instagram.com\`, \`instagr.am\`)
- Direct MP4/WebM & HLS (\`.m3u8\`)

## Credit Costs & Tiers (when PUBLIC_MODE=true)
- Transcripts (\`markdown\`, \`srt\`): 0 credits
- Audio (\`m4a\`, \`mp3_320k\`): 1 credit
- Video \`720p_mp4\`: 1 credit
- Video \`1080p_mp4\`: 2 credits
- Video \`4k_mp4\`: 4 credits
- Tiers:
  - Guest: 3 credits/day per IP, up to 720p + audio + transcripts
  - Signed-in: 8 credits/day, up to 1080p + API keys (\`cp_live_...\`)
  - GitHub Star (${cfg.githubStarRepo}): +30 one-time bonus, 20 credits/day, 4K unlocked, concurrency 2
  - Follow X (@${cfg.xHandle}): +15 one-time bonus credits

## Discovery & Documentation
- MCP Discovery Card: ${origin}/.well-known/mcp.json
- OpenAPI 3.1.0 Spec: ${origin}/openapi.json
- Health Check: ${origin}/api/health
- Agent Skill: skills/cinepull/SKILL.md (see also ${origin}/agent-skill)
`;

  return new NextResponse(body, {
    status: 200,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
