import { NextResponse } from "next/server";

import { getServerConfig } from "@/lib/env";
import { resolveRequestOrigin } from "@/lib/mcp/origin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const origin = resolveRequestOrigin(req);
  const cfg = getServerConfig();

  const card = {
    name: "cinepull",
    version: "0.1.0",
    description:
      "Web video downloader, 0-credit Markdown/SRT transcript extractor, and media metadata probe.",
    transport: "streamable-http",
    url: `${origin}/api/mcp`,
    endpoint: `${origin}/api/mcp`,
    headers: {
      Accept: "application/json, text/event-stream",
    },
    auth: {
      required: cfg.publicMode,
      scheme: "bearer",
      prefix: "cp_live_",
      header: "Authorization: Bearer cp_live_...",
    },
    tools: [
      {
        name: "cinepull_probe",
        description: "Distill share text/URL, probe metadata, available formats, and quota limits.",
        creditCost: 0,
      },
      {
        name: "cinepull_download",
        description:
          "Create or reuse a deduplicated video/audio job and return an absolute HMAC-signed downloadUrl.",
        creditCost: "1-8 (size-tiered; 0 in self-host mode)",
      },
      {
        name: "cinepull_transcript",
        description: "Extract WebVTT/SRT subtitles into Markdown or SRT at 0 credits.",
        creditCost: 0,
      },
      {
        name: "cinepull_job_status",
        description: "Poll job progress, file metadata, and signed downloadUrl.",
        creditCost: 0,
      },
    ],
    discovery: {
      llmsTxt: `${origin}/llms.txt`,
      openApi: `${origin}/openapi.json`,
      wellKnownMcp: `${origin}/.well-known/mcp.json`,
      agentSkillPage: `${origin}/agent-skill`,
      skillFile: "skills/cinepull/SKILL.md",
      glama: "glama.json",
    },
  };

  return NextResponse.json(card, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}
