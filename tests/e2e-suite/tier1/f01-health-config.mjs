import assert from "node:assert/strict";

import { isJobCreatedStatus, openTier1Page, resetGuestQuotaForTest } from "./_helpers.mjs";

export const feature = "F1";

async function waitForJobCompleted(client, jobId, jobToken, eventsUrl) {
  const ssePath =
    eventsUrl ||
    `/api/jobs/${jobId}/events${jobToken ? `?jobToken=${encodeURIComponent(jobToken)}` : ""}`;
  const sse = await client.streamSse(ssePath, {
    jobToken,
    timeoutMs: 25_000,
    stopOnEventTypes: ["completed", "failed"],
  });
  const failed = sse.events.find((e) => e.event === "failed");
  if (failed) {
    throw new Error(`Job ${jobId} failed: ${JSON.stringify(failed.data)}`);
  }
  const completed = sse.events.find((e) => e.event === "completed");
  if (completed?.data?.downloadUrl) {
    return completed.data;
  }
  const statusRes = await client.get(`/api/jobs/${jobId}`, { jobToken });
  assert.equal(statusRes.status, 200, `Expected 200 on job status, got ${statusRes.status}`);
  assert.equal(
    statusRes.data?.status,
    "completed",
    `Expected completed status, got ${statusRes.data?.status}`,
  );
  return statusRes.data;
}

