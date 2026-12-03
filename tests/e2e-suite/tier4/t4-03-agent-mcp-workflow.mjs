import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  extractMcpToolPayload,
  makeScratchDir,
  openTier4Page,
  signInViaDialog,
} from "./_helpers.mjs";

export const tests = [
  {
    id: "T4-03",
    feature: "T4",
    tags: ["F5", "F6", "F7", "F10", "F11", "F18", "F19"],
    title: "AI Agent discovery, cp_live_ key UI, Streamable HTTP MCP workflow & download_logs",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 20 });
      const apiKey = await ctx.helpers.provisionApiKey({
        client: user.client,
        name: "t4-03-mcp-agent",
      });
      const scratchDir = makeScratchDir(ctx);
      const tmpMp4 = path.join(scratchDir, `t4-03-mcp-${Date.now()}.mp4`);

      let browser = null;
      let pageCtx = null;
      let jobId = null;
      let sessionId = null;

      try {
        // 1. Verify cp_live_ prefix, /api/mcp, and curl snippet in #panelAgent UI
        browser = await ctx.browser.launchBrowser();
        pageCtx = await openTier4Page(ctx, browser, {
          path: "/?lang=en",
          viewport: { width: 1440, height: 900 },
        });
        await signInViaDialog(pageCtx, user);

        const agentTab = pageCtx.page
          .locator('.u-tab[data-tab="agent"], .u-tab[data-panel="agent"], .u-tab:has-text("Agent")')
          .first();
        await agentTab.click();
        await pageCtx.page.waitForFunction(() => {
          const panel = document.querySelector("#panelAgent");
          return panel instanceof HTMLElement && !panel.hidden;
        });

        const panelText = (await pageCtx.page.locator("#panelAgent").textContent()) || "";
        assert.ok(panelText.includes("cp_live_"), `Expected cp_live_ in #panelAgent: ${panelText}`);
        assert.ok(panelText.includes("/api/mcp"), `Expected /api/mcp in #panelAgent: ${panelText}`);
        assert.ok(panelText.includes("curl"), `Expected curl snippet in #panelAgent: ${panelText}`);

        await pageCtx.close();
        pageCtx = null;
        await browser.close();
        browser = null;

        // 2. Agent discovery endpoints
        const anonClient = ctx.http.createClient();
        const wellKnown = await anonClient.get("/.well-known/mcp.json", { omitCookies: true });
        assert.equal(wellKnown.status, 200, `GET /.well-known/mcp.json -> ${wellKnown.status}`);
        assert.ok(wellKnown.text.includes("/api/mcp"), "Discovery card missing /api/mcp");
        for (const toolName of [
          "cinepull_probe",
          "cinepull_download",
          "cinepull_transcript",
          "cinepull_job_status",
        ]) {
          assert.ok(wellKnown.text.includes(toolName), `Discovery card missing ${toolName}`);
        }

        const llmsTxt = await anonClient.get("/llms.txt", { omitCookies: true });
        assert.equal(llmsTxt.status, 200, `GET /llms.txt -> ${llmsTxt.status}`);
        assert.ok(llmsTxt.text.includes("/api/mcp"), "/llms.txt missing /api/mcp");
        assert.ok(llmsTxt.text.includes("SKILL.md"), "/llms.txt missing SKILL.md");

        const openApi = await anonClient.get("/openapi.json", { omitCookies: true });
        assert.equal(openApi.status, 200, `GET /openapi.json -> ${openApi.status}`);
        assert.ok(
          String(openApi.data?.openapi || "").startsWith("3.1"),
          `Expected OpenAPI 3.1, got ${openApi.data?.openapi}`,
        );

        // 3. Streamable HTTP MCP workflow with Bearer cp_live_...
        const mcpClient = ctx.http.createClient({ bearerToken: apiKey.key });
        const initRes = await mcpClient.mcpCall(
          "initialize",
          {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "t4-agent", version: "1.0.0" },
          },
          { bearerToken: apiKey.key },
        );
        assert.equal(
          initRes.status,
          200,
          `MCP initialize failed: ${initRes.status} ${initRes.text}`,
        );
        sessionId = initRes.sessionId;
        assert.equal(String(initRes.rpc?.result?.serverInfo?.name || "").toLowerCase(), "cinepull");

        const listRes = await mcpClient.mcpCall(
          "tools/list",
          {},
          { sessionId, bearerToken: apiKey.key },
        );
        assert.equal(listRes.status, 200);
        const toolNames = (listRes.rpc?.result?.tools || []).map((t) => t.name).sort();
        assert.deepEqual(toolNames, [
          "cinepull_download",
          "cinepull_job_status",
          "cinepull_probe",
          "cinepull_transcript",
        ]);

        const probeRes = await mcpClient.mcpCall(
          "tools/call",
          {
            name: "cinepull_probe",
            arguments: { url: `${ctx.fixture.baseUrl}/watch/with-subs` },
          },
          { sessionId, bearerToken: apiKey.key },
        );
        assert.equal(probeRes.status, 200);
        assert.notEqual(probeRes.rpc?.result?.isError, true, `probe error: ${probeRes.text}`);
        const probePayload = extractMcpToolPayload(probeRes.rpc);
        assert.ok(probePayload.title, "Expected title in cinepull_probe result");
        assert.ok(probePayload.options?.video?.length > 0, "Expected video options in probe");

        const beforeTxBal = await ctx.db.getUserCreditBalance(user.userId);
        const txRes = await mcpClient.mcpCall(
          "tools/call",
          {
            name: "cinepull_transcript",
            arguments: { url: `${ctx.fixture.baseUrl}/watch/with-subs` },
          },
          { sessionId, bearerToken: apiKey.key },
        );
        assert.equal(txRes.status, 200);
        assert.notEqual(txRes.rpc?.result?.isError, true, `transcript error: ${txRes.text}`);
        const txPayload = extractMcpToolPayload(txRes.rpc);
        const md = txPayload.markdown || txPayload.text || "";
        assert.ok(
          md.includes("Cinepull deterministic test fixture") || md.includes("离线确定性测试样例"),
          `Expected transcript cue text, got ${JSON.stringify(txPayload)}`,
        );
        const afterTxBal = await ctx.db.getUserCreditBalance(user.userId);
        assert.equal(
          afterTxBal.balance,
          beforeTxBal.balance,
          "cinepull_transcript must charge 0 credits",
        );

        const dlStart = await mcpClient.mcpCall(
          "tools/call",
          {
            name: "cinepull_download",
            arguments: {
              url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t4_mcp=${Date.now()}`,
              mode: "video",
              quality: "720p_mp4",
            },
          },
          { sessionId, bearerToken: apiKey.key },
        );
        assert.equal(dlStart.status, 200);
        assert.notEqual(
          dlStart.rpc?.result?.isError,
          true,
          `download start error: ${dlStart.text}`,
        );
        const started = extractMcpToolPayload(dlStart.rpc);
        jobId = started.jobId;
        assert.ok(jobId, `Expected jobId from cinepull_download, got ${dlStart.text}`);

        let statusPayload = started;
        for (let i = 0; i < 40; i++) {
          if (statusPayload.status === "completed" && statusPayload.downloadUrl) break;
          await new Promise((r) => setTimeout(r, 300));
          const poll = await mcpClient.mcpCall(
            "tools/call",
            { name: "cinepull_job_status", arguments: { jobId } },
            { sessionId, bearerToken: apiKey.key },
          );
          assert.equal(poll.status, 200);
          statusPayload = extractMcpToolPayload(poll.rpc);
          assert.notEqual(
            statusPayload.status,
            "failed",
            `MCP download failed: ${JSON.stringify(statusPayload)}`,
          );
        }
        assert.equal(statusPayload.status, "completed", "MCP job did not reach completed");
        assert.ok(statusPayload.downloadUrl, "MCP completed job missing downloadUrl");

        const fileRes = await mcpClient.downloadRange(statusPayload.downloadUrl, {
          omitCookies: true,
        });
        assert.equal(
          fileRes.status,
          200,
          `Expected 200 downloading signed file, got ${fileRes.status}`,
        );
        fs.writeFileSync(tmpMp4, fileRes.buffer);
        const ff = await ctx.helpers.probeMediaFile(tmpMp4);
        const vStream = ff.streams.find((s) => s.codec_type === "video");
        const aStream = ff.streams.find((s) => s.codec_type === "audio");
        assert.equal(vStream?.width, 1280);
        assert.equal(vStream?.height, 720);
        assert.equal(vStream?.codec_name, "h264");
        assert.equal(aStream?.codec_name, "aac");

        const logs = await ctx.db.getDownloadLogs({ jobId });
        assert.ok(logs.length > 0, "Expected download_logs row for MCP job");
        assert.equal(logs[0].source, "mcp", `Expected source="mcp", got ${logs[0].source}`);
        if (logs[0].api_key_id) {
          assert.equal(
            logs[0].api_key_id,
            apiKey.id,
            `Expected api_key_id=${apiKey.id}, got ${logs[0].api_key_id}`,
          );
        }
      } finally {
        fs.rmSync(tmpMp4, { force: true });
        if (jobId) {
          const cleanupClient = ctx.http.createClient({ bearerToken: apiKey.key });
          await cleanupClient.del(`/api/jobs/${jobId}`, { omitCookies: true }).catch(() => {});
        }
        if (sessionId) {
          const cleanupClient = ctx.http.createClient({ bearerToken: apiKey.key });
          await cleanupClient
            .del("/api/mcp", {
              omitCookies: true,
              headers: { "mcp-session-id": sessionId },
            })
            .catch(() => {});
        }
        if (pageCtx) await pageCtx.close().catch(() => {});
        if (browser) await browser.close().catch(() => {});
      }
    },
  },
];
