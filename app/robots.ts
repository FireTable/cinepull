import type { MetadataRoute } from "next";

import { resolveBaseUrl } from "@/lib/seo/pages";

export const dynamic = "force-dynamic";

const PUBLIC_ALLOW = [
  "/",
  "/youtube-downloader",
  "/douyin-downloader",
  "/bilibili-downloader",
  "/agent-skill",
  "/llms.txt",
  "/openapi.json",
  "/.well-known/mcp.json",
];

const PRIVATE_DISALLOW = [
  "/api/jobs/",
  "/api/auth/",
  "/api/admin/",
  "/api/keys/",
  "/api/account/",
  "/api/missions/",
  "/login",
];

export default function robots(): MetadataRoute.Robots {
  const baseUrl = resolveBaseUrl();
  return {
    rules: [
      {
        userAgent: "*",
        allow: PUBLIC_ALLOW,
        disallow: PRIVATE_DISALLOW,
      },
      {
        userAgent: ["Googlebot", "GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot"],
        allow: PUBLIC_ALLOW,
        disallow: PRIVATE_DISALLOW,
      },
    ],
    sitemap: `${baseUrl}/sitemap.xml`,
    host: baseUrl,
  };
}
