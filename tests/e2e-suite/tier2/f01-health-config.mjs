import assert from "node:assert/strict";

import { isJobCreatedStatus, openTier2Page } from "./_helpers.mjs";

export const feature = "F1";

async function waitForCompleted(client, jobId, jobToken, eventsUrl) {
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
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data?.status, "completed");
  return statusRes.data;
}

export const tests = [
  {
    id: "T2-F01-01",
    feature,
    title: "Disallowed HTTP methods on /api/health return 405 & GET sets Cache-Control: no-store",
    async run(ctx) {
      const client = ctx.http.createClient();

      for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
        const res = await client.request("/api/health", { method });
        assert.equal(
          res.status,
          405,
          `Expected 405 for ${method} /api/health, got ${res.status}: ${res.text}`,
        );
        assert.ok(
          !res.text.includes("at processTicksAndRejections") && !res.text.includes("postgres://"),
          `Disallowed method ${method} leaked stack trace or DB URL`,
        );
      }

      const getRes = await client.get("/api/health");
      assert.equal(getRes.status, 200, `Expected 200 from GET /api/health, got ${getRes.status}`);
      assert.ok(
        String(getRes.headers["cache-control"] || "")
          .toLowerCase()
          .includes("no-store"),
        `Expected Cache-Control to include no-store, got "${getRes.headers["cache-control"]}"`,
      );
    },
  },
  {
    id: "T2-F01-02",
    feature,
    title: "Malformed Accept headers & path-traversal query noise on /api/health",
    async run(ctx) {
      const client = ctx.http.createClient();

      for (const acceptHeader of ["text/xml, application/broken;q=bad", "*/*"]) {
        const res = await client.get("/api/health?probe=../../etc/passwd&token=1", {
          headers: { accept: acceptHeader },
        });
        assert.equal(
          res.status,
          200,
          `Expected 200 with Accept="${acceptHeader}", got ${res.status}: ${res.text}`,
        );
        assert.ok(
          String(res.headers["content-type"] || "").includes("application/json"),
          `Expected application/json content-type, got ${res.headers["content-type"]}`,
        );
        assert.equal(res.data?.ok, true, "Expected ok === true");
        assert.equal(res.data?.db, "ok", "Expected db === 'ok'");
        assert.ok(!res.text.includes("../../etc/passwd"), "Query noise must not be echoed");
        assert.ok(!res.text.includes("at "), "Response must not include stack traces");
      }
    },
  },
  {
    id: "T2-F01-03",
    feature,
    title: "window.__CONFIG__ strict allowlist & query-param tampering resistance",
    async run(ctx) {
      const allowedKeys = new Set([
        "publicMode",
        "deliveryMode",
        "turnstileSiteKey",
        "providers",
        "githubStarRepo",
        "xHandle",
      ]);

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?publicMode=true&deliveryMode=r2&admin=1",
        });
        try {
          const cfg = await pageCtx.page.evaluate(() => window.__CONFIG__);
          assert.ok(cfg && typeof cfg === "object", "window.__CONFIG__ must be an object");

          for (const key of Object.keys(cfg)) {
            assert.ok(allowedKeys.has(key), `Unexpected key "${key}" in window.__CONFIG__`);
          }

          assert.equal(
            cfg.publicMode,
            ctx.publicMode,
            "Query param ?publicMode=true must not spoof window.__CONFIG__.publicMode",
          );
          assert.equal(
            cfg.deliveryMode,
            ctx.deliveryMode,
            "Query param ?deliveryMode=r2 must not spoof window.__CONFIG__.deliveryMode",
          );
          assert.equal(Object.hasOwn(cfg, "admin"), false, "Query param admin must not appear");

          assert.ok(cfg.providers && typeof cfg.providers === "object", "providers must exist");
          const providerKeys = Object.keys(cfg.providers).sort();
          assert.deepEqual(providerKeys, ["github", "google"]);
          assert.equal(typeof cfg.providers.github, "boolean");
          assert.equal(typeof cfg.providers.google, "boolean");
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F01-04",
    feature,
    title: "SSR HTML escapes < in window.__CONFIG__ & leaks zero server secrets",
    async run(ctx) {
      const client = ctx.http.createClient();
      const [htmlRes, healthRes] = await Promise.all([client.get("/"), client.get("/api/health")]);
      assert.equal(htmlRes.status, 200, `Expected 200 from GET /, got ${htmlRes.status}`);
      assert.equal(
        healthRes.status,
        200,
        `Expected 200 from GET /api/health, got ${healthRes.status}`,
      );

      // Verify window.__CONFIG__ inline assignment contains no unescaped closing </script>
      const configIdx = htmlRes.text.indexOf("window.__CONFIG__");
      assert.ok(configIdx >= 0, "Expected window.__CONFIG__ bootstrap script in SSR HTML");
      const closeScriptIdx = htmlRes.text.indexOf("</script>", configIdx);
      assert.ok(closeScriptIdx > configIdx, "Expected closing </script> after window.__CONFIG__");
      const assignmentSlice = htmlRes.text.slice(configIdx, closeScriptIdx);
      assert.equal(
        assignmentSlice.includes("<"),
        false,
        `Expected '<' to be escaped as \\u003c inside window.__CONFIG__ payload, got: ${assignmentSlice}`,
      );

      const forbiddenLiterals = [
        "GITHUB_CLIENT_SECRET",
        "GOOGLE_CLIENT_SECRET",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
        "EXTRACTOR_PROXY_URL",
        "INITIAL_ADMIN_EMAIL",
        "DATABASE_URL",
        "NEXT_PUBLIC_TURNSTILE_SECRET_KEY",
        process.env.GITHUB_CLIENT_SECRET,
        process.env.GOOGLE_CLIENT_SECRET,
        process.env.R2_ACCESS_KEY_ID,
        process.env.R2_SECRET_ACCESS_KEY,
        process.env.EXTRACTOR_PROXY_URL,
        process.env.INITIAL_ADMIN_EMAIL,
        process.env.DATABASE_URL,
        process.env.DATABASE_URL_TEST,
        process.env.BETTER_AUTH_SECRET,
        process.env.DOWNLOAD_HMAC_SECRET,
        process.env.TURNSTILE_SECRET_KEY,
        process.env.RESEND_API_KEY,
      ].filter((v) => typeof v === "string" && v.length > 0);

      for (const literal of forbiddenLiterals) {
        assert.equal(
          htmlRes.text.includes(literal),
          false,
          `Sensitive token "${literal}" leaked in GET /`,
        );
        assert.equal(
          healthRes.text.includes(literal),
          false,
          `Sensitive token "${literal}" leaked in GET /api/health`,
        );
      }
    },
  },
  {
    id: "T2-F01-05",
    feature,
    title: "storageBytes reflects two concurrent completed jobs and sequential cleanup",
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

      const preHealth = await clientA.get("/api/health");
      assert.equal(preHealth.status, 200);
      const preBytes = preHealth.data?.storageBytes;
      assert.ok(
        Number.isInteger(preBytes) && preBytes >= 0,
        `storageBytes must be a non-negative integer, got ${preBytes}`,
      );

      const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const urlA = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_f01_a=${nonce}`;
      const urlB = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_f01_b=${nonce}`;

      const [probeA, probeB] = await Promise.all([
        clientA.post("/api/probe", { url: urlA }),
        clientB.post("/api/probe", { url: urlB }),
      ]);
      assert.equal(probeA.status, 200, `Probe A failed: ${probeA.status} ${probeA.text}`);
      assert.equal(probeB.status, 200, `Probe B failed: ${probeB.status} ${probeB.text}`);

      const optA = probeA.data?.options?.video?.[0];
      const optB = probeB.data?.options?.video?.[0];
      const formatA = optA?.id || optA?.formatId || "720p_mp4";
      const formatB = optB?.id || optB?.formatId || "720p_mp4";

      const [jobResA, jobResB] = await Promise.all([
        clientA.post("/api/jobs", { url: urlA, mode: "video", quality: "720p", formatId: formatA }),
        clientB.post("/api/jobs", { url: urlB, mode: "video", quality: "720p", formatId: formatB }),
      ]);
      assert.ok(
        isJobCreatedStatus(jobResA.status),
        `Job A failed: ${jobResA.status} ${jobResA.text}`,
      );
      assert.ok(
        isJobCreatedStatus(jobResB.status),
        `Job B failed: ${jobResB.status} ${jobResB.text}`,
      );

      const jobA = jobResA.data;
      const jobB = jobResB.data;

      try {
        await Promise.all([
          waitForCompleted(clientA, jobA.jobId, jobA.jobToken, jobA.eventsUrl),
          waitForCompleted(clientB, jobB.jobId, jobB.jobToken, jobB.eventsUrl),
        ]);

        const midHealth = await clientA.get("/api/health");
        assert.equal(midHealth.status, 200);
        const midBytes = midHealth.data?.storageBytes;
        assert.ok(Number.isInteger(midBytes) && midBytes >= 0);
        assert.ok(
          midBytes >= preBytes + 2048,
          `Expected midBytes (${midBytes}) >= preBytes (${preBytes}) + 2048`,
        );

        const delA = await clientA.del(`/api/jobs/${jobA.jobId}`, { jobToken: jobA.jobToken });
        assert.equal(delA.status, 200, `Delete A failed: ${delA.status} ${delA.text}`);

        const afterAHealth = await clientA.get("/api/health");
        assert.equal(afterAHealth.status, 200);
        const afterABytes = afterAHealth.data?.storageBytes;
        assert.ok(Number.isInteger(afterABytes) && afterABytes >= 0);
        assert.ok(
          afterABytes < midBytes,
          `Expected afterABytes (${afterABytes}) < midBytes (${midBytes})`,
        );

        const delB = await clientB.del(`/api/jobs/${jobB.jobId}`, { jobToken: jobB.jobToken });
        assert.equal(delB.status, 200, `Delete B failed: ${delB.status} ${delB.text}`);

        const afterBHealth = await clientB.get("/api/health");
        assert.equal(afterBHealth.status, 200);
        const afterBBytes = afterBHealth.data?.storageBytes;
        assert.ok(Number.isInteger(afterBBytes) && afterBBytes >= 0);
        assert.ok(
          afterBBytes < afterABytes,
          `Expected afterBBytes (${afterBBytes}) < afterABytes (${afterABytes})`,
        );
      } finally {
        await clientA.del(`/api/jobs/${jobA.jobId}`, { jobToken: jobA.jobToken }).catch(() => {});
        await clientB.del(`/api/jobs/${jobB.jobId}`, { jobToken: jobB.jobToken }).catch(() => {});
      }
    },
  },
  {
    id: "T2-F01-06",
    feature,
    title: "Concurrent /api/health burst (10 parallel requests) returns consistent healthy state",
    async run(ctx) {
      const client = ctx.http.createClient();
      const responses = await Promise.all(
        Array.from({ length: 10 }, () => client.get("/api/health")),
      );

      const expectedMode = ctx.publicMode ? "public" : "self-host";
      for (const [idx, res] of responses.entries()) {
        assert.equal(res.status, 200, `Request #${idx} returned ${res.status}`);
        assert.equal(res.data?.ok, true, `Request #${idx} ok !== true`);
        assert.equal(res.data?.db, "ok", `Request #${idx} db !== 'ok'`);
        assert.equal(res.data?.mode, expectedMode, `Request #${idx} mode mismatch`);
        assert.equal(
          res.data?.deliveryMode,
          ctx.deliveryMode,
          `Request #${idx} deliveryMode mismatch`,
        );
        assert.ok(
          Number.isInteger(res.data?.storageBytes) && res.data.storageBytes >= 0,
          `Request #${idx} storageBytes must be non-negative integer`,
        );
      }
    },
  },
];
