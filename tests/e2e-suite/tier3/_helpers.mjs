import assert from "node:assert/strict";

export const tests = [];

export function getErrorCode(res) {
  const err = res?.data?.error;
  if (err && typeof err === "object" && typeof err.code === "string") {
    return err.code;
  }
  if (typeof res?.data?.code === "string") {
    return res.data.code;
  }
  if (typeof err === "string") {
    return err;
  }
  return undefined;
}

export function isJobCreatedStatus(status) {
  return status === 200 || status === 201 || status === 202;
}

export async function waitForTurnstileReady(pageCtx) {
  await pageCtx.page
    .waitForFunction(
      () => {
        if (document.readyState !== "complete") return false;
        const cfg = window.__CONFIG__;
        if (cfg && cfg.publicMode && cfg.turnstileSiteKey) {
          const slot = document.querySelector(".turnstile-slot");
          if (slot && typeof window.turnstile?.getResponse === "function") {
            return Boolean(window.turnstile.getResponse());
          }
          if (document.querySelector("#pullForm")) {
            return false;
          }
        }
        return true;
      },
      null,
      { timeout: 10_000 },
    )
    .catch(() => {});
}

export async function openTier3Page(ctx, browser, opts = {}) {
  const { autoNavigate = true, path: initialPath = "/", ...rest } = opts;
  const pageCtx = await ctx.browser.openPage(browser, {
    baseUrl: ctx.baseUrl,
    path: initialPath,
    ...rest,
    autoNavigate: false,
  });
  await installOfflineTurnstileMock(pageCtx.context, ctx.env.turnstileDummyToken);
  const rawGoto = pageCtx.goto.bind(pageCtx);
  pageCtx.goto = async (targetPath, gotoOpts = {}) => {
    await rawGoto(targetPath, { waitUntil: "networkidle", ...gotoOpts }).catch(async () => {
      await rawGoto(targetPath, gotoOpts);
    });
    await waitForTurnstileReady(pageCtx);
  };
  if (autoNavigate) {
    await pageCtx.goto(initialPath);
  }
  return pageCtx;
}

export async function installOfflineTurnstileMock(page, token = "XXXX.DUMMY.TOKEN.XXXX") {
  const safeToken = JSON.stringify(String(token || "XXXX.DUMMY.TOKEN.XXXX"));
  await page.route("**/challenges.cloudflare.com/turnstile/**", async (route) => {
    const reqUrl = route.request().url();
    let onloadName = "";
    try {
      onloadName = new URL(reqUrl).searchParams.get("onload") || "";
    } catch {
      onloadName = "";
    }
    const safeOnload = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(onloadName) ? onloadName : "";
    const scriptBody = `
(function () {
  var TOKEN = ${safeToken};
  function invokeCallback(opts) {
    var cb = opts && typeof opts.callback === "function" ? opts.callback : null;
    if (cb) {
      setTimeout(function () { cb(TOKEN); }, 0);
    }
  }
  window.turnstile = {
    render: function (_container, opts) {
      invokeCallback(opts);
      return "mock-turnstile-widget";
    },
    execute: function (_container, opts) {
      invokeCallback(opts);
    },
    reset: function () {},
    remove: function () {},
    getResponse: function () { return TOKEN; },
    ready: function (fn) {
      if (typeof fn === "function") setTimeout(fn, 0);
    }
  };
  ${
    safeOnload
      ? `if (typeof window[${JSON.stringify(safeOnload)}] === "function") { setTimeout(function () { window[${JSON.stringify(safeOnload)}](); }, 0); }`
      : ""
  }
})();
`;
    await route.fulfill({
      status: 200,
      contentType: "application/javascript; charset=utf-8",
      body: scriptBody,
    });
  });
}

export async function resetGuestQuotaForTest(ctx) {
  await ctx.db.execSql(`
    UPDATE "download_logs" SET created_at = NOW() - INTERVAL '2 days' WHERE user_id IS NULL;
    UPDATE "jobs" SET created_at = NOW() - INTERVAL '2 days' WHERE user_id IS NULL;
    UPDATE "credit_ledger" SET created_at = NOW() - INTERVAL '2 days' WHERE user_id IS NULL;
  `);
}

export async function cooldownProbeIpBucketIfLimited(ctx, hit429) {
  if (!ctx?.publicMode) return;
  const probeClient = ctx.http.createClient();
  const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
  const check = await probeClient.post("/api/probe", {
    url: targetUrl,
    turnstileToken: ctx.env.turnstileDummyToken,
  });
  if (check.status !== 429) return;

  const rawRetry = Number(check.headers["retry-after"] ?? hit429?.headers?.["retry-after"] ?? 2);
  const retrySec = Number.isFinite(rawRetry) && rawRetry > 0 ? rawRetry : 2;
  await new Promise((r) => setTimeout(r, Math.min(retrySec, 65) * 1000 + 250));

  const recheck = await probeClient.post("/api/probe", {
    url: targetUrl,
    turnstileToken: ctx.env.turnstileDummyToken,
  });
  if (recheck.status === 429) {
    const extraSec = Math.min(Math.max(Number(recheck.headers["retry-after"]) || 1, 1), 10);
    await new Promise((r) => setTimeout(r, extraSec * 1000 + 250));
  }
}

