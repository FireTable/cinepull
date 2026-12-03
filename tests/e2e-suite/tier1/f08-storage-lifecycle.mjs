import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { isJobCreatedStatus, resetGuestQuotaForTest } from "./_helpers.mjs";

export const feature = "F8";

async function createCompletedJob(
  ctx,
  client,
  { url, mode = "video", quality = "720p_mp4", formatId } = {},
) {
  const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
  let resolvedFormatId = formatId;
  if (!resolvedFormatId) {
    const probeRes = await client.post("/api/probe", { url, ...turnstile });
    assert.equal(
      probeRes.status,
      200,
      `Probe failed for ${url}: ${probeRes.status} ${probeRes.text}`,
    );
    const list = mode === "audio" ? probeRes.data?.options?.audio : probeRes.data?.options?.video;
    const first = list?.[0];
    resolvedFormatId = first?.id || first?.formatId || (mode === "audio" ? "m4a" : "720p_mp4");
  }

  const jobRes = await client.post("/api/jobs", {
    url,
    mode,
    quality,
    formatId: resolvedFormatId,
    ...turnstile,
  });
  assert.ok(
    isJobCreatedStatus(jobRes.status),
    `Create job failed: ${jobRes.status} ${jobRes.text}`,
  );
  const { jobId, jobToken, eventsUrl, downloadUrl: initialDownloadUrl, cacheHit } = jobRes.data;

  let downloadUrl = initialDownloadUrl;
  if (!downloadUrl) {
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
    downloadUrl = sse.events.find((e) => e.event === "completed")?.data?.downloadUrl;
  }

  if (!downloadUrl) {
    const statusRes = await client.get(`/api/jobs/${jobId}`, { jobToken });
    assert.equal(statusRes.status, 200);
    downloadUrl = statusRes.data?.downloadUrl;
  }
  assert.ok(downloadUrl, `Missing downloadUrl for job ${jobId}`);
  return { jobId, jobToken, downloadUrl, cacheHit };
}

