import assert from "node:assert/strict";

import { openTier4Page, waitForStageOpen, waitForTurnstileReady } from "./_helpers.mjs";

function extractJsonLdBlocks(html) {
  const scriptRe = new RegExp(
    "<script[^>]*type=[\"']application/ld\\+json[\"'][^>]*>([\\s\\S]*?)</script>",
    "gi",
  );
  const parsed = [];
  for (const m of html.matchAll(scriptRe)) {
    parsed.push(JSON.parse(m[1].trim()));
  }
  return parsed;
}

export const tests = [
  {
    id: "T4-09",
    feature: "T4",
    tags: ["F2", "F6", "F14", "F17"],
    title:
      "Programmatic SEO pages (SSR/JSON-LD/OG) -> CTA into Studio -> share-text distill & transcript",
    async run(ctx) {
      const client = ctx.http.createClient();
      const seoRoutes = [
        "/youtube-downloader",
        "/douyin-downloader",
        "/bilibili-downloader",
        "/agent-skill",
      ];

      const descRe = new RegExp(
        "<meta[^>]*name=[\"']description[\"'][^>]*content=[\"'][^\"']+",
        "i",
      );
      const ogTitleRe = new RegExp(
        "<meta[^>]*property=[\"']og:title[\"'][^>]*content=[\"'][^\"']+",
        "i",
      );
      const homeLinkRe = new RegExp("href=[\"']/[\"']|href=[\"']/\\?", "i");

      for (const route of seoRoutes) {
        const res = await client.get(route);
        assert.equal(res.status, 200, `Expected 200 on ${route}, got ${res.status}`);
        assert.ok(String(res.headers["content-type"] || "").includes("text/html"));
        assert.match(res.text, /<title>[^<]+<\/title>/i, `Missing <title> on ${route}`);
        assert.match(res.text, descRe, `Missing meta description on ${route}`);
        assert.match(res.text, ogTitleRe, `Missing og:title on ${route}`);
        const jsonLd = extractJsonLdBlocks(res.text);
        assert.ok(jsonLd.length > 0, `Expected >= 1 JSON-LD block on ${route}`);
        assert.match(res.text, homeLinkRe, `Expected CTA link to / on ${route}`);
      }

      let browser = null;
      let pageCtx = null;

      try {
        browser = await ctx.browser.launchBrowser();
        pageCtx = await openTier4Page(ctx, browser, {
          path: "/douyin-downloader?theme=light&lang=en",
          viewport: { width: 1440, height: 900 },
          colorScheme: "light",
        });
        await pageCtx.assertNoHorizontalOverflow();

        const ctaLink = pageCtx.page.locator('a[href="/"], a[href^="/?"]').first();
        assert.ok((await ctaLink.count()) > 0, "Expected studio CTA link on /douyin-downloader");
        await Promise.all([
          pageCtx.page.waitForURL((url) => url.pathname === "/", { timeout: 10_000 }),
          ctaLink.click(),
        ]);

        await pageCtx.page.waitForFunction(() => {
          const input = document.querySelector("#urlInput");
          return input instanceof HTMLInputElement;
        });
        await waitForTurnstileReady(pageCtx);

        const watchUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
        const messyShare = `4.82 复制打开抖音，看看【Cinepull 演示】 ${watchUrl}）`;

        await pageCtx.page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
        });
        await pageCtx.pasteText(messyShare);
        await waitForStageOpen(pageCtx);

        const textTab = pageCtx.page
          .locator('.mode-tab[data-mode="text"], .mode-tab:has-text("Transcript")')
          .first();
        await textTab.click();
        await pageCtx.page.waitForFunction(() => {
          const tab = document.querySelector('.mode-tab[data-mode="text"]');
          return tab instanceof HTMLElement && tab.getAttribute("aria-selected") === "true";
        });

        const sourceText = (await pageCtx.page.locator("#stageSource").textContent()) || "";
        assert.ok(
          sourceText.includes("0 Credits") || sourceText.includes("0 点额度"),
          `Expected 0 Credits in #stageSource, got "${sourceText}"`,
        );

        const [txRes] = await Promise.all([
          pageCtx.page.waitForResponse(
            (res) => res.url().includes("/api/transcript") && res.request().method() === "POST",
            { timeout: 20_000 },
          ),
          pageCtx.page.locator("#pullCta").click(),
        ]);
        assert.equal(
          txRes.status(),
          200,
          `Expected 200 from /api/transcript, got ${txRes.status()}`,
        );
        const txJson = await txRes.json();
        assert.ok(
          typeof txJson?.markdown === "string" && txJson.markdown.length > 0,
          "Expected non-empty markdown transcript response",
        );

        await pageCtx.assertNoHorizontalOverflow();
        assert.deepEqual(
          pageCtx.consoleErrors,
          [],
          `Console errors: ${pageCtx.consoleErrors.join("; ")}`,
        );
        assert.deepEqual(pageCtx.pageErrors, [], `Page errors: ${pageCtx.pageErrors.join("; ")}`);
      } finally {
        if (pageCtx) await pageCtx.close().catch(() => {});
        if (browser) await browser.close().catch(() => {});
      }
    },
  },
];
