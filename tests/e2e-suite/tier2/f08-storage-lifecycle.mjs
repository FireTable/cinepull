import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { isJobCreatedStatus } from "./_helpers.mjs";

export const feature = "F8";

async function createCompletedJob(
  ctx,
  client,
  { url, mode = "video", quality = "720p", formatId, isGuest = true } = {},
) {
  const turnstile =
    isGuest && ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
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
    id: "T2-F08-01",
    feature,
    title: "TTL & 5 GiB LRU sweep skips active_streams > 0 jobs, then cleans up at 0",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const ts = Date.now();

      const jobA = await createCompletedJob(ctx, user.client, {
        url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_sweep_a=${ts}`,
        isGuest: !ctx.publicMode,
      });
      const jobB = await createCompletedJob(ctx, user.client, {
        url: `${ctx.fixture.baseUrl}/media/audio-only.m4a?t2_sweep_b=${ts}`,
        mode: "audio",
        quality: "audio",
        isGuest: !ctx.publicMode,
      });

      const dirA = path.join(ctx.env.dataTmpDir, jobA.jobId);
      const dirB = path.join(ctx.env.dataTmpDir, jobB.jobId);
      const padA = path.join(dirA, "sweep-pad-a.bin");

      try {
        const maxStorageBytes = Number(process.env.MAX_STORAGE_BYTES || 5 * 1024 * 1024 * 1024);
        const padSize = Math.floor(maxStorageBytes * 1.1);
        fs.writeFileSync(padA, "");
        fs.truncateSync(padA, padSize);

        const past = new Date(Date.now() - 60 * 60 * 1000);
        await ctx.db.setJobFieldsForTest(jobA.jobId, {
          expiresAt: past,
          activeStreams: 1,
          fileSizeBytes: padSize,
        });
        await ctx.db.setJobFieldsForTest(jobB.jobId, {
          expiresAt: past,
          activeStreams: 0,
        });

        const sweep1 = await admin.client.post("/api/admin/sweep", {});
        assert.equal(sweep1.status, 200, `Sweep 1 failed: ${sweep1.status} ${sweep1.text}`);

        assert.equal(fs.existsSync(dirB), false, "Expired active_streams=0 job B must be deleted");
        assert.equal(
          fs.existsSync(dirA),
          true,
          "Expired active_streams=1 job A must NOT be deleted during active stream",
        );

        await ctx.db.setJobFieldsForTest(jobA.jobId, { activeStreams: 0 });
        const sweep2 = await admin.client.post("/api/admin/sweep", {});
        assert.equal(sweep2.status, 200, `Sweep 2 failed: ${sweep2.status} ${sweep2.text}`);

        assert.equal(
          fs.existsSync(dirA),
          false,
          "Job A directory must be deleted once active_streams === 0",
        );
        const logsA = await ctx.db.getDownloadLogs({ jobId: jobA.jobId });
        if (logsA.length > 0) {
          assert.ok(logsA[0].cleanup_at, "Expected download_logs.cleanup_at after sweep 2");
        }
      } finally {
        fs.rmSync(padA, { force: true });
        await ctx.db.setJobFieldsForTest(jobA.jobId, { activeStreams: 0 }).catch(() => {});
        await user.client
          .del(`/api/jobs/${jobA.jobId}`, { jobToken: jobA.jobToken })
          .catch(() => {});
        await user.client
          .del(`/api/jobs/${jobB.jobId}`, { jobToken: jobB.jobToken })
          .catch(() => {});
      }
    },
  },
  {
    id: "T2-F08-02",
    feature,
    title: "Dedup cache invalidation when physical artifact on disk was deleted",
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
      const targetUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_missing_disk=${Date.now()}`;
      const turnstile =
        isGuest && ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      const probeRes = await client.post("/api/probe", { url: targetUrl, ...turnstile });
      assert.equal(probeRes.status, 200);
      const firstOpt = probeRes.data?.options?.video?.[0];
      const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

      const job1 = await createCompletedJob(ctx, client, {
        url: targetUrl,
        mode: "video",
        quality: "720p",
        formatId,
        isGuest,
      });

      const dir1 = path.join(ctx.env.dataTmpDir, job1.jobId);
      let job2 = null;
      try {
        assert.equal(fs.existsSync(dir1), true);
        fs.rmSync(dir1, { recursive: true, force: true });
        assert.equal(fs.existsSync(dir1), false);

        job2 = await createCompletedJob(ctx, client, {
          url: targetUrl,
          mode: "video",
          quality: "720p",
          formatId,
          isGuest,
        });

        assert.equal(
          job2.cacheHit,
          false,
          "Expected cacheHit === false when physical artifact was deleted from disk",
        );
        const dir2 = path.join(ctx.env.dataTmpDir, job2.jobId);
        assert.equal(fs.existsSync(dir2), true, "Fresh job2 directory must exist on disk");

        const dl = await client.downloadRange(job2.downloadUrl);
        assert.equal(dl.status, 200);
        assert.ok(dl.buffer.length > 0, "Fresh download artifact must be non-empty");
      } finally {
        await client.del(`/api/jobs/${job1.jobId}`, { jobToken: job1.jobToken }).catch(() => {});
        if (job2) {
          await client.del(`/api/jobs/${job2.jobId}`, { jobToken: job2.jobToken }).catch(() => {});
        }
      }
    },
  },
  {
    id: "T2-F08-03",
    feature,
    title: "Dedup cache key isolates (url_hash, mode, quality)",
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
      const targetUrl = `${ctx.fixture.baseUrl}/hls/master.m3u8?t2_dedup_iso=${Date.now()}`;

      const job1 = await createCompletedJob(ctx, client, {
        url: targetUrl,
        mode: "video",
        quality: "720p",
        isGuest,
      });
      const job2 = await createCompletedJob(ctx, client, {
        url: targetUrl,
        mode: "audio",
        quality: "audio",
        isGuest,
      });

      const scratchDir = path.join(ctx.env.dataTmpDir, "t2-f08-scratch");
      fs.mkdirSync(scratchDir, { recursive: true });
      const tmpFile = path.join(scratchDir, `t2-f08-03-${Date.now()}.m4a`);

      try {
        assert.equal(
          job2.cacheHit,
          false,
          "Audio job for same URL must NOT hit video 720p dedup cache",
        );

        const dl = await client.downloadRange(job2.downloadUrl);
        assert.equal(dl.status, 200);
        fs.writeFileSync(tmpFile, dl.buffer);
        const ff = await ctx.helpers.probeMediaFile(tmpFile);
        assert.ok(
          ff.streams.some((s) => s.codec_type === "audio"),
          "Audio job must have audio stream",
        );
        assert.equal(
          ff.streams.some((s) => s.codec_type === "video"),
          false,
          "Audio job must have 0 video streams",
        );
      } finally {
        fs.rmSync(tmpFile, { force: true });
        await client.del(`/api/jobs/${job1.jobId}`, { jobToken: job1.jobToken }).catch(() => {});
        await client.del(`/api/jobs/${job2.jobId}`, { jobToken: job2.jobToken }).catch(() => {});
      }
    },
  },
  {
    id: "T2-F08-04",
    feature,
    title: "Deferred DELETE rotates hmac_nonce (blocks new fetches while open stream drains)",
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
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const job = await createCompletedJob(ctx, client, {
        url: `${ctx.fixture.baseUrl}/media/slow-720p.mp4?delayMs=40&t2_defer=${Date.now()}`,
        mode: "video",
        quality: "720p",
        isGuest,
      });

      const jobDir = path.join(ctx.env.dataTmpDir, job.jobId);
      let rawStream = null;
      let forcedActiveLock = false;

      try {
        rawStream = await client.openRawStream(job.downloadUrl, { maxInitialBytes: 64 });
        assert.ok(rawStream.status === 200 || rawStream.status === 206);

        await new Promise((r) => setTimeout(r, 50));
        const midRow = await ctx.db.getJob(job.jobId);
        if (Number(midRow?.active_streams || 0) === 0) {
          await ctx.db.setJobFieldsForTest(job.jobId, { activeStreams: 1 });
          forcedActiveLock = true;
        }

        const delRes = await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken });
        assert.equal(delRes.status, 200);
        assert.equal(delRes.data?.deleted, true);
        assert.equal(delRes.data?.deferred, true);

        // BEFORE draining open stream, verify rotated hmac_nonce/deleted status rejects new fetches
        const newFetch = await client.get(job.downloadUrl, { omitCookies: true });
        assert.ok(
          newFetch.status === 403 || newFetch.status === 410 || newFetch.status === 404,
          `Expected 403/410/404 for new fetch after deferred DELETE, got ${newFetch.status}`,
        );
        assert.notEqual(newFetch.status, 200);

        const drained = await rawStream.drain();
        assert.ok(drained.length > 0, "Existing open stream must finish draining intact");
        rawStream = null;

        if (forcedActiveLock) {
          await ctx.db.setJobFieldsForTest(job.jobId, { activeStreams: 0 });
          forcedActiveLock = false;
        }

        await new Promise((r) => setTimeout(r, 100));
        if (fs.existsSync(jobDir)) {
          const sweepRes = await admin.client.post("/api/admin/sweep", {});
          assert.equal(sweepRes.status, 200);
        }
        assert.equal(
          fs.existsSync(jobDir),
          false,
          "Job directory must be removed once active_streams reaches 0",
        );
      } finally {
        if (rawStream) rawStream.abort();
        if (forcedActiveLock) {
          await ctx.db.setJobFieldsForTest(job.jobId, { activeStreams: 0 }).catch(() => {});
        }
        await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken }).catch(() => {});
      }
    },
  },
  {
    id: "T2-F08-05",
    feature,
    title: "3-job 5 GiB LRU stops evicting once remaining usage <= MAX_STORAGE_BYTES",
    async run(ctx) {
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const ts = Date.now();

      const jobA = await createCompletedJob(ctx, admin.client, {
        url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_lru3_a=${ts}`,
        isGuest: !ctx.publicMode,
      });
      const jobB = await createCompletedJob(ctx, admin.client, {
        url: `${ctx.fixture.baseUrl}/media/sample-1080p.mp4?t2_lru3_b=${ts}`,
        quality: "720p",
        isGuest: !ctx.publicMode,
      });
      const jobC = await createCompletedJob(ctx, admin.client, {
        url: `${ctx.fixture.baseUrl}/media/audio-only.m4a?t2_lru3_c=${ts}`,
        mode: "audio",
        quality: "audio",
        isGuest: !ctx.publicMode,
      });

      const dirA = path.join(ctx.env.dataTmpDir, jobA.jobId);
      const dirB = path.join(ctx.env.dataTmpDir, jobB.jobId);
      const dirC = path.join(ctx.env.dataTmpDir, jobC.jobId);
      const padA = path.join(dirA, "pad-a.bin");
      const padB = path.join(dirB, "pad-b.bin");
      const padC = path.join(dirC, "pad-c.bin");

      try {
        const maxStorageBytes = Number(process.env.MAX_STORAGE_BYTES || 5 * 1024 * 1024 * 1024);
        const sizeA = Math.floor(maxStorageBytes * 0.35);
        const sizeB = Math.floor(maxStorageBytes * 0.35);
        const sizeC = Math.floor(maxStorageBytes * 0.4);

        for (const [f, s] of [
          [padA, sizeA],
          [padB, sizeB],
          [padC, sizeC],
        ]) {
          fs.writeFileSync(f, "");
          fs.truncateSync(f, s);
        }

        const now = Date.now();
        await ctx.db.setJobFieldsForTest(jobA.jobId, {
          lastAccessedAt: new Date(now - 3 * 60 * 60 * 1000),
          fileSizeBytes: sizeA,
        });
        await ctx.db.setJobFieldsForTest(jobB.jobId, {
          lastAccessedAt: new Date(now - 2 * 60 * 60 * 1000),
          fileSizeBytes: sizeB,
        });
        await ctx.db.setJobFieldsForTest(jobC.jobId, {
          lastAccessedAt: new Date(now - 1 * 60 * 60 * 1000),
          fileSizeBytes: sizeC,
        });

        const sweepRes = await admin.client.post("/api/admin/sweep", {});
        assert.equal(sweepRes.status, 200, `Sweep failed: ${sweepRes.status} ${sweepRes.text}`);

        assert.equal(fs.existsSync(dirA), false, "Oldest job A (35%) must be evicted");
        assert.equal(fs.existsSync(dirB), true, "Middle job B (35%) must remain (35%+40%<=100%)");
        assert.equal(fs.existsSync(dirC), true, "Newest job C (40%) must remain");
      } finally {
        fs.rmSync(padA, { force: true });
        fs.rmSync(padB, { force: true });
        fs.rmSync(padC, { force: true });
        await admin.client
          .del(`/api/jobs/${jobA.jobId}`, { jobToken: jobA.jobToken })
          .catch(() => {});
        await admin.client
          .del(`/api/jobs/${jobB.jobId}`, { jobToken: jobB.jobToken })
          .catch(() => {});
        await admin.client
          .del(`/api/jobs/${jobC.jobId}`, { jobToken: jobC.jobToken })
          .catch(() => {});
      }
    },
  },
  {
    id: "T2-F08-06",
    feature,
    title: "Successful download refreshes last_accessed_at for LRU ordering",
    async run(ctx) {
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const ts = Date.now();

      const jobA = await createCompletedJob(ctx, admin.client, {
        url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_touch_a=${ts}`,
        isGuest: !ctx.publicMode,
      });
      const jobB = await createCompletedJob(ctx, admin.client, {
        url: `${ctx.fixture.baseUrl}/media/audio-only.m4a?t2_touch_b=${ts}`,
        mode: "audio",
        quality: "audio",
        isGuest: !ctx.publicMode,
      });

      const dirA = path.join(ctx.env.dataTmpDir, jobA.jobId);
      const dirB = path.join(ctx.env.dataTmpDir, jobB.jobId);
      const padA = path.join(dirA, "pad-a.bin");
      const padB = path.join(dirB, "pad-b.bin");

      try {
        const now = Date.now();
        const olderA = new Date(now - 3 * 60 * 60 * 1000);
        const newerB = new Date(now - 1 * 60 * 60 * 1000);
        await ctx.db.setJobFieldsForTest(jobA.jobId, { lastAccessedAt: olderA });
        await ctx.db.setJobFieldsForTest(jobB.jobId, { lastAccessedAt: newerB });

        // Download Job A -> should refresh Job A's last_accessed_at to ~NOW()
        const dlA = await admin.client.downloadRange(jobA.downloadUrl, { start: 0, end: 511 });
        assert.equal(dlA.status, 206);

        const rowA = await ctx.db.getJob(jobA.jobId);
        const rowB = await ctx.db.getJob(jobB.jobId);
        assert.ok(
          Date.parse(rowA?.last_accessed_at) > Date.parse(rowB?.last_accessed_at),
          `Expected Job A last_accessed_at (${rowA?.last_accessed_at}) > Job B (${rowB?.last_accessed_at})`,
        );

        const maxStorageBytes = Number(process.env.MAX_STORAGE_BYTES || 5 * 1024 * 1024 * 1024);
        const sizeA = Math.floor(maxStorageBytes * 0.6);
        const sizeB = Math.floor(maxStorageBytes * 0.5);
        fs.writeFileSync(padA, "");
        fs.truncateSync(padA, sizeA);
        fs.writeFileSync(padB, "");
        fs.truncateSync(padB, sizeB);
        await ctx.db.setJobFieldsForTest(jobA.jobId, { fileSizeBytes: sizeA });
        await ctx.db.setJobFieldsForTest(jobB.jobId, { fileSizeBytes: sizeB });

        const sweepRes = await admin.client.post("/api/admin/sweep", {});
        assert.equal(sweepRes.status, 200);

        assert.equal(fs.existsSync(dirB), false, "Older Job B must be evicted by LRU");
        assert.equal(
          fs.existsSync(dirA),
          true,
          "Recently downloaded Job A must survive LRU eviction",
        );
      } finally {
        fs.rmSync(padA, { force: true });
        fs.rmSync(padB, { force: true });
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
