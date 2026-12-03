import { createRequire } from "node:module";
import path from "node:path";

import { getTestEnv } from "./env.mjs";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..");

export async function loadPlaywright() {
  try {
    const pw = await import("playwright");
    if (pw?.chromium) return pw;
  } catch {
    // Fallback to @playwright/test below.
  }

  try {
    const pwt = await import("@playwright/test");
    if (pwt?.chromium) return pwt;
  } catch {
    // Fallback to project-scoped createRequire below.
  }

  const req = createRequire(path.join(PROJECT_ROOT, "package.json"));
  try {
    const pw = req("playwright");
    if (pw?.chromium) return pw;
  } catch {
    // Try @playwright/test via CJS require.
  }
  const pwt = req("@playwright/test");
  if (!pwt?.chromium) {
    throw new Error(
      "Unable to load Playwright chromium launcher from playwright or @playwright/test.",
    );
  }
  return pwt;
}

export async function launchBrowser(opts = {}) {
  const pw = await loadPlaywright();
  const env = getTestEnv();
  const executablePath = opts.executablePath || env.chromeExecutablePath;
  const headless = opts.headless ?? true;

  return pw.chromium.launch({
    headless,
    executablePath,
    args: ["--no-sandbox", "--disable-dev-shm-usage", ...(opts.args || [])],
  });
}

export async function openPage(
  browser,
  {
    baseUrl,
    path: initialPath = "/",
    viewport = { width: 1440, height: 900 },
    colorScheme = "light",
    reducedMotion = "no-preference",
    locale = "en-US",
    autoNavigate = true,
  } = {},
) {
  const env = getTestEnv({ baseUrl });
  const resolvedBase = env.baseUrl;

  const context = await browser.newContext({
    viewport,
    colorScheme,
    reducedMotion,
    locale,
  });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });

  async function goto(pathOrUrl = initialPath, gotoOpts = {}) {
    const target = /^https?:\/\//i.test(pathOrUrl)
      ? pathOrUrl
      : `${resolvedBase}${pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`}`;
    return page.goto(target, { waitUntil: "domcontentloaded", ...gotoOpts });
  }

  if (autoNavigate) {
    await goto(initialPath);
  }

  async function assertNoHorizontalOverflow() {
    const metrics = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    if (metrics.scrollWidth > metrics.clientWidth) {
      throw new Error(
        `Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
      );
    }
    return metrics;
  }

  async function assertMobileSingleScreenFit(maxHeight = 844) {
    const metrics = await page.evaluate(() => {
      const stage =
        document.querySelector('[data-testid="active-stage"], .active-stage, main') ||
        document.body;
      const rect = stage.getBoundingClientRect();
      return {
        scrollHeight: document.documentElement.scrollHeight,
        clientHeight: document.documentElement.clientHeight,
        stageTop: rect.top,
        stageBottom: rect.bottom,
        stageHeight: rect.height,
      };
    });
    if (metrics.stageBottom > maxHeight) {
      throw new Error(
        `Mobile active view exceeds ${maxHeight}px viewport height: stageBottom=${metrics.stageBottom}, scrollHeight=${metrics.scrollHeight}`,
      );
    }
    return metrics;
  }

  async function getComputedStyle(selector, prop) {
    return page.evaluate(
      ({ sel, p }) => {
        const el = document.querySelector(sel);
        if (!el) throw new Error(`Element not found for selector: ${sel}`);
        const cs = window.getComputedStyle(el);
        if (Array.isArray(p)) {
          const out = {};
          for (const key of p) out[key] = cs.getPropertyValue(key) || cs[key];
          return out;
        }
        return cs.getPropertyValue(p) || cs[p];
      },
      { sel: selector, p: prop },
    );
  }

  async function getThemeState() {
    return page.evaluate(() => {
      const root = document.documentElement;
      const cs = window.getComputedStyle(root);
      const meta = document.querySelector('meta[name="color-scheme"]');
      return {
        metaTheme: meta?.getAttribute("content") || null,
        dataTheme: root.dataset.theme || root.getAttribute("data-theme") || null,
        className: root.className || "",
        inlineColorScheme: root.style.colorScheme || "",
        computedColorScheme: cs.colorScheme || "",
        storedTheme: (() => {
          try {
            return (
              localStorage.getItem("cinepull:color-scheme") ||
              localStorage.getItem("cinepull-theme") ||
              localStorage.getItem("theme") ||
              null
            );
          } catch {
            return null;
          }
        })(),
      };
    });
  }

  async function getLangState() {
    return page.evaluate(() => {
      const root = document.documentElement;
      return {
        lang: root.lang || "",
        dataLang: root.dataset.lang || root.getAttribute("data-lang") || null,
        storedLang: (() => {
          try {
            return (
              localStorage.getItem("cinepull:lang") ||
              localStorage.getItem("cinepull-lang") ||
              localStorage.getItem("lang") ||
              null
            );
          } catch {
            return null;
          }
        })(),
      };
    });
  }

  async function pasteText(text, targetSelector) {
    if (targetSelector) {
      await page.locator(targetSelector).first().focus();
    }
    await page.evaluate(
      ({ payload, sel }) => {
        const target =
          (sel ? document.querySelector(sel) : null) || document.activeElement || document.body;
        const dt = new DataTransfer();
        dt.setData("text/plain", payload);
        const evt = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData: dt,
        });
        target.dispatchEvent(evt);
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          if (!evt.defaultPrevented) {
            target.value = payload;
            target.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }
      },
      { payload: text, sel: targetSelector || null },
    );
  }

  return {
    context,
    page,
    consoleErrors,
    pageErrors,
    goto,
    assertNoHorizontalOverflow,
    assertMobileSingleScreenFit,
    getComputedStyle,
    getThemeState,
    getLangState,
    pasteText,
    async close() {
      await context.close();
    },
  };
}
