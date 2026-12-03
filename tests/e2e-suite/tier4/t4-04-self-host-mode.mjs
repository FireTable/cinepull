import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  createCompletedJobViaApi,
  makeScratchDir,
  openTier4Page,
  waitForCtaDone,
  waitForStageOpen,
  withModeServer,
} from "./_helpers.mjs";

export const tests = [
  {
    id: "T4-04",
    feature: "T4",
    tags: ["F1", "F5", "F7", "F9", "F15", "F18"],
    title: "Zero-config self-host mode (PUBLIC_MODE=false): guest HLS/4K & unauth MCP",
    async run(ctx) {
      await withModeServer(ctx, false, async (shCtx) => {
        const scratchDir = makeScratchDir(shCtx);
        const tmp4k = path.join(scratchDir, `t4-04-4k-${Date.now()}.mp4`);
        let browser = null;
        let pageCtx = null;
        let apiJob = null;
        let mcpSessionId = null;

        try {
          const guestClient = shCtx.http.createClient();
          const health = await guestClient.get("/api/health");
          assert.equal(health.status, 200);
          assert.equal(
            health.data?.mode,
            "self-host",
            `Expected mode="self-host", got ${health.text}`,
          );

          // 1. Browser guest HLS flow (no login, no Turnstile mock)
          browser = await shCtx.browser.launchBrowser();
          pageCtx = await openTier4Page(shCtx, browser, {
            path: "/?lang=en",
            viewport: { width: 1440, height: 900 },
          });

          const cfg = await pageCtx.page.evaluate(() => window.__CONFIG__);
          assert.equal(
            cfg?.publicMode,
            false,
            `Expected window.__CONFIG__.publicMode === false, got ${JSON.stringify(cfg)}`,
          );

          const hlsUrl = `${shCtx.fixture.baseUrl}/hls/master.m3u8?t4_sh_hls=${Date.now()}`;
          await pageCtx.pasteText(hlsUrl);
          await waitForStageOpen(pageCtx);

          await pageCtx.page.locator("#pullCta").click();
          await waitForCtaDone(pageCtx, 30_000);

          await pageCtx.page.locator("#deleteJobBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && stage.hidden;
          });

          assert.deepEqual(
            pageCtx.consoleErrors,
            [],
            `Console errors: ${pageCtx.consoleErrors.join("; ")}`,
          );
          assert.deepEqual(pageCtx.pageErrors, [], `Page errors: ${pageCtx.pageErrors.join("; ")}`);
          await pageCtx.close();
          pageCtx = null;
          await browser.close();
          browser = null;

          // 2. Unauthenticated guest 4K download via API without Turnstile or quota deduction
          const url4k = `${shCtx.fixture.baseUrl}/media/sample-4k.mp4?t4_sh_4k=${Date.now()}`;
          apiJob = await createCompletedJobViaApi(shCtx, guestClient, {
            url: url4k,
            mode: "video",
            quality: "4k",
          });
          const dlRes = await guestClient.downloadRange(apiJob.downloadUrl);
          assert.equal(dlRes.status, 200, `Expected 200 downloading guest 4K in self-host mode`);
          fs.writeFileSync(tmp4k, dlRes.buffer);
          const ff = await shCtx.helpers.probeMediaFile(tmp4k);
          const vStream = ff.streams.find((s) => s.codec_type === "video");
          assert.equal(vStream?.width, 3840);
          assert.equal(vStream?.height, 2160);

          const delRes = await guestClient.del(`/api/jobs/${apiJob.jobId}`, {
            jobToken: apiJob.jobToken,
          });
          assert.equal(delRes.status, 200);
          apiJob = null;

          // 3. Unauthenticated MCP works in self-host mode
          const mcpClient = shCtx.http.createClient();
          const initRes = await mcpClient.mcpCall("initialize", {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "t4-selfhost-mcp", version: "1.0.0" },
          });
          assert.equal(initRes.status, 200, `Unauth MCP initialize failed: ${initRes.status}`);
          mcpSessionId = initRes.sessionId;

          const listRes = await mcpClient.mcpCall("tools/list", {}, { sessionId: mcpSessionId });
          assert.equal(listRes.status, 200);
          assert.equal((listRes.rpc?.result?.tools || []).length, 4);

          const probeRes = await mcpClient.mcpCall(
            "tools/call",
            {
              name: "cinepull_probe",
              arguments: { url: `${shCtx.fixture.baseUrl}/watch/with-subs` },
            },
            { sessionId: mcpSessionId },
          );
          assert.equal(probeRes.status, 200);
          assert.notEqual(probeRes.rpc?.result?.isError, true);
        } finally {
          fs.rmSync(tmp4k, { force: true });
          if (apiJob) {
            const c = shCtx.http.createClient();
            await c.del(`/api/jobs/${apiJob.jobId}`, { jobToken: apiJob.jobToken }).catch(() => {});
          }
          if (mcpSessionId) {
            const c = shCtx.http.createClient();
            await c
              .del("/api/mcp", { headers: { "mcp-session-id": mcpSessionId } })
              .catch(() => {});
          }
          if (pageCtx) await pageCtx.close().catch(() => {});
          if (browser) await browser.close().catch(() => {});
        }
      });
    },
  },
];
