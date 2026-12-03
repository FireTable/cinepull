import assert from "node:assert/strict";

import { openTier1Page } from "./_helpers.mjs";

export const feature = "F17";

function extractJsonLdObjects(html) {
  const matches = html.matchAll(
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  const parsed = [];
  for (const m of matches) {
    parsed.push(JSON.parse(m[1].trim()));
  }
  return parsed;
}

export const tests = [
  {
    id: "T1-F17-01",
    feature,
    title: "/youtube-downloader SSR metadata, OpenGraph & JSON-LD",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/youtube-downloader");
      assert.equal(res.status, 200, `Expected 200 on /youtube-downloader, got ${res.status}`);
      assert.ok(String(res.headers["content-type"] || "").includes("text/html"));

      assert.match(res.text, /<title>[^<]*YouTube[^<]*<\/title>/i, "Missing YouTube in <title>");
      assert.match(
        res.text,
        /<meta[^>]*name=["']description["'][^>]*content=["'][^"']+/i,
        "Missing meta description",
      );
      assert.match(
        res.text,
        /<meta[^>]*property=["']og:title["'][^>]*content=["'][^"']+/i,
        "Missing og:title",
      );
      const jsonLd = extractJsonLdObjects(res.text);
      assert.ok(jsonLd.length > 0, "Expected at least 1 valid JSON-LD <script> block");
      assert.match(res.text, /href=["']\/["']|href=["']\/\?/i, "Expected CTA link back to /");
    },
  },
  {
    id: "T1-F17-02",
    feature,
    title: "/douyin-downloader SSR metadata, OpenGraph & JSON-LD",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/douyin-downloader");
      assert.equal(res.status, 200, `Expected 200 on /douyin-downloader, got ${res.status}`);
      assert.match(
        res.text,
        /<title>[^<]*(Douyin|抖音)[^<]*<\/title>/i,
        "Missing Douyin/抖音 in <title>",
      );
      assert.match(
        res.text,
        /<meta[^>]*name=["']description["'][^>]*content=["'][^"']*(Douyin|抖音)/i,
        "Missing Douyin/抖音 in description",
      );
      const jsonLd = extractJsonLdObjects(res.text);
      assert.ok(jsonLd.length > 0, "Expected valid JSON-LD <script> block");
      assert.match(res.text, /href=["']\/["']|href=["']\/\?/i, "Expected CTA link back to /");
    },
  },
  {
    id: "T1-F17-03",
    feature,
    title: "/bilibili-downloader SSR metadata, OpenGraph & JSON-LD",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/bilibili-downloader");
      assert.equal(res.status, 200, `Expected 200 on /bilibili-downloader, got ${res.status}`);
      assert.match(
        res.text,
        /<title>[^<]*(Bilibili|B站|哔哩)[^<]*<\/title>/i,
        "Missing Bilibili in <title>",
      );
      assert.match(
        res.text,
        /<meta[^>]*name=["']description["'][^>]*content=["'][^"']*(Bilibili|B站|哔哩)/i,
        "Missing Bilibili in description",
      );
      const jsonLd = extractJsonLdObjects(res.text);
      assert.ok(jsonLd.length > 0, "Expected valid JSON-LD <script> block");
      assert.match(res.text, /href=["']\/["']|href=["']\/\?/i, "Expected CTA link back to /");
    },
  },
  {
    id: "T1-F17-04",
    feature,
    title: "/agent-skill SSR metadata, JSON-LD & agent endpoint links",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/agent-skill");
      assert.equal(res.status, 200, `Expected 200 on /agent-skill, got ${res.status}`);
      assert.match(
        res.text,
        /<title>[^<]*(Agent|MCP|Skill)[^<]*<\/title>/i,
        "Missing Agent/MCP/Skill in <title>",
      );
      assert.match(
        res.text,
        /<meta[^>]*name=["']description["'][^>]*content=["'][^"']+/i,
        "Missing meta description",
      );
      const jsonLd = extractJsonLdObjects(res.text);
      assert.ok(jsonLd.length > 0, "Expected valid JSON-LD <script> block");
      assert.ok(res.text.includes("/api/mcp"), "Expected /api/mcp reference on /agent-skill");
      assert.ok(res.text.includes("/llms.txt"), "Expected /llms.txt reference on /agent-skill");
    },
  },
  {
    id: "T1-F17-05",
    feature,
    title: "All 4 SEO routes render cleanly in Chrome at 1440x900 & 390x844",
    async run(ctx) {
      const routes = [
        "/youtube-downloader",
        "/douyin-downloader",
        "/bilibili-downloader",
        "/agent-skill",
      ];
      const viewports = [
        { width: 1440, height: 900, theme: "light" },
        { width: 390, height: 844, theme: "dark" },
      ];

      const browser = await ctx.browser.launchBrowser();
      try {
        for (const vp of viewports) {
          for (const route of routes) {
            const pageCtx = await openTier1Page(ctx, browser, {
              path: `${route}?theme=${vp.theme}`,
              viewport: { width: vp.width, height: vp.height },
              colorScheme: vp.theme,
            });
            try {
              await pageCtx.assertNoHorizontalOverflow();
              assert.deepEqual(
                pageCtx.consoleErrors,
                [],
                `Console errors on ${route} (${vp.width}x${vp.height}): ${pageCtx.consoleErrors.join("; ")}`,
              );
              assert.deepEqual(
                pageCtx.pageErrors,
                [],
                `Page errors on ${route} (${vp.width}x${vp.height}): ${pageCtx.pageErrors.join("; ")}`,
              );
            } finally {
              await pageCtx.close();
            }
          }
        }
      } finally {
        await browser.close();
      }
    },
  },
];
