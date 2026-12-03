import assert from "node:assert/strict";

import { getErrorCode, isJobCreatedStatus, resetGuestQuotaForTest } from "./_helpers.mjs";

export const feature = "F11";

function assertSafeUserId(userId) {
  assert.match(String(userId || ""), /^[a-zA-Z0-9_-]+$/, `Unsafe userId: ${userId}`);
  return String(userId);
}

export const tests = [
  {
    id: "T2-F11-01",
    feature,
    title: "Concurrent credit_ledger pre-charge race (2 credits, 3 concurrent 2-credit jobs)",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 0 });
      const safeId = assertSafeUserId(user.userId);
      await ctx.db.execSql(
        `UPDATE "user" SET bonus_credits = 0, daily_limit_override = 2, max_concurrency_override = 5, updated_at = NOW() WHERE id = '${safeId}'`,
      );

      const summary = await user.client.get("/api/account/summary");
      assert.equal(summary.status, 200, `Summary failed: ${summary.status} ${summary.text}`);
      if (ctx.publicMode) {
        const available =
          Number(summary.data?.dailyRemaining ?? 0) + Number(summary.data?.bonusCredits ?? 0);
        assert.equal(
          available,
          2,
          `Expected exactly 2 available credits after overrides, got ${available}: ${summary.text}`,
        );
      }

      const baseProbeUrl = `${ctx.fixture.baseUrl}/media/sample-1080p.mp4?f11_race=${Date.now()}`;
      const probeRes = await user.client.post("/api/probe", { url: baseProbeUrl });
      assert.equal(probeRes.status, 200, `Probe failed: ${probeRes.status} ${probeRes.text}`);
      const firstOpt = probeRes.data?.options?.video?.[0];
      const formatId = firstOpt?.id || firstOpt?.formatId || "1080p_mp4";

      const createdJobIds = [];
      try {
        const responses = await Promise.all(
          [1, 2, 3].map((idx) =>
            user.client.post("/api/jobs", {
              url: `${ctx.fixture.baseUrl}/media/sample-1080p.mp4?f11_race=${Date.now()}_${idx}`,
              mode: "video",
              quality: "1080p",
              formatId,
            }),
          ),
        );

        for (const res of responses) {
          if (isJobCreatedStatus(res.status) && res.data?.jobId) {
            createdJobIds.push(res.data.jobId);
          }
        }

        if (ctx.publicMode) {
          const okCount = responses.filter((r) => isJobCreatedStatus(r.status)).length;
          const insufCount = responses.filter(
            (r) => r.status === 402 && getErrorCode(r) === "INSUFFICIENT_CREDITS",
          ).length;
          assert.equal(
            okCount,
            1,
            `Expected strictly 1 winner (201) in 3-way 2-credit race, got ${okCount}: ${responses.map((r) => `${r.status}:${r.text}`).join(" | ")}`,
          );
          assert.equal(
            insufCount,
            2,
            `Expected strictly 2 INSUFFICIENT_CREDITS (402) losers, got ${insufCount}: ${responses.map((r) => `${r.status}:${r.text}`).join(" | ")}`,
          );

          // Wait briefly for job worker to settle if needed, then verify ledger non-negativity
          if (createdJobIds[0]) {
            await user.client
              .streamSse(`/api/jobs/${createdJobIds[0]}/events`, {
                timeoutMs: 25_000,
                stopOnEventTypes: ["completed", "failed"],
              })
              .catch(() => {});
          }

          const ledger = await ctx.db.getCreditLedger({ userId: user.userId });
          for (const entry of ledger) {
            assert.ok(
              Number(entry.balance_after) >= 0,
              `credit_ledger balance_after must never be < 0, found ${entry.balance_after}`,
            );
          }
          const precharges = ledger.filter((r) => r.reason === "download_precharge");
          assert.equal(
            precharges.length,
            1,
            `Expected strictly 1 download_precharge row, got ${precharges.length}`,
          );
          const bal = await ctx.db.getUserCreditBalance(user.userId);
          assert.ok(bal.balance >= 0, `Final balance must be >= 0, got ${bal.balance}`);
        } else {
          assert.equal(
            createdJobIds.length,
            3,
            `Expected all 3 jobs to succeed in PUBLIC_MODE=false, got ${createdJobIds.length}`,
          );
          const bal = await ctx.db.getUserCreditBalance(user.userId);
          assert.ok(bal.balance >= 0, `Balance must remain >= 0, got ${bal.balance}`);
        }
      } finally {
        for (const jobId of createdJobIds) {
          await user.client.del(`/api/jobs/${jobId}`).catch(() => {});
        }
      }
    },
  },
  {
    id: "T2-F11-02",
    feature,
    title: "Idempotent failure refund protection & 0-credit transcript ledger invariance",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f11_idemp_refund=${Date.now()}`;
      let jobId = null;

      try {
        const probeRes = await user.client.post("/api/probe", { url: mediaUrl });
        assert.equal(probeRes.status, 200, `Probe failed: ${probeRes.status}`);
        const firstOpt = probeRes.data?.options?.video?.[0];
        const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

        ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", { statusCode: 502 });
        const preBal = await ctx.db.getUserCreditBalance(user.userId);

        const jobRes = await user.client.post("/api/jobs", {
          url: mediaUrl,
          mode: "video",
          quality: "720p",
          formatId,
        });
        assert.ok(
          isJobCreatedStatus(jobRes.status),
          `Create job failed: ${jobRes.status} ${jobRes.text}`,
        );
        jobId = jobRes.data?.jobId;

        const sse = await user.client.streamSse(
          jobRes.data.eventsUrl || `/api/jobs/${jobId}/events`,
          {
            timeoutMs: 25_000,
            stopOnEventTypes: ["failed", "completed"],
          },
        );
        const failedEv = sse.events.find((e) => e.event === "failed");
        assert.ok(failedEv, `Expected failed SSE event, got ${JSON.stringify(sse.events)}`);

        // Attempt bogus refund trigger + delete the failed job; neither may mint a duplicate refund
        await user.client.post(`/api/jobs/${jobId}/refund`, {}).catch(() => {});
        await user.client.del(`/api/jobs/${jobId}`).catch(() => {});

        const postBal = await ctx.db.getUserCreditBalance(user.userId);
        assert.equal(
          postBal.balance,
          preBal.balance,
          `Balance must match pre-job balance (${preBal.balance}), got ${postBal.balance}`,
        );

        if (ctx.publicMode) {
          const jobLedger = await ctx.db.getCreditLedger({ jobId });
          const refunds = jobLedger.filter((r) => r.reason === "download_refund");
          assert.equal(
            refunds.length,
            1,
            `Expected strictly 1 download_refund row, got ${refunds.length}`,
          );
          assert.ok(
            typeof refunds[0].idempotency_key === "string" && refunds[0].idempotency_key.length > 0,
            "download_refund row must carry non-empty idempotency_key",
          );
        }

        // Verify POST /api/transcript adds 0 rows to credit_ledger
        const ledgerBeforeTx = await ctx.db.getCreditLedger({ userId: user.userId });
        const txRes = await user.client.post("/api/transcript", {
          url: `${ctx.fixture.baseUrl}/watch/with-subs`,
        });
        assert.equal(txRes.status, 200, `Transcript failed: ${txRes.status} ${txRes.text}`);
        const ledgerAfterTx = await ctx.db.getCreditLedger({ userId: user.userId });
        assert.equal(
          ledgerAfterTx.length,
          ledgerBeforeTx.length,
          "POST /api/transcript must add 0 rows to credit_ledger",
        );
      } finally {
        ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", null);
        if (jobId) {
          await user.client.del(`/api/jobs/${jobId}`).catch(() => {});
        }
      }
    },
  },
  {
    id: "T2-F11-03",
    feature,
    title:
      "GitHub Star unauth (401), unlinked/unstarred (400), & concurrent double-claim idempotency",
    async run(ctx) {
      try {
        // 1. Unauthenticated -> 401
        const anon = ctx.http.createClient();
        const unauthRes = await anon.post("/api/missions/github-star", {});
        assert.equal(
          unauthRes.status,
          401,
          `Expected 401 for unauth github-star, got ${unauthRes.status}`,
        );

        // 2. Email-only user -> 400 GITHUB_NOT_LINKED
        const emailOnly = await ctx.helpers.provisionVerifiedUser({ linkGithub: false });
        const unlinkedRes = await emailOnly.client.post("/api/missions/github-star", {});
        assert.equal(
          unlinkedRes.status,
          400,
          `Expected 400 GITHUB_NOT_LINKED, got ${unlinkedRes.status}: ${unlinkedRes.text}`,
        );
        assert.equal(getErrorCode(unlinkedRes), "GITHUB_NOT_LINKED");

        // 3. Linked unstarred user -> 400 NOT_STARRED and 0 rows persisted
        const ghToken = `gho_t2_race_${Date.now()}`;
        const linked = await ctx.helpers.provisionVerifiedUser({
          bonusCredits: 0,
          linkGithub: true,
          githubToken: ghToken,
        });
        ctx.fixture.setGithubStarState(ghToken, false);
        const notStarredRes = await linked.client.post("/api/missions/github-star", {});
        assert.equal(
          notStarredRes.status,
          400,
          `Expected 400 NOT_STARRED, got ${notStarredRes.status}: ${notStarredRes.text}`,
        );
        assert.equal(getErrorCode(notStarredRes), "NOT_STARRED");
        assert.equal((await ctx.db.getUserMissions(linked.userId)).length, 0);
        assert.equal((await ctx.db.getCreditLedger({ userId: linked.userId })).length, 0);

        // 4. Star repo and fire 2 concurrent claims -> strictly +30 total, 1 mission, 1 ledger row
        ctx.fixture.setGithubStarState(ghToken, true);
        const [claimA, claimB] = await Promise.all([
          linked.client.post("/api/missions/github-star", {}),
          linked.client.post("/api/missions/github-star", {}),
        ]);

        const ok200Count = [claimA, claimB].filter((r) => r.status === 200).length;
        assert.ok(
          ok200Count >= 1,
          `Expected at least one 200 on concurrent github-star claims: ${claimA.status}, ${claimB.status}`,
        );
        for (const r of [claimA, claimB]) {
          assert.ok(
            r.status === 200 || r.status === 409,
            `Unexpected status on concurrent github-star claim: ${r.status} ${r.text}`,
          );
        }

        const missions = await ctx.db.getUserMissions(linked.userId);
        const starMissions = missions.filter((m) => m.mission_key === "github_star");
        assert.equal(
          starMissions.length,
          1,
          `Expected strictly 1 github_star mission row, got ${starMissions.length}`,
        );

        const ledger = await ctx.db.getCreditLedger({ userId: linked.userId });
        const starLedger = ledger.filter((r) => r.reason === "mission_github_star");
        assert.equal(
          starLedger.length,
          1,
          `Expected strictly 1 mission_github_star ledger row, got ${starLedger.length}`,
        );
        assert.equal(Number(starLedger[0].delta), 30);
      } finally {
        ctx.fixture.resetStubs();
      }
    },
  },
  {
    id: "T2-F11-04",
    feature,
    title: "X Follow unauth (401) & 3-way concurrent double-claim idempotency",
    async run(ctx) {
      const anon = ctx.http.createClient();
      const unauthRes = await anon.post("/api/missions/x-follow", {});
      assert.equal(
        unauthRes.status,
        401,
        `Expected 401 for unauth x-follow, got ${unauthRes.status}`,
      );

      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 0 });
      const before = await ctx.db.getUserCreditBalance(user.userId);

      const claims = await Promise.all([
        user.client.post("/api/missions/x-follow", {}),
        user.client.post("/api/missions/x-follow", {}),
        user.client.post("/api/missions/x-follow", {}),
      ]);

      assert.ok(
        claims.some((r) => r.status === 200 && r.data?.creditsAwarded === 15),
        `Expected one claim to award +15 credits: ${claims.map((c) => `${c.status}:${c.text}`).join(" | ")}`,
      );
      for (const c of claims) {
        assert.ok(
          c.status === 200 || c.status === 409,
          `Unexpected status in concurrent x-follow: ${c.status} ${c.text}`,
        );
      }

      const after = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(
        after.balance - before.balance,
        15,
        `Expected exact +15 credit increase across 3 concurrent claims, got ${after.balance - before.balance}`,
      );

      const ledger = await ctx.db.getCreditLedger({ userId: user.userId });
      assert.equal(
        ledger.filter((r) => r.reason === "mission_x_follow").length,
        1,
        "Expected strictly 1 mission_x_follow ledger row",
      );
      const missions = await ctx.db.getUserMissions(user.userId);
      assert.equal(
        missions.filter((m) => m.mission_key === "x_follow").length,
        1,
        "Expected strictly 1 x_follow user_missions row",
      );
    },
  },
  {
    id: "T2-F11-05",
    feature,
    title: "Tier quality lock boundaries (403 QUALITY_LOCKED) & zero-credit exhaustion fallback",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const guest = ctx.http.createClient();
      const signed = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const ts = Date.now();
      const url720 = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f11_tier=${ts}`;
      const url1080 = `${ctx.fixture.baseUrl}/media/sample-1080p.mp4?f11_tier=${ts}`;
      const url4k = `${ctx.fixture.baseUrl}/media/sample-4k.mp4?f11_tier=${ts}`;
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      const createdGuestJobs = [];
      const createdSignedJobs = [];
      try {
        // 1. Guest requests 1080p and 4k -> 403 QUALITY_LOCKED in PUBLIC_MODE=true; 720p permitted
        const guest1080 = await guest.post("/api/jobs", {
          url: url1080,
          mode: "video",
          quality: "1080p",
          formatId: "best",
          ...turnstile,
        });
        const guest4k = await guest.post("/api/jobs", {
          url: url4k,
          mode: "video",
          quality: "4k",
          formatId: "best",
          ...turnstile,
        });
        const guest720 = await guest.post("/api/jobs", {
          url: url720,
          mode: "video",
          quality: "720p",
          formatId: "best",
          ...turnstile,
        });

        for (const r of [guest1080, guest4k, guest720]) {
          if (isJobCreatedStatus(r.status) && r.data?.jobId) {
            createdGuestJobs.push({ id: r.data.jobId, token: r.data.jobToken });
          }
        }

        // 2. Signed-in non-starred requests 1080p (allowed) and 4k (locked in public mode)
        const signed1080 = await signed.client.post("/api/jobs", {
          url: url1080,
          mode: "video",
          quality: "1080p",
          formatId: "best",
        });
        const signed4k = await signed.client.post("/api/jobs", {
          url: url4k,
          mode: "video",
          quality: "4k",
          formatId: "best",
        });
        for (const r of [signed1080, signed4k]) {
          if (isJobCreatedStatus(r.status) && r.data?.jobId) {
            createdSignedJobs.push(r.data.jobId);
          }
        }

        if (ctx.publicMode) {
          assert.equal(guest1080.status, 403, `Guest 1080p expected 403, got ${guest1080.status}`);
          assert.ok(
            ["QUALITY_LOCKED", "QUALITY_NOT_ALLOWED"].includes(getErrorCode(guest1080)),
            `Expected QUALITY_LOCKED/QUALITY_NOT_ALLOWED, got ${guest1080.text}`,
          );
          assert.equal(guest4k.status, 403, `Guest 4k expected 403, got ${guest4k.status}`);
          assert.ok(
            ["QUALITY_LOCKED", "QUALITY_NOT_ALLOWED"].includes(getErrorCode(guest4k)),
            `Expected QUALITY_LOCKED/QUALITY_NOT_ALLOWED, got ${guest4k.text}`,
          );
          assert.ok(
            isJobCreatedStatus(guest720.status),
            `Guest 720p expected 200/201/202, got ${guest720.status}: ${guest720.text}`,
          );

          assert.ok(
            isJobCreatedStatus(signed1080.status),
            `Signed 1080p expected 200/201/202, got ${signed1080.status}: ${signed1080.text}`,
          );
          assert.equal(signed4k.status, 403, `Signed 4k expected 403, got ${signed4k.status}`);
          assert.ok(
            ["QUALITY_LOCKED", "QUALITY_NOT_ALLOWED"].includes(getErrorCode(signed4k)),
            `Expected QUALITY_LOCKED/QUALITY_NOT_ALLOWED, got ${signed4k.text}`,
          );

          // 3. Exhaust user to 0 credits -> 720p returns 402 while transcript still returns 200
          const safeId = assertSafeUserId(signed.userId);
          await ctx.db.execSql(
            `UPDATE "user" SET bonus_credits = 0, daily_limit_override = 0, updated_at = NOW() WHERE id = '${safeId}'`,
          );
          const zero720 = await signed.client.post("/api/jobs", {
            url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f11_zero=${ts}`,
            mode: "video",
            quality: "720p",
            formatId: "best",
          });
          if (isJobCreatedStatus(zero720.status) && zero720.data?.jobId) {
            createdSignedJobs.push(zero720.data.jobId);
          }
          assert.equal(
            zero720.status,
            402,
            `Expected 402 INSUFFICIENT_CREDITS at 0 credits, got ${zero720.status}: ${zero720.text}`,
          );
          assert.equal(getErrorCode(zero720), "INSUFFICIENT_CREDITS");

          const txRes = await signed.client.post("/api/transcript", {
            url: `${ctx.fixture.baseUrl}/watch/with-subs`,
          });
          assert.equal(
            txRes.status,
            200,
            `Transcript must remain 200 (0 credits) when credits exhausted, got ${txRes.status}`,
          );
        } else {
          assert.ok(isJobCreatedStatus(guest1080.status));
          assert.ok(isJobCreatedStatus(guest4k.status));
          assert.ok(isJobCreatedStatus(guest720.status));
          assert.ok(isJobCreatedStatus(signed1080.status));
          assert.ok(isJobCreatedStatus(signed4k.status));
        }
      } finally {
        for (const j of createdGuestJobs) {
          await guest.del(`/api/jobs/${j.id}`, { jobToken: j.token }).catch(() => {});
        }
        for (const id of createdSignedJobs) {
          await signed.client.del(`/api/jobs/${id}`).catch(() => {});
        }
      }
    },
  },
  {
    id: "T2-F11-06",
    feature,
    title: "download_logs records failure error_code, cache_hit=true, & zero secret leakage",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 20 });
      const ts = Date.now();
      const failUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f11_log_fail=${ts}&token=SECRET_SHOULD_NOT_LEAK`;
      const dedupUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f11_log_dedup=${ts}`;

      let failJobId = null;
      let dedupJob1 = null;
      let dedupJob2 = null;

      try {
        // 1. Failing job -> non-empty error_code in download_logs
        ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", { statusCode: 502 });
        const failRes = await user.client.post("/api/jobs", {
          url: failUrl,
          mode: "video",
          quality: "720p",
          formatId: "best",
        });
        assert.ok(isJobCreatedStatus(failRes.status), `Create fail job failed: ${failRes.status}`);
        failJobId = failRes.data?.jobId;
        await user.client.streamSse(`/api/jobs/${failJobId}/events`, {
          timeoutMs: 25_000,
          stopOnEventTypes: ["failed", "completed"],
        });

        ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", null);

        // 2. First dedup job (cache miss) -> completes
        const firstRes = await user.client.post("/api/jobs", {
          url: dedupUrl,
          mode: "video",
          quality: "720p",
          formatId: "best",
        });
        assert.ok(isJobCreatedStatus(firstRes.status), `Create dedup1 failed: ${firstRes.status}`);
        dedupJob1 = firstRes.data?.jobId;
        const sse1 = await user.client.streamSse(`/api/jobs/${dedupJob1}/events`, {
          timeoutMs: 25_000,
          stopOnEventTypes: ["completed", "failed"],
        });
        assert.ok(sse1.events.some((e) => e.event === "completed"));

        // 3. Second dedup job (identical URL/mode/quality) -> cache_hit === true
        const secondRes = await user.client.post("/api/jobs", {
          url: dedupUrl,
          mode: "video",
          quality: "720p",
          formatId: "best",
        });
        assert.ok(
          isJobCreatedStatus(secondRes.status),
          `Create dedup2 failed: ${secondRes.status}`,
        );
        dedupJob2 = secondRes.data?.jobId;
        await user.client
          .streamSse(`/api/jobs/${dedupJob2}/events`, {
            timeoutMs: 15_000,
            stopOnEventTypes: ["completed", "failed"],
          })
          .catch(() => {});

        const failLogs = await ctx.db.getDownloadLogs({ jobId: failJobId });
        assert.ok(failLogs.length > 0, `Expected download_logs row for failed job ${failJobId}`);
        assert.ok(
          typeof failLogs[0].error_code === "string" && failLogs[0].error_code.length > 0,
          `Expected non-empty error_code on failed download_logs row, got ${JSON.stringify(failLogs[0])}`,
        );
        assert.ok(
          Number(failLogs[0].credit_delta) >= 0 || Number(failLogs[0].credit_delta) === 0,
          `Failed job download_logs credit_delta should reflect refund (>=0 or 0 net), got ${failLogs[0].credit_delta}`,
        );
        assert.ok(
          !JSON.stringify(failLogs[0]).includes("SECRET_SHOULD_NOT_LEAK"),
          "download_logs must not expose raw URL query secrets",
        );

        const dedupLogs = await ctx.db.getDownloadLogs({ jobId: dedupJob2 });
        assert.ok(dedupLogs.length > 0, `Expected download_logs row for dedup job ${dedupJob2}`);
        assert.equal(
          dedupLogs[0].cache_hit,
          true,
          `Expected cache_hit=true in download_logs for dedup hit, got ${JSON.stringify(dedupLogs[0])}`,
        );
      } finally {
        ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", null);
        for (const id of [failJobId, dedupJob1, dedupJob2]) {
          if (id) await user.client.del(`/api/jobs/${id}`).catch(() => {});
        }
      }
    },
  },
];
