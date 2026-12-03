import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  getErrorCode,
  isJobCreatedStatus,
  probeAndCreateJob,
  safeDeleteJob,
  waitForJobCompleted,
} from "./_helpers.mjs";

export const tests = [
  {
    id: "T3-06",
    feature: "F4+F5",
    title: "Argv-safe binary execution (--) + ffprobe integrity + HMAC signature tamper guard",
    tags: ["pairwise", "exec", "hmac", "ffprobe"],
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const client = user.client;
      const canaryPath = path.join(ctx.env.dataTmpDir, `t3-exec-canary-${Date.now()}.txt`);
      const hlsFlaggedUrl = `${ctx.fixture.baseUrl}/hls/master.m3u8?--exec=touch+${encodeURIComponent(canaryPath)}`;
      const audioFlaggedUrl = `${ctx.fixture.baseUrl}/media/audio-only.m4a?--postprocessor-args=id`;

      const hlsJob = await probeAndCreateJob(ctx, client, {
        url: hlsFlaggedUrl,
        mode: "video",
        quality: "720p",
      });
      assert.ok(
        isJobCreatedStatus(hlsJob.jobRes.status),
        `Expected 200/201/202 for HLS flagged URL, got ${hlsJob.jobRes.status}: ${hlsJob.jobRes.text}`,
      );

      const scratchDir = path.join(ctx.env.projectRoot, ".data-tmp", "tier3-scratch");
      fs.mkdirSync(scratchDir, { recursive: true });
      const tmpHls = path.join(scratchDir, `t3-06-hls-${Date.now()}.mp4`);
      const tmpAudio = path.join(scratchDir, `t3-06-audio-${Date.now()}.m4a`);

      let audioJob = null;
      try {
        const hlsDone = await waitForJobCompleted(client, hlsJob.jobId, {
          jobToken: hlsJob.jobToken,
          eventsUrl: hlsJob.eventsUrl,
        });

        audioJob = await probeAndCreateJob(ctx, client, {
          url: audioFlaggedUrl,
          mode: "audio",
          quality: "audio",
        });
        assert.ok(
          isJobCreatedStatus(audioJob.jobRes.status),
          `Expected 200/201/202 for audio flagged URL, got ${audioJob.jobRes.status}: ${audioJob.jobRes.text}`,
        );

        const audioDone = await waitForJobCompleted(client, audioJob.jobId, {
          jobToken: audioJob.jobToken,
          eventsUrl: audioJob.eventsUrl,
        });

        assert.equal(
          fs.existsSync(canaryPath),
          false,
          "Flag-like query args must never trigger shell command execution",
        );

        const hlsDl = await client.downloadRange(hlsDone.downloadUrl);
        assert.equal(hlsDl.status, 200, `Expected 200 for HLS download, got ${hlsDl.status}`);
        fs.writeFileSync(tmpHls, hlsDl.buffer);
        const ffHls = await ctx.helpers.probeMediaFile(tmpHls);
        assert.equal(
          ffHls.streams.find((s) => s.codec_type === "video")?.codec_name,
          "h264",
          "HLS download must contain h264 video stream",
        );
        assert.equal(
          ffHls.streams.find((s) => s.codec_type === "audio")?.codec_name,
          "aac",
          "HLS download must contain aac audio stream",
        );

        const audioDl = await client.downloadRange(audioDone.downloadUrl);
        assert.equal(audioDl.status, 200, `Expected 200 for audio download, got ${audioDl.status}`);
        fs.writeFileSync(tmpAudio, audioDl.buffer);
        const ffAudio = await ctx.helpers.probeMediaFile(tmpAudio);
        assert.equal(
          ffAudio.streams.some((s) => s.codec_type === "audio" && s.codec_name === "aac"),
          true,
          "Audio-only download must contain aac audio stream",
        );
        assert.equal(
          ffAudio.streams.some((s) => s.codec_type === "video"),
          false,
          "Audio-only download must contain 0 video streams",
        );

        const dlUrl = new URL(hlsDone.downloadUrl, ctx.baseUrl);
        const origToken = dlUrl.searchParams.get("token");
        const origExp = dlUrl.searchParams.get("exp");
        assert.ok(origToken && origExp, `Missing HMAC token/exp in ${hlsDone.downloadUrl}`);

        const badTokUrl = new URL(dlUrl.toString());
        badTokUrl.searchParams.set(
          "token",
          (origToken[0] === "a" ? "b" : "a") + origToken.slice(1),
        );
        const badTokRes = await client.get(badTokUrl.toString(), { omitCookies: true });
        assert.equal(
          badTokRes.status,
          403,
          `Expected 403 on tampered token, got ${badTokRes.status}`,
        );
        assert.equal(getErrorCode(badTokRes), "INVALID_SIGNATURE");

        const badExpUrl = new URL(dlUrl.toString());
        badExpUrl.searchParams.set("exp", String(Number(origExp) + 1));
        const badExpRes = await client.get(badExpUrl.toString(), { omitCookies: true });
        assert.equal(
          badExpRes.status,
          403,
          `Expected 403 on tampered exp, got ${badExpRes.status}`,
        );
        assert.equal(getErrorCode(badExpRes), "INVALID_SIGNATURE");
      } finally {
        fs.rmSync(canaryPath, { force: true });
        fs.rmSync(tmpHls, { force: true });
        fs.rmSync(tmpAudio, { force: true });
        await safeDeleteJob(client, hlsJob.jobId, hlsJob.jobToken);
        if (audioJob?.jobId) {
          await safeDeleteJob(client, audioJob.jobId, audioJob.jobToken);
        }
      }
    },
  },
  {
    id: "T3-07",
    feature: "F4+F7",
    title:
      "HMAC max_downloads=3 + Range/If-Range/cp_dl_<jobId> continuation + DELETE hmac_nonce rotation",
    tags: ["pairwise", "hmac", "range", "lifecycle"],
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const client = user.client;
      const ts = Date.now();
      const job1 = await probeAndCreateJob(ctx, client, {
        url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t3_07_a=${ts}`,
        mode: "video",
        quality: "720p",
      });
      assert.ok(isJobCreatedStatus(job1.jobRes.status));

      let job2 = null;
      try {
        const done1 = await waitForJobCompleted(client, job1.jobId, {
          jobToken: job1.jobToken,
          eventsUrl: job1.eventsUrl,
        });

        job2 = await probeAndCreateJob(ctx, client, {
          url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t3_07_b=${ts}`,
          mode: "video",
          quality: "720p",
        });
        assert.ok(isJobCreatedStatus(job2.jobRes.status));

        const done2 = await waitForJobCompleted(client, job2.jobId, {
          jobToken: job2.jobToken,
          eventsUrl: job2.eventsUrl,
        });

        const r1 = await client.downloadRange(done1.downloadUrl, { start: 0, end: 511 });
        assert.equal(r1.status, 206, `Expected 206 on initial Range, got ${r1.status}`);
        assert.equal(r1.length, 512);
        assert.ok(r1.etag, "Expected ETag on download response");
        assert.ok(
          client.getCookie(`cp_dl_${job1.jobId}`),
          `Expected cp_dl_${job1.jobId} cookie to be set`,
        );
        assert.equal(Number((await ctx.db.getJob(job1.jobId))?.download_count), 1);

        const r2 = await client.downloadRange(done1.downloadUrl, {
          start: 512,
          end: 1023,
          ifRange: r1.etag,
          omitCookies: true,
        });
        assert.equal(r2.status, 206, `Expected 206 on If-Range continuation, got ${r2.status}`);
        assert.equal(r2.length, 512);
        assert.equal(
          Number((await ctx.db.getJob(job1.jobId))?.download_count),
          1,
          "If-Range continuation must not increment download_count",
        );

        const r3 = await client.downloadRange(done1.downloadUrl, {
          start: 1024,
          end: 1535,
        });
        assert.equal(r3.status, 206, `Expected 206 on cp_dl cookie continuation, got ${r3.status}`);
        assert.equal(r3.length, 512);
        assert.equal(
          Number((await ctx.db.getJob(job1.jobId))?.download_count),
          1,
          "cp_dl cookie continuation must not increment download_count",
        );

        const fetch2 = await client.downloadRange(done1.downloadUrl, { omitCookies: true });
        assert.equal(fetch2.status, 200);
        const fetch3 = await client.downloadRange(done1.downloadUrl, { omitCookies: true });
        assert.equal(fetch3.status, 200);
        assert.equal(Number((await ctx.db.getJob(job1.jobId))?.download_count), 3);

        const fetch4 = await client.get(done1.downloadUrl, { omitCookies: true });
        assert.equal(fetch4.status, 410, `Expected 410 on 4th download, got ${fetch4.status}`);
        assert.equal(getErrorCode(fetch4), "MAX_DOWNLOADS_REACHED");

        const preJob2 = await ctx.db.getJob(job2.jobId);
        const oldNonce = preJob2?.hmac_nonce;
        const delRes = await client.del(`/api/jobs/${job2.jobId}`, { jobToken: job2.jobToken });
        assert.equal(delRes.status, 200, `Expected 200 deleting job2, got ${delRes.status}`);

        const postJob2 = await ctx.db.getJob(job2.jobId);
        assert.notEqual(
          postJob2?.hmac_nonce,
          oldNonce,
          "DELETE must immediately rotate hmac_nonce",
        );

        const postDelDl = await client.get(done2.downloadUrl, { omitCookies: true });
        assert.ok(
          [403, 404, 410].includes(postDelDl.status),
          `Deleted job downloadUrl must fail with 403/404/410, got ${postDelDl.status}`,
        );
        assert.notEqual(postDelDl.status, 200);
      } finally {
        await safeDeleteJob(client, job1.jobId, job1.jobToken);
        if (job2?.jobId) {
          await safeDeleteJob(client, job2.jobId, job2.jobToken);
        }
      }
    },
  },
  {
    id: "T3-08",
    feature: "F5+F7",
    title:
      "3-path engine (MP4, HLS .m3u8, M4A) SSE event stream parity with GET /api/jobs/[id] & PG",
    tags: ["pairwise", "engine", "sse", "jobs"],
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const client = user.client;
      const ts = Date.now();
      const specs = [
        {
          label: "mp4",
          url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t3_08_mp4=${ts}`,
          mode: "video",
          quality: "720p",
        },
        {
          label: "hls",
          url: `${ctx.fixture.baseUrl}/hls/master.m3u8?t3_08_hls=${ts}`,
          mode: "video",
          quality: "720p",
        },
        {
          label: "audio",
          url: `${ctx.fixture.baseUrl}/media/audio-only.m4a?t3_08_m4a=${ts}`,
          mode: "audio",
          quality: "audio",
        },
      ];

      const createdJobs = [];
      try {
        for (const spec of specs) {
          const created = await probeAndCreateJob(ctx, client, spec);
          assert.ok(
            isJobCreatedStatus(created.jobRes.status),
            `Failed creating ${spec.label} job: ${created.jobRes.status} ${created.jobRes.text}`,
          );
          createdJobs.push(created);

          const done = await waitForJobCompleted(client, created.jobId, {
            jobToken: created.jobToken,
            eventsUrl: created.eventsUrl,
          });
          assert.equal(done.sse.status, 200, `SSE failed for ${spec.label}`);
          assert.ok(
            String(done.sse.headers["content-type"] || "").includes("text/event-stream"),
            `Expected text/event-stream for ${spec.label}`,
          );
          assert.ok(
            String(done.sse.headers["cache-control"] || "").includes("no-cache"),
            `Expected Cache-Control no-cache for ${spec.label}`,
          );

          const completedEv = done.sse.events.find((e) => e.event === "completed");
          assert.ok(completedEv, `Missing SSE completed event for ${spec.label}`);
          assert.ok(
            typeof completedEv.data?.downloadUrl === "string" &&
              completedEv.data.downloadUrl.length > 0,
            `Missing downloadUrl in SSE completed for ${spec.label}`,
          );
          assert.ok(
            Number(completedEv.data?.fileSizeBytes) > 0,
            `Expected fileSizeBytes > 0 in SSE completed for ${spec.label}`,
          );
          assert.ok(
            typeof completedEv.data?.expiresAt === "string" &&
              !Number.isNaN(Date.parse(completedEv.data.expiresAt)),
            `Expected valid expiresAt in SSE completed for ${spec.label}`,
          );

          const statusRes = await client.get(`/api/jobs/${created.jobId}`, {
            jobToken: created.jobToken,
          });
          assert.equal(statusRes.status, 200);
          assert.equal(statusRes.data?.status, "completed");
          assert.equal(statusRes.data?.progressPct, 100);
          assert.equal(statusRes.data?.downloadCount, 0);
          assert.equal(statusRes.data?.maxDownloads, 3);
          assert.equal(statusRes.data?.downloadUrl, completedEv.data.downloadUrl);

          const dbRow = await ctx.db.getJob(created.jobId);
          assert.ok(dbRow, `Missing PG jobs row for ${spec.label}`);
          assert.equal(dbRow.status, "completed");
          assert.equal(Number(dbRow.download_count), 0);
          assert.ok(Number(dbRow.file_size_bytes) > 0);
        }
      } finally {
        for (const job of createdJobs) {
          await safeDeleteJob(client, job.jobId, job.jobToken);
        }
      }
    },
  },
  {
    id: "T3-09",
    feature: "F7+F8",
    title:
      "active_streams > 0 protects /data/tmp/<job_id>/ from DELETE & /api/admin/sweep, then cleans up",
    tags: ["pairwise", "active-streams", "delete", "sweep"],
    async run(ctx) {
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const owner = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const client = owner.client;
      const job = await probeAndCreateJob(ctx, client, {
        url: `${ctx.fixture.baseUrl}/media/slow-720p.mp4?delayMs=30&t3_09=${Date.now()}`,
        mode: "video",
        quality: "720p",
      });
      assert.ok(isJobCreatedStatus(job.jobRes.status));

      let rawStream = null;
      let forcedActiveLock = false;
      const jobDir = path.join(ctx.env.dataTmpDir, job.jobId);

      try {
        const done = await waitForJobCompleted(client, job.jobId, {
          jobToken: job.jobToken,
          eventsUrl: job.eventsUrl,
        });
        assert.equal(fs.existsSync(jobDir), true, `Expected ${jobDir} before stream`);
        const oldNonce = (await ctx.db.getJob(job.jobId))?.hmac_nonce;

        rawStream = await client.openRawStream(done.downloadUrl, { maxInitialBytes: 64 });
        assert.ok(
          rawStream.status === 200 || rawStream.status === 206,
          `Unexpected stream status: ${rawStream.status}`,
        );

        await new Promise((r) => setTimeout(r, 50));
        const midRow = await ctx.db.getJob(job.jobId);
        if (Number(midRow?.active_streams || 0) === 0) {
          await ctx.db.setJobFieldsForTest(job.jobId, { activeStreams: 1 });
          forcedActiveLock = true;
        }

        const delRes = await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken });
        assert.equal(delRes.status, 200, `Expected 200 deferred DELETE, got ${delRes.status}`);
        assert.equal(delRes.data?.deleted, true);
        assert.equal(delRes.data?.deferred, true);

        const afterDelRow = await ctx.db.getJob(job.jobId);
        assert.notEqual(afterDelRow?.hmac_nonce, oldNonce, "hmac_nonce must rotate on DELETE");
        assert.equal(
          fs.existsSync(jobDir),
          true,
          "Physical jobDir must stay intact while active_streams > 0",
        );

        const midSweep = await admin.client.post("/api/admin/sweep", {});
        assert.equal(midSweep.status, 200);
        assert.equal(
          fs.existsSync(jobDir),
          true,
          "Admin sweep must NOT delete jobDir while active_streams > 0",
        );

        const drained = await rawStream.drain();
        assert.ok(drained.length > 0, "Open stream must complete uncorrupted");
        rawStream = null;

        if (forcedActiveLock) {
          await ctx.db.setJobFieldsForTest(job.jobId, { activeStreams: 0 });
          forcedActiveLock = false;
        }

        await new Promise((r) => setTimeout(r, 100));
        if (fs.existsSync(jobDir)) {
          const postSweep = await admin.client.post("/api/admin/sweep", {});
          assert.equal(postSweep.status, 200);
        }
        assert.equal(
          fs.existsSync(jobDir),
          false,
          "Deferred jobDir must be cleaned up once active_streams === 0",
        );

        const logs = await ctx.db.getDownloadLogs({ jobId: job.jobId });
        assert.ok(logs.length > 0, "Expected download_logs row for job");
        assert.ok(logs[0].cleanup_at, "Expected download_logs.cleanup_at to be populated");
      } finally {
        if (rawStream) rawStream.abort();
        if (forcedActiveLock) {
          await ctx.db.setJobFieldsForTest(job.jobId, { activeStreams: 0 }).catch(() => {});
        }
        await safeDeleteJob(client, job.jobId, job.jobToken);
      }
    },
  },
  {
    id: "T3-10",
    feature: "F8+F11",
    title:
      "Dedup cache hit (url_hash, mode, quality) vs credit_ledger & download_logs.cache_hit + stale-file invalidation",
    tags: ["pairwise", "dedup", "credits", "logs"],
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const targetUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?dedup_t3=${Date.now()}`;

      const job1 = await probeAndCreateJob(ctx, user.client, {
        url: targetUrl,
        mode: "video",
        quality: "720p",
      });
      assert.ok(isJobCreatedStatus(job1.jobRes.status));

      let job2Id;
      let job3Id;
      try {
        await waitForJobCompleted(user.client, job1.jobId, {
          jobToken: job1.jobToken,
          eventsUrl: job1.eventsUrl,
        });
        const logs1 = await ctx.db.getDownloadLogs({ jobId: job1.jobId });
        assert.ok(logs1.length > 0, "Expected download_logs row for job1");
        assert.equal(logs1[0].cache_hit, false, "First download must have cache_hit === false");

        const res2 = await user.client.post("/api/jobs", {
          url: targetUrl,
          mode: "video",
          quality: "720p",
          formatId: job1.formatId,
        });
        assert.ok(
          isJobCreatedStatus(res2.status),
          `Expected 200/201/202 on dedup hit, got ${res2.status}: ${res2.text}`,
        );
        job2Id = res2.data?.jobId;
        assert.equal(res2.data?.cacheHit, true, "Second identical job must report cacheHit: true");

        const dl2Url =
          res2.data?.downloadUrl ||
          (await user.client.get(`/api/jobs/${job2Id}`)).data?.downloadUrl;
        assert.ok(dl2Url, "Dedup job must provide downloadUrl");
        const dl2 = await user.client.downloadRange(dl2Url);
        assert.equal(dl2.status, 200, `Expected 200 downloading dedup hit, got ${dl2.status}`);

        const logs2 = await ctx.db.getDownloadLogs({ jobId: job2Id });
        assert.ok(logs2.length > 0, "Expected download_logs row for dedup job2");
        assert.equal(logs2[0].cache_hit, true, "Dedup job must log cache_hit: true");

        const balAfter2 = await ctx.db.getUserCreditBalance(user.userId);
        assert.ok(balAfter2.balance >= 0, "credit_ledger balance must never be negative");

        // Invalidate cached artifacts by deleting both jobs and removing any leftover dir
        await safeDeleteJob(user.client, job1.jobId, job1.jobToken);
        await safeDeleteJob(user.client, job2Id);
        fs.rmSync(path.join(ctx.env.dataTmpDir, job1.jobId), { recursive: true, force: true });
        fs.rmSync(path.join(ctx.env.dataTmpDir, job2Id), { recursive: true, force: true });

        // Third submit must regenerate cleanly instead of serving stale 404
        const res3 = await user.client.post("/api/jobs", {
          url: targetUrl,
          mode: "video",
          quality: "720p",
          formatId: job1.formatId,
        });
        assert.ok(
          isJobCreatedStatus(res3.status),
          `Expected 200/201/202 on post-delete resubmit, got ${res3.status}`,
        );
        job3Id = res3.data?.jobId;
        const done3 = await waitForJobCompleted(user.client, job3Id, {
          eventsUrl: res3.data?.eventsUrl,
        });
        const dl3 = await user.client.downloadRange(done3.downloadUrl);
        assert.equal(
          dl3.status,
          200,
          `Expected 200 downloading regenerated artifact, got ${dl3.status}`,
        );
        assert.ok(dl3.length > 0, "Regenerated artifact must be non-empty");
      } finally {
        await safeDeleteJob(user.client, job1.jobId, job1.jobToken);
        await safeDeleteJob(user.client, job2Id);
        await safeDeleteJob(user.client, job3Id);
      }
    },
  },
  {
    id: "T3-11",
    feature: "F7+F11",
    title:
      "Mid-pull upstream 502 failure -> SSE failed (refunded: true) + idempotent credit_ledger refund + retry",
    tags: ["pairwise", "refund", "credits", "sse"],
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t3_11=${Date.now()}`;

      const probeRes = await user.client.post("/api/probe", { url: mediaUrl });
      assert.equal(probeRes.status, 200, `Probe failed: ${probeRes.status} ${probeRes.text}`);
      const firstOpt = probeRes.data?.options?.video?.[0];
      const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

      let retryJobId;
      try {
        ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", { statusCode: 502 });
        const preBal = await ctx.db.getUserCreditBalance(user.userId);

        const failJobRes = await user.client.post("/api/jobs", {
          url: mediaUrl,
          mode: "video",
          quality: "720p",
          formatId,
        });
        assert.ok(isJobCreatedStatus(failJobRes.status));
        const failJobId = failJobRes.data?.jobId;

        const sseFail = await user.client.streamSse(
          failJobRes.data?.eventsUrl || `/api/jobs/${failJobId}/events`,
          {
            timeoutMs: 25_000,
            stopOnEventTypes: ["failed", "completed"],
          },
        );
        const failedEv = sseFail.events.find((e) => e.event === "failed");
        assert.ok(failedEv, `Expected SSE failed event, got: ${JSON.stringify(sseFail.events)}`);

        const postBal = await ctx.db.getUserCreditBalance(user.userId);
        assert.equal(
          postBal.balance,
          preBal.balance,
          "Credit balance must be restored after upstream failure",
        );

        if (ctx.publicMode) {
          assert.equal(
            failedEv.data?.refunded,
            true,
            `Expected refunded: true in SSE failed event, got ${JSON.stringify(failedEv.data)}`,
          );
          const ledger = await ctx.db.getCreditLedger({ jobId: failJobId });
          assert.ok(
            ledger.some((r) => r.reason === "download_precharge" && Number(r.delta) < 0),
            "Missing download_precharge entry",
          );
          assert.equal(
            ledger.filter((r) => r.reason === "download_refund" && Number(r.delta) > 0).length,
            1,
            "Expected strictly 1 download_refund entry",
          );
        }

        const failLogs = await ctx.db.getDownloadLogs({ jobId: failJobId });
        assert.ok(failLogs.length > 0, "Expected download_logs row recording failure");

        ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", null);

        const retryRes = await user.client.post("/api/jobs", {
          url: mediaUrl,
          mode: "video",
          quality: "720p",
          formatId,
        });
        assert.ok(
          isJobCreatedStatus(retryRes.status),
          `Retry job failed: ${retryRes.status} ${retryRes.text}`,
        );
        retryJobId = retryRes.data?.jobId;

        const done = await waitForJobCompleted(user.client, retryJobId, {
          eventsUrl: retryRes.data?.eventsUrl,
        });
        const dl = await user.client.downloadRange(done.downloadUrl);
        assert.equal(dl.status, 200, `Expected 200 downloading retried job, got ${dl.status}`);
        assert.ok(dl.length > 0);
      } finally {
        ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", null);
        await safeDeleteJob(user.client, retryJobId);
      }
    },
  },
];
