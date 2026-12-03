import assert from "node:assert/strict";
import crypto from "node:crypto";

import { getErrorCode, isJobCreatedStatus } from "./_helpers.mjs";

export const feature = "F4";

async function createAndCompleteVideoJob(ctx, client, mediaUrl, { isGuest = true } = {}) {
  const turnstile =
    isGuest && ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
  const probeRes = await client.post("/api/probe", { url: mediaUrl, ...turnstile });
  assert.equal(probeRes.status, 200, `Probe failed: ${probeRes.status} ${probeRes.text}`);
  const firstOpt = probeRes.data?.options?.video?.[0];
  const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

  const jobRes = await client.post("/api/jobs", {
    url: mediaUrl,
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
  if (downloadUrl) {
    return { jobId, jobToken, downloadUrl };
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
    return { jobId, jobToken, downloadUrl: completed.data.downloadUrl };
  }

  const statusRes = await client.get(`/api/jobs/${jobId}`, { jobToken });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data?.status, "completed");
  return { jobId, jobToken, downloadUrl: statusRes.data.downloadUrl };
}

export const tests = [
  {
    id: "T2-F04-01",
    feature,
    title: "formatId regex and length boundaries (0, 64, 65 chars, leading -/., .., newline)",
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
      const turnstile =
        isGuest && ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_fmt=${Date.now()}`;

      const beforeJobs = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      const countBefore = Number(beforeJobs[0]?.cnt ?? 0);

      const invalidFormatIds = [
        "",
        "-f",
        ".hidden",
        "best.",
        "a..b",
        "a".repeat(65),
        "137\n--exec=id",
      ];
      for (const formatId of invalidFormatIds) {
        const res = await client.post("/api/jobs", {
          url: mediaUrl,
          mode: "video",
          quality: "720p",
          formatId,
          ...turnstile,
        });
        assert.equal(
          res.status,
          400,
          `Expected 400 for invalid formatId=${JSON.stringify(formatId)}, got ${res.status}: ${res.text}`,
        );
      }

      const afterInvalid = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      assert.equal(
        Number(afterInvalid[0]?.cnt ?? 0),
        countBefore,
        "Invalid formatIds must insert 0 jobs",
      );

      // Valid regex boundaries: 64 chars and "+" combo must NOT fail formatId validation
      for (const validFmt of ["a".repeat(64), "137+140"]) {
        const res = await client.post("/api/jobs", {
          url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_vfmt=${crypto.randomUUID().slice(0, 6)}`,
          mode: "video",
          quality: "720p",
          formatId: validFmt,
          ...turnstile,
        });
        assert.notEqual(res.status, 500, `Valid formatId=${validFmt} must never return 500`);
        if (res.status === 400) {
          assert.notEqual(
            getErrorCode(res),
            "INVALID_FORMAT_ID",
            `Valid formatId=${validFmt} must not trigger INVALID_FORMAT_ID`,
          );
        }
        if (isJobCreatedStatus(res.status) && res.data?.jobId) {
          const jobId = res.data.jobId;
          const jobToken = res.data.jobToken;
          try {
            await client
              .streamSse(
                res.data.eventsUrl ||
                  `/api/jobs/${jobId}/events${jobToken ? `?jobToken=${encodeURIComponent(jobToken)}` : ""}`,
                { jobToken, timeoutMs: 15_000, stopOnEventTypes: ["completed", "failed"] },
              )
              .catch(() => {});
          } finally {
            await client.del(`/api/jobs/${jobId}`, { jobToken }).catch(() => {});
          }
        }
      }
    },
  },
  {
    id: "T2-F04-02",
    feature,
    title: "Leading - CLI args, NUL/newline injection in url & jobId boundaries",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      const badUrls = [
        "-o /tmp/x",
        "--exec=id",
        `${ctx.fixture.baseUrl}/media/sample-720p.mp4\n--exec=id`,
        `${ctx.fixture.baseUrl}/media/sample-720p.mp4\0`,
      ];

      for (const badUrl of badUrls) {
        const probeRes = await client.post("/api/probe", { url: badUrl, ...turnstile });
        assert.ok(
          probeRes.status === 400 || probeRes.status === 403,
          `Expected 400/403 on /api/probe for ${JSON.stringify(badUrl)}, got ${probeRes.status}`,
        );
        assert.notEqual(probeRes.status, 500);

        const jobRes = await client.post("/api/jobs", {
          url: badUrl,
          mode: "video",
          quality: "720p",
          formatId: "best",
          ...turnstile,
        });
        assert.ok(
          jobRes.status === 400 || jobRes.status === 403,
          `Expected 400/403 on /api/jobs for ${JSON.stringify(badUrl)}, got ${jobRes.status}`,
        );
        assert.notEqual(jobRes.status, 500);
      }

      for (const badId of ["-bad", "a".repeat(65)]) {
        const getRes = await client.get(`/api/jobs/${badId}`);
        assert.ok(
          getRes.status === 400 || getRes.status === 404,
          `Expected 400/404 on GET /api/jobs/${badId}, got ${getRes.status}`,
        );
        assert.notEqual(getRes.status, 500);

        const delRes = await client.del(`/api/jobs/${badId}`);
        assert.ok(
          delRes.status === 400 || delRes.status === 404,
          `Expected 400/404 on DELETE /api/jobs/${badId}, got ${delRes.status}`,
        );
        assert.notEqual(delRes.status, 500);
      }
    },
  },
  {
    id: "T2-F04-03",
    feature,
    title: "HMAC cross-job token swap rejected with 403 INVALID_SIGNATURE",
    async run(ctx) {
      let clientA;
      let clientB;
      if (ctx.publicMode) {
        const userA = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
        const userB = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
        clientA = userA.client;
        clientB = userB.client;
      } else {
        clientA = ctx.http.createClient();
        clientB = ctx.http.createClient();
      }

      const nonce = crypto.randomUUID().slice(0, 8);
      const isGuest = !ctx.publicMode;
      const jobA = await createAndCompleteVideoJob(
        ctx,
        clientA,
        `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_swap_a=${nonce}`,
        { isGuest },
      );
      const jobB = await createAndCompleteVideoJob(
        ctx,
        clientB,
        `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_swap_b=${nonce}`,
        { isGuest },
      );

      try {
        const urlA = new URL(jobA.downloadUrl, ctx.baseUrl);
        const tokA = urlA.searchParams.get("token");
        const expA = urlA.searchParams.get("exp");
        assert.ok(tokA && expA, "Job A downloadUrl missing token/exp");

        const swapRes = await clientB.get(
          `/api/jobs/${jobB.jobId}/download?token=${encodeURIComponent(tokA)}&exp=${encodeURIComponent(expA)}`,
          { omitCookies: true },
        );
        assert.equal(
          swapRes.status,
          403,
          `Expected 403 on cross-job token swap, got ${swapRes.status}: ${swapRes.text}`,
        );
        assert.equal(getErrorCode(swapRes), "INVALID_SIGNATURE");

        const jobBRow = await ctx.db.getJob(jobB.jobId);
        assert.equal(
          Number(jobBRow?.download_count ?? 0),
          0,
          "Failed cross-job fetch must not increment Job B download_count",
        );
      } finally {
        await clientA.del(`/api/jobs/${jobA.jobId}`, { jobToken: jobA.jobToken }).catch(() => {});
        await clientB.del(`/api/jobs/${jobB.jobId}`, { jobToken: jobB.jobToken }).catch(() => {});
      }
    },
  },
  {
    id: "T2-F04-04",
    feature,
    title: "HMAC missing/malformed params & boundary exp values (0, -1, NaN) rejected",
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
      const job = await createAndCompleteVideoJob(
        ctx,
        client,
        `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_hmac_b=${Date.now()}`,
        { isGuest },
      );

      try {
        const validUrl = new URL(job.downloadUrl, ctx.baseUrl);
        const tok = validUrl.searchParams.get("token") || "";
        const exp = validUrl.searchParams.get("exp") || "";
        const dlPath = `/api/jobs/${job.jobId}/download`;

        const badQueries = [
          `?exp=${encodeURIComponent(exp)}`,
          `?token=${encodeURIComponent(tok)}`,
          `?token=&exp=${encodeURIComponent(exp)}`,
          `?token=${encodeURIComponent("***")}&exp=${encodeURIComponent(exp)}`,
          `?token=${encodeURIComponent(tok)}&exp=abc`,
          `?token=${encodeURIComponent(tok)}&exp=0`,
          `?token=${encodeURIComponent(tok)}&exp=-1`,
        ];

        for (const qs of badQueries) {
          const res = await client.get(`${dlPath}${qs}`, { omitCookies: true });
          assert.ok(
            res.status === 400 || res.status === 403,
            `Expected 400 or 403 for ${qs}, got ${res.status}: ${res.text}`,
          );
          assert.notEqual(res.status, 200);
          assert.notEqual(res.status, 500);
        }

        const row = await ctx.db.getJob(job.jobId);
        assert.equal(Number(row?.download_count ?? 0), 0, "download_count must stay 0");
      } finally {
        await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken }).catch(() => {});
      }
    },
  },
  {
    id: "T2-F04-05",
    feature,
    title: "Invalid HTTP Range returns 416 without incrementing download_count",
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
      const job = await createAndCompleteVideoJob(
        ctx,
        client,
        `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_416=${Date.now()}`,
        { isGuest },
      );

      try {
        const oob = await client.request(job.downloadUrl, {
          headers: { range: "bytes=999999999-" },
          omitCookies: true,
          rawBinary: true,
        });
        assert.equal(oob.status, 416, `Expected 416 for OOB Range, got ${oob.status}`);
        assert.match(
          String(oob.headers["content-range"] || ""),
          /^bytes \*\/\d+$/,
          `Expected Content-Range: bytes */<size>, got "${oob.headers["content-range"]}"`,
        );

        const inverted = await client.request(job.downloadUrl, {
          headers: { range: "bytes=500-100" },
          omitCookies: true,
          rawBinary: true,
        });
        assert.equal(
          inverted.status,
          416,
          `Expected 416 for inverted Range, got ${inverted.status}`,
        );

        const malformed = await client.request(job.downloadUrl, {
          headers: { range: "bytes=invalid" },
          omitCookies: true,
          rawBinary: true,
        });
        assert.ok(
          malformed.status === 416 || malformed.status === 400,
          `Expected 416 or 400 for malformed Range, got ${malformed.status}`,
        );

        const row = await ctx.db.getJob(job.jobId);
        assert.equal(
          Number(row?.download_count ?? 0),
          0,
          "Invalid Range requests must NOT increment download_count",
        );
      } finally {
        await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken }).catch(() => {});
      }
    },
  },
  {
    id: "T2-F04-06",
    feature,
    title: "Continuation Range If-Range/cookie semantics & mismatched If-Range increments to 410",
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
      const job = await createAndCompleteVideoJob(
        ctx,
        client,
        `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_ifrange=${Date.now()}`,
        { isGuest },
      );

      try {
        // 1. Initial bytes=0-511 -> 206, count 0 -> 1
        const r1 = await client.downloadRange(job.downloadUrl, { start: 0, end: 511 });
        assert.equal(r1.status, 206, `Step 1 expected 206, got ${r1.status}`);
        assert.ok(r1.etag, "Step 1 must return ETag");
        assert.equal(Number((await ctx.db.getJob(job.jobId))?.download_count), 1);

        // 2. Continuation bytes=512-1023 WITH matching If-Range (no cookies) -> 206, count stays 1
        const r2 = await client.downloadRange(job.downloadUrl, {
          start: 512,
          end: 1023,
          ifRange: r1.etag,
          omitCookies: true,
        });
        assert.equal(r2.status, 206, `Step 2 expected 206, got ${r2.status}`);
        assert.equal(Number((await ctx.db.getJob(job.jobId))?.download_count), 1);

        // 3. Continuation bytes=512-1023 WITHOUT If-Range and WITHOUT cookies -> 206, count 1 -> 2
        const r3 = await client.downloadRange(job.downloadUrl, {
          start: 512,
          end: 1023,
          omitCookies: true,
        });
        assert.equal(r3.status, 206, `Step 3 expected 206, got ${r3.status}`);
        assert.equal(Number((await ctx.db.getJob(job.jobId))?.download_count), 2);

        // 4. bytes=512-1023 WITH mismatched If-Range (no cookies) -> 200 full file, count 2 -> 3
        const r4 = await client.downloadRange(job.downloadUrl, {
          start: 512,
          end: 1023,
          ifRange: '"wrong-etag"',
          omitCookies: true,
        });
        assert.equal(
          r4.status,
          200,
          `Step 4 expected 200 on mismatched If-Range, got ${r4.status}`,
        );
        assert.equal(Number((await ctx.db.getJob(job.jobId))?.download_count), 3);

        // 5. Next fetch (no cookies) -> 410 MAX_DOWNLOADS_REACHED, count stays 3
        const r5 = await client.get(job.downloadUrl, { omitCookies: true });
        assert.equal(r5.status, 410, `Step 5 expected 410, got ${r5.status}: ${r5.text}`);
        assert.equal(getErrorCode(r5), "MAX_DOWNLOADS_REACHED");
        assert.equal(Number((await ctx.db.getJob(job.jobId))?.download_count), 3);
      } finally {
        await client.del(`/api/jobs/${job.jobId}`, { jobToken: job.jobToken }).catch(() => {});
      }
    },
  },
];
