import type { Metadata } from "next";

export interface SeoSection {
  title: string;
  body: string;
  items?: string[];
}

export interface SeoPageConfig {
  slug: string;
  path: string;
  title: string;
  description: string;
  heading: string;
  lead: string;
  ctaHref: string;
  ctaLabel: string;
  schemaType: "SoftwareApplication" | "TechArticle";
  sections: SeoSection[];
  agentLinks?: Array<{ label: string; href: string }>;
}

const DEFAULT_BASE_URL = "https://cinepull.firetable.tech";

function resolveBaseUrl(): string {
  const raw = process.env.BETTER_AUTH_URL?.trim();
  if (!raw) return DEFAULT_BASE_URL;
  try {
    return new URL(raw).origin;
  } catch {
    return DEFAULT_BASE_URL;
  }
}

export function buildSeoMetadata(config: SeoPageConfig): Metadata {
  return {
    title: config.title,
    description: config.description,
    alternates: {
      canonical: config.path,
    },
    openGraph: {
      title: config.title,
      description: config.description,
      url: config.path,
      type: "website",
      siteName: "Cinepull",
    },
  };
}

export function buildSeoJsonLd(config: SeoPageConfig): string {
  const baseUrl = resolveBaseUrl();
  const payload = {
    "@context": "https://schema.org",
    "@type": config.schemaType,
    name: config.title,
    description: config.description,
    url: `${baseUrl}${config.path}`,
    applicationCategory: "MultimediaApplication",
    operatingSystem: "Web, Linux, macOS, Windows",
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
  };
  return JSON.stringify(payload).replace(/</g, "\\u003c");
}

export const SEO_PAGES = {
  youtube: {
    slug: "youtube-downloader",
    path: "/youtube-downloader",
    title: "YouTube Video & Transcript Downloader — Cinepull",
    description:
      "Download YouTube 4K MP4, 1080p streams, M4A/MP3 audio, and clean Markdown or SRT transcripts with Cinepull.",
    heading: "YouTube 4K & Transcripts.",
    lead: "Paste any youtube.com or youtu.be URL to pull 4K MP4, pure audio, or Markdown subtitles.",
    ctaHref: "/",
    ctaLabel: "Open Cinepull Studio",
    schemaType: "SoftwareApplication",
    sections: [
      {
        title: "Adaptive Streams & Clean Audio",
        body: "Cinepull probes available formats with yt-dlp and ffmpeg, selecting the highest permitted stream automatically.",
        items: [
          "4K MP4, 1080p MP4, and 720p MP4 containers",
          "M4A and MP3 320k audio extraction",
          "6-hour temporary storage with signed download links",
        ],
      },
      {
        title: "Zero-Credit Markdown Transcripts",
        body: "Extract WebVTT or SRT caption tracks into structured Markdown in seconds without spending download credits.",
        items: [
          "Switch to the Transcript tab on any probed video",
          "Download .md or .srt directly in your browser",
          "Available via web UI, REST API, and MCP tools",
        ],
      },
    ],
  },
  douyin: {
    slug: "douyin-downloader",
    path: "/douyin-downloader",
    title: "Douyin & TikTok Share-Text Downloader — Cinepull",
    description:
      "Paste messy Douyin or TikTok share text anywhere to distill the canonical video URL and download clean MP4 or audio.",
    heading: "Douyin Share-Text Distillation.",
    lead: "Paste full multi-line Douyin or TikTok share copy directly and extract the clean stream.",
    ctaHref: "/",
    ctaLabel: "Paste Share Text in Studio",
    schemaType: "SoftwareApplication",
    sections: [
      {
        title: "Instant Oral-Copy Cleanup",
        body: "No manual URL cropping required. Cinepull strips Chinese punctuation, tracking copy, and wrapper text locally.",
        items: [
          "Recognizes v.douyin.com, iesdouyin.com, and tiktok.com links",
          "Global Cmd+V / Ctrl+V paste anywhere on the workspace",
          "Zero-telemetry distillation before probing",
        ],
      },
      {
        title: "MP4, Audio & Captions",
        body: "Choose video, audio-only extraction, or transcript export from one frosted stage.",
        items: [
          "Automatic best-resolution selection",
          "Real-time SSE progress stream with speed readout",
          "Instant delete button to purge temporary files early",
        ],
      },
    ],
  },
  bilibili: {
    slug: "bilibili-downloader",
    path: "/bilibili-downloader",
    title: "Bilibili 4K & Subtitle Downloader — Cinepull",
    description:
      "Download Bilibili (B站) 4K and 1080p60 MP4 videos, audio tracks, and SRT/Markdown subtitles with Cinepull.",
    heading: "Bilibili 4K & Subtitles.",
    lead: "Paste bilibili.com or b23.tv share text to merge high-bitrate video, audio, and captions.",
    ctaHref: "/",
    ctaLabel: "Open Bilibili Studio",
    schemaType: "SoftwareApplication",
    sections: [
      {
        title: "DASH Stream Merging",
        body: "Separate high-bitrate video and audio tracks are muxed cleanly into MP4 using ffmpeg.",
        items: [
          "Supports bilibili.com/video/BV... and b23.tv short links",
          "4K UHD and 1080p stream support",
          "Same-video same-quality cache deduplication",
        ],
      },
      {
        title: "Bilingual & Creator Captions",
        body: "Pull available subtitle tracks into Markdown or SRT at zero credit cost for study and summarization.",
        items: [
          "Clean Markdown formatting for LLM context windows",
          "Original SRT output preserved when requested",
          "Self-hostable with optional per-platform proxy",
        ],
      },
    ],
  },
  agentSkill: {
    slug: "agent-skill",
    path: "/agent-skill",
    title: "MCP Server & AI Agent Skill — Cinepull",
    description:
      "Connect Claude, Codex, or custom AI agents to Cinepull via Streamable HTTP MCP at /api/mcp, /llms.txt, and /openapi.json.",
    heading: "MCP & Agent Skill.",
    lead: "Give AI agents structured video probing, downloading, and transcript extraction over Streamable HTTP.",
    ctaHref: "/",
    ctaLabel: "Get API Key in Studio",
    schemaType: "TechArticle",
    sections: [
      {
        title: "Streamable HTTP MCP (/api/mcp)",
        body: "Cinepull exposes four typed MCP tools authenticated via Bearer cp_live_ API keys in public mode.",
        items: [
          "cinepull_probe: inspect metadata and formats",
          "cinepull_download: queue video or audio pulls",
          "cinepull_transcript: extract Markdown captions at 0 credits",
          "cinepull_job_status: check progress and signed download URLs",
        ],
      },
      {
        title: "Agent Discovery Endpoints",
        body: "Point any agent harness or skill runner at Cinepull's standard machine-readable manifests.",
        items: [
          "Endpoint: /api/mcp (Streamable HTTP)",
          "Agent guide: /llms.txt and /.well-known/mcp.json",
          "REST schema: /openapi.json",
        ],
      },
    ],
    agentLinks: [
      { label: "/api/mcp", href: "/api/mcp" },
      { label: "/llms.txt", href: "/llms.txt" },
      { label: "/.well-known/mcp.json", href: "/.well-known/mcp.json" },
      { label: "/openapi.json", href: "/openapi.json" },
    ],
  },
} as const satisfies Record<string, SeoPageConfig>;