export const tests = [
  {
    id: "T1-F01-01",
    feature,
    title: "/api/health reports DB, binaries, mode, delivery, and storage bytes",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/api/health");
      assert.equal(
        res.status,
        200,
        `Expected 200 from /api/health, got ${res.status}: ${res.text}`,
      );
      assert.ok(
        String(res.headers["content-type"] || "").includes("application/json"),
        `Expected JSON content-type, got ${res.headers["content-type"]}`,
      );
      assert.equal(res.data?.ok, true, "Expected ok === true");
      assert.equal(res.data?.db, "ok", `Expected db === "ok", got ${res.data?.db}`);
      assert.equal(
        res.data?.mode,
        ctx.publicMode ? "public" : "self-host",
        `Expected mode to match publicMode=${ctx.publicMode}`,
      );
      assert.ok(
        res.data?.deliveryMode === "local" || res.data?.deliveryMode === "r2",
        `Unexpected deliveryMode: ${res.data?.deliveryMode}`,
      );
      assert.ok(
        res.data?.binaries && typeof res.data.binaries === "object",
        "Missing binaries object",
      );
      for (const binKey of ["ytDlp", "deno", "ffmpeg", "aria2c"]) {
        const entry = res.data.binaries[binKey];
        assert.ok(entry && typeof entry === "object", `Missing binaries.${binKey}`);
        assert.equal(entry.available, true, `Expected binaries.${binKey}.available === true`);
        assert.ok(
          typeof entry.version === "string" && entry.version.length > 0,
          `Expected non-empty version for binaries.${binKey}`,
        );
      }
      assert.equal(typeof res.data?.storageBytes, "number", "storageBytes must be a number");
      assert.ok(res.data.storageBytes >= 0, "storageBytes must be >= 0");
    },
  },
  {
    id: "T1-F01-02",
    feature,
    title: "/api/health never leaks server secrets",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/api/health");
      assert.equal(res.status, 200, `Expected 200 from /api/health, got ${res.status}`);

      const forbiddenLiterals = [
        process.env.BETTER_AUTH_SECRET,
        process.env.DOWNLOAD_HMAC_SECRET,
        process.env.TURNSTILE_SECRET_KEY,
        process.env.RESEND_API_KEY,
        process.env.R2_SECRET_ACCESS_KEY,
        process.env.EXTRACTOR_PROXY_URL,
        process.env.DATABASE_URL,
        process.env.DATABASE_URL_TEST,
        "test_secret_",
        "test_hmac_secret_",
        "postgres:postgres@",
        "BETTER_AUTH_SECRET",
        "DOWNLOAD_HMAC_SECRET",
        "TURNSTILE_SECRET_KEY",
        "RESEND_API_KEY",
        "R2_SECRET_ACCESS_KEY",
      ].filter((v) => typeof v === "string" && v.length > 0);

      for (const secret of forbiddenLiterals) {
        assert.ok(
          !res.text.includes(secret),
          `Secret or secret key leaked in /api/health: ${secret}`,
        );
      }
    },
  },
  {
    id: "T1-F01-03",
    feature,
    title: "SSR window.__CONFIG__ exposes only non-secret client flags",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, { path: "/" });
        try {
          const cfg = await pageCtx.page.evaluate(() => window.__CONFIG__);
          assert.ok(cfg && typeof cfg === "object", "window.__CONFIG__ must be defined");
          assert.equal(cfg.publicMode, ctx.publicMode, "window.__CONFIG__.publicMode mismatch");
          assert.equal(
            cfg.deliveryMode,
            ctx.deliveryMode,
            "window.__CONFIG__.deliveryMode mismatch",
          );
          assert.ok(cfg.providers && typeof cfg.providers === "object", "Missing providers object");
          assert.equal(typeof cfg.providers.github, "boolean", "providers.github must be boolean");
          assert.equal(typeof cfg.providers.google, "boolean", "providers.google must be boolean");
          assert.equal(typeof cfg.githubStarRepo, "string", "githubStarRepo must be string");
          assert.ok(cfg.githubStarRepo.length > 0, "githubStarRepo must be non-empty");
          assert.equal(typeof cfg.xHandle, "string", "xHandle must be string");
          assert.ok(cfg.xHandle.length > 0, "xHandle must be non-empty");

          const forbiddenKeys = [
            "turnstileSecretKey",
            "hmacSecret",
            "downloadHmacSecret",
            "authSecret",
            "betterAuthSecret",
            "resendApiKey",
            "databaseUrl",
            "r2SecretAccessKey",
            "extractorProxyUrl",
          ];
          for (const key of forbiddenKeys) {
            assert.equal(
              Object.hasOwn(cfg, key),
              false,
              `Forbidden secret key "${key}" found on window.__CONFIG__`,
            );
          }
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T1-F01-04",
    feature,
    title: "SSR HTML contains no secret env values or NEXT_PUBLIC_* secret leaks",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.get("/");
      assert.equal(res.status, 200, `Expected 200 from GET /, got ${res.status}`);
      assert.ok(
        String(res.headers["content-type"] || "").includes("text/html"),
        `Expected text/html, got ${res.headers["content-type"]}`,
      );

      const forbiddenPatterns = [
        process.env.BETTER_AUTH_SECRET,
        process.env.DOWNLOAD_HMAC_SECRET,
        process.env.R2_SECRET_ACCESS_KEY,
        process.env.TURNSTILE_SECRET_KEY,
        process.env.RESEND_API_KEY,
        "postgresql://postgres:postgres@",
        "test_secret_aabbccddeeff",
        "test_hmac_secret_001122",
        "NEXT_PUBLIC_BETTER_AUTH_SECRET",
        "NEXT_PUBLIC_DOWNLOAD_HMAC_SECRET",
        "NEXT_PUBLIC_R2_SECRET_ACCESS_KEY",
      ].filter((v) => typeof v === "string" && v.length > 0);

      for (const token of forbiddenPatterns) {
        assert.ok(!res.text.includes(token), `Sensitive value "${token}" leaked in SSR HTML`);
      }
    },
  },
  {
    id: "T1-F01-05",
    feature,
    title: "/api/health storageBytes reflects real job artifact creation and cleanup",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      const preHealth = await client.get("/api/health");
      assert.equal(preHealth.status, 200);
      const preBytes = Number(preHealth.data?.storageBytes ?? 0);

      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?health_t=${Date.now()}`;
      const probeBody = {
        url: mediaUrl,
        ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
      };
      const probeRes = await client.post("/api/probe", probeBody);
      assert.equal(probeRes.status, 200, `Probe failed: HTTP ${probeRes.status} ${probeRes.text}`);
      const videoOpt = probeRes.data?.options?.video?.[0];
      const formatId = videoOpt?.id || videoOpt?.formatId || "720p_mp4";

      let jobId;
      let jobToken;
      try {
        const jobRes = await client.post("/api/jobs", {
          url: mediaUrl,
          mode: "video",
          quality: "720p_mp4",
          formatId,
          ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
        });
        assert.ok(
          isJobCreatedStatus(jobRes.status),
          `Create job failed: HTTP ${jobRes.status} ${jobRes.text}`,
        );
        jobId = jobRes.data.jobId;
        jobToken = jobRes.data.jobToken;
        const eventsUrl = jobRes.data.eventsUrl;
        assert.ok(jobId, "Missing jobId");

        await waitForJobCompleted(client, jobId, jobToken, eventsUrl);
        const midHealth = await client.get("/api/health");
        assert.equal(midHealth.status, 200);
        const midBytes = Number(midHealth.data?.storageBytes ?? 0);
        assert.ok(
          midBytes >= preBytes + 1024,
          `Expected storageBytes to increase by >= 1024B after job completion (pre=${preBytes}, mid=${midBytes})`,
        );

        const delRes = await client.del(`/api/jobs/${jobId}`, { jobToken });
        assert.equal(delRes.status, 200, `Delete job failed: HTTP ${delRes.status} ${delRes.text}`);

        const postHealth = await client.get("/api/health");
        assert.equal(postHealth.status, 200);
        const postBytes = Number(postHealth.data?.storageBytes ?? 0);
        assert.ok(
          postBytes < midBytes,
          `Expected storageBytes to decrease after job deletion (mid=${midBytes}, post=${postBytes})`,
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