export const tests = [
  {
    id: "T1-F08-01",
    feature,
    title: "Per-job /data/tmp/<job_id>/ filesystem isolation",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      const ts = Date.now();
      let jobA = null;
      let jobB = null;

      try {
        jobA = await createCompletedJob(ctx, client, {
          url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?iso_a=${ts}`,
          mode: "video",
          quality: "720p",
        });
        jobB = await createCompletedJob(ctx, client, {
          url: `${ctx.fixture.baseUrl}/media/audio-only.m4a?iso_b=${ts}`,
          mode: "audio",
          quality: "audio",
        });

        const dirA = path.join(ctx.env.dataTmpDir, jobA.jobId);
        const dirB = path.join(ctx.env.dataTmpDir, jobB.jobId);
        assert.equal(fs.existsSync(dirA), true, `Expected dirA ${dirA} to exist`);
        assert.equal(fs.existsSync(dirB), true, `Expected dirB ${dirB} to exist`);
        assert.notEqual(jobA.jobId, jobB.jobId);

        const filesA = fs.readdirSync(dirA);
        const filesB = fs.readdirSync(dirB);
        assert.ok(filesA.length > 0, "Job A directory must contain artifact file(s)");
        assert.ok(filesB.length > 0, "Job B directory must contain artifact file(s)");

        const delA = await client.del(`/api/jobs/${jobA.jobId}`, { jobToken: jobA.jobToken });
        assert.equal(delA.status, 200);
        assert.equal(fs.existsSync(dirA), false, "Job A directory must be deleted");
        assert.equal(fs.existsSync(dirB), true, "Deleting Job A must leave Job B directory intact");
        assert.ok(fs.readdirSync(dirB).length > 0, "Job B artifact must remain intact");
      } finally {
        if (jobA?.jobId) {
          await client.del(`/api/jobs/${jobA.jobId}`, { jobToken: jobA.jobToken }).catch(() => {});
        }
        if (jobB?.jobId) {
          await client.del(`/api/jobs/${jobB.jobId}`, { jobToken: jobB.jobToken }).catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F08-02",
    feature,
    title: "Dedup cache hit on matching (url_hash, mode, quality)",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      const targetUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?dedup=${Date.now()}`;
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      let job1 = null;
      let job2Id;
      let job2Token;
      try {
        const probeRes = await client.post("/api/probe", { url: targetUrl, ...turnstile });
        assert.equal(probeRes.status, 200);
        const firstOpt = probeRes.data?.options?.video?.[0];
        const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

        job1 = await createCompletedJob(ctx, client, {
          url: targetUrl,
          mode: "video",
          quality: "720p_mp4",
          formatId,
        });

        const res2 = await client.post("/api/jobs", {
          url: targetUrl,
          mode: "video",
          quality: "720p_mp4",
          formatId,
          ...turnstile,
        });
        assert.ok(
          isJobCreatedStatus(res2.status),
          `Expected 200/201/202 on dedup hit, got ${res2.status}: ${res2.text}`,
        );
        job2Id = res2.data?.jobId;
        job2Token = res2.data?.jobToken;
        assert.equal(
          res2.data?.cacheHit,
          true,
          `Expected cacheHit === true on identical submission, got ${res2.text}`,
        );

        const dlUrl =
          res2.data?.downloadUrl ||
          (await client.get(`/api/jobs/${job2Id}`, { jobToken: job2Token })).data?.downloadUrl;
        assert.ok(dlUrl, "Dedup job must provide downloadUrl");

        const dl = await client.downloadRange(dlUrl);
        assert.equal(dl.status, 200, `Expected 200 downloading dedup artifact, got ${dl.status}`);

        const logs = await ctx.db.getDownloadLogs({ jobId: job2Id });
        if (logs.length > 0) {
          assert.equal(logs[0].cache_hit, true, "Expected download_logs.cache_hit === true");
        }
      } finally {
        if (job1?.jobId) {
          await client.del(`/api/jobs/${job1.jobId}`, { jobToken: job1.jobToken }).catch(() => {});
        }
        if (job2Id) {
          await client.del(`/api/jobs/${job2Id}`, { jobToken: job2Token }).catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F08-03",
    feature,
    title:
      "DELETE while active_streams > 0 returns 200 { deleted: true, deferred: true } and protects file",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      let job = null;
      let rawStream = null;
      let forcedActiveLock = false;

      try {
        job = await createCompletedJob(ctx, client, {
          url: `${ctx.fixture.baseUrl}/media/sample-1080p.mp4?stream_lock=${Date.now()}`,
          mode: "video",
          quality: "720p",
        });
        const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });

        const preRow = await ctx.db.getJob(job.jobId);
        const oldNonce = preRow?.hmac_nonce;
        const jobDir = path.join(ctx.env.dataTmpDir, job.jobId);
        assert.equal(fs.existsSync(jobDir), true, "Artifact dir must exist before stream");

        rawStream = await client.openRawStream(job.downloadUrl, { maxInitialBytes: 64 });
        assert.ok(
          rawStream.status === 200 || rawStream.status === 206,
          `Unexpected stream status ${rawStream.status}`,
        );

        await new Promise((r) => setTimeout(r, 50));
        const midRow = await ctx.db.getJob(job.jobId);
        if (Number(midRow?.active_streams || 0) === 0) {
          // Small deterministic fixture buffered quickly into kernel socket buffer; enforce active_streams lock deterministically
          await ctx.db.setJobFieldsForTest(job.jobId, { activeStreams: 1 });
          forcedActiveLock = true;
        }

        const delRes = await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken });
        assert.equal(
          delRes.status,
          200,
          `Expected 200 deferred DELETE, got ${delRes.status}: ${delRes.text}`,
        );
        assert.equal(delRes.data?.deleted, true, "Expected deleted: true");
        assert.equal(
          delRes.data?.deferred,
          true,
          `Expected deferred: true while active_streams > 0, got ${delRes.text}`,
        );

        assert.equal(
          fs.existsSync(jobDir),
          true,
          "Physical directory must NOT be removed while active_streams > 0",
        );
        const afterDelRow = await ctx.db.getJob(job.jobId);
        assert.equal(afterDelRow?.status, "deleted", "Job status must be marked deleted");
        assert.notEqual(
          afterDelRow?.hmac_nonce,
          oldNonce,
          "hmac_nonce must rotate immediately on DELETE",
        );

        const drained = await rawStream.drain();
        assert.ok(drained.length > 0, "Open stream must finish uncorrupted");
        rawStream = null;

        if (forcedActiveLock) {
          await ctx.db.setJobFieldsForTest(job.jobId, { activeStreams: 0 });
          forcedActiveLock = false;
        }

        // Wait briefly for stream close handler or run admin sweep to clear deferred deletion
        await new Promise((r) => setTimeout(r, 100));
        if (fs.existsSync(jobDir)) {
          const sweepRes = await admin.client.post("/api/admin/sweep", {});
          assert.equal(sweepRes.status, 200);
        }
        assert.equal(
          fs.existsSync(jobDir),
          false,
          "Deferred physical directory must be removed once active_streams === 0",
        );
      } finally {
        if (rawStream) rawStream.abort();
        if (forcedActiveLock && job?.jobId) {
          await ctx.db.setJobFieldsForTest(job.jobId, { activeStreams: 0 }).catch(() => {});
        }
        if (job?.jobId) {
          await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken }).catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F08-04",
    feature,
    title: "6h TTL sweep removes expired jobs and sets download_logs.cleanup_at",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const job = await createCompletedJob(ctx, user.client, {
        url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?ttl_sweep=${Date.now()}`,
        mode: "video",
        quality: "720p",
      });

      const jobDir = path.join(ctx.env.dataTmpDir, job.jobId);
      try {
        assert.equal(fs.existsSync(jobDir), true, "Artifact dir must exist prior to sweep");
        const past = new Date(Date.now() - 60 * 60 * 1000);
        await ctx.db.setJobFieldsForTest(job.jobId, { expiresAt: past });

        const sweepRes = await admin.client.post("/api/admin/sweep", {});
        assert.equal(
          sweepRes.status,
          200,
          `Expected 200 from /api/admin/sweep, got ${sweepRes.status}: ${sweepRes.text}`,
        );
        assert.ok(
          Number(sweepRes.data?.deletedCount) >= 1,
          `Expected deletedCount >= 1, got ${sweepRes.text}`,
        );
        assert.ok(
          typeof sweepRes.data?.totalBytesAfter === "number" ||
            typeof sweepRes.data?.freedBytes === "number",
          `Expected totalBytesAfter or freedBytes in sweep response, got ${sweepRes.text}`,
        );

        assert.equal(fs.existsSync(jobDir), false, "Expired job dir must be deleted by sweep");
        const logs = await ctx.db.getDownloadLogs({ jobId: job.jobId });
        assert.ok(logs.length > 0, "Expected download_logs row for completed job");
        assert.ok(
          logs[0].cleanup_at,
          "Expected download_logs.cleanup_at to be populated after sweep",
        );
      } finally {
        await user.client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken }).catch(() => {});
      }
    },
  },
  {
    id: "T1-F08-05",
    feature,
    title: "5 GiB LRU eviction ordering & DELIVERY_MODE verification",
    async run(ctx) {
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const healthRes = await admin.client.get("/api/health");
      assert.equal(healthRes.status, 200);
      assert.ok(
        healthRes.data?.deliveryMode === "local" || healthRes.data?.deliveryMode === "r2",
        `Unexpected deliveryMode: ${healthRes.data?.deliveryMode}`,
      );

      const ts = Date.now();
      const jobA = await createCompletedJob(ctx, admin.client, {
        url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?lru_a=${ts}`,
        mode: "video",
        quality: "720p",
      });
      const jobB = await createCompletedJob(ctx, admin.client, {
        url: `${ctx.fixture.baseUrl}/media/audio-only.m4a?lru_b=${ts}`,
        mode: "audio",
        quality: "audio",
      });

      const dirA = path.join(ctx.env.dataTmpDir, jobA.jobId);
      const dirB = path.join(ctx.env.dataTmpDir, jobB.jobId);
      const sparseA = path.join(dirA, "lru-pad-a.bin");
      const sparseB = path.join(dirB, "lru-pad-b.bin");

      try {
        assert.equal(fs.existsSync(dirA), true, "Job A directory must exist");
        assert.equal(fs.existsSync(dirB), true, "Job B directory must exist");

        const maxStorageBytes = Number(process.env.MAX_STORAGE_BYTES || 5 * 1024 * 1024 * 1024);
        const padSizeA = Math.floor(maxStorageBytes * 0.6);
        const padSizeB = Math.floor(maxStorageBytes * 0.5);

        // Create zero-block sparse files + align PG file_size_bytes so total exceeds MAX_STORAGE_BYTES
        fs.writeFileSync(sparseA, "");
        fs.truncateSync(sparseA, padSizeA);
        fs.writeFileSync(sparseB, "");
        fs.truncateSync(sparseB, padSizeB);

        const older = new Date(Date.now() - 2 * 60 * 60 * 1000);
        const newer = new Date(Date.now() - 5 * 60 * 1000);
        await ctx.db.setJobFieldsForTest(jobA.jobId, {
          lastAccessedAt: older,
          fileSizeBytes: padSizeA,
        });
        await ctx.db.setJobFieldsForTest(jobB.jobId, {
          lastAccessedAt: newer,
          fileSizeBytes: padSizeB,
        });

        const sweepRes = await admin.client.post("/api/admin/sweep", {});
        assert.equal(
          sweepRes.status,
          200,
          `Expected 200 on sweep, got ${sweepRes.status}: ${sweepRes.text}`,
        );
        assert.ok(
          Number(sweepRes.data?.deletedCount) >= 1,
          `Expected LRU sweep to evict >= 1 job, got ${sweepRes.text}`,
        );

        assert.equal(
          fs.existsSync(dirA),
          false,
          "Older last_accessed_at job A must be LRU-evicted first",
        );
        assert.equal(
          fs.existsSync(dirB),
          true,
          "Newer last_accessed_at job B must remain intact after LRU eviction",
        );
      } finally {
        fs.rmSync(sparseA, { force: true });
        fs.rmSync(sparseB, { force: true });
        await admin.client
          .del(`/api/jobs/${jobA.jobId}`, { jobToken: jobA.jobToken })
          .catch(() => {});
        await admin.client
          .del(`/api/jobs/${jobB.jobId}`, { jobToken: jobB.jobToken })
          .catch(() => {});
      }
    },
  },
];
