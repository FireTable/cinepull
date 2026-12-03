import assert from "node:assert/strict";

export const feature = "F10";

export const tests = [
  {
    id: "T2-F10-01",
    feature,
    title: "Malformed Authorization headers and forged cp_live_... keys rejected with 401",
    async run(ctx) {
      const badHeaders = [
        "Bearer ",
        "Basic dXNlcjpwYXNz",
        "Token cp_live_fake",
        "Bearer cp_live_forged_000000000000",
      ];

      for (const authHeader of badHeaders) {
        const client = ctx.http.createClient();
        const opts = { omitCookies: true, headers: { authorization: authHeader } };

        const sumRes = await client.get("/api/account/summary", opts);
        assert.equal(
          sumRes.status,
          401,
          `Expected 401 on summary for "${authHeader}", got ${sumRes.status}`,
        );

        const postRes = await client.post("/api/keys", { name: "bad" }, opts);
        assert.equal(
          postRes.status,
          401,
          `Expected 401 on POST /api/keys for "${authHeader}", got ${postRes.status}`,
        );

        const delRes = await client.del("/api/keys/fake", opts);
        assert.equal(
          delRes.status,
          401,
          `Expected 401 on DELETE /api/keys/fake for "${authHeader}", got ${delRes.status}`,
        );

        const probeRes = await client.post(
          "/api/probe",
          { url: `${ctx.fixture.baseUrl}/watch/with-subs` },
          opts,
        );
        if (ctx.publicMode) {
          assert.ok(
            probeRes.status === 401 || probeRes.status === 403,
            `Expected 401/403 on /api/probe without Turnstile for "${authHeader}", got ${probeRes.status}`,
          );
        } else {
          assert.notEqual(probeRes.status, 500);
        }
      }
    },
  },
  {
    id: "T2-F10-02",
    feature,
    title: "Plaintext cp_live_... never exposed in summary, session, keys, or DB",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser();
      const k1 = await ctx.helpers.provisionApiKey({ client: user.client, name: "key-one" });
      const k2 = await ctx.helpers.provisionApiKey({ client: user.client, name: "key-two" });

      const summaryRes = await user.client.get("/api/account/summary");
      assert.equal(summaryRes.status, 200);
      assert.equal(summaryRes.text.includes(k1.key), false, "k1 plaintext leaked in summary");
      assert.equal(summaryRes.text.includes(k2.key), false, "k2 plaintext leaked in summary");

      let listed = summaryRes.data?.apiKeys;
      if (!Array.isArray(listed)) {
        const keysRes = await user.client.get("/api/keys");
        assert.equal(
          keysRes.status,
          200,
          `Expected 200 from /api/keys, got ${keysRes.status}: ${keysRes.text}`,
        );
        assert.equal(keysRes.text.includes(k1.key), false, "k1 plaintext leaked in GET /api/keys");
        assert.equal(keysRes.text.includes(k2.key), false, "k2 plaintext leaked in GET /api/keys");
        listed = keysRes.data?.keys || [];
      }
      for (const k of [k1, k2]) {
        const entry = listed.find((item) => item.id === k.id);
        assert.ok(entry, `Key ${k.id} missing from masked keys list`);
        const prefix = String(entry.start || entry.prefix || entry.maskedKey || "");
        assert.ok(prefix.startsWith("cp_live_"), `Expected masked prefix, got ${prefix}`);
      }

      const sessRes = await user.client.get("/api/auth/get-session");
      assert.equal(sessRes.status, 200);
      assert.equal(sessRes.text.includes(k1.key), false, "k1 plaintext leaked in get-session");
      assert.equal(sessRes.text.includes(k2.key), false, "k2 plaintext leaked in get-session");

      const keysGetRes = await user.client.get("/api/keys");
      if (keysGetRes.status !== 405 && keysGetRes.status !== 404) {
        assert.equal(
          keysGetRes.text.includes(k1.key),
          false,
          "k1 plaintext leaked in GET /api/keys",
        );
        assert.equal(
          keysGetRes.text.includes(k2.key),
          false,
          "k2 plaintext leaked in GET /api/keys",
        );
      }

      const dbRows = await ctx.db.getApiKeysForUser(user.userId);
      for (const row of dbRows) {
        assert.notEqual(row.key, k1.key, "DB apikey.key must not store k1 plaintext");
        assert.notEqual(row.key, k2.key, "DB apikey.key must not store k2 plaintext");
      }
    },
  },
  {
    id: "T2-F10-03",
    feature,
    title: "Revoked cp_live_... key rejected across Account, Key CRUD, MCP & double-DELETE 404",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
      const apiKey = await ctx.helpers.provisionApiKey({ client: user.client, name: "revoke-all" });
      const apiClient = ctx.http.createClient({ bearerToken: apiKey.key });

      const beforeSum = await apiClient.get("/api/account/summary", { omitCookies: true });
      assert.equal(beforeSum.status, 200);

      const del1 = await user.client.del(`/api/keys/${apiKey.id}`);
      assert.equal(del1.status, 200, `First DELETE failed: ${del1.status} ${del1.text}`);

      const afterSum = await apiClient.get("/api/account/summary", { omitCookies: true });
      assert.equal(
        afterSum.status,
        401,
        `Summary after revoke expected 401, got ${afterSum.status}`,
      );

      const afterPostKey = await apiClient.post(
        "/api/keys",
        { name: "should-fail" },
        { omitCookies: true },
      );
      assert.equal(
        afterPostKey.status,
        401,
        `POST /api/keys after revoke expected 401, got ${afterPostKey.status}`,
      );

      const afterMcp = await apiClient.mcpCall(
        "initialize",
        {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "revoked-key-test", version: "1.0.0" },
        },
        { bearerToken: apiKey.key },
      );
      if (ctx.publicMode) {
        assert.equal(
          afterMcp.status,
          401,
          `MCP initialize with revoked key expected 401 in PUBLIC_MODE=true, got ${afterMcp.status}`,
        );
      } else {
        assert.notEqual(afterMcp.status, 500);
      }

      const del2 = await user.client.del(`/api/keys/${apiKey.id}`);
      assert.equal(del2.status, 404, `Second DELETE expected 404, got ${del2.status}`);
    },
  },
  {
    id: "T2-F10-04",
    feature,
    title: "Invalid POST /api/keys names & nonexistent/traversal DELETE /api/keys/[id]",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser();

      for (const badName of ["", "   ", "x".repeat(200)]) {
        const res = await user.client.post("/api/keys", { name: badName });
        assert.ok(
          res.status >= 400 && res.status < 500,
          `Expected 4xx for invalid key name length=${badName.length}, got ${res.status}: ${res.text}`,
        );
        assert.notEqual(res.status, 500);
      }

      for (const badId of ["nonexistent_999", "..%2F..%2Fetc"]) {
        const delRes = await user.client.del(`/api/keys/${badId}`);
        assert.ok(
          delRes.status === 404 || delRes.status === 400,
          `Expected 404/400 on DELETE /api/keys/${badId}, got ${delRes.status}`,
        );
        assert.notEqual(delRes.status, 500);
      }
    },
  },
  {
    id: "T2-F10-05",
    feature,
    title: "Disabled/expired apikey row or banned owner blocks cp_live_... Bearer auth",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser();
      const apiKey = await ctx.helpers.provisionApiKey({ client: user.client, name: "state-test" });
      assert.match(apiKey.id, /^[a-zA-Z0-9_-]+$/);

      const apiClient = ctx.http.createClient({ bearerToken: apiKey.key });
      const okRes = await apiClient.get("/api/account/summary", { omitCookies: true });
      assert.equal(okRes.status, 200);

      // 1. Disabled in DB
      await ctx.db.execSql(`UPDATE "apikey" SET enabled = false WHERE id = '${apiKey.id}'`);
      const disabledRes = await apiClient.get("/api/account/summary", { omitCookies: true });
      assert.equal(
        disabledRes.status,
        401,
        `Disabled apikey must return 401, got ${disabledRes.status}`,
      );

      // 2. Re-enable and expire in DB
      await ctx.db.execSql(
        `UPDATE "apikey" SET enabled = true, expires_at = NOW() - interval '1 hour' WHERE id = '${apiKey.id}'`,
      );
      const expiredRes = await apiClient.get("/api/account/summary", { omitCookies: true });
      assert.equal(
        expiredRes.status,
        401,
        `Expired apikey must return 401, got ${expiredRes.status}`,
      );

      // 3. Clear expiration and ban owner
      await ctx.db.execSql(`UPDATE "apikey" SET expires_at = NULL WHERE id = '${apiKey.id}'`);
      await ctx.db.setUserBanned(user.userId, true);
      const bannedRes = await apiClient.get("/api/account/summary", { omitCookies: true });
      assert.ok(
        bannedRes.status === 401 || bannedRes.status === 403,
        `Banned owner's API key must return 401/403, got ${bannedRes.status}`,
      );
    },
  },
  {
    id: "T2-F10-06",
    feature,
    title: "Multiple API keys per user and selective revocation isolation",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser();
      const keyA = await ctx.helpers.provisionApiKey({ client: user.client, name: "multi-A" });
      const keyB = await ctx.helpers.provisionApiKey({ client: user.client, name: "multi-B" });

      const clientA = ctx.http.createClient({ bearerToken: keyA.key });
      const clientB = ctx.http.createClient({ bearerToken: keyB.key });

      assert.equal((await clientA.get("/api/account/summary", { omitCookies: true })).status, 200);
      assert.equal((await clientB.get("/api/account/summary", { omitCookies: true })).status, 200);

      const delA = await user.client.del(`/api/keys/${keyA.id}`);
      assert.equal(delA.status, 200);

      const afterA = await clientA.get("/api/account/summary", { omitCookies: true });
      assert.equal(afterA.status, 401, `Revoked keyA must return 401, got ${afterA.status}`);

      const afterB = await clientB.get("/api/account/summary", { omitCookies: true });
      assert.equal(afterB.status, 200, `Sibling keyB must remain 200, got ${afterB.status}`);

      let listed = afterB.data?.apiKeys;
      if (!Array.isArray(listed)) {
        const keysRes = await user.client.get("/api/keys");
        assert.equal(
          keysRes.status,
          200,
          `Expected 200 from /api/keys, got ${keysRes.status}: ${keysRes.text}`,
        );
        listed = keysRes.data?.keys || [];
      }
      assert.equal(
        listed.some((k) => k.id === keyB.id),
        true,
        "keyB must remain listed in apiKeys",
      );
      assert.equal(
        listed.some((k) => k.id === keyA.id && k.enabled !== false),
        false,
        "Revoked keyA must not appear as active in apiKeys",
      );
    },
  },
];
