import assert from "node:assert/strict";

export const feature = "F18";

async function createMcpClient(ctx) {
  if (!ctx.publicMode) {
    return { client: ctx.http.createClient(), bearerToken: undefined, user: null };
  }
  const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 20 });
  const apiKey = await ctx.helpers.provisionApiKey({ client: user.client, name: "mcp-t1-key" });
  return {
    client: ctx.http.createClient({ bearerToken: apiKey.key }),
    bearerToken: apiKey.key,
    user,
  };
}

async function initMcpSession(client, bearerToken) {
  const res = await client.mcpCall(
    "initialize",
    {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "cinepull-e2e", version: "1.0.0" },
    },
    { bearerToken },
  );
  assert.equal(res.status, 200, `MCP initialize failed: HTTP ${res.status} ${res.text}`);
  return res;
}

function extractToolPayload(rpc) {
  assert.ok(rpc?.result, `Missing MCP result: ${JSON.stringify(rpc)}`);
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
    id: "T1-F18-01",
    feature,
    title: "MCP Streamable HTTP initialize handshake (POST /api/mcp)",
    async run(ctx) {
      const { client, bearerToken } = await createMcpClient(ctx);
      const res = await initMcpSession(client, bearerToken);
      assert.ok(res.rpc?.result, `Expected JSON-RPC result on initialize, got ${res.text}`);
      assert.equal(
        String(res.rpc.result.serverInfo?.name || "").toLowerCase(),
        "cinepull",
        `Unexpected serverInfo.name: ${JSON.stringify(res.rpc.result.serverInfo)}`,
      );
      assert.ok(
        res.rpc.result.capabilities?.tools !== undefined,
        "Expected capabilities.tools on initialize",
      );
    },
  },
  {
    id: "T1-F18-02",
    feature,
    title: "MCP tools/list exposes exact 4 Cinepull tools",
    async run(ctx) {
      const { client, bearerToken } = await createMcpClient(ctx);
      const init = await initMcpSession(client, bearerToken);

      const listRes = await client.mcpCall(
        "tools/list",
        {},
        { sessionId: init.sessionId, bearerToken },
      );
      assert.equal(
        listRes.status,
        200,
        `tools/list failed: HTTP ${listRes.status} ${listRes.text}`,
      );
      const tools = listRes.rpc?.result?.tools || [];
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(
        names,
        ["cinepull_download", "cinepull_job_status", "cinepull_probe", "cinepull_transcript"],
        `Unexpected MCP tool set: ${JSON.stringify(names)}`,
      );
      for (const tool of tools) {
        assert.ok(
          tool.inputSchema && typeof tool.inputSchema === "object",
          `Missing inputSchema for ${tool.name}`,
        );
      }
    },
  },
  {
    id: "T1-F18-03",
    feature,
    title: "tools/call cinepull_probe probes fixture media and enforces SSRF",
    async run(ctx) {
      const { client, bearerToken } = await createMcpClient(ctx);
      const init = await initMcpSession(client, bearerToken);

      const okRes = await client.mcpCall(
        "tools/call",
        {
          name: "cinepull_probe",
          arguments: { url: `${ctx.fixture.baseUrl}/watch/with-subs` },
        },
        { sessionId: init.sessionId, bearerToken },
      );
      assert.equal(okRes.status, 200);
      assert.notEqual(okRes.rpc?.result?.isError, true, `Unexpected MCP tool error: ${okRes.text}`);
      const payload = extractToolPayload(okRes.rpc);
      assert.ok(
        payload.title,
        `Expected title in cinepull_probe output: ${JSON.stringify(payload)}`,
      );
      assert.ok(
        payload.options?.video?.length > 0,
        "Expected video options in cinepull_probe output",
      );

      const ssrfRes = await client.mcpCall(
        "tools/call",
        {
          name: "cinepull_probe",
          arguments: { url: "http://169.254.169.254/latest/meta-data/" },
        },
        { sessionId: init.sessionId, bearerToken },
      );
      assert.equal(ssrfRes.status, 200);
      assert.ok(
        ssrfRes.rpc?.result?.isError === true || ssrfRes.rpc?.error,
        `Expected SSRF rejection on metadata IP via MCP, got: ${ssrfRes.text}`,
      );
      assert.ok(
        ssrfRes.text.includes("SSRF_BLOCKED") || ssrfRes.text.toLowerCase().includes("ssrf"),
        `Expected SSRF_BLOCKED indication, got: ${ssrfRes.text}`,
      );
    },
  },
  {
    id: "T1-F18-04",
    feature,
    title: "tools/call cinepull_transcript returns Markdown transcript at 0 credits",
    async run(ctx) {
      const { client, bearerToken, user } = await createMcpClient(ctx);
      const beforeBal = user ? await ctx.db.getUserCreditBalance(user.userId) : null;
      const init = await initMcpSession(client, bearerToken);

      const res = await client.mcpCall(
        "tools/call",
        {
          name: "cinepull_transcript",
          arguments: { url: `${ctx.fixture.baseUrl}/watch/with-subs` },
        },
        { sessionId: init.sessionId, bearerToken },
      );
      assert.equal(res.status, 200);
      assert.notEqual(
        res.rpc?.result?.isError,
        true,
        `cinepull_transcript returned error: ${res.text}`,
      );
      const payload = extractToolPayload(res.rpc);
      const md = payload.markdown || payload.text || "";
      assert.ok(
        md.includes("Cinepull deterministic test fixture") || md.includes("离线确定性测试样例"),
        `Expected transcript text in cinepull_transcript output, got ${JSON.stringify(payload)}`,
      );

      if (user && beforeBal) {
        const afterBal = await ctx.db.getUserCreditBalance(user.userId);
        assert.equal(
          afterBal.balance,
          beforeBal.balance,
          "cinepull_transcript must charge 0 credits",
        );
      }
    },
  },
  {
    id: "T1-F18-05",
    feature,
    title:
      'tools/call cinepull_download + cinepull_job_status completes download & logs source="mcp"',
    async run(ctx) {
      const { client, bearerToken } = await createMcpClient(ctx);
      const init = await initMcpSession(client, bearerToken);
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?mcp_dl=${Date.now()}`;

      const dlStart = await client.mcpCall(
        "tools/call",
        {
          name: "cinepull_download",
          arguments: { url: mediaUrl, mode: "video", quality: "720p_mp4" },
        },
        { sessionId: init.sessionId, bearerToken },
      );
      assert.equal(dlStart.status, 200);
      assert.notEqual(
        dlStart.rpc?.result?.isError,
        true,
        `cinepull_download failed: ${dlStart.text}`,
      );
      const started = extractToolPayload(dlStart.rpc);
      const jobId = started.jobId;
      assert.ok(jobId, `Expected jobId from cinepull_download, got ${JSON.stringify(started)}`);

      let finalStatus = started;
      try {
        for (let i = 0; i < 40; i++) {
          if (finalStatus.status === "completed" && finalStatus.downloadUrl) break;
          await new Promise((r) => setTimeout(r, 300));
          const poll = await client.mcpCall(
            "tools/call",
            { name: "cinepull_job_status", arguments: { jobId } },
            { sessionId: init.sessionId, bearerToken },
          );
          assert.equal(poll.status, 200);
          finalStatus = extractToolPayload(poll.rpc);
          assert.notEqual(
            finalStatus.status,
            "failed",
            `MCP job failed: ${JSON.stringify(finalStatus)}`,
          );
        }

        assert.equal(
          finalStatus.status,
          "completed",
          `Expected completed status, got ${JSON.stringify(finalStatus)}`,
        );
        assert.ok(finalStatus.downloadUrl, "Expected downloadUrl in cinepull_job_status");

        const fileRes = await client.downloadRange(finalStatus.downloadUrl);
        assert.equal(
          fileRes.status,
          200,
          `Expected 200 downloading MCP artifact, got ${fileRes.status}`,
        );
        assert.ok(fileRes.length > 0, "Expected non-empty downloaded MP4");

        const logs = await ctx.db.getDownloadLogs({ jobId });
        assert.ok(logs.length > 0, "Expected download_logs entry for MCP download");
        assert.equal(logs[0].source, "mcp", `Expected source="mcp", got ${logs[0].source}`);
      } finally {
        await client.del(`/api/jobs/${jobId}`).catch(() => {});
      }
    },
  },
  {
    id: "T1-F18-06",
    feature,
    title: "MCP auth (PUBLIC_MODE), JSON-RPC validation & DELETE /api/mcp session close",
    async run(ctx) {
      const { client, bearerToken } = await createMcpClient(ctx);
      const init = await initMcpSession(client, bearerToken);

      // 1. Unknown JSON-RPC method
      const unknown = await client.mcpCall(
        "unknown/method",
        {},
        { sessionId: init.sessionId, bearerToken },
      );
      assert.ok(
        unknown.rpc?.error && [-32601, -32600].includes(unknown.rpc.error.code),
        `Expected JSON-RPC -32601 or -32600 for unknown/method, got ${unknown.text}`,
      );

      // 2. Unauthenticated POST /api/mcp behavior per PUBLIC_MODE
      const anonClient = ctx.http.createClient();
      const unauth = await anonClient.mcpCall("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "anon", version: "1.0.0" },
      });
      if (ctx.publicMode) {
        assert.equal(
          unauth.status,
          401,
          `Expected 401 for unauthenticated /api/mcp in PUBLIC_MODE=true, got ${unauth.status}`,
        );
      } else {
        assert.equal(
          unauth.status,
          200,
          `Expected 200 for unauthenticated /api/mcp in PUBLIC_MODE=false, got ${unauth.status}`,
        );
      }

      // 3. DELETE /api/mcp session close
      const delRes = await client.del("/api/mcp", {
        bearerToken,
        headers: init.sessionId ? { "mcp-session-id": init.sessionId } : {},
      });
      assert.ok(
        [200, 204, 405].includes(delRes.status),
        `Expected 200/204/405 on DELETE /api/mcp, got ${delRes.status}`,
      );
    },
  },
];
