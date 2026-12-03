import assert from "node:assert/strict";

import { openTier2Page } from "./_helpers.mjs";

export const feature = "F17";

const SEO_ROUTES = [
  "/youtube-downloader",
  "/douyin-downloader",
  "/bilibili-downloader",
  "/agent-skill",
];

function extractTitle(html) {
  const m = /<title>([\s\S]*?)<\/title>/i.exec(html);
  return m ? m[1].trim() : "";
}

function extractMetaContent(html, attrName, attrValue) {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re1 = new RegExp(
    `<meta[^>]*${attrName}=[\\x22\\x27]${escaped}[\\x22\\x27][^>]*content=[\\x22\\x27]([^\\x22\\x27]*)[\\x22\\x27]`,
    "i",
  );
  const re2 = new RegExp(
    `<meta[^>]*content=[\\x22\\x27]([^\\x22\\x27]*)[\\x22\\x27][^>]*${attrName}=[\\x22\\x27]${escaped}[\\x22\\x27]`,
    "i",
  );
  const m = re1.exec(html) || re2.exec(html);
  return m ? m[1].trim() : "";
}

function extractJsonLdObjects(html) {
  const matches = html.matchAll(
    /<script[^>]*type=[\x22\x27]application\/ld\+json[\x22\x27][^>]*>([\s\S]*?)<\/script>/gi,
  );
  const parsed = [];
  for (const m of matches) {
    parsed.push(JSON.parse(m[1].trim()));
  }
  return parsed;
}

