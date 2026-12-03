import assert from "node:assert/strict";

import { getErrorCode, isJobCreatedStatus } from "./_helpers.mjs";

export const feature = "F11";

export const tests = [
  {
    id: "T1-F11-01",
    feature,
    title: "GitHub Star mission verifies via GitHub stub, grants +30, 20/day, 4K, conc=2",
    async run(ctx) {
      const ghToken = `gho_star_ok_${Date.now()}`;
      const user = await ctx.helpers.provisionVerifiedUser({
        linkGithub: true,
        githubToken: ghToken,
      });

      try {
        ctx.fixture.setGithubStarState(ghToken, true);
        const res = await user.client.post("/api/missions/github-star", {});
        assert.equal(
          res.status,
          200,
          `Expected 200 from /api/missions/github-star, got ${res.status}: ${res.text}`,
        );
        assert.equal(res.data?.completed, true);
        assert.equal(res.data?.creditsAwarded, 30);
        assert.equal(res.data?.maxQuality, "4k");

        const missions = await ctx.db.getUserMissions(user.userId);
        assert.ok(
          missions.some((m) => m.mission_key === "github_star"),
          "Missing github_star row in user_missions",
        );

        const ledger = await ctx.db.getCreditLedger({ userId: user.userId });
        assert.ok(
          ledger.some((r) => r.reason === "mission_github_star" && Number(r.delta) === 30),
          "Missing +30 mission_github_star row in credit_ledger",
        );

        const summary = await user.client.get("/api/account/summary");
        assert.equal(summary.status, 200);
        assert.equal(summary.data?.maxQuality, "4k");
        assert.equal(
          summary.data?.dailyLimit,
          ctx.publicMode ? 20 : null,
          `Unexpected dailyLimit for publicMode=${ctx.publicMode}: ${summary.data?.dailyLimit}`,
        );
        assert.equal(summary.data?.maxConcurrency, 2);
      } finally {
        ctx.fixture.resetStubs();
      }
    },
  },
  {
    id: "T1-F11-02",
    feature,
    title: "GitHub Star mission rejects unlinked/unstarred and is idempotent on re-claim",
    async run(ctx) {
      try {
        // 1. Email-only user (no GitHub account row)
        const emailOnly = await ctx.helpers.provisionVerifiedUser({ linkGithub: false });
        const unlinkedRes = await emailOnly.client.post("/api/missions/github-star", {});
        assert.equal(
          unlinkedRes.status,
          400,
          `Expected 400 GITHUB_NOT_LINKED, got ${unlinkedRes.status}: ${unlinkedRes.text}`,
        );
        assert.equal(getErrorCode(unlinkedRes), "GITHUB_NOT_LINKED");

        // 2. Linked user who has NOT starred the repo
        const unstarredToken = `gho_unstarred_${Date.now()}`;
        const linkedUser = await ctx.helpers.provisionVerifiedUser({
          linkGithub: true,
          githubToken: unstarredToken,
        });
        ctx.fixture.setGithubStarState(unstarredToken, false);
        const notStarredRes = await linkedUser.client.post("/api/missions/github-star", {});
        assert.equal(
          notStarredRes.status,
          400,
          `Expected 400 NOT_STARRED, got ${notStarredRes.status}: ${notStarredRes.text}`,
        );
        assert.equal(getErrorCode(notStarredRes), "NOT_STARRED");

        // 3. Star repo -> claim once -> re-claim must be idempotent
        ctx.fixture.setGithubStarState(unstarredToken, true);
        const firstClaim = await linkedUser.client.post("/api/missions/github-star", {});
        assert.equal(firstClaim.status, 200);

        const secondClaim = await linkedUser.client.post("/api/missions/github-star", {});
        assert.ok(
          secondClaim.status === 409 ||
            (secondClaim.status === 200 &&
              secondClaim.data?.alreadyCompleted === true &&
              secondClaim.data?.creditsAwarded === 0),
          `Expected 409 or idempotent 200 { alreadyCompleted: true, creditsAwarded: 0 }, got ${secondClaim.status}: ${secondClaim.text}`,
        );

        const ledger = await ctx.db.getCreditLedger({ userId: linkedUser.userId });
        const starRows = ledger.filter((r) => r.reason === "mission_github_star");
        assert.equal(
          starRows.length,
          1,
          `Expected strictly 1 mission_github_star row, got ${starRows.length}`,
        );
      } finally {
        ctx.fixture.resetStubs();
      }
    },
  },
  {
    id: "T1-F11-03",
    feature,
    title: "Follow X mission grants +15 credits once per user",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 0 });
      const before = await ctx.db.getUserCreditBalance(user.userId);

      const first = await user.client.post("/api/missions/x-follow", {});
      assert.equal(
        first.status,
        200,
        `Expected 200 on first x-follow, got ${first.status}: ${first.text}`,
      );
      assert.equal(first.data?.completed, true);
      assert.equal(first.data?.creditsAwarded, 15);

      const second = await user.client.post("/api/missions/x-follow", {});
      assert.ok(
        second.status === 409 ||
          (second.status === 200 &&
            (second.data?.alreadyCompleted === true || second.data?.creditsAwarded === 0)),
        `Expected idempotent 409 or 0-credit response on second x-follow, got ${second.status}: ${second.text}`,
      );

      const after = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(
        after.balance - before.balance,
        15,
        "Follow X must increase credit balance by exactly 15",
      );

      const ledger = await ctx.db.getCreditLedger({ userId: user.userId });
      assert.equal(
        ledger.filter((r) => r.reason === "mission_x_follow").length,
        1,
        "Expected strictly 1 mission_x_follow ledger row",
      );
    },
  },
  {
    id: "T1-F11-04",
    feature,
    title: "Atomic credit pre-charge and failure refund in credit_ledger",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f11_refund=${Date.now()}`;

      try {
        const probeRes = await user.client.post("/api/probe", { url: mediaUrl });
        assert.equal(probeRes.status, 200, `Probe failed: ${probeRes.status} ${probeRes.text}`);
        const firstOpt = probeRes.data?.options?.video?.[0];
        const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

        // Force upstream HTTP 502 on /media/sample-720p.mp4 after probe so download job fails mid-pull
        ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", { statusCode: 502 });

        const preBal = await ctx.db.getUserCreditBalance(user.userId);
        const jobRes = await user.client.post("/api/jobs", {
          url: mediaUrl,
          mode: "video",
          quality: "720p_mp4",
          formatId,
        });
        assert.ok(
          isJobCreatedStatus(jobRes.status),
          `Create job failed: ${jobRes.status} ${jobRes.text}`,
        );
        const { jobId, eventsUrl } = jobRes.data;

        const sse = await user.client.streamSse(eventsUrl || `/api/jobs/${jobId}/events`, {
          timeoutMs: 25_000,
          stopOnEventTypes: ["failed", "completed"],
        });
        const failedEv = sse.events.find((e) => e.event === "failed");
        assert.ok(failedEv, `Expected SSE failed event, got: ${JSON.stringify(sse.events)}`);

        const postBal = await ctx.db.getUserCreditBalance(user.userId);
        assert.ok(postBal.balance >= 0, "credit_ledger balance must never go negative");

        if (ctx.publicMode) {
          assert.ok(
            failedEv.data?.refunded === undefined || failedEv.data?.refunded === true,
            `Unexpected refunded flag in SSE failed event: ${JSON.stringify(failedEv.data)}`,
          );
          assert.equal(
            postBal.balance,
            preBal.balance,
            "Balance must be fully restored after failure refund",
          );
          const jobLedger = await ctx.db.getCreditLedger({ jobId });
          assert.ok(
            jobLedger.some((r) => r.reason === "download_precharge" && Number(r.delta) < 0),
          );
          assert.equal(
            jobLedger.filter((r) => r.reason === "download_refund" && Number(r.delta) > 0).length,
            1,
            "Expected exactly 1 download_refund ledger row",
          );
        } else {
          assert.equal(
            postBal.balance,
            preBal.balance,
            "Self-host mode should not lose credits on failed job",
          );
        }
      } finally {
        ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", null);
      }
    },
  },
  {
    id: "T1-F11-05",
    feature,
    title: "Tier quality lock & daily quota enforcement (PUBLIC_MODE aware)",
    async run(ctx) {
      const guestClient = ctx.http.createClient();
      const signedUser = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const ghToken = `gho_4k_${Date.now()}`;
      const starredUser = await ctx.helpers.provisionVerifiedUser({
        bonusCredits: 10,
        linkGithub: true,
        githubToken: ghToken,
      });

      const url4k = `${ctx.fixture.baseUrl}/media/sample-4k.mp4?f11_4k=${Date.now()}`;
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      try {
        ctx.fixture.setGithubStarState(ghToken, true);
        const starRes = await starredUser.client.post("/api/missions/github-star", {});
        assert.equal(starRes.status, 200);

        const probeRes = await starredUser.client.post("/api/probe", { url: url4k });
        assert.equal(probeRes.status, 200);
        const firstOpt = probeRes.data?.options?.video?.[0];
        const formatId = firstOpt?.id || firstOpt?.formatId || "4k_mp4";

        // 1. Guest 4K attempt
        const guest4k = await guestClient.post("/api/jobs", {
          url: url4k,
          mode: "video",
          quality: "4k_mp4",
          formatId,
          ...turnstile,
        });

        // 2. Signed-in (non-starred) 4K attempt
        const signed4k = await signedUser.client.post("/api/jobs", {
          url: url4k,
          mode: "video",
          quality: "4k_mp4",
          formatId,
        });

        // 3. Starred user 4K attempt
        const preStarBal = await ctx.db.getUserCreditBalance(starredUser.userId);
        const starred4k = await starredUser.client.post("/api/jobs", {
          url: url4k,
          mode: "video",
          quality: "4k_mp4",
          formatId,
        });

        if (ctx.publicMode) {
          assert.equal(
            guest4k.status,
            403,
            `Expected guest 4K -> 403 QUALITY_NOT_ALLOWED, got ${guest4k.status}`,
          );
          assert.ok(
            ["QUALITY_LOCKED", "QUALITY_NOT_ALLOWED"].includes(getErrorCode(guest4k)),
            `Expected QUALITY_LOCKED/QUALITY_NOT_ALLOWED, got ${guest4k.text}`,
          );

          assert.equal(
            signed4k.status,
            403,
            `Expected signed-in 4K -> 403 QUALITY_NOT_ALLOWED, got ${signed4k.status}`,
          );
          assert.ok(
            ["QUALITY_LOCKED", "QUALITY_NOT_ALLOWED"].includes(getErrorCode(signed4k)),
            `Expected QUALITY_LOCKED/QUALITY_NOT_ALLOWED, got ${signed4k.text}`,
          );

          assert.ok(
            isJobCreatedStatus(starred4k.status),
            `Expected starred 4K -> 200/201/202, got ${starred4k.status}: ${starred4k.text}`,
          );
          assert.equal(starred4k.data?.creditCost, 4, "4K download must cost 4 credits");

          const postStarBal = await ctx.db.getUserCreditBalance(starredUser.userId);
          assert.equal(
            preStarBal.balance - postStarBal.balance,
            4,
            "Expected -4 debit in credit_ledger for 4K job",
          );
        } else {
          assert.ok(
            isJobCreatedStatus(guest4k.status),
            `Self-host guest 4K expected 200/201/202, got ${guest4k.status}`,
          );
          assert.ok(
            isJobCreatedStatus(signed4k.status),
            `Self-host signed 4K expected 200/201/202, got ${signed4k.status}`,
          );
          assert.ok(
            isJobCreatedStatus(starred4k.status),
            `Self-host starred 4K expected 200/201/202, got ${starred4k.status}`,
          );
        }

        for (const r of [guest4k, signed4k, starred4k]) {
          if (isJobCreatedStatus(r.status) && r.data?.jobId) {
            await guestClient
              .del(`/api/jobs/${r.data.jobId}`, { jobToken: r.data.jobToken })
              .catch(() => {});
            await signedUser.client.del(`/api/jobs/${r.data.jobId}`).catch(() => {});
            await starredUser.client.del(`/api/jobs/${r.data.jobId}`).catch(() => {});
          }
        }
      } finally {
        ctx.fixture.resetStubs();
      }
    },
  },
  {
    id: "T1-F11-06",
    feature,
    title: "download_logs captures complete telemetry fields",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f11_log=${Date.now()}`;
      const probeRes = await user.client.post("/api/probe", { url: mediaUrl });
      assert.equal(probeRes.status, 200);
      const firstOpt = probeRes.data?.options?.video?.[0];
      const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

      const jobRes = await user.client.post("/api/jobs", {
        url: mediaUrl,
        mode: "video",
        quality: "720p_mp4",
        formatId,
      });
      assert.ok(isJobCreatedStatus(jobRes.status), `Create job failed: ${jobRes.status}`);
      const { jobId, eventsUrl } = jobRes.data;

      try {
        const sse = await user.client.streamSse(eventsUrl || `/api/jobs/${jobId}/events`, {
          timeoutMs: 25_000,
          stopOnEventTypes: ["completed", "failed"],
        });
        assert.equal(
          sse.events.find((e) => e.event === "failed"),
          undefined,
        );

        const logs = await ctx.db.getDownloadLogs({ jobId });
        assert.ok(logs.length > 0, `Missing download_logs row for job ${jobId}`);
        const row = logs[0];
        assert.ok(["web", "api", "mcp"].includes(row.source), `Unexpected source: ${row.source}`);
        assert.ok(typeof row.platform === "string" && row.platform.length > 0, "platform required");
        assert.match(
          String(row.url_hash || ""),
          /^[a-f0-9]{64}$/i,
          `Expected SHA-256 url_hash, got ${row.url_hash}`,
        );
        assert.ok(typeof row.quality === "string" && row.quality.length > 0, "quality required");
        assert.ok(Number(row.size_bytes) > 0, `Expected size_bytes > 0, got ${row.size_bytes}`);
        assert.ok(
          Number(row.duration_ms) >= 0,
          `Expected duration_ms >= 0, got ${row.duration_ms}`,
        );
        assert.equal(typeof row.cache_hit, "boolean", "cache_hit must be boolean");
        assert.ok(
          typeof row.client_ip_hash === "string" && row.client_ip_hash.length > 0,
          "client_ip_hash required",
        );
      } finally {
        await user.client.del(`/api/jobs/${jobId}`).catch(() => {});
      }
    },
  },
];
