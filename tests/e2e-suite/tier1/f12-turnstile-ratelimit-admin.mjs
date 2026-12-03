import assert from "node:assert/strict";

import { cooldownProbeIpBucketIfLimited, getErrorCode } from "./_helpers.mjs";

export const feature = "F12";

export const tests = [
  {
    id: "T1-F12-01",
    feature,
    title: "Turnstile verification for web guests (PUBLIC_MODE aware)",
    async run(ctx) {
      const client = ctx.http.createClient();
      const mediaUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;

      const noToken = await client.post("/api/probe", { url: mediaUrl });
      const badToken = await client.post("/api/probe", {
        url: mediaUrl,
        turnstileToken: "BAD.DUMMY.TOKEN.VALUE",
      });
      const goodToken = await client.post("/api/probe", {
        url: mediaUrl,
        turnstileToken: ctx.env.turnstileDummyToken,
      });

      if (ctx.publicMode) {
        assert.equal(
          noToken.status,
          403,
          `Expected 403 without Turnstile token, got ${noToken.status}`,
        );
        assert.equal(getErrorCode(noToken), "TURNSTILE_FAILED");

        assert.equal(
          badToken.status,
          403,
          `Expected 403 with bad Turnstile token, got ${badToken.status}`,
        );
        assert.equal(getErrorCode(badToken), "TURNSTILE_FAILED");

        assert.equal(
          goodToken.status,
          200,
          `Expected 200 with valid dummy Turnstile token, got ${goodToken.status}: ${goodToken.text}`,
        );
      } else {
        assert.equal(
          noToken.status,
          200,
          `Self-host mode must bypass Turnstile, got ${noToken.status}: ${noToken.text}`,
        );
        assert.equal(
          goodToken.status,
          200,
          `Expected 200 with token in self-host mode, got ${goodToken.status}`,
        );
      }
    },
  },
  {
    id: "T1-F12-02",
    feature,
    title: "4D rate limiter headers & enforcement",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const apiKey = await ctx.helpers.provisionApiKey({
        client: user.client,
        name: "rl-burst-key",
      });
      const apiClient = ctx.http.createClient({ bearerToken: apiKey.key });
      const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;

      const first = await apiClient.post("/api/probe", { url: targetUrl }, { omitCookies: true });
      assert.equal(
        first.status,
        200,
        `Expected 200 on first probe, got ${first.status}: ${first.text}`,
      );

      if (ctx.publicMode) {
        assert.ok(
          first.headers["x-ratelimit-limit"] !== undefined,
          "Missing X-RateLimit-Limit header",
        );
        assert.ok(
          first.headers["x-ratelimit-remaining"] !== undefined,
          "Missing X-RateLimit-Remaining header",
        );
        assert.ok(
          first.headers["x-ratelimit-reset"] !== undefined,
          "Missing X-RateLimit-Reset header",
        );

        const limit = Number(first.headers["x-ratelimit-limit"]);
        const remaining1 = Number(first.headers["x-ratelimit-remaining"]);
        assert.ok(
          Number.isFinite(limit) && limit > 0,
          `Invalid X-RateLimit-Limit: ${first.headers["x-ratelimit-limit"]}`,
        );
        assert.ok(
          Number.isFinite(remaining1) && remaining1 >= 0,
          `Invalid X-RateLimit-Remaining: ${first.headers["x-ratelimit-remaining"]}`,
        );

        let hit429 = null;
        try {
          const maxAttempts = Math.min(Math.max(limit + 5, 15), 120);
          for (let i = 0; i < maxAttempts; i++) {
            const res = await apiClient.post(
              "/api/probe",
              { url: targetUrl },
              { omitCookies: true },
            );
            if (res.status === 429) {
              hit429 = res;
              break;
            }
          }
          assert.ok(
            hit429,
            `Expected 429 RATE_LIMITED when exceeding ${limit} burst requests in PUBLIC_MODE=true`,
          );
          assert.equal(getErrorCode(hit429), "RATE_LIMITED");
          assert.ok(
            hit429.headers["retry-after"] !== undefined,
            "Expected Retry-After header on 429 response",
          );
        } finally {
          await cooldownProbeIpBucketIfLimited(ctx, hit429);
        }
      } else {
        const second = await apiClient.post(
          "/api/probe",
          { url: targetUrl },
          { omitCookies: true },
        );
        assert.equal(second.status, 200, `Expected 200 in self-host mode, got ${second.status}`);
      }
    },
  },
  {
    id: "T1-F12-03",
    feature,
    title: "GET /api/admin/logs returns logs, IP anomalies & storage stats for admin",
    async run(ctx) {
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const res = await admin.client.get("/api/admin/logs");
      assert.equal(
        res.status,
        200,
        `Expected 200 from /api/admin/logs, got ${res.status}: ${res.text}`,
      );

      assert.ok(Array.isArray(res.data?.logs), "Expected logs array in /api/admin/logs");
      assert.ok(
        typeof res.data?.storageBytes === "number" ||
          typeof res.data?.storage?.usedBytes === "number" ||
          typeof res.data?.storage?.bytes === "number" ||
          typeof res.data?.diskUsageBytes === "number",
        `Expected storage stats in /api/admin/logs, got ${res.text}`,
      );
      assert.ok(
        res.data?.ipSummary !== undefined ||
          res.data?.anomalousIps !== undefined ||
          res.data?.ipAnomalies !== undefined ||
          res.data?.topIps !== undefined,
        `Expected IP summary/anomalies in /api/admin/logs, got ${res.text}`,
      );
    },
  },
  {
    id: "T1-F12-04",
    feature,
    title: "POST /api/admin/sweep executes manual TTL/LRU sweep as admin",
    async run(ctx) {
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
      const res = await admin.client.post("/api/admin/sweep", {});
      assert.equal(
        res.status,
        200,
        `Expected 200 from /api/admin/sweep, got ${res.status}: ${res.text}`,
      );
      assert.equal(typeof res.data?.deletedCount, "number", "deletedCount must be numeric");
      assert.ok(res.data.deletedCount >= 0, "deletedCount must be >= 0");
      assert.equal(typeof res.data?.totalBytesAfter, "number", "totalBytesAfter must be numeric");
      assert.ok(res.data.totalBytesAfter >= 0, "totalBytesAfter must be >= 0");
    },
  },
  {
    id: "T1-F12-05",
    feature,
    title: "Admin routes reject guests (401) and regular users (403)",
    async run(ctx) {
      const guest = ctx.http.createClient();
      const guestLogs = await guest.get("/api/admin/logs");
      assert.equal(
        guestLogs.status,
        401,
        `Expected 401 for guest GET /api/admin/logs, got ${guestLogs.status}`,
      );
      const guestSweep = await guest.post("/api/admin/sweep", {});
      assert.equal(
        guestSweep.status,
        401,
        `Expected 401 for guest POST /api/admin/sweep, got ${guestSweep.status}`,
      );

      const regular = await ctx.helpers.provisionVerifiedUser({ roleId: "user" });
      const userLogs = await regular.client.get("/api/admin/logs");
      assert.equal(
        userLogs.status,
        403,
        `Expected 403 for non-admin GET /api/admin/logs, got ${userLogs.status}`,
      );
      const userSweep = await regular.client.post("/api/admin/sweep", {});
      assert.equal(
        userSweep.status,
        403,
        `Expected 403 for non-admin POST /api/admin/sweep, got ${userSweep.status}`,
      );
    },
  },
];
