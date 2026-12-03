import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  extractMcpToolPayload,
  getErrorCode,
  initMcpSession,
  isJobCreatedStatus,
  probeAndCreateJob,
  resetGuestQuotaForTest,
  safeDeleteJob,
  waitForJobCompleted,
} from "./_helpers.mjs";

export const tests = [
  {
    id: "T3-12",
    feature: "F9+F10",
    title:
      "Email signup + Resend sink verification -> cp_live_... API key CRUD -> banned user blocks both session & key",
    tags: ["pairwise", "auth", "apikey", "ban"],
    async run(ctx) {
      ctx.fixture.clearEmailSinks();
      const client = ctx.http.createClient();
      const email = `t3-12-${crypto.randomUUID().slice(0, 8)}@cinepull.test`;
      const password = "Password123!";

      const signUp = await client.post("/api/auth/sign-up/email", {
        email,
        password,
        name: "T3 Auth Key User",
      });
      assert.ok(
        signUp.status >= 200 && signUp.status < 300,
        `Sign-up failed: ${signUp.status} ${signUp.text}`,
      );

      let captured = null;
      for (let i = 0; i < 20; i++) {
        captured = ctx.fixture.getEmailSinks().find((e) => e.to === email && e.verificationUrl);
        if (captured) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(captured?.verificationUrl, `Expected verification email in sink for ${email}`);

      const verifyRes = await client.get(captured.verificationUrl, { redirect: "manual" });
      assert.ok(
        verifyRes.status >= 300 && verifyRes.status < 400,
        `Expected 3xx redirect on verificationUrl, got ${verifyRes.status}`,
      );
      assert.ok(
        String(verifyRes.headers.location || "").includes("/login/verified"),
        `Expected redirect to /login/verified, got ${verifyRes.headers.location}`,
      );

      const sessRes = await client.get("/api/auth/get-session");
      assert.equal(sessRes.status, 200);
      assert.equal(sessRes.data?.user?.email, email);
      const userId = sessRes.data?.user?.id;
      assert.ok(userId, "Expected user.id in active session");

      const createdKey = await ctx.helpers.provisionApiKey({ client, name: "t3-12-key" });
      const apiClient = ctx.http.createClient({ bearerToken: createdKey.key });

      const summaryRes = await apiClient.get("/api/account/summary", { omitCookies: true });
      assert.equal(summaryRes.status, 200, `Bearer summary failed: ${summaryRes.status}`);
      assert.ok(
        !summaryRes.text.includes(createdKey.key),
        "Account summary must NEVER expose plaintext cp_live_ key",
      );

      const probeRes = await apiClient.post(
        "/api/probe",
        { url: `${ctx.fixture.baseUrl}/watch/with-subs` },
        { omitCookies: true },
      );
      assert.equal(probeRes.status, 200, `Bearer probe failed: ${probeRes.status}`);

      await ctx.db.setUserBanned(userId, true);

      const freshClient = ctx.http.createClient();
      const bannedSignIn = await freshClient.post("/api/auth/sign-in/email", {
        email,
        password,
      });
      assert.equal(
        bannedSignIn.status,
        403,
        `Expected 403 USER_BANNED on banned sign-in, got ${bannedSignIn.status}: ${bannedSignIn.text}`,
      );
      assert.ok(
        (getErrorCode(bannedSignIn) || bannedSignIn.text).includes("USER_BANNED"),
        `Expected USER_BANNED, got ${bannedSignIn.text}`,
      );

      const bannedBearerSummary = await apiClient.get("/api/account/summary", {
        omitCookies: true,
      });
      assert.ok(
        bannedBearerSummary.status === 401 || bannedBearerSummary.status === 403,
        `Banned user Bearer key must be rejected (401/403), got ${bannedBearerSummary.status}`,
      );
      const bannedBearerProbe = await apiClient.post(
        "/api/probe",
        { url: `${ctx.fixture.baseUrl}/watch/with-subs` },
        { omitCookies: true },
      );
      assert.ok(
        bannedBearerProbe.status === 401 || bannedBearerProbe.status === 403,
        `Banned user Bearer probe must be rejected (401/403), got ${bannedBearerProbe.status}`,
      );
    },
  },
  {
    id: "T3-13",
    feature: "F9+F11",
    title:
      "3-tier progression (Guest 720p -> Signed 1080p -> GitHub Star +30/20day/4K/conc=2 + X Follow +15)",
    tags: ["pairwise", "tiers", "missions", "credits"],
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const guestClient = ctx.http.createClient();
      const signedUser = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const ghToken = `gho_t3_13_${Date.now()}`;
      const starredUser = await ctx.helpers.provisionVerifiedUser({
        bonusCredits: 0,
        linkGithub: true,
        githubToken: ghToken,
      });

      const createdJobs = [];
      try {
        ctx.fixture.setGithubStarState(ghToken, false);
        const notStarred = await starredUser.client.post("/api/missions/github-star", {});
        assert.equal(
          notStarred.status,
          400,
          `Expected 400 NOT_STARRED, got ${notStarred.status}: ${notStarred.text}`,
        );
        assert.equal(getErrorCode(notStarred), "NOT_STARRED");

        ctx.fixture.setGithubStarState(ghToken, true);
        const starOk = await starredUser.client.post("/api/missions/github-star", {});
        assert.equal(
          starOk.status,
          200,
          `Expected 200 on github-star, got ${starOk.status}: ${starOk.text}`,
        );
        assert.equal(starOk.data?.creditsAwarded, 30);
        assert.equal(starOk.data?.maxQuality, "4k");

        const summaryAfterStar = await starredUser.client.get("/api/account/summary");
        assert.equal(summaryAfterStar.status, 200);
        assert.equal(
          summaryAfterStar.data?.dailyLimit,
          ctx.publicMode ? 20 : null,
          `Unexpected dailyLimit for publicMode=${ctx.publicMode}: ${summaryAfterStar.data?.dailyLimit}`,
        );
        assert.equal(summaryAfterStar.data?.maxConcurrency, 2);

        const xFollow = await starredUser.client.post("/api/missions/x-follow", {});
        assert.equal(xFollow.status, 200, `Expected 200 on x-follow, got ${xFollow.status}`);
        assert.equal(xFollow.data?.creditsAwarded, 15);

        const balAfterMissions = await ctx.db.getUserCreditBalance(starredUser.userId);
        assert.equal(
          balAfterMissions.balance,
          65,
          `Expected 20 daily + 30 star + 15 x_follow = 65 credits after missions, got ${balAfterMissions.balance}`,
        );

        const url4k = `${ctx.fixture.baseUrl}/media/sample-4k.mp4?t3_13_4k=${Date.now()}`;
        const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
        const probeRes = await starredUser.client.post("/api/probe", { url: url4k });
        assert.equal(probeRes.status, 200);
        const firstOpt = probeRes.data?.options?.video?.[0];
        const formatId = firstOpt?.id || firstOpt?.formatId || "4k_mp4";

        const guest4k = await guestClient.post("/api/jobs", {
          url: url4k,
          mode: "video",
          quality: "4k",
          formatId,
          ...turnstile,
        });
        const signed4k = await signedUser.client.post("/api/jobs", {
          url: url4k,
          mode: "video",
          quality: "4k",
          formatId,
        });
        const starred4k = await starredUser.client.post("/api/jobs", {
          url: url4k,
          mode: "video",
          quality: "4k",
          formatId,
        });

        for (const [c, r] of [
          [guestClient, guest4k],
          [signedUser.client, signed4k],
          [starredUser.client, starred4k],
        ]) {
          if (isJobCreatedStatus(r.status) && r.data?.jobId) {
            createdJobs.push({ client: c, jobId: r.data.jobId, jobToken: r.data.jobToken });
          }
        }

        if (ctx.publicMode) {
          assert.equal(guest4k.status, 403, `Expected guest 4K -> 403, got ${guest4k.status}`);
          assert.ok(
            ["QUALITY_LOCKED", "QUALITY_NOT_ALLOWED"].includes(getErrorCode(guest4k)),
            `Expected QUALITY_LOCKED/QUALITY_NOT_ALLOWED, got ${guest4k.text}`,
          );

          assert.equal(signed4k.status, 403, `Expected signed 4K -> 403, got ${signed4k.status}`);
          assert.ok(
            ["QUALITY_LOCKED", "QUALITY_NOT_ALLOWED"].includes(getErrorCode(signed4k)),
            `Expected QUALITY_LOCKED/QUALITY_NOT_ALLOWED, got ${signed4k.text}`,
          );

          assert.ok(
            isJobCreatedStatus(starred4k.status),
            `Expected starred 4K -> 200/201/202, got ${starred4k.status}: ${starred4k.text}`,
          );
          assert.equal(starred4k.data?.creditCost, 4);
          const postBal = await ctx.db.getUserCreditBalance(starredUser.userId);
          assert.equal(
            postBal.balance,
            61,
            `Expected 65 - 4 = 61 credits after 4K job, got ${postBal.balance}`,
          );
        } else {
          assert.ok(isJobCreatedStatus(guest4k.status));
          assert.ok(isJobCreatedStatus(signed4k.status));
          assert.ok(isJobCreatedStatus(starred4k.status));
        }
      } finally {
        ctx.fixture.resetStubs();
        for (const item of createdJobs) {
          await safeDeleteJob(item.client, item.jobId, item.jobToken);
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T3-14",
    feature: "F9+F12",
    title:
      'Role boundary ("admin" vs "user" vs guest + roleId mass-assignment guard) + /api/admin/logs & sweep',
    tags: ["pairwise", "rbac", "admin", "sweep"],
    async run(ctx) {
      const evilClient = ctx.http.createClient();
      const evilEmail = `evil-t3-14-${crypto.randomUUID().slice(0, 8)}@cinepull.test`;
      const evilPassword = "Password123!";

      const evilSignup = await evilClient.post("/api/auth/sign-up/email", {
        email: evilEmail,
        password: evilPassword,
        name: "Evil Mass Assign",
        roleId: "admin",
        role: "admin",
      });
      assert.ok(evilSignup.status >= 200 && evilSignup.status < 300);

      await ctx.db.setUserEmailVerified(evilEmail, true);
      const evilRow = await ctx.db.getUserByEmail(evilEmail);
      assert.equal(
        evilRow?.role_id,
        "user",
        `roleId mass-assignment must stay "user", got ${evilRow?.role_id}`,
      );

      const evilSignIn = await evilClient.post("/api/auth/sign-in/email", {
        email: evilEmail,
        password: evilPassword,
      });
      assert.equal(evilSignIn.status, 200);

      const evilLogs = await evilClient.get("/api/admin/logs");
      assert.equal(evilLogs.status, 403, `Regular user /api/admin/logs must be 403`);
      const evilSweep = await evilClient.post("/api/admin/sweep", {});
      assert.equal(evilSweep.status, 403, `Regular user /api/admin/sweep must be 403`);

      const guest = ctx.http.createClient();
      assert.equal((await guest.get("/api/admin/logs")).status, 401);
      assert.equal((await guest.post("/api/admin/sweep", {})).status, 401);

      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const job = await probeAndCreateJob(ctx, admin.client, {
        url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t3_14=${Date.now()}`,
        mode: "video",
        quality: "720p",
      });
      assert.ok(isJobCreatedStatus(job.jobRes.status));
      const jobDir = path.join(ctx.env.dataTmpDir, job.jobId);

      try {
        await waitForJobCompleted(admin.client, job.jobId, {
          jobToken: job.jobToken,
          eventsUrl: job.eventsUrl,
        });
        assert.equal(fs.existsSync(jobDir), true);

        const logsRes = await admin.client.get("/api/admin/logs");
        assert.equal(logsRes.status, 200, `Admin /api/admin/logs failed: ${logsRes.status}`);
        assert.ok(Array.isArray(logsRes.data?.logs), "Expected logs array");
        assert.ok(
          logsRes.data?.ipSummary !== undefined ||
            logsRes.data?.anomalousIps !== undefined ||
            logsRes.data?.ipAnomalies !== undefined ||
            logsRes.data?.topIps !== undefined,
          "Expected IP summary/anomalies in /api/admin/logs",
        );
        assert.ok(
          typeof logsRes.data?.storageBytes === "number" ||
            typeof logsRes.data?.storage?.usedBytes === "number" ||
            typeof logsRes.data?.storage?.bytes === "number" ||
            typeof logsRes.data?.diskUsageBytes === "number",
          "Expected storage stats in /api/admin/logs",
        );

        const past = new Date(Date.now() - 60 * 60 * 1000);
        await ctx.db.setJobFieldsForTest(job.jobId, { expiresAt: past });

        const sweepRes = await admin.client.post("/api/admin/sweep", {});
        assert.equal(sweepRes.status, 200, `Admin /api/admin/sweep failed: ${sweepRes.status}`);
        assert.ok(Number(sweepRes.data?.deletedCount) >= 1, "Expected deletedCount >= 1");
        assert.ok(
          typeof sweepRes.data?.totalBytesAfter === "number" ||
            Number(sweepRes.data?.freedBytes) > 0,
          `Expected totalBytesAfter or freedBytes > 0, got ${sweepRes.text}`,
        );
        assert.equal(fs.existsSync(jobDir), false, "Expired jobDir must be deleted by sweep");

        const dbLogs = await ctx.db.getDownloadLogs({ jobId: job.jobId });
        assert.ok(
          dbLogs.length > 0 && dbLogs[0].cleanup_at,
          "Expected cleanup_at in download_logs",
        );
      } finally {
        await safeDeleteJob(admin.client, job.jobId, job.jobToken);
      }
    },
  },
  {
    id: "T3-15",
    feature: "F10+F18",
    title:
      'API key Bearer authenticates Streamable HTTP MCP (/api/mcp), records source="mcp" & api_key_id, revokes to 401',
    tags: ["pairwise", "apikey", "mcp", "revocation"],
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 15 });
      const key = await ctx.helpers.provisionApiKey({ client: user.client, name: "t3-15-mcp-key" });
      const mcpClient = ctx.http.createClient({ bearerToken: key.key });

      const preBal = await ctx.db.getUserCreditBalance(user.userId);
      const init = await initMcpSession(mcpClient, key.key);

      let jobId;
      try {
        const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t3_15=${Date.now()}`;
        const dlCall = await mcpClient.mcpCall(
          "tools/call",
          {
            name: "cinepull_download",
            arguments: { url: mediaUrl, mode: "video", quality: "720p_mp4" },
          },
          { sessionId: init.sessionId, bearerToken: key.key },
        );
        assert.equal(dlCall.status, 200);
        assert.notEqual(dlCall.rpc?.result?.isError, true, `MCP download error: ${dlCall.text}`);
        const started = extractMcpToolPayload(dlCall.rpc);
        jobId = started.jobId;
        assert.ok(jobId, "Missing jobId from cinepull_download");

        let statusPayload = started;
        for (let i = 0; i < 40; i++) {
          if (statusPayload.status === "completed" && statusPayload.downloadUrl) break;
          await new Promise((r) => setTimeout(r, 250));
          const poll = await mcpClient.mcpCall(
            "tools/call",
            { name: "cinepull_job_status", arguments: { jobId } },
            { sessionId: init.sessionId, bearerToken: key.key },
          );
          assert.equal(poll.status, 200);
          statusPayload = extractMcpToolPayload(poll.rpc);
          assert.notEqual(statusPayload.status, "failed", `MCP job failed: ${poll.text}`);
        }
        assert.equal(statusPayload.status, "completed");
        assert.ok(statusPayload.downloadUrl, "Expected downloadUrl from cinepull_job_status");

        const dl = await mcpClient.downloadRange(statusPayload.downloadUrl, { omitCookies: true });
        assert.equal(dl.status, 200);
        assert.ok(dl.length > 0);

        const logs = await ctx.db.getDownloadLogs({ jobId });
        assert.ok(logs.length > 0, "Expected download_logs row for MCP job");
        assert.equal(logs[0].source, "mcp", `Expected source="mcp", got ${logs[0].source}`);
        assert.equal(
          logs[0].api_key_id,
          key.id,
          `Expected api_key_id=${key.id}, got ${logs[0].api_key_id}`,
        );

        if (ctx.publicMode) {
          const postBal = await ctx.db.getUserCreditBalance(user.userId);
          assert.equal(
            preBal.balance - postBal.balance,
            1,
            "Expected 1 credit debited for 720p MCP download in PUBLIC_MODE=true",
          );
        }

        const revokeRes = await user.client.del(`/api/keys/${key.id}`);
        assert.equal(revokeRes.status, 200, `Key revocation failed: ${revokeRes.status}`);

        const revokedSummary = await mcpClient.get("/api/account/summary", { omitCookies: true });
        assert.equal(
          revokedSummary.status,
          401,
          `Revoked Bearer must return 401 on /api/account/summary, got ${revokedSummary.status}`,
        );

        const revokedMcp = await mcpClient.mcpCall(
          "tools/list",
          {},
          { sessionId: init.sessionId, bearerToken: key.key },
        );
        if (ctx.publicMode) {
          assert.equal(
            revokedMcp.status,
            401,
            `Revoked Bearer must return 401 on /api/mcp in PUBLIC_MODE=true, got ${revokedMcp.status}`,
          );
        } else {
          assert.ok(
            revokedMcp.status === 401 || revokedMcp.status === 200,
            `Expected 401 or 200 on /api/mcp with revoked Bearer in self-host mode, got ${revokedMcp.status}`,
          );
        }
      } finally {
        await safeDeleteJob(user.client, jobId);
      }
    },
  },
  {
    id: "T3-16",
    feature: "F10+F12",
    title:
      "API key Bearer bypasses guest Turnstile while enforcing X-RateLimit-* headers (PUBLIC_MODE aware)",
    tags: ["pairwise", "apikey", "turnstile", "ratelimit"],
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const key = await ctx.helpers.provisionApiKey({ client: user.client, name: "t3-16-ts-rl" });
      const apiClient = ctx.http.createClient({ bearerToken: key.key });
      const guestClient = ctx.http.createClient();

      try {
        ctx.fixture.setTurnstileMode("always-fail");

        const guestProbe = await guestClient.post("/api/probe", {
          url: `${ctx.fixture.baseUrl}/watch/with-subs`,
          turnstileToken: ctx.env.turnstileDummyToken,
        });
        if (ctx.publicMode) {
          assert.equal(
            guestProbe.status,
            403,
            `Expected 403 TURNSTILE_FAILED for guest under always-fail, got ${guestProbe.status}`,
          );
          assert.equal(getErrorCode(guestProbe), "TURNSTILE_FAILED");
        } else {
          assert.equal(guestProbe.status, 200);
        }

        const apiProbe = await apiClient.post(
          "/api/probe",
          { url: `${ctx.fixture.baseUrl}/watch/with-subs` },
          { omitCookies: true },
        );
        assert.equal(
          apiProbe.status,
          200,
          `Bearer key must bypass Turnstile even when Turnstile fails, got ${apiProbe.status}: ${apiProbe.text}`,
        );
        if (ctx.publicMode) {
          for (const h of ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"]) {
            assert.ok(
              Number.isFinite(Number(apiProbe.headers[h])) && apiProbe.headers[h] !== undefined,
              `Missing or non-numeric ${h} on Bearer /api/probe`,
            );
          }
        }

        const apiTx = await apiClient.post(
          "/api/transcript",
          { url: `${ctx.fixture.baseUrl}/watch/with-subs` },
          { omitCookies: true },
        );
        assert.equal(
          apiTx.status,
          200,
          `Bearer key must succeed on /api/transcript, got ${apiTx.status}: ${apiTx.text}`,
        );
        if (ctx.publicMode) {
          for (const h of ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset"]) {
            assert.ok(
              Number.isFinite(Number(apiTx.headers[h])) && apiTx.headers[h] !== undefined,
              `Missing or non-numeric ${h} on Bearer /api/transcript`,
            );
          }
        }
      } finally {
        ctx.fixture.resetStubs();
      }
    },
  },
];
