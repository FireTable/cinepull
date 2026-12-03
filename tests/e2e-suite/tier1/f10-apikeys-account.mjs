import assert from "node:assert/strict";

import { isJobCreatedStatus } from "./_helpers.mjs";

export const feature = "F10";

export const tests = [
  {
    id: "T1-F10-01",
    feature,
    title: "Signed-in user issues cp_live_... API key via POST /api/keys",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser();
      const res = await user.client.post("/api/keys", { name: "mcp-agent" });
      assert.equal(
        res.status,
        201,
        `Expected 201 from POST /api/keys, got ${res.status}: ${res.text}`,
      );

      const plainKey = res.data?.key || res.data?.apiKey?.key;
      const keyId = res.data?.id || res.data?.apiKey?.id;
      assert.ok(keyId, "Expected key id in response");
      assert.equal(res.data?.name || res.data?.apiKey?.name, "mcp-agent");
      assert.ok(
        typeof plainKey === "string" && plainKey.startsWith("cp_live_"),
        `Expected cp_live_... key, got ${String(plainKey)}`,
      );

      const rows = await ctx.db.getApiKeysForUser(user.userId);
      const row = rows.find((r) => r.id === keyId);
      assert.ok(row, "API key row must exist in PG apikey table");
      assert.notEqual(row.key, plainKey, "PG apikey.key must store hashed value, never plaintext");
      assert.ok(
        typeof row.start === "string" && plainKey.startsWith(row.start),
        "PG apikey.start must hold key prefix",
      );
    },
  },
  {
    id: "T1-F10-02",
    feature,
    title: "GET /api/account/summary returns tier, quotas, credits, missions, masked keys & logs",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
      const createdKey = await ctx.helpers.provisionApiKey({
        client: user.client,
        name: "summary-key",
      });

      const res = await user.client.get("/api/account/summary");
      assert.equal(
        res.status,
        200,
        `Expected 200 from /api/account/summary, got ${res.status}: ${res.text}`,
      );

      const d = res.data;
      assert.ok(d?.tier === "signed" || d?.tier === "starred", `Unexpected tier: ${d?.tier}`);
      if (ctx.publicMode) {
        assert.equal(typeof d?.dailyLimit, "number", "Expected numeric dailyLimit");
        assert.equal(typeof d?.dailyRemaining, "number", "Expected numeric dailyRemaining");
      } else {
        assert.equal(d?.dailyLimit, null, "Expected null dailyLimit in self-host mode");
        assert.equal(d?.dailyRemaining, null, "Expected null dailyRemaining in self-host mode");
      }
      assert.equal(typeof d?.bonusCredits, "number", "Expected numeric bonusCredits");
      assert.ok(typeof d?.maxQuality === "string", "Expected maxQuality string");
      assert.ok(d?.missions && typeof d.missions === "object", "Expected missions object");
      const logsArr = d?.recentLogs || d?.logs;
      assert.ok(Array.isArray(logsArr), "Expected recentLogs/logs array");

      assert.ok(
        !res.text.includes(createdKey.key),
        "Account summary must NOT return plaintext cp_live_ key",
      );

      let keysList = d?.apiKeys;
      if (!Array.isArray(keysList)) {
        const keysRes = await user.client.get("/api/keys");
        assert.equal(
          keysRes.status,
          200,
          `Expected 200 from /api/keys, got ${keysRes.status}: ${keysRes.text}`,
        );
        assert.ok(
          !keysRes.text.includes(createdKey.key),
          "GET /api/keys must NOT return plaintext cp_live_ key",
        );
        keysList = keysRes.data?.keys;
      }
      assert.ok(Array.isArray(keysList), "Expected masked keys array from summary or /api/keys");
      const listed = keysList.find((k) => k.id === createdKey.id);
      assert.ok(listed, "Created key should appear in masked keys list");
      assert.ok(
        String(listed.start || listed.prefix || listed.maskedKey || "").startsWith("cp_live_"),
      );
    },
  },
  {
    id: "T1-F10-03",
    feature,
    title: "Authorization: Bearer cp_live_... authenticates media API requests",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
      const apiKey = await ctx.helpers.provisionApiKey({
        client: user.client,
        name: "bearer-test",
      });

      const apiClient = ctx.http.createClient({ bearerToken: apiKey.key });
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f10_bearer=${Date.now()}`;

      // Should NOT require turnstileToken even in PUBLIC_MODE=true
      const probeRes = await apiClient.post("/api/probe", { url: mediaUrl }, { omitCookies: true });
      assert.equal(
        probeRes.status,
        200,
        `Expected 200 probing with Bearer cp_live_..., got ${probeRes.status}: ${probeRes.text}`,
      );
      const firstOpt = probeRes.data?.options?.video?.[0];
      const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

      const jobRes = await apiClient.post(
        "/api/jobs",
        {
          url: mediaUrl,
          mode: "video",
          quality: "720p_mp4",
          formatId,
        },
        { omitCookies: true },
      );
      assert.ok(
        isJobCreatedStatus(jobRes.status),
        `Expected 200/201/202 creating job with Bearer cp_live_..., got ${jobRes.status}: ${jobRes.text}`,
      );
      const jobId = jobRes.data?.jobId;

      try {
        const sse = await apiClient.streamSse(
          jobRes.data.eventsUrl || `/api/jobs/${jobId}/events`,
          {
            timeoutMs: 25_000,
            stopOnEventTypes: ["completed", "failed"],
          },
        );
        assert.equal(
          sse.events.find((e) => e.event === "failed"),
          undefined,
        );

        const jobRow = await ctx.db.getJob(jobId);
        assert.equal(jobRow?.user_id, user.userId, "Job user_id must match API key owner");

        const logs = await ctx.db.getDownloadLogs({ jobId });
        assert.ok(logs.length > 0, "Expected download_logs row for API key job");
        assert.ok(
          logs[0].api_key_id === apiKey.id || logs[0].source === "api",
          `Expected api_key_id=${apiKey.id} or source="api", got ${JSON.stringify(logs[0])}`,
        );
      } finally {
        await apiClient.del(`/api/jobs/${jobId}`).catch(() => {});
      }
    },
  },
  {
    id: "T1-F10-04",
    feature,
    title: "DELETE /api/keys/[id] immediately revokes key",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser();
      const apiKey = await ctx.helpers.provisionApiKey({ client: user.client, name: "revoke-me" });

      const apiClient = ctx.http.createClient({ bearerToken: apiKey.key });
      const before = await apiClient.get("/api/account/summary", { omitCookies: true });
      assert.equal(before.status, 200, `Expected 200 before revocation, got ${before.status}`);

      const delRes = await user.client.del(`/api/keys/${apiKey.id}`);
      assert.equal(
        delRes.status,
        200,
        `Expected 200 revoking key, got ${delRes.status}: ${delRes.text}`,
      );

      const after = await apiClient.get("/api/account/summary", { omitCookies: true });
      assert.equal(
        after.status,
        401,
        `Expected 401 after key revocation, got ${after.status}: ${after.text}`,
      );
    },
  },
  {
    id: "T1-F10-05",
    feature,
    title: "Unauthenticated & cross-user key operations rejected",
    async run(ctx) {
      const anonClient = ctx.http.createClient();
      const unauthPost = await anonClient.post("/api/keys", { name: "anon-key" });
      assert.equal(
        unauthPost.status,
        401,
        `Expected 401 on unauth POST /api/keys, got ${unauthPost.status}`,
      );

      const unauthSummary = await anonClient.get("/api/account/summary");
      assert.ok(
        unauthSummary.status === 401 ||
          (unauthSummary.status === 200 &&
            unauthSummary.data?.authenticated === false &&
            unauthSummary.data?.user === null),
        `Expected 401 or guest summary { authenticated: false, user: null } on unauth GET /api/account/summary, got ${unauthSummary.status}: ${unauthSummary.text}`,
      );

      const userA = await ctx.helpers.provisionVerifiedUser();
      const userB = await ctx.helpers.provisionVerifiedUser();
      const keyA = await ctx.helpers.provisionApiKey({ client: userA.client, name: "userA-key" });

      const crossDel = await userB.client.del(`/api/keys/${keyA.id}`);
      assert.ok(
        crossDel.status === 404 || crossDel.status === 403,
        `Expected 404 or 403 on cross-user DELETE /api/keys/${keyA.id}, got ${crossDel.status}`,
      );

      const keysInDb = await ctx.db.getApiKeysForUser(userA.userId);
      assert.ok(
        keysInDb.some((k) => k.id === keyA.id),
        "User A's API key must remain intact after cross-user delete attempt",
      );
    },
  },
];
