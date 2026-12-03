import assert from "node:assert/strict";

import { cooldownProbeIpBucketIfLimited, getErrorCode, isJobCreatedStatus } from "./_helpers.mjs";

export const feature = "F12";

export const tests = [
  {
    id: "T2-F12-01",
    feature,
    title:
      "Missing, empty, invalid, & upstream-500 Turnstile tokens across /api/jobs and /api/transcript",
    async run(ctx) {
      const client = ctx.http.createClient();
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f12_ts=${Date.now()}`;
      const subUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
      const createdJobIds = [];

      const cases = [
        { label: "missing", extra: {} },
        { label: "empty", extra: { turnstileToken: "" } },
        { label: "whitespace", extra: { turnstileToken: "   " } },
        { label: "bad", extra: { turnstileToken: "BAD.INVALID.TOKEN" } },
      ];

      try {
        for (const c of cases) {
          const jobRes = await client.post("/api/jobs", {
            url: mediaUrl,
            mode: "video",
            quality: "720p",
            formatId: "best",
            ...c.extra,
          });
          if (isJobCreatedStatus(jobRes.status) && jobRes.data?.jobId) {
            createdJobIds.push({ id: jobRes.data.jobId, token: jobRes.data.jobToken });
          }
          const txRes = await client.post("/api/transcript", {
            url: subUrl,
            ...c.extra,
          });

          if (ctx.publicMode) {
            assert.equal(
              jobRes.status,
              403,
              `Expected 403 on POST /api/jobs (${c.label} token), got ${jobRes.status}: ${jobRes.text}`,
            );
            assert.equal(getErrorCode(jobRes), "TURNSTILE_FAILED");
            assert.equal(
              txRes.status,
              403,
              `Expected 403 on POST /api/transcript (${c.label} token), got ${txRes.status}: ${txRes.text}`,
            );
            assert.equal(getErrorCode(txRes), "TURNSTILE_FAILED");
          } else {
            assert.ok(
              isJobCreatedStatus(jobRes.status),
              `Self-host job (${c.label}) expected 200/201/202, got ${jobRes.status}`,
            );
            assert.equal(txRes.status, 200, `Self-host transcript (${c.label}) expected 200`);
          }
        }

        // Upstream Turnstile 500 must fail closed in PUBLIC_MODE=true even with valid dummy token
        ctx.fixture.setTurnstileMode("error-500");
        const err500Job = await client.post("/api/jobs", {
          url: mediaUrl,
          mode: "video",
          quality: "720p",
          formatId: "best",
          turnstileToken: ctx.env.turnstileDummyToken,
        });
        if (isJobCreatedStatus(err500Job.status) && err500Job.data?.jobId) {
          createdJobIds.push({ id: err500Job.data.jobId, token: err500Job.data.jobToken });
        }
        const err500Tx = await client.post("/api/transcript", {
          url: subUrl,
          turnstileToken: ctx.env.turnstileDummyToken,
        });

        if (ctx.publicMode) {
          assert.equal(
            err500Job.status,
            403,
            `Upstream Turnstile 500 must fail closed (403) on /api/jobs, got ${err500Job.status}`,
          );
          assert.equal(getErrorCode(err500Job), "TURNSTILE_FAILED");
          assert.equal(
            err500Tx.status,
            403,
            `Upstream Turnstile 500 must fail closed (403) on /api/transcript, got ${err500Tx.status}`,
          );
          assert.equal(getErrorCode(err500Tx), "TURNSTILE_FAILED");
        } else {
          assert.ok(isJobCreatedStatus(err500Job.status));
          assert.equal(err500Tx.status, 200);
        }
      } finally {
        ctx.fixture.setTurnstileMode("standard");
        for (const j of createdJobIds) {
          await client.del(`/api/jobs/${j.id}`, { jobToken: j.token }).catch(() => {});
        }
      }
    },
  },
  {
    id: "T2-F12-02",
    feature,
    title: "4D rate limit burst (429 RATE_LIMITED + Retry-After + X-RateLimit-*) & key isolation",
    async run(ctx) {
      const userA = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const keyA = await ctx.helpers.provisionApiKey({ client: userA.client, name: "rl-key-a" });
      const clientA = ctx.http.createClient({ bearerToken: keyA.key });

      const userB = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const keyB = await ctx.helpers.provisionApiKey({ client: userB.client, name: "rl-key-b" });
      const clientB = ctx.http.createClient({ bearerToken: keyB.key });

      const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
      const firstA = await clientA.post("/api/probe", { url: targetUrl }, { omitCookies: true });
      assert.equal(firstA.status, 200, `Initial probe failed: ${firstA.status} ${firstA.text}`);

      if (ctx.publicMode) {
        const limit = Number(firstA.headers["x-ratelimit-limit"]);
        assert.ok(
          Number.isFinite(limit) && limit > 0,
          `Expected positive X-RateLimit-Limit header, got ${firstA.headers["x-ratelimit-limit"]}`,
        );
        assert.ok(
          firstA.headers["x-ratelimit-reset"] !== undefined,
          "Missing X-RateLimit-Reset header",
        );

        let hit429 = null;
        try {
          const maxAttempts = Math.min(Math.max(limit + 10, 20), 140);
          for (let i = 0; i < maxAttempts; i++) {
            const res = await clientA.post("/api/probe", { url: targetUrl }, { omitCookies: true });
            if (res.status === 429) {
              hit429 = res;
              break;
            }
          }
          assert.ok(hit429, `Expected 429 RATE_LIMITED after bursting Key A (${limit} limit)`);
          assert.equal(getErrorCode(hit429), "RATE_LIMITED");
          const retryAfter = Number(hit429.headers["retry-after"]);
          assert.ok(
            Number.isFinite(retryAfter) && retryAfter > 0,
            `Expected numeric Retry-After > 0, got ${hit429.headers["retry-after"]}`,
          );
          assert.equal(
            String(hit429.headers["x-ratelimit-remaining"]),
            "0",
            `Expected X-RateLimit-Remaining === "0" on 429, got ${hit429.headers["x-ratelimit-remaining"]}`,
          );
          assert.ok(
            hit429.headers["x-ratelimit-reset"] !== undefined,
            "Expected X-RateLimit-Reset on 429",
          );

          // Verify Key B retains independent key quota on non-probe routes and isolated probe quota (or shared IP window if IP limit <= key limit)
          const summaryB = await clientB.get("/api/account/summary", { omitCookies: true });
          assert.equal(
            summaryB.status,
            200,
            `Key B /api/account/summary must remain accessible after Key A burst, got ${summaryB.status}`,
          );
          const resB = await clientB.post("/api/probe", { url: targetUrl }, { omitCookies: true });
          assert.ok(
            resB.status === 200 || resB.status === 429,
            `Expected 200 (isolated key bucket) or 429 (shared IP bucket), got ${resB.status}`,
          );
          if (resB.status === 200) {
            const remB = Number(resB.headers["x-ratelimit-remaining"]);
            assert.ok(
              Number.isFinite(remB) && (limit > 1 ? remB > 0 : remB >= 0),
              `Key B must retain independent X-RateLimit-Remaining, got ${resB.headers["x-ratelimit-remaining"]}`,
            );
          }
        } finally {
          await cooldownProbeIpBucketIfLimited(ctx, hit429);
        }
      } else {
        const secondA = await clientA.post("/api/probe", { url: targetUrl }, { omitCookies: true });
        assert.equal(secondA.status, 200);
        const resB = await clientB.post("/api/probe", { url: targetUrl }, { omitCookies: true });
        assert.equal(resB.status, 200);
      }
    },
  },
  {
    id: "T2-F12-03",
    feature,
    title:
      "Non-admin user & non-admin API key calling /api/admin/logs and /api/admin/sweep (403 FORBIDDEN)",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ roleId: "user" });
      const apiKey = await ctx.helpers.provisionApiKey({
        client: user.client,
        name: "non-admin-key",
      });
      const keyClient = ctx.http.createClient({ bearerToken: apiKey.key });

      const calls = [
        await user.client.get("/api/admin/logs"),
        await user.client.post("/api/admin/sweep", {}),
        await keyClient.get("/api/admin/logs", { omitCookies: true }),
        await keyClient.post("/api/admin/sweep", {}, { omitCookies: true }),
      ];

      for (const res of calls) {
        assert.equal(res.status, 403, `Expected 403 FORBIDDEN, got ${res.status}: ${res.text}`);
        assert.ok(!res.text.includes("storageBytes"), "403 body must not leak storageBytes");
        assert.ok(!Array.isArray(res.data?.logs), "403 body must not leak logs array");
      }
    },
  },
  {
    id: "T2-F12-04",
    feature,
    title:
      "Unauthenticated, forged cookie, & revoked API key calling admin routes (401) + unsupported methods",
    async run(ctx) {
      const anon = ctx.http.createClient();
      const forged = ctx.http.createClient({
        defaultHeaders: { cookie: "better-auth.session_token=forged_invalid_signature_token" },
      });

      const owner = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const key = await ctx.helpers.provisionApiKey({
        client: owner.client,
        name: "revoked-admin-key",
      });
      const delKey = await owner.client.del(`/api/keys/${key.id}`);
      assert.equal(delKey.status, 200);

      const revokedClient = ctx.http.createClient({ bearerToken: key.key });
      const bogusClient = ctx.http.createClient({ bearerToken: "cp_live_nonexistent_000000" });

      for (const c of [anon, forged, revokedClient, bogusClient]) {
        const logs = await c.get("/api/admin/logs", { omitCookies: c !== forged });
        assert.equal(
          logs.status,
          401,
          `Expected 401 on GET /api/admin/logs, got ${logs.status}: ${logs.text}`,
        );
        const sweep = await c.post("/api/admin/sweep", {}, { omitCookies: c !== forged });
        assert.equal(
          sweep.status,
          401,
          `Expected 401 on POST /api/admin/sweep, got ${sweep.status}: ${sweep.text}`,
        );
      }

      const postLogs = await owner.client.post("/api/admin/logs", {});
      assert.ok(
        postLogs.status === 405 || postLogs.status === 404,
        `Expected 405 or 404 on POST /api/admin/logs, got ${postLogs.status}`,
      );
      const getSweep = await owner.client.get("/api/admin/sweep");
      assert.ok(
        getSweep.status === 405 || getSweep.status === 404,
        `Expected 405 or 404 on GET /api/admin/sweep, got ${getSweep.status}`,
      );
    },
  },
  {
    id: "T2-F12-05",
    feature,
    title: "Admin /api/admin/logs query boundary params & /api/admin/sweep idempotency",
    async run(ctx) {
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });

      const queries = [
        "/api/admin/logs?limit=0",
        "/api/admin/logs?limit=999999",
        "/api/admin/logs?page=-1",
        "/api/admin/logs?page=invalid",
      ];
      for (const q of queries) {
        const res = await admin.client.get(q);
        assert.ok(
          res.status === 200 || res.status === 400,
          `Expected 200 (clamped) or 400 on ${q}, got ${res.status}: ${res.text}`,
        );
        assert.notEqual(res.status, 500, `Query ${q} must never return 500`);
        if (res.status === 200) {
          assert.ok(Array.isArray(res.data?.logs), `Expected logs array on ${q}`);
        }
      }

      const sweep1 = await admin.client.post("/api/admin/sweep", {});
      assert.equal(sweep1.status, 200, `First sweep failed: ${sweep1.status}`);

      const sweep2 = await admin.client.post("/api/admin/sweep", {});
      assert.equal(sweep2.status, 200, `Second sweep failed: ${sweep2.status}`);
      assert.equal(
        sweep2.data?.deletedCount,
        0,
        `Expected deletedCount === 0 on immediate second sweep, got ${sweep2.data?.deletedCount}`,
      );
      assert.equal(
        typeof sweep2.data?.totalBytesAfter,
        "number",
        `Expected numeric totalBytesAfter on second sweep, got ${sweep2.text}`,
      );
      if (sweep2.data?.freedBytes !== undefined) {
        assert.equal(
          sweep2.data.freedBytes,
          0,
          `Expected freedBytes === 0 on immediate second sweep, got ${sweep2.data.freedBytes}`,
        );
      }
    },
  },
  {
    id: "T2-F12-06",
    feature,
    title: "Per-tier concurrency boundary (maxConcurrency: signed 1 vs starred 2)",
    async run(ctx) {
      const signed = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 20 });
      const ghToken = `gho_conc_${Date.now()}`;
      const starred = await ctx.helpers.provisionVerifiedUser({
        bonusCredits: 20,
        linkGithub: true,
        githubToken: ghToken,
      });

      const createdIds = [];
      try {
        ctx.fixture.setGithubStarState(ghToken, true);
        const starRes = await starred.client.post("/api/missions/github-star", {});
        assert.equal(starRes.status, 200);

        const slowUrl = (tag) =>
          `${ctx.fixture.baseUrl}/media/slow-720p.mp4?delayMs=120&conc=${tag}_${Date.now()}`;

        // 1. Signed-in non-starred user (maxConcurrency = 1)
        const s1 = await signed.client.post("/api/jobs", {
          url: slowUrl("s1"),
          mode: "video",
          quality: "720p",
          formatId: "best",
        });
        assert.ok(isJobCreatedStatus(s1.status), `Signed job 1 failed: ${s1.status} ${s1.text}`);
        createdIds.push({ client: signed.client, id: s1.data.jobId });

        const s2 = await signed.client.post("/api/jobs", {
          url: slowUrl("s2"),
          mode: "video",
          quality: "720p",
          formatId: "best",
        });
        if (isJobCreatedStatus(s2.status) && s2.data?.jobId) {
          createdIds.push({ client: signed.client, id: s2.data.jobId });
        }

        if (ctx.publicMode) {
          assert.equal(
            s2.status,
            429,
            `Expected 429 concurrency limit on 2nd concurrent job for signed user, got ${s2.status}: ${s2.text}`,
          );
          assert.ok(
            ["RATE_LIMITED", "CONCURRENCY_LIMIT"].includes(getErrorCode(s2)),
            `Expected RATE_LIMITED or CONCURRENCY_LIMIT, got ${s2.text}`,
          );
        } else {
          assert.ok(isJobCreatedStatus(s2.status));
        }

        // Wait for s1 to complete cleanly
        const sse1 = await signed.client.streamSse(`/api/jobs/${s1.data.jobId}/events`, {
          timeoutMs: 30_000,
          stopOnEventTypes: ["completed", "failed"],
        });
        assert.ok(sse1.events.some((e) => e.event === "completed"));

        // 2. Starred user (maxConcurrency = 2)
        const st1 = await starred.client.post("/api/jobs", {
          url: slowUrl("st1"),
          mode: "video",
          quality: "720p",
          formatId: "best",
        });
        assert.ok(isJobCreatedStatus(st1.status), `Starred job 1 failed: ${st1.status}`);
        createdIds.push({ client: starred.client, id: st1.data.jobId });

        const st2 = await starred.client.post("/api/jobs", {
          url: slowUrl("st2"),
          mode: "video",
          quality: "720p",
          formatId: "best",
        });
        assert.ok(
          isJobCreatedStatus(st2.status),
          `Starred job 2 (within maxConcurrency=2) failed: ${st2.status} ${st2.text}`,
        );
        createdIds.push({ client: starred.client, id: st2.data.jobId });

        const st3 = await starred.client.post("/api/jobs", {
          url: slowUrl("st3"),
          mode: "video",
          quality: "720p",
          formatId: "best",
        });
        if (isJobCreatedStatus(st3.status) && st3.data?.jobId) {
          createdIds.push({ client: starred.client, id: st3.data.jobId });
        }

        if (ctx.publicMode) {
          assert.equal(
            st3.status,
            429,
            `Expected 429 on 3rd concurrent job for starred user (maxConcurrency=2), got ${st3.status}: ${st3.text}`,
          );
        } else {
          assert.ok(isJobCreatedStatus(st3.status));
        }
      } finally {
        ctx.fixture.resetStubs();
        for (const entry of createdIds) {
          await entry.client.del(`/api/jobs/${entry.id}`).catch(() => {});
        }
      }
    },
  },
];
