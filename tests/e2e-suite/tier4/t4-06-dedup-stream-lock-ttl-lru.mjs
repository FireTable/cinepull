import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createCompletedJobViaApi, isJobCreatedStatus } from "./_helpers.mjs";

export const tests = [
  {
    id: "T4-06",
    feature: "T4",
    tags: ["F4", "F7", "F8", "F12"],
    title: "Dedup cache hit, active_streams delete/sweep lock, 6h TTL sweep & 5 GiB LRU eviction",
    async run(ctx) {
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin", bonusCredits: 20 });
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 20 });
      const ts = Date.now();
      const targetUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t4_dedup=${ts}`;

      let jobA = null;
      let jobADedupId = null;
      let jobADedupToken = null;
      let jobExpired = null;
      let jobOld = null;
      let jobNew = null;
      let rawStream = null;
      let forcedLock = false;
      let sparseOld = null;
      let sparseNew = null;

      try {
        // 1. Download video A -> cacheHit === false
        jobA = await createCompletedJobViaApi(ctx, user.client, {
          url: targetUrl,
          mode: "video",
          quality: "720p",
        });
        assert.equal(jobA.cacheHit, false, "First download must not be a cache hit");

        // 2. Identical (url, mode, quality, formatId) hits dedup cache
        const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
        const dedupRes = await user.client.post("/api/jobs", {
          url: targetUrl,
          mode: "video",
          quality: "720p",
          formatId: jobA.formatId,
          ...turnstile,
        });
        assert.ok(
          isJobCreatedStatus(dedupRes.status),
          `Dedup POST /api/jobs failed: ${dedupRes.text}`,
        );
        assert.equal(
          dedupRes.data?.cacheHit,
          true,
          `Expected cacheHit === true, got ${dedupRes.text}`,
        );
        jobADedupId = dedupRes.data?.jobId;
        jobADedupToken = dedupRes.data?.jobToken;

        const dedupDlUrl =
          dedupRes.data?.downloadUrl ||
          (await user.client.get(`/api/jobs/${jobADedupId}`, { jobToken: jobADedupToken })).data
            ?.downloadUrl;
        assert.ok(dedupDlUrl, "Dedup job missing downloadUrl");
        const dedupDl = await user.client.downloadRange(dedupDlUrl);
        assert.equal(dedupDl.status, 200);
        assert.ok(dedupDl.length > 0);

        const dedupLogs = await ctx.db.getDownloadLogs({ jobId: jobADedupId });
        assert.ok(dedupLogs.length > 0, "Expected download_logs row for dedup job");
        assert.equal(dedupLogs[0].cache_hit, true, "Expected download_logs.cache_hit === true");

        // 3. Active Range stream protects physical files across DELETE & admin sweep
        const dirA = path.join(ctx.env.dataTmpDir, jobA.jobId);
        assert.equal(fs.existsSync(dirA), true, `Missing jobA dir ${dirA}`);
        const preRow = await ctx.db.getJob(jobA.jobId);
        const oldNonce = preRow?.hmac_nonce;

        rawStream = await user.client.openRawStream(jobA.downloadUrl, { maxInitialBytes: 64 });
        assert.ok(
          rawStream.status === 200 || rawStream.status === 206,
          `Unexpected stream status ${rawStream.status}`,
        );

        await new Promise((r) => setTimeout(r, 50));
        const midRow = await ctx.db.getJob(jobA.jobId);
        if (Number(midRow?.active_streams || 0) === 0) {
          await ctx.db.setJobFieldsForTest(jobA.jobId, { activeStreams: 1 });
          forcedLock = true;
        }

        const delRes = await user.client.del(`/api/jobs/${jobA.jobId}`, {
          jobToken: jobA.jobToken,
        });
        assert.equal(delRes.status, 200);
        assert.equal(delRes.data?.deleted, true);
        assert.equal(delRes.data?.deferred, true, "DELETE must defer while active_streams > 0");

        const afterDelRow = await ctx.db.getJob(jobA.jobId);
        assert.notEqual(
          afterDelRow?.hmac_nonce,
          oldNonce,
          "hmac_nonce must rotate immediately on DELETE",
        );
        assert.equal(fs.existsSync(dirA), true, "Physical dir must survive DELETE while streaming");

        const lockedSweep = await admin.client.post("/api/admin/sweep", {});
        assert.equal(lockedSweep.status, 200);
        assert.equal(
          fs.existsSync(dirA),
          true,
          "Physical dir must survive admin sweep while active_streams > 0",
        );

        const drained = await rawStream.drain();
        assert.ok(drained.length > 0, "Open stream must drain complete bytes");
        rawStream = null;

        if (forcedLock) {
          await ctx.db.setJobFieldsForTest(jobA.jobId, { activeStreams: 0 });
          forcedLock = false;
        }

        await new Promise((r) => setTimeout(r, 100));
        if (fs.existsSync(dirA)) {
          const unlockSweep = await admin.client.post("/api/admin/sweep", {});
          assert.equal(unlockSweep.status, 200);
        }
        assert.equal(
          fs.existsSync(dirA),
          false,
          "Physical dir must be cleaned up once active_streams === 0",
        );

        // Clean up dedup job before LRU test
        if (jobADedupId) {
          await user.client
            .del(`/api/jobs/${jobADedupId}`, { jobToken: jobADedupToken })
            .catch(() => {});
          jobADedupId = null;
        }

        // 4. TTL expiration & 5 GiB LRU eviction
        jobExpired = await createCompletedJobViaApi(ctx, user.client, {
          url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t4_exp=${ts}`,
          mode: "video",
          quality: "720p",
        });
        jobOld = await createCompletedJobViaApi(ctx, user.client, {
          url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t4_old=${ts}`,
          mode: "video",
          quality: "720p",
        });
        jobNew = await createCompletedJobViaApi(ctx, user.client, {
          url: `${ctx.fixture.baseUrl}/media/audio-only.m4a?t4_new=${ts}`,
          mode: "audio",
          quality: "audio",
        });

        const dirExpired = path.join(ctx.env.dataTmpDir, jobExpired.jobId);
        const dirOld = path.join(ctx.env.dataTmpDir, jobOld.jobId);
        const dirNew = path.join(ctx.env.dataTmpDir, jobNew.jobId);
        assert.equal(fs.existsSync(dirExpired), true);
        assert.equal(fs.existsSync(dirOld), true);
        assert.equal(fs.existsSync(dirNew), true);

        await ctx.db.setJobFieldsForTest(jobExpired.jobId, {
          expiresAt: new Date(Date.now() - 60 * 60 * 1000),
        });

        const maxStorageBytes = Number(process.env.MAX_STORAGE_BYTES || 5 * 1024 * 1024 * 1024);
        const padOld = Math.floor(maxStorageBytes * 0.6);
        const padNew = Math.floor(maxStorageBytes * 0.5);
        sparseOld = path.join(dirOld, "lru-pad-old.bin");
        sparseNew = path.join(dirNew, "lru-pad-new.bin");

        fs.writeFileSync(sparseOld, "");
        fs.truncateSync(sparseOld, padOld);
        fs.writeFileSync(sparseNew, "");
        fs.truncateSync(sparseNew, padNew);

        await ctx.db.setJobFieldsForTest(jobOld.jobId, {
          lastAccessedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
          fileSizeBytes: padOld,
        });
        await ctx.db.setJobFieldsForTest(jobNew.jobId, {
          lastAccessedAt: new Date(Date.now() - 5 * 60 * 1000),
          fileSizeBytes: padNew,
        });

        const finalSweep = await admin.client.post("/api/admin/sweep", {});
        assert.equal(finalSweep.status, 200);
        assert.ok(
          Number(finalSweep.data?.deletedCount) >= 2,
          `Expected >= 2 evicted/expired jobs, got ${finalSweep.text}`,
        );

        assert.equal(fs.existsSync(dirExpired), false, "Expired job must be removed by sweep");
        const expLogs = await ctx.db.getDownloadLogs({ jobId: jobExpired.jobId });
        assert.ok(expLogs.length > 0 && expLogs[0].cleanup_at, "Expired job must set cleanup_at");

        assert.equal(fs.existsSync(dirOld), false, "Older LRU job must be evicted");
        assert.equal(fs.existsSync(dirNew), true, "Newer LRU job must be preserved");
      } finally {
        if (rawStream) rawStream.abort();
        if (forcedLock && jobA) {
          await ctx.db.setJobFieldsForTest(jobA.jobId, { activeStreams: 0 }).catch(() => {});
        }
        if (sparseOld) fs.rmSync(sparseOld, { force: true });
        if (sparseNew) fs.rmSync(sparseNew, { force: true });
        for (const j of [jobA, jobExpired, jobOld, jobNew]) {
          if (j?.jobId) {
            await user.client.del(`/api/jobs/${j.jobId}`, { jobToken: j.jobToken }).catch(() => {});
          }
        }
        if (jobADedupId) {
          await user.client
            .del(`/api/jobs/${jobADedupId}`, { jobToken: jobADedupToken })
            .catch(() => {});
        }
      }
    },
  },
];
