import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { isJobCreatedStatus, openTier2Page, resetGuestQuotaForTest } from "./_helpers.mjs";

export const feature = "F7";

async function createJobAndWait(ctx, client, url, { waitDone = true, isGuest = true } = {}) {
  const turnstile =
    isGuest && ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
  const probeRes = await client.post("/api/probe", { url, ...turnstile });
  assert.equal(probeRes.status, 200, `Probe failed: ${probeRes.status} ${probeRes.text}`);
  const firstOpt = probeRes.data?.options?.video?.[0];
  const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

  const jobRes = await client.post("/api/jobs", {
    url,
    mode: "video",
    quality: "720p",
    formatId,
    ...turnstile,
  });
  assert.ok(
    isJobCreatedStatus(jobRes.status),
    `Create job failed: ${jobRes.status} ${jobRes.text}`,
  );
  const { jobId, jobToken, eventsUrl, downloadUrl } = jobRes.data;
  if (!waitDone || downloadUrl) {
    return { jobId, jobToken, eventsUrl, downloadUrl };
  }

  const ssePath =
    eventsUrl ||
    `/api/jobs/${jobId}/events${jobToken ? `?jobToken=${encodeURIComponent(jobToken)}` : ""}`;
  const sse = await client.streamSse(ssePath, {
    jobToken,
    timeoutMs: 25_000,
    stopOnEventTypes: ["completed", "failed"],
  });
  const failed = sse.events.find((e) => e.event === "failed");
  assert.equal(failed, undefined, `Job ${jobId} failed: ${JSON.stringify(failed?.data)}`);
  const completed = sse.events.find((e) => e.event === "completed");
  if (completed?.data?.downloadUrl) {
    return { jobId, jobToken, eventsUrl, downloadUrl: completed.data.downloadUrl };
  }

  const statusRes = await client.get(`/api/jobs/${jobId}`, { jobToken });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data?.status, "completed");
  return { jobId, jobToken, eventsUrl, downloadUrl: statusRes.data.downloadUrl };
}

