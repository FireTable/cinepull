import assert from "node:assert/strict";

import {
  createCompletedJobViaApi,
  getErrorCode,
  resetGuestQuotaForTest,
  withModeServer,
} from "./_helpers.mjs";

export const tests = [
  {
    id: "T4-05",
    feature: "T4",
    tags: ["F5", "F6", "F9", "F11", "F12"],
    title:
      "Public SaaS guest lifecycle: Turnstile, quality locks (1080p/4K), 3/day limit & 0-credit transcript",
    async run(ctx) {
      await withModeServer(ctx, true, async (pubCtx) => {
        await resetGuestQuotaForTest(pubCtx);
        pubCtx.fixture.setTurnstileMode("standard");

        const guest = pubCtx.http.createClient();
        const createdJobs = [];

        try {
          // 1. Missing and invalid Turnstile tokens rejected
          const watchUrl = `${pubCtx.fixture.baseUrl}/watch/with-subs`;
          const missingProbe = await guest.post("/api/probe", { url: watchUrl });
          assert.equal(
            missingProbe.status,
            403,
            `Expected 403 TURNSTILE_FAILED without token, got ${missingProbe.status}`,
          );
          assert.equal(getErrorCode(missingProbe), "TURNSTILE_FAILED");

          const badProbe = await guest.post("/api/probe", {
            url: watchUrl,
            turnstileToken: "INVALID.DUMMY.TOKEN",
          });
          assert.equal(badProbe.status, 403);
          assert.equal(getErrorCode(badProbe), "TURNSTILE_FAILED");

          const missingJob = await guest.post("/api/jobs", {
            url: `${pubCtx.fixture.baseUrl}/media/sample-720p.mp4`,
            mode: "video",
            quality: "720p",
            formatId: "best",
          });
          assert.equal(missingJob.status, 403);
          assert.equal(getErrorCode(missingJob), "TURNSTILE_FAILED");

          const token = pubCtx.env.turnstileDummyToken;

          // 2. Guest 1080p and 4K quality locks
          for (const [quality, mediaPath] of [
            ["1080p", "/media/sample-1080p.mp4"],
            ["4k", "/media/sample-4k.mp4"],
          ]) {
            const mediaUrl = `${pubCtx.fixture.baseUrl}${mediaPath}?t4_lock=${quality}_${Date.now()}`;
            const probeRes = await guest.post("/api/probe", {
              url: mediaUrl,
              turnstileToken: token,
            });
            assert.equal(probeRes.status, 200, `Probe ${quality} failed: ${probeRes.text}`);
            const firstOpt = probeRes.data?.options?.video?.[0];
            const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

            const lockedRes = await guest.post("/api/jobs", {
              url: mediaUrl,
              mode: "video",
              quality,
              formatId,
              turnstileToken: token,
            });
            assert.equal(
              lockedRes.status,
              403,
              `Expected 403 QUALITY_LOCKED for guest ${quality}, got ${lockedRes.status}: ${lockedRes.text}`,
            );
            assert.ok(
              ["QUALITY_LOCKED", "QUALITY_NOT_ALLOWED"].includes(getErrorCode(lockedRes)),
              `Expected QUALITY_LOCKED/QUALITY_NOT_ALLOWED, got ${lockedRes.text}`,
            );
          }

          // 3. Guest executes 3 x 720p downloads successfully
          for (let i = 1; i <= 3; i++) {
            const job = await createCompletedJobViaApi(pubCtx, guest, {
              url: `${pubCtx.fixture.baseUrl}/media/sample-720p.mp4?t4_q=${i}_${Date.now()}`,
              mode: "video",
              quality: "720p",
              turnstileToken: token,
            });
            createdJobs.push(job);
            const dl = await guest.downloadRange(job.downloadUrl);
            assert.equal(dl.status, 200, `Guest download #${i} failed: ${dl.status}`);
            assert.ok(dl.length > 0);
          }

          // 4. 4th 720p guest job hits 402 INSUFFICIENT_CREDITS daily quota
          const fourthUrl = `${pubCtx.fixture.baseUrl}/media/sample-720p.mp4?t4_q=4_${Date.now()}`;
          const fourthProbe = await guest.post("/api/probe", {
            url: fourthUrl,
            turnstileToken: token,
          });
          const fourthOpt = fourthProbe.data?.options?.video?.[0];
          const fourthFormat = fourthOpt?.id || fourthOpt?.formatId || "720p_mp4";
          const fourthJob = await guest.post("/api/jobs", {
            url: fourthUrl,
            mode: "video",
            quality: "720p",
            formatId: fourthFormat,
            turnstileToken: token,
          });
          assert.equal(
            fourthJob.status,
            402,
            `Expected 402 INSUFFICIENT_CREDITS on 4th daily guest job, got ${fourthJob.status}: ${fourthJob.text}`,
          );
          assert.equal(
            fourthJob.json?.error?.code,
            "INSUFFICIENT_CREDITS",
            `Expected INSUFFICIENT_CREDITS error code on 4th daily guest job, got ${fourthJob.text}`,
          );

          // 5. Transcript remains 0 credits & unaffected by video daily quota
          const txRes = await guest.post("/api/transcript", {
            url: watchUrl,
            turnstileToken: token,
          });
          assert.equal(
            txRes.status,
            200,
            `Expected 200 for guest transcript after video quota exhausted, got ${txRes.status}: ${txRes.text}`,
          );
          assert.ok(
            typeof txRes.data?.markdown === "string" && txRes.data.markdown.length > 0,
            "Expected non-empty markdown transcript",
          );
        } finally {
          for (const job of createdJobs) {
            await guest.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken }).catch(() => {});
          }
          await resetGuestQuotaForTest(pubCtx).catch(() => {});
          pubCtx.fixture.resetStubs();
        }
      });
    },
  },
];