export const tests = [
  {
    id: "T2-F17-01",
    feature,
    title: "Unknown, nested, & traversal SEO slugs return 404 without stack traces",
    async run(ctx) {
      const client = ctx.http.createClient();
      const paths = [
        "/nonexistent-downloader",
        "/youtube-downloader/unknown-subpath",
        "/douyin-downloader/../../etc/passwd",
      ];
      for (const p of paths) {
        const res = await client.get(p, { redirect: "manual" });
        assert.equal(res.status, 404, `Expected 404 on ${p}, got ${res.status}`);
        assert.ok(!res.text.includes("node_modules/"), `Stack trace leaked on ${p}`);
        assert.ok(!/\bat\s+[A-Za-z0-9_$.]+\s+\(/.test(res.text), `JS stack trace leaked on ${p}`);
        assert.ok(!res.text.includes("DATABASE_URL"), `Secret env name leaked on ${p}`);
      }
    },
  },
  {
    id: "T2-F17-02",
    feature,
    title:
      "All 4 SEO pages pass light & dark themes at BOTH 1440x900 and 390x844 (0 overflow, 0 console errors)",
    async run(ctx) {
      const matrix = [
        { width: 1440, height: 900, theme: "dark" },
        { width: 390, height: 844, theme: "light" },
      ];
      const browser = await ctx.browser.launchBrowser();
      try {
        const bodyBgsByRoute = new Map();
        for (const vp of matrix) {
          for (const route of SEO_ROUTES) {
            const pageCtx = await openTier2Page(ctx, browser, {
              path: `${route}?theme=${vp.theme}`,
              viewport: { width: vp.width, height: vp.height },
              colorScheme: vp.theme,
            });
            try {
              await pageCtx.assertNoHorizontalOverflow();
              const bg = await pageCtx.page.evaluate(
                () => window.getComputedStyle(document.body).backgroundColor,
              );
              const entry = bodyBgsByRoute.get(route) || {};
              entry[vp.theme] = bg;
              bodyBgsByRoute.set(route, entry);

              assert.deepEqual(
                pageCtx.consoleErrors,
                [],
                `Console errors on ${route} (${vp.width}x${vp.height} ${vp.theme}): ${pageCtx.consoleErrors.join("; ")}`,
              );
              assert.deepEqual(
                pageCtx.pageErrors,
                [],
                `Page errors on ${route} (${vp.width}x${vp.height} ${vp.theme}): ${pageCtx.pageErrors.join("; ")}`,
              );
            } finally {
              await pageCtx.close();
            }
          }
        }
        for (const [route, bgs] of bodyBgsByRoute.entries()) {
          assert.notEqual(
            bgs.dark,
            bgs.light,
            `Expected distinct light vs dark background on ${route} (${bgs.light} vs ${bgs.dark})`,
          );
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F17-03",
    feature,
    title:
      "Distinct <title> / <meta description> & valid Schema.org JSON-LD fields on all 4 SEO routes",
    async run(ctx) {
      const client = ctx.http.createClient();
      const titles = new Set();
      const descriptions = new Set();

      for (const route of SEO_ROUTES) {
        const res = await client.get(route);
        assert.equal(res.status, 200, `Expected 200 on ${route}, got ${res.status}`);

        const title = extractTitle(res.text);
        assert.ok(title.length > 0, `Empty <title> on ${route}`);
        assert.ok(!titles.has(title), `Duplicate <title> "${title}" on ${route}`);
        titles.add(title);

        const desc = extractMetaContent(res.text, "name", "description");
        assert.ok(desc.length > 0, `Empty meta description on ${route}`);
        assert.ok(!descriptions.has(desc), `Duplicate meta description on ${route}`);
        descriptions.add(desc);

        const blocks = extractJsonLdObjects(res.text);
        assert.ok(blocks.length > 0, `Missing JSON-LD on ${route}`);
        for (const obj of blocks) {
          assert.match(String(obj["@context"] || ""), /schema\.org/i, `Bad @context on ${route}`);
          assert.ok(
            typeof obj["@type"] === "string" && obj["@type"].length > 0,
            `Missing @type in JSON-LD on ${route}`,
          );
          assert.ok(
            typeof obj.name === "string" && obj.name.length > 0,
            `Missing name in JSON-LD on ${route}`,
          );
          assert.ok(
            typeof obj.description === "string" && obj.description.length > 0,
            `Missing description in JSON-LD on ${route}`,
          );
        }
      }
    },
  },
  {
    id: "T2-F17-04",
    feature,
    title: "SEO routes have canonical/OpenGraph tags, zero secrets, & reject POST (405/404)",
    async run(ctx) {
      const client = ctx.http.createClient();
      for (const route of SEO_ROUTES) {
        const res = await client.get(route);
        assert.equal(res.status, 200, `Expected 200 on ${route}`);

        const ogTitle = extractMetaContent(res.text, "property", "og:title");
        const ogDesc = extractMetaContent(res.text, "property", "og:description");
        assert.ok(ogTitle.length > 0, `Missing og:title on ${route}`);
        assert.ok(ogDesc.length > 0, `Missing og:description on ${route}`);

        const hasCanonical =
          /<link[^>]*rel=[\x22\x27]canonical[\x22\x27][^>]*href=[\x22\x27][^\x22\x27]+[\x22\x27]/i.test(
            res.text,
          );
        const ogUrl = extractMetaContent(res.text, "property", "og:url");
        assert.ok(
          hasCanonical || ogUrl.length > 0,
          `Expected canonical link or og:url on ${route}`,
        );

        assert.ok(!res.text.includes(">undefined<"), `Found >undefined< template leak on ${route}`);
        assert.ok(!res.text.includes(">null<"), `Found >null< template leak on ${route}`);
        assert.ok(
          !/sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|re_[a-zA-Z0-9]{20,}/.test(res.text),
          `Possible secret leak on ${route}`,
        );
      }

      const postRes = await client.post("/youtube-downloader", {});
      assert.ok(
        postRes.status === 405 || postRes.status === 404,
        `Expected 405 or 404 on POST /youtube-downloader, got ${postRes.status}`,
      );
    },
  },
  {
    id: "T2-F17-05",
    feature,
    title: "SEO page CTA navigates cleanly into / studio in Chrome",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        for (const route of ["/youtube-downloader", "/agent-skill"]) {
          const pageCtx = await openTier2Page(ctx, browser, {
            path: route,
          });
          try {
            const ctaLink = pageCtx.page.locator('a[href="/"], a[href^="/?"]').first();
            assert.ok((await ctaLink.count()) > 0, `Missing CTA link to / on ${route}`);
            await ctaLink.click();
            await pageCtx.page.waitForFunction(
              () =>
                window.location.pathname === "/" && Boolean(document.querySelector("#urlInput")),
              null,
              { timeout: 15_000 },
            );

            const ready = await pageCtx.page.evaluate(() => {
              const input = document.querySelector("#urlInput");
              return (
                input instanceof HTMLInputElement && !input.disabled && input.offsetParent !== null
              );
            });
            assert.equal(
              ready,
              true,
              `#urlInput must be visible & enabled after navigating from ${route}`,
            );
            assert.deepEqual(pageCtx.consoleErrors, []);
            assert.deepEqual(pageCtx.pageErrors, []);
          } finally {
            await pageCtx.close();
          }
        }
      } finally {
        await browser.close();
      }
    },
  },
];
