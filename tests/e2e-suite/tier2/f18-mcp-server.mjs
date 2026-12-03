import assert from "node:assert/strict";

export const feature = "F18";

async function createMcpClient(ctx, opts = {}) {
  if (!ctx.publicMode && !opts.forceUser) {
    return { client: ctx.http.createClient(), bearerToken: undefined, user: null };
  }
  const user = await ctx.helpers.provisionVerifiedUser({
    bonusCredits: opts.bonusCredits ?? 20,
  });
  const apiKey = await ctx.helpers.provisionApiKey({
    client: user.client,
    name: `mcp-t2-${Date.now()}`,
  });
  return {
    client: ctx.http.createClient({ bearerToken: apiKey.key }),
    bearerToken: apiKey.key,
    apiKey,
    user,
  };
}

async function initMcpSession(client, bearerToken) {
  const res = await client.mcpCall(
    "initialize",
    {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "cinepull-t2-e2e", version: "1.0.0" },
    },
    { bearerToken },
  );
  assert.equal(res.status, 200, `MCP initialize failed: HTTP ${res.status} ${res.text}`);
  return res;
}

function extractToolPayload(rpc) {
  if (!rpc?.result) return null;
  if (rpc.result.structuredContent !== undefined) {
    return rpc.result.structuredContent;
  }
  const textContent = rpc.result.content?.find((c) => c.type === "text")?.text;
  if (textContent) {
    try {
      return JSON.parse(textContent);
    } catch {
      return { text: textContent };
    }
  }
  return rpc.result;
}

