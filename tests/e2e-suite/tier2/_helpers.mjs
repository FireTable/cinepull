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

export async function installOfflineTurnstileMock(pageOrContext, token = "XXXX.DUMMY.TOKEN.XXXX") {
  const safeToken = JSON.stringify(String(token || "XXXX.DUMMY.TOKEN.XXXX"));
  await pageOrContext.route("**/challenges.cloudflare.com/turnstile/**", async (route) => {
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

export async function openTier2Page(ctx, browser, opts = {}) {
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

export async function resetGuestQuotaForTest(ctx) {
  if (!ctx?.publicMode) return;
  await ctx.db.execSql(`
    UPDATE "download_logs" SET created_at = NOW() - INTERVAL '2 days' WHERE user_id IS NULL;
    UPDATE "credit_ledger" SET created_at = NOW() - INTERVAL '2 days' WHERE user_id IS NULL AND guest_ip_hash IS NOT NULL;
    UPDATE "jobs" SET created_at = NOW() - INTERVAL '2 days' WHERE user_id IS NULL;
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
