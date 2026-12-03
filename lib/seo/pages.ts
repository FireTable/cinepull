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

export const DEFAULT_BASE_URL = "https://dl.firetable.tech";
export const SITE_REPO_URL = "https://github.com/FireTable/cinepull";
export const SITE_LICENSE_URL = "https://opensource.org/license/mit";

export function resolveBaseUrl(): string {
  for (const candidate of [process.env.SITE_URL, process.env.BETTER_AUTH_URL]) {
    const raw = candidate?.trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed origin values and try next fallback
    }
  }
  return DEFAULT_BASE_URL;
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
      locale: "en_US",
      alternateLocale: ["zh_CN"],
      images: [
        {
          url: "/opengraph-image",
          width: 1200,
          height: 630,
          alt: config.title,
        },
      ],
    },
    twitter: {
      card: "summary_large_image",
      title: config.title,
      description: config.description,
      images: ["/twitter-image"],
    },
  };
}

export function buildSeoJsonLd(config: SeoPageConfig): string {
  const baseUrl = resolveBaseUrl();
  const featureList = config.sections.flatMap((section) => section.items ?? []);
  const payload = {
    "@context": "https://schema.org",
    "@type": config.schemaType,
    name: config.title,
    description: config.description,
    url: `${baseUrl}${config.path}`,
    image: `${baseUrl}/opengraph-image`,
    applicationCategory: "MultimediaApplication",
    operatingSystem: "Web, Linux, macOS, Windows",
    isAccessibleForFree: true,
    license: SITE_LICENSE_URL,
    codeRepository: SITE_REPO_URL,
    ...(featureList.length > 0 ? { featureList } : {}),
    offers: {
      "@type": "Offer",
      price: "0",
      priceCurrency: "USD",
    },
  };
  return JSON.stringify(payload).replace(/</g, "\\u003c");
}

export function buildHomeJsonLd(): string {
  const baseUrl = resolveBaseUrl();
  const payload = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebApplication",
        "@id": `${baseUrl}/#app`,
        name: "Cinepull",
        alternateName: "Cinepull Studio",
        description:
          "Open-source, self-hostable web video downloader, 0-credit Markdown/SRT transcript extractor, and Streamable HTTP MCP service.",
        url: baseUrl,
        image: `${baseUrl}/opengraph-image`,
        applicationCategory: "MultimediaApplication",
        operatingSystem: "Web, Linux, macOS, Windows",
        isAccessibleForFree: true,
        license: SITE_LICENSE_URL,
        codeRepository: SITE_REPO_URL,
        softwareHelp: {
          "@type": "WebPage",
          url: `${baseUrl}/agent-skill`,
        },
        featureList: [
          "4K UHD, 1080p, and 720p MP4 downloads plus M4A/MP3 audio extraction",
          "0-credit WebVTT/SRT subtitle extraction to clean Markdown or SRT",
          "Local share-text URL distillation for Douyin, TikTok, Bilibili, YouTube, Xiaohongshu, X, and Instagram",
          "Built-in Streamable HTTP MCP server at /api/mcp with /llms.txt and /openapi.json discovery",
          "30-minute temporary storage with HMAC-signed HTTP Range download links",
        ],
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
      },
      {
        "@type": "FAQPage",
        "@id": `${baseUrl}/#faq`,
        mainEntity: [
          {
            "@type": "Question",
            name: "Which video platforms does Cinepull support?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Cinepull supports YouTube, Bilibili, Douyin, TikTok, Xiaohongshu, X (Twitter), Instagram, and direct MP4/WebM or HLS (.m3u8) streams, including automatic share-text URL distillation.",
            },
          },
          {
            "@type": "Question",
            name: "How much do transcripts cost in Cinepull?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Subtitle and transcript extraction (Markdown or SRT) costs 0 credits across the web studio, REST API (/api/transcript), and MCP tool (cinepull_transcript).",
            },
          },
          {
            "@type": "Question",
            name: "How do AI agents connect to Cinepull?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Cinepull exposes a Streamable HTTP MCP endpoint at /api/mcp with four typed tools (cinepull_probe, cinepull_download, cinepull_transcript, cinepull_job_status), plus discovery at /llms.txt, /.well-known/mcp.json, and /openapi.json.",
            },
          },
          {
            "@type": "Question",
            name: "Is Cinepull open-source and how long are files stored?",
            acceptedAnswer: {
              "@type": "Answer",
              text: "Yes. Cinepull is MIT-licensed open-source software (github.com/FireTable/cinepull) that can be self-hosted via Docker Compose. Downloaded files are stored temporarily (30 minutes by default) and removed automatically.",
            },
          },
        ],
      },
    ],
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
          "30-minute temporary storage with signed download links",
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
