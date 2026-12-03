import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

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

export async function openTier4Page(ctx, browser, opts = {}) {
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

async function allocateEphemeralPort(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function fetchHealth(baseUrl, timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/api/health`, { signal: controller.signal });
    if (res.status !== 200) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function matchesExpectedMode(healthData, desiredPublicMode) {
  if (!healthData || typeof healthData !== "object") return false;
  if (healthData.mode === "public") return desiredPublicMode === true;
  if (healthData.mode === "self-host") return desiredPublicMode === false;
  if (typeof healthData.publicMode === "boolean") {
    return healthData.publicMode === desiredPublicMode;
  }
  return false;
}

function buildModeContext(ctx, modeBaseUrl, desiredPublicMode) {
  const createModeClient = (opts = {}) => ctx.http.createClient({ baseUrl: modeBaseUrl, ...opts });

  async function provisionVerifiedUser({
    email,
    password = "TestPassword123!",
    name = "E2E Test User",
    roleId,
    bonusCredits,
    linkGithub = false,
    githubAccountId,
    githubToken = "gho_e2e_test_token",
  } = {}) {
    const userEmail = email || `e2e-${crypto.randomUUID().slice(0, 8)}@cinepull.test`;
    const client = createModeClient();

    const signUp = await client.post("/api/auth/sign-up/email", {
      email: userEmail,
      password,
      name,
    });
    assert.ok(
      signUp.status >= 200 && signUp.status < 300,
      `sign-up failed for ${userEmail}: HTTP ${signUp.status} ${signUp.text}`,
    );

    const sinks = ctx.fixture
      .getEmailSinks()
      .filter((e) => e.to === userEmail && e.verificationUrl);
    if (sinks.length > 0) {
      await client.get(sinks[sinks.length - 1].verificationUrl).catch(() => {});
    }
    await ctx.db.setUserEmailVerified(userEmail, true);

    const userRow = await ctx.db.getUserByEmail(userEmail);
    assert.ok(userRow?.id, `User row not found in DB after sign-up for ${userEmail}`);

    if (roleId) {
      await ctx.db.setUserRole(userRow.id, roleId);
    }
    if (bonusCredits !== undefined) {
      await ctx.db.setUserBonusCredits(userRow.id, bonusCredits);
    }
    if (linkGithub) {
      await ctx.db.linkGithubAccountForTest(userRow.id, {
        githubAccountId,
        accessToken: githubToken,
      });
    }

    const signIn = await client.post("/api/auth/sign-in/email", {
      email: userEmail,
      password,
    });
    assert.ok(
      signIn.status >= 200 && signIn.status < 300,
      `sign-in failed for ${userEmail}: HTTP ${signIn.status} ${signIn.text}`,
    );

    return {
      userId: userRow.id,
      email: userEmail,
      password,
      name,
      client,
    };
  }

  async function provisionApiKey({ client, name = "e2e-agent-key" } = {}) {
    assert.ok(client, "provisionApiKey requires an authenticated http client");
    const res = await client.post("/api/keys", { name });
    assert.ok(
      res.status >= 200 && res.status < 300,
      `POST /api/keys failed: HTTP ${res.status} ${res.text}`,
    );
    const key = res.data?.key || res.data?.apiKey?.key || res.data?.plainTextKey;
    const id = res.data?.id || res.data?.apiKey?.id;
    assert.ok(
      typeof key === "string" && key.startsWith("cp_live_"),
      `Expected cp_live_... key, got ${String(key)}`,
    );
    return { id, key, raw: res.data };
  }

  return {
    ...ctx,
    baseUrl: modeBaseUrl,
    publicMode: desiredPublicMode,
    http: {
      createClient: createModeClient,
    },
    helpers: {
      ...ctx.helpers,
      provisionVerifiedUser,
      provisionApiKey,
    },
  };
}

async function stopChildProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const killGroupOrChild = (signal) => {
    if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
      try {
        process.kill(-child.pid, signal);
        return;
      } catch {
        // Fallback to direct child kill if process group no longer exists.
      }
    }
    child.kill(signal);
  };
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    child.once("exit", done);
    try {
      killGroupOrChild("SIGTERM");
    } catch {
      done();
      return;
    }
    const forceTimer = setTimeout(() => {
      if (!settled) {
        try {
          killGroupOrChild("SIGKILL");
        } catch {
          // Ignore kill errors if already exited.
        }
        setTimeout(done, 300);
      }
    }, 5000);
    forceTimer.unref();
  });
}

export async function withModeServer(ctx, desiredPublicMode, fn) {
  if (ctx.publicMode === desiredPublicMode) {
    return fn(ctx);
  }

  const overrideUrl = desiredPublicMode
    ? process.env.E2E_PUBLIC_BASE_URL?.trim()
    : process.env.E2E_SELF_HOST_BASE_URL?.trim();

  if (overrideUrl) {
    const cleanUrl = overrideUrl.replace(/\/+$/, "");
    const health = await fetchHealth(cleanUrl, 5000);
    assert.ok(
      matchesExpectedMode(health, desiredPublicMode),
      `Override server ${cleanUrl} did not report PUBLIC_MODE=${desiredPublicMode} on /api/health: ${JSON.stringify(health)}`,
    );
    return fn(buildModeContext(ctx, cleanUrl, desiredPublicMode));
  }

  const modeServerCmd = process.env.E2E_MODE_SERVER_CMD?.trim().toLowerCase() || "dev";
  const useStart = modeServerCmd === "start";
  if (useStart) {
    const buildIdPath = path.join(ctx.env.projectRoot, ".next", "BUILD_ID");
    if (!fs.existsSync(buildIdPath)) {
      throw new Error(
        `Cannot switch to PUBLIC_MODE=${desiredPublicMode}: missing ${buildIdPath}. Run "pnpm build" first or set ${
          desiredPublicMode ? "E2E_PUBLIC_BASE_URL" : "E2E_SELF_HOST_BASE_URL"
        }.`,
      );
    }
  }

  const port = await allocateEphemeralPort("127.0.0.1");
  const modeBaseUrl = `http://127.0.0.1:${port}`;
  const serverEnv = ctx.helpers.buildAppServerEnv({
    fixtureBaseUrl: ctx.fixture.baseUrl,
    port,
    publicMode: desiredPublicMode,
    deliveryMode: ctx.deliveryMode,
    dataTmpDir: ctx.env.dataTmpDir,
    databaseUrl: ctx.env.databaseUrl,
    extra: {
      INITIAL_ADMIN_EMAIL: process.env.INITIAL_ADMIN_EMAIL || "admin@cinepull.test",
    },
  });

  const nextArgs = useStart
    ? ["exec", "next", "start", "-p", String(port), "-H", "127.0.0.1"]
    : ["exec", "next", "dev", "--turbopack", "-p", String(port), "-H", "127.0.0.1"];
  const logs = [];
  const child = spawn("pnpm", nextArgs, {
    cwd: ctx.env.projectRoot,
    env: serverEnv,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });

  const appendLog = (chunk) => {
    logs.push(chunk.toString("utf8"));
    if (logs.length > 60) logs.shift();
  };
  child.stdout?.on("data", appendLog);
  child.stderr?.on("data", appendLog);

  let earlyExit = null;
  child.once("exit", (code, signal) => {
    earlyExit = { code, signal };
  });

  try {
    const deadline = Date.now() + 60_000;
    let readyHealth = null;
    while (Date.now() < deadline) {
      if (earlyExit) {
        throw new Error(
          `Spawned PUBLIC_MODE=${desiredPublicMode} server exited early (${JSON.stringify(earlyExit)}): ${logs.join("")}`,
        );
      }
      const health = await fetchHealth(modeBaseUrl, 1500);
      if (health && health.ok === true) {
        readyHealth = health;
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
    }

    assert.ok(
      readyHealth,
      `Timed out waiting for PUBLIC_MODE=${desiredPublicMode} server at ${modeBaseUrl}/api/health. Logs: ${logs.join("")}`,
    );
    assert.ok(
      matchesExpectedMode(readyHealth, desiredPublicMode),
      `Spawned server at ${modeBaseUrl} reported wrong mode: ${JSON.stringify(readyHealth)}`,
    );

    const modeCtx = buildModeContext(ctx, modeBaseUrl, desiredPublicMode);
    return await fn(modeCtx);
  } finally {
    await stopChildProcess(child);
  }
}

export async function installOfflineTurnstileMock(page, token = "XXXX.DUMMY.TOKEN.XXXX") {
  const safeToken = JSON.stringify(token);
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

export async function signInViaDialog(pageCtx, user) {
  await pageCtx.page.locator("#authNavBtn").click();
  await pageCtx.page.waitForFunction(
    () => {
      const dlg = document.querySelector("#accountDialog");
      return dlg instanceof HTMLDialogElement && dlg.open;
    },
    null,
    { timeout: 10_000 },
  );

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

export async function waitForStageOpen(pageCtx, timeout = 15_000) {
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
    { timeout },
  );
}

export async function waitForCtaDone(pageCtx, timeout = 25_000) {
  await pageCtx.page.waitForFunction(
    () => {
      const cta = document.querySelector("#pullCta");
      return cta instanceof HTMLElement && cta.getAttribute("data-state") === "done";
    },
    null,
    { timeout },
  );
}

export async function createCompletedJobViaApi(
  ctx,
  client,
  { url, mode = "video", quality = "720p", formatId, turnstileToken } = {},
) {
  const tokenPayload =
    turnstileToken !== undefined
      ? turnstileToken
        ? { turnstileToken }
        : {}
      : ctx.publicMode
        ? { turnstileToken: ctx.env.turnstileDummyToken }
        : {};

  let resolvedFormatId = formatId;
  if (!resolvedFormatId) {
    const probeRes = await client.post("/api/probe", { url, ...tokenPayload });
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
    ...tokenPayload,
  });
  assert.ok(
    isJobCreatedStatus(jobRes.status),
    `Create job failed for ${url}: HTTP ${jobRes.status} ${jobRes.text}`,
  );

  const {
    jobId,
    jobToken,
    eventsUrl,
    downloadUrl: initialDownloadUrl,
    cacheHit,
    creditCost,
    expiresAt,
  } = jobRes.data;
  assert.ok(jobId, `Missing jobId in POST /api/jobs response: ${jobRes.text}`);

  let downloadUrl = initialDownloadUrl;
  let sseEvents = [];
  if (!downloadUrl) {
    const ssePath =
      eventsUrl ||
      `/api/jobs/${jobId}/events${jobToken ? `?jobToken=${encodeURIComponent(jobToken)}` : ""}`;
    const sse = await client.streamSse(ssePath, {
      jobToken,
      timeoutMs: 30_000,
      stopOnEventTypes: ["completed", "failed"],
    });
    sseEvents = sse.events;
    const failed = sse.events.find((e) => e.event === "failed");
    assert.equal(failed, undefined, `Job ${jobId} failed via SSE: ${JSON.stringify(failed?.data)}`);
    downloadUrl = sse.events.find((e) => e.event === "completed")?.data?.downloadUrl;
  }

  if (!downloadUrl) {
    const statusRes = await client.get(`/api/jobs/${jobId}`, { jobToken });
    assert.equal(
      statusRes.status,
      200,
      `GET /api/jobs/${jobId} failed: HTTP ${statusRes.status} ${statusRes.text}`,
    );
    assert.equal(
      statusRes.data?.status,
      "completed",
      `Expected completed job ${jobId}, got ${statusRes.data?.status}`,
    );
    downloadUrl = statusRes.data?.downloadUrl;
  }

  assert.ok(downloadUrl, `Missing downloadUrl for completed job ${jobId}`);
  return {
    jobId,
    jobToken,
    downloadUrl,
    cacheHit,
    creditCost,
    expiresAt,
    formatId: resolvedFormatId,
    events: sseEvents,
  };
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

export function makeScratchDir(ctx, name = "tier4-scratch") {
  const dir = path.join(ctx.env.projectRoot, ".data-tmp", name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function resetGuestQuotaForTest(ctx) {
  await ctx.db.execSql(`
    UPDATE "download_logs" SET created_at = NOW() - INTERVAL '2 days' WHERE user_id IS NULL;
    UPDATE "jobs" SET created_at = NOW() - INTERVAL '2 days' WHERE user_id IS NULL;
    UPDATE "credit_ledger" SET created_at = NOW() - INTERVAL '2 days' WHERE user_id IS NULL;
  `);
}