export const tests = [
  {
    id: "T2-F18-01",
    feature,
    title:
      "Missing, non-cp_live_, unknown, & revoked Bearer keys on /api/mcp (401 in PUBLIC_MODE=true)",
    async run(ctx) {
      const anon = ctx.http.createClient();
      const nonPrefix = ctx.http.createClient({ bearerToken: "invalid_raw_token" });
      const unknownKey = ctx.http.createClient({ bearerToken: "cp_live_deadbeef00000000" });

      // Provision and immediately revoke a real key
      const user = await ctx.helpers.provisionVerifiedUser();
      const key = await ctx.helpers.provisionApiKey({ client: user.client, name: "mcp-revoke" });
      const delRes = await user.client.del(`/api/keys/${key.id}`);
      assert.equal(delRes.status, 200);
      const revokedClient = ctx.http.createClient({ bearerToken: key.key });

      const initParams = {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "auth-check", version: "1.0.0" },
      };

      if (ctx.publicMode) {
        for (const c of [anon, nonPrefix, unknownKey, revokedClient]) {
          const rInit = await c.mcpCall("initialize", initParams);
          assert.equal(
            rInit.status,
            401,
            `Expected 401 on unauthorized MCP initialize, got ${rInit.status}: ${rInit.text}`,
          );
          const rTool = await c.mcpCall("tools/call", {
            name: "cinepull_probe",
            arguments: { url: `${ctx.fixture.baseUrl}/watch/with-subs` },
          });
          assert.equal(
            rTool.status,
            401,
            `Expected 401 on unauthorized MCP tools/call, got ${rTool.status}: ${rTool.text}`,
          );
        }
      } else {
        const okInit = await anon.mcpCall("initialize", initParams);
        assert.equal(
          okInit.status,
          200,
          `Self-host unauth initialize expected 200, got ${okInit.status}`,
        );
      }
    },
  },
  {
    id: "T2-F18-02",
    feature,
    title:
      "Malformed JSON, invalid jsonrpc version, missing method, & unsupported HTTP method on /api/mcp",
    async run(ctx) {
      const { client, bearerToken } = await createMcpClient(ctx);
      const headers = {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
      };

      const badJson = await client.post("/api/mcp", "{not-json", { headers });
      assert.notEqual(badJson.status, 500, "Malformed JSON must not crash with 500");
      assert.ok(
        badJson.status === 400 || badJson.status === 406 || badJson.data?.error?.code === -32700,
        `Unexpected response for malformed JSON: ${badJson.status} ${badJson.text}`,
      );

      const badVer = await client.post(
        "/api/mcp",
        JSON.stringify({ jsonrpc: "1.0", id: 1, method: "initialize", params: {} }),
        { headers },
      );
      assert.notEqual(badVer.status, 500);
      assert.ok(
        badVer.status === 400 || badVer.data?.error?.code === -32600,
        `Unexpected response for jsonrpc 1.0: ${badVer.status} ${badVer.text}`,
      );

      const noMethod = await client.post(
        "/api/mcp",
        JSON.stringify({ jsonrpc: "2.0", id: 2, params: {} }),
        { headers },
      );
      assert.notEqual(noMethod.status, 500);
      assert.ok(
        noMethod.status === 400 || noMethod.data?.error?.code === -32600,
        `Unexpected response for missing method: ${noMethod.status} ${noMethod.text}`,
      );

      const putRes = await client.put("/api/mcp", "{}", { headers });
      assert.ok(
        putRes.status === 405 || putRes.status === 404 || putRes.status === 400,
        `Expected 405/404/400 on PUT /api/mcp, got ${putRes.status}`,
      );
    },
  },
  {
    id: "T2-F18-03",
    feature,
    title: "Unknown MCP tool & invalid/injection tool arguments (-32602 / isError: true)",
    async run(ctx) {
      const { client, bearerToken } = await createMcpClient(ctx);
      const init = await initMcpSession(client, bearerToken);
      const fixtureMp4 = `${ctx.fixture.baseUrl}/media/sample-720p.mp4`;

      const cases = [
        { name: "cinepull_nonexistent", arguments: {} },
        { name: "cinepull_probe", arguments: {} },
        { name: "cinepull_probe", arguments: { url: 12345 } },
        { name: "cinepull_download", arguments: { url: fixtureMp4, quality: "8k" } },
        { name: "cinepull_download", arguments: { url: fixtureMp4, formatId: "137; id" } },
        { name: "cinepull_job_status", arguments: { jobId: "../../etc/passwd" } },
      ];

      for (const tc of cases) {
        const res = await client.mcpCall("tools/call", tc, {
          sessionId: init.sessionId,
          bearerToken,
        });
        assert.notEqual(res.status, 500, `MCP tool call crashed (500) for ${JSON.stringify(tc)}`);
        const rejected =
          res.status >= 400 ||
          res.rpc?.result?.isError === true ||
          Boolean(res.rpc?.error && [-32601, -32602, -32600].includes(res.rpc.error.code));
        assert.equal(
          rejected,
          true,
          `Expected safe rejection for ${JSON.stringify(tc)}, got ${res.status}: ${res.text}`,
        );
      }
    },
  },
  {
    id: "T2-F18-04",
    feature,
    title:
      "SSRF blocked across ALL 3 URL-taking MCP tools (probe, download, transcript) + 302 traps",
    async run(ctx) {
      const { client, bearerToken } = await createMcpClient(ctx);
      const init = await initMcpSession(client, bearerToken);

      const ssrfUrls = [
        "http://127.0.0.1:9/",
        "http://100.64.0.1/",
        `${ctx.fixture.baseUrl}/ssrf/redirect-metadata`,
      ];
      const nonHttpUrls = ["file:///etc/passwd"];

      for (const toolName of ["cinepull_probe", "cinepull_download", "cinepull_transcript"]) {
        for (const badUrl of ssrfUrls) {
          const args =
            toolName === "cinepull_download"
              ? { url: badUrl, mode: "video", quality: "720p_mp4" }
              : { url: badUrl };
          const res = await client.mcpCall(
            "tools/call",
            { name: toolName, arguments: args },
            { sessionId: init.sessionId, bearerToken },
          );
          assert.notEqual(res.status, 500, `500 on SSRF in ${toolName} (${badUrl})`);
          const isRejected =
            res.rpc?.result?.isError === true || Boolean(res.rpc?.error) || res.status >= 400;
          assert.equal(
            isRejected,
            true,
            `Expected SSRF rejection on ${toolName} (${badUrl}), got: ${res.text}`,
          );
          assert.ok(
            res.text.includes("SSRF_BLOCKED") ||
              res.text.toLowerCase().includes("ssrf") ||
              res.text.toLowerCase().includes("blocked"),
            `Expected SSRF/blocked error detail for ${toolName} (${badUrl}), got: ${res.text}`,
          );
        }

        for (const badSchemeUrl of nonHttpUrls) {
          const args =
            toolName === "cinepull_download"
              ? { url: badSchemeUrl, mode: "video", quality: "720p_mp4" }
              : { url: badSchemeUrl };
          const res = await client.mcpCall(
            "tools/call",
            { name: toolName, arguments: args },
            { sessionId: init.sessionId, bearerToken },
          );
          assert.notEqual(
            res.status,
            500,
            `500 on non-HTTP scheme in ${toolName} (${badSchemeUrl})`,
          );
          const isRejected =
            res.rpc?.result?.isError === true || Boolean(res.rpc?.error) || res.status >= 400;
          assert.equal(
            isRejected,
            true,
            `Expected non-HTTP scheme rejection on ${toolName} (${badSchemeUrl}), got: ${res.text}`,
          );
          assert.ok(
            res.text.includes("INVALID_URL") ||
              res.text.includes("No valid HTTP or HTTPS URL found") ||
              res.text.includes("SSRF_BLOCKED"),
            `Expected INVALID_URL or SSRF_BLOCKED error detail for ${toolName} (${badSchemeUrl}), got: ${res.text}`,
          );
        }
      }
    },
  },
  {
    id: "T2-F18-05",
    feature,
    title: "Insufficient credits & QUALITY_LOCKED via MCP cinepull_download (PUBLIC_MODE=true)",
    async run(ctx) {
      const { client, bearerToken, user } = await createMcpClient(ctx, {
        forceUser: true,
        bonusCredits: 0,
      });
      assert.match(String(user.userId), /^[a-zA-Z0-9_-]+$/);
      await ctx.db.execSql(
        `UPDATE "user" SET bonus_credits = 0, daily_limit_override = 0, updated_at = NOW() WHERE id = '${user.userId}'`,
      );

      const init = await initMcpSession(client, bearerToken);
      const url720 = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?mcp_zero=${Date.now()}`;
      const url4k = `${ctx.fixture.baseUrl}/media/sample-4k.mp4?mcp_4k=${Date.now()}`;
      const createdJobs = [];

      try {
        const resZero = await client.mcpCall(
          "tools/call",
          {
            name: "cinepull_download",
            arguments: { url: url720, mode: "video", quality: "720p_mp4" },
          },
          { sessionId: init.sessionId, bearerToken },
        );
        const pZero = extractToolPayload(resZero.rpc);
        if (pZero?.jobId) createdJobs.push(pZero.jobId);

        if (ctx.publicMode) {
          assert.ok(
            resZero.rpc?.result?.isError === true || Boolean(resZero.rpc?.error),
            `Expected INSUFFICIENT_CREDITS error at 0 credits, got ${resZero.text}`,
          );
          assert.ok(
            resZero.text.includes("INSUFFICIENT_CREDITS"),
            `Expected INSUFFICIENT_CREDITS: ${resZero.text}`,
          );
          const bal = await ctx.db.getUserCreditBalance(user.userId);
          assert.ok(bal.balance >= 0, `Balance must never be negative: ${bal.balance}`);

          // Restore 10 credits and attempt 4K as non-starred user -> QUALITY_LOCKED
          await ctx.db.setUserBonusCredits(user.userId, 10);
          const res4k = await client.mcpCall(
            "tools/call",
            {
              name: "cinepull_download",
              arguments: { url: url4k, mode: "video", quality: "4k_mp4" },
            },
            { sessionId: init.sessionId, bearerToken },
          );
          const p4k = extractToolPayload(res4k.rpc);
          if (p4k?.jobId) createdJobs.push(p4k.jobId);
          assert.ok(
            res4k.rpc?.result?.isError === true || Boolean(res4k.rpc?.error),
            `Expected QUALITY_LOCKED error for non-starred 4K MCP download, got ${res4k.text}`,
          );
          assert.ok(
            res4k.text.includes("QUALITY_LOCKED") || res4k.text.includes("QUALITY_NOT_ALLOWED"),
            `Expected QUALITY_LOCKED/QUALITY_NOT_ALLOWED: ${res4k.text}`,
          );
        } else {
          assert.notEqual(resZero.rpc?.result?.isError, true);
        }
      } finally {
        for (const id of createdJobs) {
          await client.del(`/api/jobs/${id}`).catch(() => {});
        }
      }
    },
  },
  {
    id: "T2-F18-06",
    feature,
    title: "cinepull_transcript NO_SUBTITLES & cross-user cinepull_job_status IDOR prevention",
    async run(ctx) {
      const a = await createMcpClient(ctx, { forceUser: true, bonusCredits: 20 });
      const b = await createMcpClient(ctx, { forceUser: true, bonusCredits: 20 });

      const initA = await initMcpSession(a.client, a.bearerToken);
      const balBefore = await ctx.db.getUserCreditBalance(a.user.userId);

      // 1. Transcript on video with no subtitles -> NO_SUBTITLES, 0 credits deducted
      const noSubsRes = await a.client.mcpCall(
        "tools/call",
        {
          name: "cinepull_transcript",
          arguments: { url: `${ctx.fixture.baseUrl}/watch/no-subs` },
        },
        { sessionId: initA.sessionId, bearerToken: a.bearerToken },
      );
      assert.ok(
        noSubsRes.rpc?.result?.isError === true || Boolean(noSubsRes.rpc?.error),
        `Expected error for /watch/no-subs, got ${noSubsRes.text}`,
      );
      assert.ok(
        noSubsRes.text.includes("NO_SUBTITLES"),
        `Expected NO_SUBTITLES, got ${noSubsRes.text}`,
      );

      const balAfter = await ctx.db.getUserCreditBalance(a.user.userId);
      assert.equal(balAfter.balance, balBefore.balance, "Failed transcript must charge 0 credits");

      // 2. Cross-user cinepull_job_status IDOR check
      const dlRes = await a.client.mcpCall(
        "tools/call",
        {
          name: "cinepull_download",
          arguments: {
            url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?mcp_idor=${Date.now()}`,
            mode: "video",
            quality: "720p_mp4",
          },
        },
        { sessionId: initA.sessionId, bearerToken: a.bearerToken },
      );
      const started = extractToolPayload(dlRes.rpc);
      const jobId = started?.jobId;
      assert.ok(jobId, `Expected jobId from cinepull_download, got ${dlRes.text}`);

      try {
        const initB = await initMcpSession(b.client, b.bearerToken);
        const crossStatus = await b.client.mcpCall(
          "tools/call",
          { name: "cinepull_job_status", arguments: { jobId } },
          { sessionId: initB.sessionId, bearerToken: b.bearerToken },
        );
        if (ctx.publicMode) {
          assert.ok(
            crossStatus.rpc?.result?.isError === true || Boolean(crossStatus.rpc?.error),
            `Cross-user cinepull_job_status must be rejected in PUBLIC_MODE=true, got ${crossStatus.text}`,
          );
          assert.ok(
            !crossStatus.text.includes("downloadUrl"),
            `Cross-user status must not leak downloadUrl: ${crossStatus.text}`,
          );
        } else {
          assert.equal(crossStatus.status, 200);
        }
      } finally {
        await a.client.del(`/api/jobs/${jobId}`).catch(() => {});
      }
    },
  },
];
