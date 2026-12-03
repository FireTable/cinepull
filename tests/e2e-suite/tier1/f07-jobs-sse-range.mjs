import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { getErrorCode, isJobCreatedStatus, resetGuestQuotaForTest } from "./_helpers.mjs";

export const feature = "F7";

async function probeAndCreate720pJob(ctx, client, suffix) {
  const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?${suffix}=${Date.now()}`;
  const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
  const probeRes = await client.post("/api/probe", { url: mediaUrl, ...turnstile });
  assert.equal(probeRes.status, 200, `Probe failed: ${probeRes.status} ${probeRes.text}`);
  const firstOpt = probeRes.data?.options?.video?.[0];
  const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

  const jobRes = await client.post("/api/jobs", {
    url: mediaUrl,
    mode: "video",
    quality: "720p_mp4",
    formatId,
    ...turnstile,
  });
  return { mediaUrl, jobRes };
}

async function waitForCompletion(client, jobId, jobToken, eventsUrl) {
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
    return { sse, downloadUrl: completed.data.downloadUrl, completedData: completed.data };
  }
  const statusRes = await client.get(`/api/jobs/${jobId}`, { jobToken });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data?.status, "completed");
  return { sse, downloadUrl: statusRes.data.downloadUrl, completedData: statusRes.data };
}

export const tests = [
  {
    id: "T1-F07-01",
    feature,
    title: "POST /api/jobs creates job, returns jobToken, sets cp_guest cookie, persists PG row",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      let d = null;
      try {
        const { jobRes } = await probeAndCreate720pJob(ctx, client, "f07_create");
        assert.ok(
          isJobCreatedStatus(jobRes.status),
          `Expected 200/201/202, got ${jobRes.status}: ${jobRes.text}`,
        );

        d = jobRes.data;
        assert.ok(typeof d?.jobId === "string" && d.jobId.length >= 8, "Expected valid jobId");
        assert.ok(typeof d?.status === "string" && d.status.length > 0, "Expected status");
        assert.equal(typeof d?.cacheHit, "boolean", "Expected boolean cacheHit");
        assert.equal(typeof d?.creditCost, "number", "Expected numeric creditCost");
        assert.ok(
          typeof d?.expiresAt === "string" && !Number.isNaN(Date.parse(d.expiresAt)),
          "Expected ISO expiresAt",
        );
        if (d?.eventsUrl !== undefined) {
          assert.ok(
            typeof d.eventsUrl === "string" && d.eventsUrl.includes(d.jobId),
            "Expected valid eventsUrl when present",
          );
        }
        assert.ok(
          typeof d?.jobToken === "string" && d.jobToken.length > 0,
          "Expected jobToken for guest",
        );

        const setCookies =
          typeof jobRes.rawHeaders?.getSetCookie === "function"
            ? jobRes.rawHeaders.getSetCookie()
            : [jobRes.headers["set-cookie"] || ""].filter(Boolean);
        const guestCookieHeader = setCookies.find((c) => c.startsWith("cp_guest="));
        assert.ok(
          guestCookieHeader,
          `Expected Set-Cookie cp_guest, got ${JSON.stringify(setCookies)}`,
        );
        assert.ok(/httponly/i.test(guestCookieHeader), "cp_guest cookie must be HttpOnly");

        const row = await ctx.db.getJob(d.jobId);
        assert.ok(row, `Job ${d.jobId} missing from PG jobs table`);
        assert.equal(row.id, d.jobId);
      } finally {
        if (d?.jobId) {
          await waitForCompletion(client, d.jobId, d.jobToken, d.eventsUrl).catch(() => {});
          await client.del(`/api/jobs/${d.jobId}`, { jobToken: d.jobToken }).catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F07-02",
    feature,
    title: "GET /api/jobs/[id]/events streams SSE progress and completed events",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      let jobId;
      let jobToken;

      try {
        const { jobRes } = await probeAndCreate720pJob(ctx, client, "f07_sse");
        assert.ok(
          isJobCreatedStatus(jobRes.status),
          `Create job failed: ${jobRes.status} ${jobRes.text}`,
        );
        jobId = jobRes.data.jobId;
        jobToken = jobRes.data.jobToken;
        const eventsUrl = jobRes.data.eventsUrl;

        const sseUrl =
          eventsUrl ||
          `/api/jobs/${jobId}/events${jobToken ? `?jobToken=${encodeURIComponent(jobToken)}` : ""}`;
        const sse = await client.streamSse(sseUrl, {
          jobToken,
          timeoutMs: 25_000,
          stopOnEventTypes: ["completed", "failed"],
        });

        assert.equal(sse.status, 200, `Expected 200 on SSE stream, got ${sse.status}`);
        assert.ok(
          String(sse.headers["content-type"] || "").includes("text/event-stream"),
          `Expected text/event-stream, got ${sse.headers["content-type"]}`,
        );
        assert.ok(
          String(sse.headers["cache-control"] || "").includes("no-cache"),
          `Expected Cache-Control no-cache, got ${sse.headers["cache-control"]}`,
        );

        const completed = sse.events.find((e) => e.event === "completed");
        assert.ok(
          completed,
          `Expected SSE completed event, got events: ${JSON.stringify(sse.events.map((e) => e.event))}`,
        );
        assert.ok(
          typeof completed.data?.downloadUrl === "string",
          "completed event must include downloadUrl",
        );
        assert.ok(
          Number(completed.data?.fileSizeBytes) > 0,
          "completed event must include fileSizeBytes > 0",
        );
        assert.ok(
          typeof completed.data?.expiresAt === "string",
          "completed event must include expiresAt",
        );

        const progress = sse.events.find((e) => e.event === "progress");
        if (progress) {
          assert.equal(
            typeof (progress.data?.progressPct ?? progress.data?.pct),
            "number",
            "progress.progressPct/pct must be numeric",
          );
        }
      } finally {
        if (jobId) {
          await client.del(`/api/jobs/${jobId}`, { jobToken }).catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F07-03",
    feature,
    title:
      "GET /api/jobs/[id] status & guest ownership enforcement (cp_guest / X-Cinepull-Job-Token)",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const ownerClient = ctx.http.createClient();
      let jobId;
      let jobToken;

      try {
        const { jobRes } = await probeAndCreate720pJob(ctx, ownerClient, "f07_owner");
        assert.ok(isJobCreatedStatus(jobRes.status), `Create job failed: ${jobRes.status}`);
        jobId = jobRes.data.jobId;
        jobToken = jobRes.data.jobToken;
        const eventsUrl = jobRes.data.eventsUrl;

        await waitForCompletion(ownerClient, jobId, jobToken, eventsUrl);

        // 1. Owner via cp_guest cookie (without passing explicit jobToken header)
        const cookieRes = await ownerClient.get(`/api/jobs/${jobId}`);
        assert.equal(
          cookieRes.status,
          200,
          `Owner cookie GET failed: ${cookieRes.status} ${cookieRes.text}`,
        );
        assert.equal(cookieRes.data?.jobId ?? cookieRes.data?.id, jobId);
        assert.equal(cookieRes.data?.status, "completed");
        assert.equal(cookieRes.data?.progressPct, 100);
        assert.equal(cookieRes.data?.downloadCount, 0);
        assert.equal(cookieRes.data?.maxDownloads, 3);
        assert.ok(typeof cookieRes.data?.downloadUrl === "string", "Expected downloadUrl");
        assert.ok(typeof cookieRes.data?.expiresAt === "string", "Expected expiresAt");

        // 2. Fresh client using X-Cinepull-Job-Token header
        const tokenClient = ctx.http.createClient({ jobToken });
        const tokenRes = await tokenClient.get(`/api/jobs/${jobId}`, { omitCookies: true });
        assert.equal(tokenRes.status, 200, `Token holder GET failed: ${tokenRes.status}`);
        assert.equal(tokenRes.data?.jobId ?? tokenRes.data?.id, jobId);

        // 3. Foreign anonymous client without cookie or jobToken
        const foreignClient = ctx.http.createClient();
        const foreignRes = await foreignClient.get(`/api/jobs/${jobId}`);
        if (ctx.publicMode) {
          assert.ok(
            foreignRes.status === 401 || foreignRes.status === 403 || foreignRes.status === 404,
            `PUBLIC_MODE=true must block cross-guest IDOR, got ${foreignRes.status}`,
          );
        } else {
          // Self-host mode permits matching client_ip_hash or token; verify valid status without 500
          assert.ok(
            foreignRes.status === 200 || foreignRes.status === 401 || foreignRes.status === 404,
            `Unexpected status for anonymous GET in self-host mode: ${foreignRes.status}`,
          );
        }
      } finally {
        if (jobId) {
          await ownerClient.del(`/api/jobs/${jobId}`, { jobToken }).catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F07-04",
    feature,
    title: "HTTP Range (206), ETag, cp_dl_<jobId> cookie & continuation non-increment",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      let jobId;
      let jobToken;

      try {
        const { jobRes } = await probeAndCreate720pJob(ctx, client, "f07_range");
        assert.ok(isJobCreatedStatus(jobRes.status), `Create job failed: ${jobRes.status}`);
        jobId = jobRes.data.jobId;
        jobToken = jobRes.data.jobToken;
        const eventsUrl = jobRes.data.eventsUrl;

        const { downloadUrl } = await waitForCompletion(client, jobId, jobToken, eventsUrl);

        // 1. Initial Range: bytes=0-511 -> increments downloadCount 0 -> 1, sets ETag & cp_dl_<jobId>
        const r1 = await client.downloadRange(downloadUrl, { start: 0, end: 511 });
        assert.equal(r1.status, 206, `Expected 206 on initial Range, got ${r1.status}`);
        assert.equal(r1.acceptRanges, "bytes", "Expected Accept-Ranges: bytes");
        assert.equal(r1.length, 512, `Expected 512 bytes, got ${r1.length}`);
        assert.match(String(r1.contentRange || ""), /^bytes 0-511\/\d+$/);
        assert.ok(r1.etag, "Expected ETag header on download response");
        const dlCookieName = `cp_dl_${jobId}`;
        assert.ok(client.getCookie(dlCookieName), `Expected ${dlCookieName} cookie to be set`);

        const jobAfter1 = await ctx.db.getJob(jobId);
        assert.equal(
          Number(jobAfter1?.download_count),
          1,
          "Initial Range bytes=0-511 must increment download_count to 1",
        );

        // 2. Continuation Range: bytes=512-1023 with matching If-Range (no cookies) -> must NOT increment
        const r2 = await client.downloadRange(downloadUrl, {
          start: 512,
          end: 1023,
          ifRange: r1.etag,
          omitCookies: true,
        });
        assert.equal(r2.status, 206, `Expected 206 on If-Range continuation, got ${r2.status}`);
        assert.equal(r2.length, 512);
        assert.match(String(r2.contentRange || ""), /^bytes 512-1023\/\d+$/);
        const jobAfter2 = await ctx.db.getJob(jobId);
        assert.equal(
          Number(jobAfter2?.download_count),
          1,
          "Continuation with If-Range must NOT increment download_count",
        );

        // 3. Continuation Range: bytes=1024-1535 with cp_dl_<jobId> cookie -> must NOT increment
        const r3 = await client.downloadRange(downloadUrl, {
          start: 1024,
          end: 1535,
        });
        assert.equal(r3.status, 206, `Expected 206 on cp_dl cookie continuation, got ${r3.status}`);
        assert.equal(r3.length, 512);
        assert.match(String(r3.contentRange || ""), /^bytes 1024-1535\/\d+$/);
        const jobAfter3 = await ctx.db.getJob(jobId);
        assert.equal(
          Number(jobAfter3?.download_count),
          1,
          "Continuation with cp_dl cookie must NOT increment download_count",
        );
      } finally {
        if (jobId) {
          await client.del(`/api/jobs/${jobId}`, { jobToken }).catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F07-05",
    feature,
    title: "max_downloads = 3 allows 3 fetches and rejects 4th with 410 MAX_DOWNLOADS_REACHED",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      let jobId;
      let jobToken;

      try {
        const { jobRes } = await probeAndCreate720pJob(ctx, client, "f07_max3");
        assert.ok(isJobCreatedStatus(jobRes.status), `Create job failed: ${jobRes.status}`);
        jobId = jobRes.data.jobId;
        jobToken = jobRes.data.jobToken;
        const eventsUrl = jobRes.data.eventsUrl;

        const { downloadUrl } = await waitForCompletion(client, jobId, jobToken, eventsUrl);

        for (let i = 1; i <= 3; i++) {
          const dl = await client.downloadRange(downloadUrl, { omitCookies: true });
          assert.equal(dl.status, 200, `Fetch #${i} expected 200, got ${dl.status}`);
          assert.ok(dl.length > 0, `Fetch #${i} expected non-empty payload`);
        }

        const row = await ctx.db.getJob(jobId);
        assert.equal(
          Number(row?.download_count),
          3,
          "Expected download_count === 3 after 3 fetches",
        );

        const fourth = await client.get(downloadUrl, { omitCookies: true });
        assert.equal(
          fourth.status,
          410,
          `Expected 410 on 4th fetch, got ${fourth.status}: ${fourth.text}`,
        );
        assert.equal(
          getErrorCode(fourth),
          "MAX_DOWNLOADS_REACHED",
          `Expected MAX_DOWNLOADS_REACHED, got ${fourth.text}`,
        );
      } finally {
        if (jobId) {
          await client.del(`/api/jobs/${jobId}`, { jobToken }).catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F07-06",
    feature,
    title: "DELETE /api/jobs/[id] when active_streams === 0 removes job & artifact",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      let jobId;
      let jobToken;

      try {
        const { jobRes } = await probeAndCreate720pJob(ctx, client, "f07_del");
        assert.ok(isJobCreatedStatus(jobRes.status), `Create job failed: ${jobRes.status}`);
        jobId = jobRes.data.jobId;
        jobToken = jobRes.data.jobToken;
        const eventsUrl = jobRes.data.eventsUrl;

        await waitForCompletion(client, jobId, jobToken, eventsUrl);
        const preRow = await ctx.db.getJob(jobId);
        assert.ok(preRow, "Job row must exist");
        const jobDir = path.join(ctx.env.dataTmpDir, jobId);
        assert.equal(
          fs.existsSync(jobDir),
          true,
          `Expected artifact directory ${jobDir} to exist before DELETE`,
        );

        const delRes = await client.del(`/api/jobs/${jobId}`, { jobToken });
        assert.equal(
          delRes.status,
          200,
          `Expected 200 on DELETE, got ${delRes.status}: ${delRes.text}`,
        );
        assert.equal(delRes.data?.deleted, true, "Expected deleted === true");
        assert.ok(
          !delRes.data?.deferred,
          "Expected deferred to be false/falsy when active_streams === 0",
        );

        assert.equal(fs.existsSync(jobDir), false, `Expected ${jobDir} to be removed after DELETE`);

        const postRow = await ctx.db.getJob(jobId);
        assert.equal(
          postRow?.status,
          "deleted",
          `Expected status='deleted', got ${postRow?.status}`,
        );
        assert.ok(postRow?.deleted_at, "Expected deleted_at to be populated");

        const afterGet = await client.get(`/api/jobs/${jobId}`, { jobToken });
        assert.ok(
          afterGet.status === 404 ||
            (afterGet.status === 200 &&
              afterGet.data?.status === "deleted" &&
              afterGet.data?.downloadUrl === null),
          `Expected 404 or deleted status with null downloadUrl on GET after delete, got ${afterGet.status}: ${afterGet.text}`,
        );
      } finally {
        if (jobId) {
          await client.del(`/api/jobs/${jobId}`, { jobToken }).catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
];
