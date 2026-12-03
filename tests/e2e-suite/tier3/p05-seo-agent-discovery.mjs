import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  extractJsonLdObjects,
  extractMcpToolPayload,
  initMcpSession,
  openTier3Page,
  waitForTurnstileReady,
} from "./_helpers.mjs";

function collectStringValues(obj, acc = []) {
  if (typeof obj === "string") {
    acc.push(obj);
  } else if (Array.isArray(obj)) {
    for (const item of obj) collectStringValues(item, acc);
  } else if (obj && typeof obj === "object") {
    for (const val of Object.values(obj)) collectStringValues(val, acc);
  }
  return acc;
}

function discoverMcpEndpointPath(card) {
  const candidates = [
    card?.endpoint,
    card?.url,
    card?.mcpEndpoint,
    card?.transport?.endpoint,
    card?.transport?.url,
    ...collectStringValues(card),
  ].filter((v) => typeof v === "string" && v.includes("/api/mcp"));

  assert.ok(candidates.length > 0, `No /api/mcp endpoint found in /.well-known/mcp.json`);
  const raw = candidates[0].trim();
  if (/^https?:\/\//i.test(raw)) {
    return new URL(raw).pathname;
  }
  return raw.startsWith("/") ? raw : `/${raw}`;
}

export const tests = [
  {
    id: "T3-23",
    feature: "F2+F17",
    title:
      "SEO landing page (/douyin-downloader) -> CTA navigation -> Studio share-text distillation",
    tags: ["pairwise", "seo", "distill", "navigation"],
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier3Page(ctx, browser, {
          path: "/douyin-downloader",
          viewport: { width: 1440, height: 900 },
        });
        try {
          await pageCtx.assertNoHorizontalOverflow();

          const seoMeta = await pageCtx.page.evaluate(() => {
            const desc = document
              .querySelector('meta[name="description"]')
              ?.getAttribute("content");
            const ldBlocks = Array.from(
              document.querySelectorAll('script[type="application/ld+json"]'),
            ).map((el) => el.textContent || "");
            return {
              title: document.title,
              desc: desc || "",
              ldBlocks,
            };
          });

          assert.ok(
            /douyin|抖音/i.test(seoMeta.title),
            `Expected Douyin/抖音 in /douyin-downloader title, got "${seoMeta.title}"`,
          );
          assert.ok(seoMeta.desc.length > 10, "Expected non-empty meta description");
          assert.ok(seoMeta.ldBlocks.length > 0, "Expected JSON-LD block on /douyin-downloader");
          for (const raw of seoMeta.ldBlocks) {
            const parsed = JSON.parse(raw.trim());
            assert.ok(parsed && typeof parsed === "object");
          }

          const ctaLink = pageCtx.page.locator('a[href="/"], a[href^="/?"]').first();
          assert.ok((await ctaLink.count()) > 0, "Expected primary CTA link back to /");
          await Promise.all([
            pageCtx.page.waitForSelector("#urlInput", { state: "visible", timeout: 15_000 }),
            ctaLink.click(),
          ]);
          await waitForTurnstileReady(pageCtx);

          const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
          const messyDouyin = `4.82 复制打开抖音，看看【测试作品】！ ${targetUrl} 复制此链接，打开Dou音搜索，直接观看视频！`;
          await pageCtx.pasteText(messyDouyin);

          await pageCtx.page.waitForFunction(
            (expected) => {
              const input = document.querySelector("#urlInput");
              const stage = document.querySelector("#mediaStage");
              return (
                input instanceof HTMLInputElement &&
                input.value === expected &&
                stage instanceof HTMLElement &&
                !stage.hidden
              );
            },
            targetUrl,
            { timeout: 15_000 },
          );

          assert.deepEqual(
            pageCtx.consoleErrors,
            [],
            `Console errors: ${pageCtx.consoleErrors.join("; ")}`,
          );
          assert.deepEqual(pageCtx.pageErrors, [], `Page errors: ${pageCtx.pageErrors.join("; ")}`);
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T3-24",
    feature: "F17+F19",
    title:
      "/agent-skill SEO page cross-links cleanly to /llms.txt, /openapi.json, /.well-known/mcp.json, and SKILL.md",
    tags: ["pairwise", "seo", "discovery", "skill"],
    async run(ctx) {
      const client = ctx.http.createClient();

      const seoRes = await client.get("/agent-skill");
      assert.equal(seoRes.status, 200, `Expected 200 on /agent-skill, got ${seoRes.status}`);
      const jsonLd = extractJsonLdObjects(seoRes.text);
      assert.ok(jsonLd.length > 0, "Expected valid JSON-LD on /agent-skill");
      assert.ok(seoRes.text.includes("/api/mcp"), "/agent-skill must reference /api/mcp");
      assert.ok(seoRes.text.includes("/llms.txt"), "/agent-skill must reference /llms.txt");

      const llmsRes = await client.get("/llms.txt");
      assert.equal(llmsRes.status, 200, `Expected 200 on /llms.txt, got ${llmsRes.status}`);
      for (const expected of [
        "/api/mcp",
        "/api/probe",
        "/api/transcript",
        "/api/jobs",
        "SKILL.md",
      ]) {
        assert.ok(llmsRes.text.includes(expected), `/llms.txt missing ${expected}`);
      }

      const openapiRes = await client.get("/openapi.json");
      assert.equal(
        openapiRes.status,
        200,
        `Expected 200 on /openapi.json, got ${openapiRes.status}`,
      );
      assert.ok(
        String(openapiRes.data?.openapi || "").startsWith("3.1"),
        `Expected OpenAPI 3.1, got ${openapiRes.data?.openapi}`,
      );
      const paths = openapiRes.data?.paths || {};
      for (const apiPath of ["/api/probe", "/api/transcript", "/api/jobs"]) {
        assert.ok(Object.hasOwn(paths, apiPath), `/openapi.json missing path ${apiPath}`);
      }

      const mcpCardRes = await client.get("/.well-known/mcp.json");
      assert.equal(
        mcpCardRes.status,
        200,
        `Expected 200 on /.well-known/mcp.json, got ${mcpCardRes.status}`,
      );
      assert.ok(mcpCardRes.text.includes("/api/mcp"), "/.well-known/mcp.json missing /api/mcp");

      const skillPath = path.join(ctx.env.projectRoot, "skills", "cinepull", "SKILL.md");
      assert.equal(fs.existsSync(skillPath), true, `Missing ${skillPath}`);
      const skillMd = fs.readFileSync(skillPath, "utf8");
      assert.ok(skillMd.includes("/api/mcp"), "SKILL.md must reference /api/mcp");

      const expectedTools = [
        "cinepull_probe",
        "cinepull_download",
        "cinepull_transcript",
        "cinepull_job_status",
      ];
      for (const tool of expectedTools) {
        assert.ok(mcpCardRes.text.includes(tool), `/.well-known/mcp.json missing tool ${tool}`);
        assert.ok(skillMd.includes(tool), `SKILL.md missing tool ${tool}`);
      }
    },
  },
  {
    id: "T3-25",
    feature: "F18+F19",
    title:
      "Discovery-driven MCP execution (/.well-known/mcp.json -> initialize -> tools/list -> probe & transcript)",
    tags: ["pairwise", "discovery", "mcp"],
    async run(ctx) {
      const anonClient = ctx.http.createClient();
      const cardRes = await anonClient.get("/.well-known/mcp.json");
      assert.equal(cardRes.status, 200, `Expected 200 on /.well-known/mcp.json`);
      const card = cardRes.data;
      assert.ok(card && typeof card === "object", "Invalid JSON in /.well-known/mcp.json");

      const discoveredPath = discoverMcpEndpointPath(card);
      const declaredTools = Array.isArray(card.tools)
        ? card.tools
            .map((t) => (typeof t === "string" ? t : t?.name))
            .filter(Boolean)
            .sort()
        : ["cinepull_download", "cinepull_job_status", "cinepull_probe", "cinepull_transcript"];
      assert.equal(declaredTools.length, 4, `Expected 4 declared tools, got ${declaredTools}`);

      let mcpClient;
      let bearerToken;
      let user = null;
      if (ctx.publicMode) {
        user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
        const key = await ctx.helpers.provisionApiKey({
          client: user.client,
          name: "t3-25-discovery-mcp",
        });
        bearerToken = key.key;
        mcpClient = ctx.http.createClient({ bearerToken });
      } else {
        mcpClient = ctx.http.createClient();
      }

      const preBal = user ? await ctx.db.getUserCreditBalance(user.userId) : null;
      const init = await initMcpSession(mcpClient, bearerToken, discoveredPath);

      try {
        const listRes = await mcpClient.mcpCall(
          "tools/list",
          {},
          { sessionId: init.sessionId, bearerToken, path: discoveredPath },
        );
        assert.equal(listRes.status, 200, `tools/list failed: ${listRes.status}`);
        const liveToolNames = (listRes.rpc?.result?.tools || []).map((t) => t.name).sort();
        assert.deepEqual(
          liveToolNames,
          declaredTools,
          `MCP tools/list (${liveToolNames}) must match /.well-known/mcp.json (${declaredTools})`,
        );

        const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
        const probeCall = await mcpClient.mcpCall(
          "tools/call",
          { name: "cinepull_probe", arguments: { url: targetUrl } },
          { sessionId: init.sessionId, bearerToken, path: discoveredPath },
        );
        assert.equal(probeCall.status, 200);
        assert.notEqual(probeCall.rpc?.result?.isError, true, `Probe failed: ${probeCall.text}`);
        const probePayload = extractMcpToolPayload(probeCall.rpc);
        assert.ok(probePayload.title && probePayload.options?.video?.length > 0);

        const txCall = await mcpClient.mcpCall(
          "tools/call",
          { name: "cinepull_transcript", arguments: { url: targetUrl } },
          { sessionId: init.sessionId, bearerToken, path: discoveredPath },
        );
        assert.equal(txCall.status, 200);
        assert.notEqual(txCall.rpc?.result?.isError, true, `Transcript failed: ${txCall.text}`);
        const txPayload = extractMcpToolPayload(txCall.rpc);
        const md = txPayload.markdown || txPayload.text || "";
        assert.ok(
          md.includes("Cinepull deterministic test fixture") || md.includes("离线确定性测试样例"),
          `Expected transcript content, got ${JSON.stringify(txPayload)}`,
        );

        if (user && preBal) {
          const postBal = await ctx.db.getUserCreditBalance(user.userId);
          assert.equal(postBal.balance, preBal.balance, "Probe + transcript must charge 0 credits");
        }
      } finally {
        await mcpClient
          .del(discoveredPath, {
            bearerToken,
            headers: init.sessionId ? { "mcp-session-id": init.sessionId } : {},
          })
          .catch(() => {});
      }
    },
  },
];
