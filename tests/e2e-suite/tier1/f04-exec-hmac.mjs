import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { getErrorCode, isJobCreatedStatus, resetGuestQuotaForTest } from "./_helpers.mjs";

export const feature = "F4";

async function createAndCompleteVideoJob(ctx, client, mediaUrl) {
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
    id: "T1-F04-01",
    feature,
    title: "Shell metacharacter & path-traversal formatId rejected with 400",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const badFormatIds = ["137; rm -rf /", "../../etc/passwd", "best$(id)", "a|cat"];
      const targetUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4`;

      const beforeJobs = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      const countBefore = Number(beforeJobs[0]?.cnt ?? 0);

      for (const formatId of badFormatIds) {
        const res = await client.post("/api/jobs", {
          url: targetUrl,
          mode: "video",
          quality: "720p",
          formatId,
          ...turnstile,
        });
        assert.equal(
          res.status,
          400,
          `Expected 400 for formatId="${formatId}", got ${res.status}: ${res.text}`,
        );
        assert.ok(
          ["INVALID_FORMAT_ID", "INVALID_INPUT", "BAD_REQUEST"].includes(getErrorCode(res)),
          `Expected validation error code for formatId="${formatId}", got ${res.text}`,
        );
      }

      const afterJobs = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      const countAfter = Number(afterJobs[0]?.cnt ?? 0);
      assert.equal(
        countAfter,
        countBefore,
        "Rejected formatId requests must not create DB job rows",
      );
    },
  },
  {
    id: "T1-F04-02",
    feature,
    title: "Path-traversal / invalid jobId rejected safely on job endpoints",
    async run(ctx) {
      const client = ctx.http.createClient();
      const getTraversal = await client.get("/api/jobs/..%2F..%2Fetc%2Fpasswd");
      assert.ok(
        getTraversal.status === 400 || getTraversal.status === 404,
        `Expected 400 or 404 on path traversal GET, got ${getTraversal.status}`,
      );
      assert.ok(
        !getTraversal.text.includes("/etc/passwd"),
        "Response must not leak filesystem content or paths",
      );

      const delInvalid = await client.del("/api/jobs/bad;id");
      assert.ok(
        delInvalid.status === 400 || delInvalid.status === 404,
        `Expected 400 or 404 on invalid DELETE jobId, got ${delInvalid.status}`,
      );
      assert.notEqual(delInvalid.status, 500, "Invalid jobId must never cause HTTP 500");
    },
  },
  {
    id: "T1-F04-03",
    feature,
    title: "URL with flag-like query args executes safely via -- without shell side effect",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      const canaryPath = path.join(ctx.env.dataTmpDir, `exec-canary-${Date.now()}.txt`);
      const flaggedUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?--exec=touch+${encodeURIComponent(canaryPath)}`;
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      let created = null;
      try {
        const probeRes = await client.post("/api/probe", { url: flaggedUrl, ...turnstile });
        assert.equal(
          probeRes.status,
          200,
          `Expected 200 for flagged query URL, got ${probeRes.status}: ${probeRes.text}`,
        );

        created = await createAndCompleteVideoJob(ctx, client, flaggedUrl);
        assert.equal(
          fs.existsSync(canaryPath),
          false,
          "Flag-like query arg must never execute as shell command",
        );
        assert.ok(created.downloadUrl, "Job must complete cleanly with downloadUrl");
      } finally {
        fs.rmSync(canaryPath, { force: true });
        if (created?.jobId) {
          await client
            .del(`/api/jobs/${created.jobId}`, { jobToken: created.jobToken })
            .catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F04-04",
    feature,
    title: "HMAC download signature verification (timingSafeEqual) rejects 1-char tamper",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      let created = null;

      try {
        created = await createAndCompleteVideoJob(
          ctx,
          client,
          `${ctx.fixture.baseUrl}/media/sample-720p.mp4?hmac_tamper=${Date.now()}`,
        );
        const dlUrl = new URL(created.downloadUrl, ctx.baseUrl);
        const origToken = dlUrl.searchParams.get("token");
        const origExp = dlUrl.searchParams.get("exp");
        assert.ok(origToken && origExp, `Expected token and exp params on ${created.downloadUrl}`);

        const validRes = await client.downloadRange(dlUrl.toString());
        assert.equal(
          validRes.status,
          200,
          `Expected 200 for untampered downloadUrl, got ${validRes.status}`,
        );
        assert.ok(
          String(validRes.contentType || "").includes("video/mp4"),
          `Unexpected Content-Type: ${validRes.contentType}`,
        );

        // Mutate 1 char of token
        const badChar = origToken[0] === "a" ? "b" : "a";
        const tamperedTokenUrl = new URL(dlUrl.toString());
        tamperedTokenUrl.searchParams.set("token", badChar + origToken.slice(1));
        const badTokRes = await client.get(tamperedTokenUrl.toString());
        assert.equal(
          badTokRes.status,
          403,
          `Expected 403 on tampered token, got ${badTokRes.status}`,
        );
        assert.equal(getErrorCode(badTokRes), "INVALID_SIGNATURE");

        // Mutate 1 char of exp
        const tamperedExpUrl = new URL(dlUrl.toString());
        tamperedExpUrl.searchParams.set("exp", String(Number(origExp) + 1));
        const badExpRes = await client.get(tamperedExpUrl.toString());
        assert.equal(
          badExpRes.status,
          403,
          `Expected 403 on tampered exp, got ${badExpRes.status}`,
        );
        assert.equal(getErrorCode(badExpRes), "INVALID_SIGNATURE");
      } finally {
        if (created?.jobId) {
          await client
            .del(`/api/jobs/${created.jobId}`, { jobToken: created.jobToken })
            .catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F04-05",
    feature,
    title: "Expired HMAC link & rotated hmac_nonce after DELETE rejected",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      let created = null;

      try {
        created = await createAndCompleteVideoJob(
          ctx,
          client,
          `${ctx.fixture.baseUrl}/media/sample-720p.mp4?hmac_exp=${Date.now()}`,
        );
        const expiredUrl = new URL(created.downloadUrl, ctx.baseUrl);
        expiredUrl.searchParams.set("exp", "1000000");
        const expRes = await client.get(expiredUrl.toString());
        assert.equal(expRes.status, 403, `Expected 403 for past exp, got ${expRes.status}`);
        assert.ok(
          ["INVALID_SIGNATURE", "EXPIRED_LINK"].includes(getErrorCode(expRes)),
          `Expected INVALID_SIGNATURE or EXPIRED_LINK, got ${expRes.text}`,
        );

        const delRes = await client.del(`/api/jobs/${created.jobId}`, {
          jobToken: created.jobToken,
        });
        assert.equal(delRes.status, 200, `Expected 200 on DELETE, got ${delRes.status}`);

        const postDeleteRes = await client.get(created.downloadUrl);
        assert.ok(
          postDeleteRes.status === 403 ||
            postDeleteRes.status === 410 ||
            postDeleteRes.status === 404,
          `Expected 403/410/404 after DELETE rotated hmac_nonce, got ${postDeleteRes.status}`,
        );
        assert.notEqual(postDeleteRes.status, 200, "Deleted job link must never return 200");
      } finally {
        if (created?.jobId) {
          await client
            .del(`/api/jobs/${created.jobId}`, { jobToken: created.jobToken })
            .catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
];
