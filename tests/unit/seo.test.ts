import { afterEach, describe, expect, it, vi } from "vitest";

import robots from "@/app/robots";
import sitemap from "@/app/sitemap";
import {
  buildHomeJsonLd,
  buildSeoJsonLd,
  buildSeoMetadata,
  DEFAULT_BASE_URL,
  resolveBaseUrl,
  SEO_PAGES,
  SITE_LICENSE_URL,
  SITE_REPO_URL,
} from "@/lib/seo/pages";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("resolveBaseUrl", () => {
  it("defaults to https://dl.firetable.tech when SITE_URL and BETTER_AUTH_URL are unset", () => {
    vi.stubEnv("SITE_URL", "");
    vi.stubEnv("BETTER_AUTH_URL", "");
    expect(resolveBaseUrl()).toBe(DEFAULT_BASE_URL);
    expect(resolveBaseUrl()).toBe("https://dl.firetable.tech");
  });

  it("prefers SITE_URL over BETTER_AUTH_URL and strips paths", () => {
    vi.stubEnv("SITE_URL", "https://cdn.example.com/subpath");
    vi.stubEnv("BETTER_AUTH_URL", "https://auth.example.com");
    expect(resolveBaseUrl()).toBe("https://cdn.example.com");
  });

  it("falls back to BETTER_AUTH_URL when SITE_URL is unset or invalid", () => {
    vi.stubEnv("SITE_URL", "not-a-url");
    vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3100/callback");
    expect(resolveBaseUrl()).toBe("http://localhost:3100");
  });

  it("ignores non-http(s) URLs", () => {
    vi.stubEnv("SITE_URL", "ftp://files.example.com");
    vi.stubEnv("BETTER_AUTH_URL", "javascript:alert(1)");
    expect(resolveBaseUrl()).toBe(DEFAULT_BASE_URL);
  });
});

describe("buildSeoMetadata", () => {
  it("includes canonical path, OpenGraph image/locale, and summary_large_image Twitter card", () => {
    const meta = buildSeoMetadata(SEO_PAGES.youtube);
    expect(meta.title).toBe(SEO_PAGES.youtube.title);
    expect(meta.description).toBe(SEO_PAGES.youtube.description);
    expect(meta.alternates?.canonical).toBe("/youtube-downloader");
    expect(meta.openGraph).toMatchObject({
      type: "website",
      siteName: "Cinepull",
      url: "/youtube-downloader",
      locale: "en_US",
      alternateLocale: ["zh_CN"],
      images: [{ url: "/opengraph-image", width: 1200, height: 630 }],
    });
    expect(meta.twitter).toMatchObject({
      card: "summary_large_image",
      title: SEO_PAGES.youtube.title,
      description: SEO_PAGES.youtube.description,
      images: ["/twitter-image"],
    });
  });

  it("uses accurate 30-minute default storage copy on YouTube SEO page", () => {
    const items = SEO_PAGES.youtube.sections.flatMap((s) => [...(s.items ?? [])]);
    expect(items.some((item) => item.includes("30-minute"))).toBe(true);
    expect(items.some((item) => item.includes("6-hour"))).toBe(false);
  });
});

describe("buildSeoJsonLd & buildHomeJsonLd", () => {
  it("emits valid Schema.org JSON-LD with MIT license, repository, and featureList", () => {
    vi.stubEnv("SITE_URL", "https://dl.firetable.tech");
    const raw = buildSeoJsonLd(SEO_PAGES.bilibili);
    expect(raw).not.toContain("<");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed["@context"]).toBe("https://schema.org");
    expect(parsed["@type"]).toBe("SoftwareApplication");
    expect(parsed.name).toBe(SEO_PAGES.bilibili.title);
    expect(parsed.description).toBe(SEO_PAGES.bilibili.description);
    expect(parsed.url).toBe("https://dl.firetable.tech/bilibili-downloader");
    expect(parsed.image).toBe("https://dl.firetable.tech/opengraph-image");
    expect(parsed.isAccessibleForFree).toBe(true);
    expect(parsed.license).toBe(SITE_LICENSE_URL);
    expect(parsed.codeRepository).toBe(SITE_REPO_URL);
    expect(Array.isArray(parsed.featureList)).toBe(true);
    expect((parsed.featureList as string[]).length).toBeGreaterThan(0);
  });

  it("emits homepage WebApplication + FAQPage @graph JSON-LD", () => {
    vi.stubEnv("SITE_URL", "https://dl.firetable.tech");
    const parsed = JSON.parse(buildHomeJsonLd()) as {
      "@context": string;
      "@graph": Array<Record<string, unknown>>;
    };
    expect(parsed["@context"]).toBe("https://schema.org");
    expect(parsed["@graph"]).toHaveLength(2);
    expect(parsed["@graph"][0]).toMatchObject({
      "@type": "WebApplication",
      name: "Cinepull",
      url: "https://dl.firetable.tech",
      isAccessibleForFree: true,
      license: SITE_LICENSE_URL,
      codeRepository: SITE_REPO_URL,
    });
    expect(parsed["@graph"][1]?.["@type"]).toBe("FAQPage");
    expect(Array.isArray(parsed["@graph"][1]?.mainEntity)).toBe(true);
  });
});

describe("robots.ts and sitemap.ts", () => {
  it("welcomes search/AI crawlers while disallowing private API and login paths", () => {
    vi.stubEnv("SITE_URL", "https://dl.firetable.tech");
    const res = robots();
    expect(res.sitemap).toBe("https://dl.firetable.tech/sitemap.xml");
    const rules = Array.isArray(res.rules) ? res.rules : [res.rules];
    expect(rules.length).toBeGreaterThanOrEqual(2);
    const botsRule = rules.find((r) => Array.isArray(r.userAgent));
    expect(botsRule?.userAgent).toEqual([
      "Googlebot",
      "GPTBot",
      "OAI-SearchBot",
      "ClaudeBot",
      "PerplexityBot",
    ]);
    for (const allowed of [
      "/",
      "/youtube-downloader",
      "/douyin-downloader",
      "/bilibili-downloader",
      "/agent-skill",
      "/llms.txt",
      "/openapi.json",
      "/.well-known/mcp.json",
    ]) {
      expect(botsRule?.allow).toContain(allowed);
    }
    for (const blocked of [
      "/api/jobs/",
      "/api/auth/",
      "/api/admin/",
      "/api/keys/",
      "/api/account/",
      "/api/missions/",
      "/login",
    ]) {
      expect(botsRule?.disallow).toContain(blocked);
    }
  });

  it("generates sitemap entries for / and all 4 SEO pages", () => {
    vi.stubEnv("SITE_URL", "");
    vi.stubEnv("BETTER_AUTH_URL", "https://dl.firetable.tech");
    const entries = sitemap();
    expect(entries.map((e) => e.url)).toEqual([
      "https://dl.firetable.tech/",
      "https://dl.firetable.tech/youtube-downloader",
      "https://dl.firetable.tech/douyin-downloader",
      "https://dl.firetable.tech/bilibili-downloader",
      "https://dl.firetable.tech/agent-skill",
    ]);
    expect(entries[0]?.priority).toBe(1);
    expect(entries.every((e) => e.changeFrequency === "weekly")).toBe(true);
  });
});