export async function openWatchStage(pageCtx, targetUrl, timeoutMs = 15_000) {
  await pageCtx.pasteText(targetUrl);
  await pageCtx.page.waitForFunction(
    () => {
      const stage = document.querySelector("#mediaStage");
      const title = document.querySelector("#stageTitle");
      return (
        stage instanceof HTMLElement &&
        !stage.hidden &&
        (title?.textContent || "").trim().length > 0
      );
    },
    null,
    { timeout: timeoutMs },
  );
}

export async function signInViaUi(pageCtx, user) {
  await pageCtx.page.locator("#authNavBtn").click();
  await pageCtx.page.waitForFunction(() => {
    const dlg = document.querySelector("#accountDialog");
    return dlg instanceof HTMLDialogElement && dlg.open;
  });

  await pageCtx.page.locator("#authEmail").fill(user.email);
  await pageCtx.page.locator("#authPass").fill(user.password);
  await pageCtx.page
    .locator('#emailAuthForm button[type="submit"], #emailAuthForm [type="submit"]')
    .first()
    .click();

  await pageCtx.page.waitForFunction(
    () => {
      const av = document.querySelector("#accountView");
      return av instanceof HTMLElement && !av.hidden;
    },
    null,
    { timeout: 15_000 },
  );
}

export async function probeAndCreateJob(
  ctx,
  client,
  { url, mode = "video", quality = "720p", formatId, useTurnstile = ctx.publicMode } = {},
) {
  const turnstile = useTurnstile ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
  let resolvedFormatId = formatId;
  let probeRes = null;

  if (!resolvedFormatId) {
    probeRes = await client.post("/api/probe", { url, ...turnstile });
    assert.equal(
      probeRes.status,
      200,
      `Probe failed for ${url}: HTTP ${probeRes.status} ${probeRes.text}`,
    );
    const list = mode === "audio" ? probeRes.data?.options?.audio : probeRes.data?.options?.video;
    const matchByQuality = Array.isArray(list)
      ? list.find((opt) =>
          String(opt.id || opt.quality || opt.name || "")
            .toLowerCase()
            .includes(String(quality).toLowerCase()),
        )
      : null;
    resolvedFormatId =
      matchByQuality?.id ||
      matchByQuality?.formatId ||
      list?.[0]?.id ||
      list?.[0]?.formatId ||
      (mode === "audio" ? "m4a" : "720p_mp4");
  }

  const jobRes = await client.post("/api/jobs", {
    url,
    mode,
    quality,
    formatId: resolvedFormatId,
    ...turnstile,
  });

  return {
    probeRes,
    jobRes,
    formatId: resolvedFormatId,
    jobId: jobRes.data?.jobId,
    jobToken: jobRes.data?.jobToken,
    eventsUrl: jobRes.data?.eventsUrl,
    downloadUrl: jobRes.data?.downloadUrl,
  };
}

export async function waitForJobCompleted(
  client,
  jobId,
  { jobToken, eventsUrl, timeoutMs = 30_000 } = {},
) {
  const ssePath =
    eventsUrl ||
    `/api/jobs/${jobId}/events${jobToken ? `?jobToken=${encodeURIComponent(jobToken)}` : ""}`;
  const sse = await client.streamSse(ssePath, {
    jobToken,
    timeoutMs,
    stopOnEventTypes: ["completed", "failed"],
  });

  const failed = sse.events.find((e) => e.event === "failed");
  if (failed) {
    throw new Error(`Job ${jobId} failed via SSE: ${JSON.stringify(failed.data)}`);
  }

  const completed = sse.events.find((e) => e.event === "completed");
  if (completed?.data?.downloadUrl) {
    return {
      sse,
      downloadUrl: completed.data.downloadUrl,
      completedData: completed.data,
    };
  }

  const statusRes = await client.get(`/api/jobs/${jobId}`, { jobToken });
  assert.equal(statusRes.status, 200, `Expected 200 on job status, got ${statusRes.status}`);
  assert.equal(
    statusRes.data?.status,
    "completed",
    `Expected completed status for ${jobId}, got ${statusRes.data?.status}`,
  );
  return {
    sse,
    downloadUrl: statusRes.data.downloadUrl,
    completedData: statusRes.data,
  };
}

export async function safeDeleteJob(client, jobId, jobToken) {
  if (!client || !jobId) return;
  await client.del(`/api/jobs/${jobId}`, jobToken ? { jobToken } : {}).catch(() => {});
}

export async function initMcpSession(client, bearerToken, mcpPath = "/api/mcp") {
  const res = await client.mcpCall(
    "initialize",
    {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "cinepull-e2e-tier3", version: "1.0.0" },
    },
    { bearerToken, path: mcpPath },
  );
  assert.equal(res.status, 200, `MCP initialize failed: HTTP ${res.status} ${res.text}`);
  return res;
}

export function extractMcpToolPayload(rpc) {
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

export function extractJsonLdObjects(html) {
  const re = new RegExp(
    '<script[^>]*type=["\x27]application/ld\\+json["\x27][^>]*>([\\s\\S]*?)</script>',
    "gi",
  );
  const parsed = [];
  for (const m of html.matchAll(re)) {
    parsed.push(JSON.parse(m[1].trim()));
  }
  return parsed;
}