export const tests = [
  {
    id: "T2-F07-01",
    feature,
    title: "Cross-user IDOR blocked on GET, SSE /events, and DELETE",
    async run(ctx) {
      const userA = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
      const userB = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_idor_u=${Date.now()}`;

      const jobA = await createJobAndWait(ctx, userA.client, mediaUrl, {
        isGuest: !ctx.publicMode,
      });
      const jobDir = path.join(ctx.env.dataTmpDir, jobA.jobId);

      try {
        const getB = await userB.client.get(`/api/jobs/${jobA.jobId}`);
        assert.ok(
          getB.status === 401 || getB.status === 403 || getB.status === 404,
          `Expected 401/403/404 on cross-user GET, got ${getB.status}`,
        );

        const sseB = await userB.client.streamSse(`/api/jobs/${jobA.jobId}/events`, {
          timeoutMs: 5_000,
        });
        assert.ok(
          sseB.status === 401 || sseB.status === 403 || sseB.status === 404,
          `Expected 401/403/404 on cross-user SSE, got ${sseB.status}`,
        );

        const delB = await userB.client.del(`/api/jobs/${jobA.jobId}`);
        assert.ok(
          delB.status === 401 || delB.status === 403 || delB.status === 404,
          `Expected 401/403/404 on cross-user DELETE, got ${delB.status}`,
        );

        const row = await ctx.db.getJob(jobA.jobId);
        assert.equal(row?.status, "completed", "User A's job status must remain completed");
        assert.equal(fs.existsSync(jobDir), true, "User A's artifact directory must still exist");
      } finally {
        await userA.client
          .del(`/api/jobs/${jobA.jobId}`, { jobToken: jobA.jobToken })
          .catch(() => {});
      }
    },
  },
  {
    id: "T2-F07-02",
    feature,
    title: "Cross-guest IDOR and bogus jobToken blocked on GET, /events, and DELETE",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const guest1 = ctx.http.createClient();
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_idor_g=${Date.now()}`;
      const job1 = await createJobAndWait(ctx, guest1, mediaUrl, { isGuest: true });

      try {
        const guest2 = ctx.http.createClient({ jobToken: "forged_tok" });
        const get2 = await guest2.get(`/api/jobs/${job1.jobId}`, { omitCookies: true });
        const sse2 = await guest2.streamSse(`/api/jobs/${job1.jobId}/events?jobToken=forged_tok`, {
          omitCookies: true,
          timeoutMs: 5_000,
        });
        const del2 = await guest2.del(`/api/jobs/${job1.jobId}`, { omitCookies: true });

        if (ctx.publicMode) {
          assert.ok(
            get2.status === 401 || get2.status === 403 || get2.status === 404,
            `Expected 401/403/404 for foreign guest GET in PUBLIC_MODE=true, got ${get2.status}`,
          );
          assert.ok(
            sse2.status === 401 || sse2.status === 403 || sse2.status === 404,
            `Expected 401/403/404 for foreign guest SSE in PUBLIC_MODE=true, got ${sse2.status}`,
          );
          assert.ok(
            del2.status === 401 || del2.status === 403 || del2.status === 404,
            `Expected 401/403/404 for foreign guest DELETE in PUBLIC_MODE=true, got ${del2.status}`,
          );

          const row = await ctx.db.getJob(job1.jobId);
          assert.equal(row?.status, "completed", "Guest 1's job must remain completed");
        } else {
          // Self-host mode allows matching client_ip_hash when no invalid token overrides it,
          // or rejects forged_tok; verify no 500s and Guest 1's real token/cookie behaves cleanly.
          assert.notEqual(get2.status, 500);
          assert.notEqual(sse2.status, 500);
          assert.notEqual(del2.status, 500);
        }
      } finally {
        await guest1.del(`/api/jobs/${job1.jobId}`, { jobToken: job1.jobToken }).catch(() => {});
      }
    },
  },
  {
    id: "T2-F07-03",
    feature,
    title: "Missing valid-format job ID returns 404 across all 4 job routes",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser();
      const missingId = "e2e-missing-job-00000000";

      const getRes = await user.client.get(`/api/jobs/${missingId}`);
      assert.equal(getRes.status, 404, `Expected 404 on GET missing job, got ${getRes.status}`);

      const sseRes = await user.client.streamSse(`/api/jobs/${missingId}/events`, {
        timeoutMs: 5_000,
      });
      assert.equal(sseRes.status, 404, `Expected 404 on SSE missing job, got ${sseRes.status}`);

      const dlRes = await user.client.get(
        `/api/jobs/${missingId}/download?token=abc&exp=9999999999999`,
      );
      assert.ok(
        dlRes.status === 404 || dlRes.status === 403,
        `Expected 404/403 on download missing job, got ${dlRes.status}`,
      );

      const delRes = await user.client.del(`/api/jobs/${missingId}`);
      assert.equal(delRes.status, 404, `Expected 404 on DELETE missing job, got ${delRes.status}`);
    },
  },
  {
    id: "T2-F07-04",
    feature,
    title: "Mid-stream job failure emits SSE failed (refunded: true) and restores credit_ledger",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 4 });
      const preBal = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(
        preBal.balance,
        12,
        `Expected initial balance 12 (dailyLimit 8 + bonusCredits 4), got ${preBal.balance}`,
      );
      const failUrl = `${ctx.fixture.baseUrl}/media/fail-mid-stream.mp4?t2_fail=${Date.now()}`;

      const jobRes = await user.client.post("/api/jobs", {
        url: failUrl,
        mode: "video",
        quality: "720p",
        formatId: "best",
      });
      assert.ok(
        isJobCreatedStatus(jobRes.status),
        `Expected 200/201/202 on /api/jobs, got ${jobRes.status}: ${jobRes.text}`,
      );
      const { jobId, jobToken, eventsUrl } = jobRes.data;

      try {
        const ssePath =
          eventsUrl ||
          `/api/jobs/${jobId}/events${jobToken ? `?jobToken=${encodeURIComponent(jobToken)}` : ""}`;
        const sse = await user.client.streamSse(ssePath, {
          jobToken,
          timeoutMs: 25_000,
          stopOnEventTypes: ["completed", "failed"],
        });
        assert.equal(sse.status, 200);
        const failedEv = sse.events.find((e) => e.event === "failed");
        assert.ok(
          failedEv,
          `Expected SSE failed event, got: ${JSON.stringify(sse.events.map((e) => e.event))}`,
        );

        const row = await ctx.db.getJob(jobId);
        assert.equal(row?.status, "failed", `Expected DB job status='failed', got ${row?.status}`);

        if (ctx.publicMode) {
          assert.equal(
            failedEv.data?.refunded,
            true,
            `Expected failed event refunded===true in PUBLIC_MODE=true, got ${JSON.stringify(failedEv.data)}`,
          );
          const bal = await ctx.db.getUserCreditBalance(user.userId);
          assert.equal(
            bal.balance,
            12,
            `Expected balance restored to 12 (dailyLimit 8 + bonusCredits 4), got ${bal.balance}`,
          );
          assert.equal(
            bal.balance,
            preBal.balance,
            `Expected balance restored to preBal (${preBal.balance}), got ${bal.balance}`,
          );

          const ledgerRows = await ctx.db.getCreditLedger({ userId: user.userId, jobId });
          const refundRow = ledgerRows.find((r) => r.reason === "download_refund");
          assert.ok(refundRow, "Expected download_refund row in credit_ledger");
          assert.ok(Number(refundRow.delta) > 0, "Refund delta must be positive");
        }
      } finally {
        await user.client.del(`/api/jobs/${jobId}`, { jobToken }).catch(() => {});
      }
    },
  },
  {
    id: "T2-F07-05",
    feature,
    title: "UI CTA click during pulling state is a strict no-op (zero duplicate POST /api/jobs)",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const browser = await ctx.browser.launchBrowser();
      /** @type {{ id: string | null; token: string | null }} */
      const createdJob = { id: null, token: null };
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          let jobPosts = 0;
          pageCtx.page.on("request", (req) => {
            if (req.url().includes("/api/jobs") && req.method() === "POST") {
              jobPosts += 1;
            }
          });
          pageCtx.page.on("response", async (res) => {
            if (
              res.url().includes("/api/jobs") &&
              res.request().method() === "POST" &&
              isJobCreatedStatus(res.status())
            ) {
              try {
                const payload = await res.json();
                createdJob.id = typeof payload?.jobId === "string" ? payload.jobId : null;
                createdJob.token = typeof payload?.jobToken === "string" ? payload.jobToken : null;
              } catch {
                // ignore parse errors
              }
            }
          });

          const slowUrl = `${ctx.fixture.baseUrl}/media/slow-720p.mp4?delayMs=200&t2_pull=${Date.now()}`;
          await pageCtx.pasteText(slowUrl);
          await pageCtx.page.waitForFunction(
            () => {
              const stage = document.querySelector("#mediaStage");
              return stage instanceof HTMLElement && !stage.hidden;
            },
            null,
            { timeout: 15_000 },
          );

          await pageCtx.page.locator("#pullCta").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#pullCta")?.getAttribute("data-state") === "pulling",
            null,
            { timeout: 10_000 },
          );

          // Click 3 more times rapidly while pulling
          for (let i = 0; i < 3; i++) {
            await pageCtx.page.locator("#pullCta").click({ force: true });
          }

          await pageCtx.page.waitForFunction(
            () => document.querySelector("#pullCta")?.getAttribute("data-state") === "done",
            null,
            { timeout: 30_000 },
          );

          assert.equal(
            jobPosts,
            1,
            `Expected strictly 1 POST /api/jobs despite 3 extra clicks during pulling, got ${jobPosts}`,
          );
          assert.deepEqual(pageCtx.consoleErrors, []);
          assert.deepEqual(pageCtx.pageErrors, []);
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
        if (createdJob.id) {
          const cleanupClient = ctx.http.createClient();
          await cleanupClient
            .del(`/api/jobs/${createdJob.id}`, { jobToken: createdJob.token || undefined })
            .catch(() => {});
        }
      }
    },
  },
  {
    id: "T2-F07-06",
    feature,
    title: "Late SSE subscribe on completed job replays completed & double DELETE returns 404",
    async run(ctx) {
      let client;
      let isGuest = true;
      if (ctx.publicMode) {
        const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
        client = user.client;
        isGuest = false;
      } else {
        client = ctx.http.createClient();
      }
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_late=${Date.now()}`;
      const job = await createJobAndWait(ctx, client, mediaUrl, { isGuest });

      try {
        const lateSse = await client.streamSse(job.eventsUrl || `/api/jobs/${job.jobId}/events`, {
          jobToken: job.jobToken,
          timeoutMs: 10_000,
          stopOnEventTypes: ["completed", "failed"],
        });
        assert.equal(lateSse.status, 200, `Expected 200 on late SSE, got ${lateSse.status}`);
        const completedEv = lateSse.events.find((e) => e.event === "completed");
        assert.ok(completedEv, "Late SSE subscribe on completed job must replay completed event");
        assert.ok(
          typeof completedEv.data?.downloadUrl === "string" &&
            completedEv.data.downloadUrl.length > 0,
          "Replayed completed event must include downloadUrl",
        );

        const del1 = await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken });
        assert.equal(del1.status, 200, `First DELETE expected 200, got ${del1.status}`);

        const del2 = await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken });
        assert.equal(del2.status, 404, `Second DELETE expected 404, got ${del2.status}`);
      } finally {
        await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken }).catch(() => {});
      }
    },
  },
];
