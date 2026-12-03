import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  extractMcpToolPayload,
  getErrorCode,
  initMcpSession,
  isJobCreatedStatus,
  openTier3Page,
  probeAndCreateJob,
  resetGuestQuotaForTest,
  safeDeleteJob,
  waitForJobCompleted,
} from "./_helpers.mjs";

export const tests = [
  {
    id: "T3-01",
    feature: "F1+F9",
    title: "/api/health & window.__CONFIG__ mode parity vs PUBLIC_MODE auth/Turnstile enforcement",
    tags: ["pairwise", "config", "auth", "turnstile"],
    async run(ctx) {
      const client = ctx.http.createClient();

      const healthRes = await client.get("/api/health");
      assert.equal(healthRes.status, 200, `Expected 200 from /api/health, got ${healthRes.status}`);
      assert.equal(healthRes.data?.ok, true, "Expected ok === true");
      assert.equal(healthRes.data?.db, "ok", `Expected db === "ok", got ${healthRes.data?.db}`);
      assert.equal(
        healthRes.data?.mode,
        ctx.publicMode ? "public" : "self-host",
        `Expected mode parity with ctx.publicMode=${ctx.publicMode}`,
      );
      assert.equal(
        healthRes.data?.deliveryMode,
        ctx.deliveryMode,
        `Expected deliveryMode parity with ctx.deliveryMode=${ctx.deliveryMode}`,
      );

      const ssrRes = await client.get("/");
      assert.equal(ssrRes.status, 200, `Expected 200 from GET /, got ${ssrRes.status}`);
      const forbiddenTokens = [
        process.env.BETTER_AUTH_SECRET,
        process.env.DOWNLOAD_HMAC_SECRET,
        process.env.TURNSTILE_SECRET_KEY,
        process.env.RESEND_API_KEY,
        process.env.R2_SECRET_ACCESS_KEY,
        "test_secret_",
        "test_hmac_secret_",
        "NEXT_PUBLIC_BETTER_AUTH_SECRET",
        "NEXT_PUBLIC_DOWNLOAD_HMAC_SECRET",
      ].filter((v) => typeof v === "string" && v.length > 0);
      for (const secret of forbiddenTokens) {
        assert.ok(!ssrRes.text.includes(secret), `Secret token leaked in SSR HTML: ${secret}`);
      }

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier3Page(ctx, browser, {
          path: "/",
        });
        try {
          const cfg = await pageCtx.page.evaluate(() => window.__CONFIG__);
          assert.ok(cfg && typeof cfg === "object", "window.__CONFIG__ must be defined");
          assert.equal(cfg.publicMode, ctx.publicMode, "window.__CONFIG__.publicMode mismatch");
          assert.equal(
            cfg.deliveryMode,
            ctx.deliveryMode,
            "window.__CONFIG__.deliveryMode mismatch",
          );
          assert.ok(
            typeof cfg.githubStarRepo === "string" && cfg.githubStarRepo.length > 0,
            "window.__CONFIG__.githubStarRepo must be non-empty",
          );
          assert.ok(
            typeof cfg.xHandle === "string" && cfg.xHandle.length > 0,
            "window.__CONFIG__.xHandle must be non-empty",
          );
          for (const secretKey of [
            "turnstileSecretKey",
            "hmacSecret",
            "downloadHmacSecret",
            "authSecret",
            "betterAuthSecret",
            "resendApiKey",
            "databaseUrl",
            "r2SecretAccessKey",
            "extractorProxyUrl",
          ]) {
            assert.equal(
              Object.hasOwn(cfg, secretKey),
              false,
              `Secret key "${secretKey}" exposed on window.__CONFIG__`,
            );
          }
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

      const unauthSummary = await client.get("/api/account/summary");
      assert.ok(
        unauthSummary.status === 401 ||
          (unauthSummary.status === 200 &&
            unauthSummary.data?.authenticated === false &&
            unauthSummary.data?.user === null),
        `Unauthenticated /api/account/summary must return 401 or guest summary { authenticated: false, user: null }, got ${unauthSummary.status}: ${unauthSummary.text}`,
      );

      const probeNoToken = await client.post("/api/probe", {
        url: `${ctx.fixture.baseUrl}/watch/with-subs`,
      });
      if (ctx.publicMode) {
        assert.equal(
          probeNoToken.status,
          403,
          `Expected 403 TURNSTILE_FAILED in PUBLIC_MODE=true, got ${probeNoToken.status}`,
        );
        assert.equal(getErrorCode(probeNoToken), "TURNSTILE_FAILED");
      } else {
        assert.equal(
          probeNoToken.status,
          200,
          `Expected 200 without Turnstile in PUBLIC_MODE=false, got ${probeNoToken.status}`,
        );
      }
    },
  },
  {
    id: "T3-02",
    feature: "F2+F3",
    title: "Messy share-text distillation into SSRF 3xx traps & non-HTTP schemes rejected",
    tags: ["pairwise", "distill", "ssrf"],
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const beforeRows = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      const countBefore = Number(beforeRows[0]?.cnt ?? 0);

      const ssrfHttpTargets = [
        `${ctx.fixture.baseUrl}/ssrf/redirect-loopback`,
        `${ctx.fixture.baseUrl}/ssrf/redirect-metadata`,
        `${ctx.fixture.baseUrl}/ssrf/redirect-tailscale`,
        "http://169.254.169.254/latest/meta-data/",
        "http://100.64.0.1/",
      ];

      for (const target of ssrfHttpTargets) {
        const messy = `【分享】${target}），快看`;
        const probeRes = await client.post("/api/probe", { url: messy, ...turnstile });
        assert.equal(
          probeRes.status,
          403,
          `Expected 403 SSRF_BLOCKED on /api/probe for ${target}, got ${probeRes.status}: ${probeRes.text}`,
        );
        assert.equal(getErrorCode(probeRes), "SSRF_BLOCKED");

        const txRes = await client.post("/api/transcript", { url: messy, ...turnstile });
        assert.equal(
          txRes.status,
          403,
          `Expected 403 SSRF_BLOCKED on /api/transcript for ${target}, got ${txRes.status}`,
        );
        assert.equal(getErrorCode(txRes), "SSRF_BLOCKED");

        const jobRes = await client.post("/api/jobs", {
          url: messy,
          mode: "video",
          quality: "720p",
          formatId: "best",
          ...turnstile,
        });
        assert.equal(
          jobRes.status,
          403,
          `Expected 403 SSRF_BLOCKED on /api/jobs for ${target}, got ${jobRes.status}`,
        );
        assert.equal(getErrorCode(jobRes), "SSRF_BLOCKED");
      }

      const fileMessy = "【分享】file:///etc/passwd），快看";
      for (const { ep, payload } of [
        { ep: "/api/probe", payload: { url: fileMessy, ...turnstile } },
        { ep: "/api/transcript", payload: { url: fileMessy, ...turnstile } },
        {
          ep: "/api/jobs",
          payload: {
            url: fileMessy,
            mode: "video",
            quality: "720p",
            formatId: "best",
            ...turnstile,
          },
        },
      ]) {
        const res = await client.post(ep, payload);
        assert.ok(
          res.status === 400 || res.status === 403,
          `Expected 400/403 on ${ep} for file:// scheme, got ${res.status}: ${res.text}`,
        );
        assert.ok(
          ["INVALID_URL", "SSRF_BLOCKED"].includes(getErrorCode(res)),
          `Expected INVALID_URL or SSRF_BLOCKED on ${ep}, got ${res.text}`,
        );
      }

      const afterRows = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      const countAfter = Number(afterRows[0]?.cnt ?? 0);
      assert.equal(countAfter, countBefore, "Rejected SSRF share texts must create 0 rows in jobs");

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier3Page(ctx, browser, {
          path: "/",
        });
        try {
          const metadataUrl = "http://169.254.169.254/latest/meta-data/";
          const messyBrowserShare = `7.12 复制打开 ${metadataUrl}），快看！`;

          await pageCtx.pasteText(messyBrowserShare);
          await pageCtx.page.waitForFunction(
            (expected) => {
              const input = document.querySelector("#urlInput");
              return input instanceof HTMLInputElement && input.value === expected;
            },
            metadataUrl,
            { timeout: 5_000 },
          );

          await pageCtx.page.waitForTimeout(400);
          const uiState = await pageCtx.page.evaluate(() => {
            const input = document.querySelector("#urlInput");
            const stage = document.querySelector("#mediaStage");
            return {
              inputValue: input instanceof HTMLInputElement ? input.value : "",
              stageHidden: stage instanceof HTMLElement ? stage.hidden : true,
            };
          });
          assert.equal(uiState.inputValue, metadataUrl);
          assert.equal(
            uiState.stageHidden,
            true,
            "#mediaStage must stay hidden when distilled URL is blocked by SSRF guard",
          );
          const nonHttpErrors = pageCtx.consoleErrors.filter((e) => !e.includes("403"));
          assert.deepEqual(
            nonHttpErrors,
            [],
            `Unexpected console errors: ${nonHttpErrors.join("; ")}`,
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
    id: "T3-03",
    feature: "F2+F5",
    title:
      "Messy CJK share-text distillation -> /api/probe -> HLS/redirect-safe download + ffprobe",
    tags: ["pairwise", "distill", "probe", "hls", "ffprobe"],
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      const hlsClean = `${ctx.fixture.baseUrl}/hls/master.m3u8`;
      const hlsMessy = `【高清回放】\n复制链接打开 ${hlsClean}）。\n#tag`;
      const redirUrl = `${ctx.fixture.baseUrl}/watch/redirect-safe`;
      const redirMessy = `7.12 复制打开，看看【测试】\n${redirUrl}）。\n#tag`;

      const scratchDir = path.join(ctx.env.projectRoot, ".data-tmp", "tier3-scratch");
      fs.mkdirSync(scratchDir, { recursive: true });
      const tmpMp4 = path.join(scratchDir, `t3-03-${Date.now()}.mp4`);
      let created = null;

      try {
        const redirProbe = await client.post("/api/probe", { url: redirMessy, ...turnstile });
        assert.equal(
          redirProbe.status,
          200,
          `Redirect-safe messy probe failed: ${redirProbe.status} ${redirProbe.text}`,
        );
        assert.equal(
          redirProbe.data?.cleanUrl,
          `${ctx.fixture.baseUrl}/watch/with-subs`,
          `Expected cleanUrl to resolve redirect-safe to /watch/with-subs, got ${redirProbe.data?.cleanUrl}`,
        );

        const hlsProbe = await client.post("/api/probe", { url: hlsMessy, ...turnstile });
        assert.equal(
          hlsProbe.status,
          200,
          `HLS messy probe failed: ${hlsProbe.status} ${hlsProbe.text}`,
        );
        assert.equal(
          hlsProbe.data?.cleanUrl,
          hlsClean,
          `Expected cleanUrl=${hlsClean}, got ${hlsProbe.data?.cleanUrl}`,
        );

        const opt720 =
          hlsProbe.data?.options?.video?.find((o) =>
            String(o.id || o.quality || o.name)
              .toLowerCase()
              .includes("720"),
          ) || hlsProbe.data?.options?.video?.[0];
        const formatId = opt720?.id || opt720?.formatId || "720p_mp4";

        created = await probeAndCreateJob(ctx, client, {
          url: hlsMessy,
          mode: "video",
          quality: "720p",
          formatId,
        });
        assert.ok(
          isJobCreatedStatus(created.jobRes.status),
          `Expected 200/201/202 creating job from messy HLS share text, got ${created.jobRes.status}: ${created.jobRes.text}`,
        );

        const done = await waitForJobCompleted(client, created.jobId, {
          jobToken: created.jobToken,
          eventsUrl: created.eventsUrl,
        });
        const dl = await client.downloadRange(done.downloadUrl);
        assert.equal(dl.status, 200, `Expected 200 downloading HLS artifact, got ${dl.status}`);
        assert.ok(dl.length > 0, "Expected non-empty downloaded MP4");

        fs.writeFileSync(tmpMp4, dl.buffer);
        const ff = await ctx.helpers.probeMediaFile(tmpMp4);
        const vStream = ff.streams.find((s) => s.codec_type === "video");
        const aStream = ff.streams.find((s) => s.codec_type === "audio");
        assert.equal(
          vStream?.codec_name,
          "h264",
          `Expected h264 video, got ${vStream?.codec_name}`,
        );
        assert.equal(aStream?.codec_name, "aac", `Expected aac audio, got ${aStream?.codec_name}`);
      } finally {
        fs.rmSync(tmpMp4, { force: true });
        await safeDeleteJob(client, created?.jobId, created?.jobToken);
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T3-04",
    feature: "F2+F6",
    title: "Messy share-text distillation -> /api/transcript (zh-CN, Markdown & SRT, 0 credits)",
    tags: ["pairwise", "distill", "transcript", "credits"],
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
      const preBal = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(
        preBal.balance,
        13,
        `Expected initial balance 13 (dailyLimit 8 + bonusCredits 5), got ${preBal.balance}`,
      );

      const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
      const messyShare = `4.82 复制打开抖音，看看【字幕测试】\n${targetUrl}），复制此链接！\n#字幕`;

      const mdRes = await user.client.post("/api/transcript", {
        url: messyShare,
        lang: "zh-CN",
      });
      assert.equal(
        mdRes.status,
        200,
        `Expected 200 for zh-CN Markdown transcript, got ${mdRes.status}: ${mdRes.text}`,
      );
      assert.ok(
        mdRes.data?.markdown?.includes("欢迎使用 Cinepull"),
        `Expected Chinese cue text in markdown, got: ${mdRes.data?.markdown}`,
      );
      assert.ok(!mdRes.data.markdown.includes("WEBVTT"), "Markdown must strip WEBVTT header");
      assert.ok(!mdRes.data.markdown.includes("-->"), "Markdown must strip timestamp arrows");

      const srtRes = await user.client.post("/api/transcript", {
        url: messyShare,
        lang: "zh-CN",
        format: "srt",
      });
      assert.equal(
        srtRes.status,
        200,
        `Expected 200 for zh-CN SRT transcript, got ${srtRes.status}: ${srtRes.text}`,
      );
      assert.match(
        String(srtRes.data?.srt || ""),
        /\d{2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}/,
        `Expected valid SRT timestamps, got: ${srtRes.data?.srt}`,
      );

      const postBal = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(
        postBal.balance,
        13,
        `Transcript extraction must consume 0 credits (expected 13, got ${postBal.balance})`,
      );
      assert.equal(postBal.balance, preBal.balance, "Transcript extraction must consume 0 credits");
      const ledger = await ctx.db.getCreditLedger({ userId: user.userId });
      assert.equal(
        ledger.filter((r) => Number(r.delta) < 0).length,
        0,
        "Transcript extraction must create 0 debit ledger entries",
      );
    },
  },
  {
    id: "T3-05",
    feature: "F3+F18",
    title: "MCP tools (cinepull_probe, cinepull_transcript, cinepull_download) enforce SSRF guard",
    tags: ["pairwise", "ssrf", "mcp"],
    async run(ctx) {
      let client;
      let bearerToken;
      if (ctx.publicMode) {
        const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
        const key = await ctx.helpers.provisionApiKey({
          client: user.client,
          name: "t3-05-ssrf-mcp",
        });
        bearerToken = key.key;
        client = ctx.http.createClient({ bearerToken });
      } else {
        client = ctx.http.createClient();
      }

      const init = await initMcpSession(client, bearerToken);
      const beforeRows = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      const countBefore = Number(beforeRows[0]?.cnt ?? 0);

      const targets = [
        `${ctx.fixture.baseUrl}/ssrf/redirect-loopback`,
        `${ctx.fixture.baseUrl}/ssrf/redirect-chain-6`,
        "http://[::ffff:127.0.0.1]/",
        "http://100.64.0.1/",
      ];

      try {
        for (const target of targets) {
          for (const { toolName, args } of [
            { toolName: "cinepull_probe", args: { url: target } },
            { toolName: "cinepull_transcript", args: { url: target } },
            {
              toolName: "cinepull_download",
              args: { url: target, mode: "video", quality: "720p_mp4" },
            },
          ]) {
            const res = await client.mcpCall(
              "tools/call",
              { name: toolName, arguments: args },
              { sessionId: init.sessionId, bearerToken },
            );
            assert.equal(
              res.status,
              200,
              `Expected JSON-RPC 200 envelope on ${toolName}(${target}), got ${res.status}`,
            );
            const isErr = res.rpc?.result?.isError === true || Boolean(res.rpc?.error);
            assert.equal(
              isErr,
              true,
              `Expected MCP error for SSRF target ${target} on ${toolName}, got: ${res.text}`,
            );
            const txt =
              res.text + (res.rpc?.result ? JSON.stringify(extractMcpToolPayload(res.rpc)) : "");
            assert.ok(
              txt.includes("SSRF_BLOCKED") || txt.toLowerCase().includes("ssrf"),
              `Expected SSRF_BLOCKED message on ${toolName}(${target}), got: ${txt}`,
            );
          }
        }
      } finally {
        await client
          .del("/api/mcp", {
            bearerToken,
            headers: init.sessionId ? { "mcp-session-id": init.sessionId } : {},
          })
          .catch(() => {});
      }

      const afterRows = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      const countAfter = Number(afterRows[0]?.cnt ?? 0);
      assert.equal(
        countAfter,
        countBefore,
        "SSRF-rejected MCP tool calls must leave 0 rows in jobs",
      );
    },
  },
];
