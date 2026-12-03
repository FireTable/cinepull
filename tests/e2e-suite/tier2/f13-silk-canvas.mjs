import assert from "node:assert/strict";

import { installOfflineTurnstileMock, openTier2Page } from "./_helpers.mjs";

export const feature = "F13";

export const tests = [
  {
    id: "T2-F13-01",
    feature,
    title: "High-DPR (deviceScaleFactor: 3) caps #silkCanvas backing store at <= 2x",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const context = await browser.newContext({
          viewport: { width: 800, height: 600 },
          deviceScaleFactor: 3,
          colorScheme: "light",
          reducedMotion: "no-preference",
        });
        const page = await context.newPage();
        const pageErrors = [];
        page.on("pageerror", (err) => pageErrors.push(String(err)));

        try {
          await installOfflineTurnstileMock(context, ctx.env.turnstileDummyToken);
          await page.goto(`${ctx.baseUrl}/`, { waitUntil: "domcontentloaded" });
          await page.waitForTimeout(150);

          const metrics = await page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            if (!(canvas instanceof HTMLCanvasElement)) return { found: false };
            const rect = canvas.getBoundingClientRect();
            const c2d = canvas.getContext("2d");
            let nonZeroPixels = 0;
            if (c2d && canvas.width > 0 && canvas.height > 0) {
              const sw = Math.min(canvas.width, 250);
              const sh = Math.min(canvas.height, 250);
              const data = c2d.getImageData(0, 0, sw, sh).data;
              for (let i = 3; i < data.length; i += 4) {
                if (data[i] > 0) nonZeroPixels += 1;
              }
            }
            return {
              found: true,
              dpr: window.devicePixelRatio,
              width: canvas.width,
              height: canvas.height,
              rectWidth: rect.width,
              rectHeight: rect.height,
              nonZeroPixels,
            };
          });

          assert.equal(metrics.found, true, "#silkCanvas missing");
          assert.equal(metrics.dpr, 3, `Expected devicePixelRatio === 3, got ${metrics.dpr}`);
          assert.ok(
            metrics.width > 0 && metrics.width <= 1600,
            `Expected backing width <= 2*800 (1600), got ${metrics.width}`,
          );
          assert.ok(
            metrics.height > 0 && metrics.height <= 1200,
            `Expected backing height <= 2*600 (1200), got ${metrics.height}`,
          );
          assert.ok(
            Math.abs(metrics.rectWidth - 800) <= 2 && Math.abs(metrics.rectHeight - 600) <= 2,
            `Expected CSS rect ~800x600, got ${metrics.rectWidth}x${metrics.rectHeight}`,
          );
          assert.ok(metrics.nonZeroPixels > 50, "Expected non-blank canvas at DPR 3");
          assert.deepEqual(pageErrors, [], `Page errors: ${pageErrors.join("; ")}`);
        } finally {
          await context.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F13-02",
    feature,
    title: "Dynamic resize & extreme tiny/collapsed (120x80, 0x0) viewport resilience",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/",
          viewport: { width: 1440, height: 900 },
          reducedMotion: "no-preference",
        });
        try {
          for (const vp of [
            { width: 390, height: 844 },
            { width: 120, height: 80 },
          ]) {
            await pageCtx.page.setViewportSize(vp);
            await pageCtx.page.waitForTimeout(80);
          }

          // Simulate temporary 0x0 viewport/resize edge without crashing
          const zeroCheck = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            if (!(canvas instanceof HTMLCanvasElement)) return { ok: false };
            const origW = Object.getOwnPropertyDescriptor(window, "innerWidth");
            const origH = Object.getOwnPropertyDescriptor(window, "innerHeight");
            try {
              Object.defineProperty(window, "innerWidth", { configurable: true, value: 0 });
              Object.defineProperty(window, "innerHeight", { configurable: true, value: 0 });
              window.dispatchEvent(new Event("resize"));
            } finally {
              if (origW) Object.defineProperty(window, "innerWidth", origW);
              if (origH) Object.defineProperty(window, "innerHeight", origH);
            }
            return {
              ok: true,
              widthNaN: Number.isNaN(canvas.width),
              heightNaN: Number.isNaN(canvas.height),
            };
          });
          assert.equal(zeroCheck.ok, true);
          assert.equal(zeroCheck.widthNaN, false);
          assert.equal(zeroCheck.heightNaN, false);

          // Restore to 1440x900 and verify clean recovery
          await pageCtx.page.setViewportSize({ width: 1440, height: 900 });
          await pageCtx.page.evaluate(() => window.dispatchEvent(new Event("resize")));
          await pageCtx.page.waitForTimeout(150);

          const recovered = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            if (!(canvas instanceof HTMLCanvasElement)) return { valid: false };
            const c2d = canvas.getContext("2d");
            let nonZero = 0;
            if (c2d && canvas.width > 0 && canvas.height > 0) {
              const px = c2d.getImageData(
                0,
                0,
                Math.min(200, canvas.width),
                Math.min(200, canvas.height),
              ).data;
              for (let i = 3; i < px.length; i += 4) {
                if (px[i] > 0) nonZero += 1;
              }
            }
            return {
              valid: true,
              width: canvas.width,
              height: canvas.height,
              nonZero,
            };
          });
          assert.equal(recovered.valid, true);
          assert.ok(
            recovered.width >= 1440 && recovered.height >= 900,
            `Canvas failed to recover 1440x900 dimensions: ${recovered.width}x${recovered.height}`,
          );
          assert.ok(recovered.nonZero > 50, "Recovered canvas must be non-blank");
          assert.deepEqual(
            pageCtx.consoleErrors,
            [],
            `Console errors: ${pageCtx.consoleErrors.join("; ")}`,
          );
          assert.deepEqual(pageCtx.pageErrors, [], `Page errors: ${pageCtx.pageErrors.join("; ")}`);
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F13-03",
    feature,
    title:
      "prefers-reduced-motion: reduce freezes #silkCanvas across pointer moves, focus, & paste distill",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/",
          reducedMotion: "reduce",
        });
        try {
          await pageCtx.page.waitForTimeout(120);
          const snapBefore = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.ok(snapBefore.startsWith("data:image/png"));

          await pageCtx.page.mouse.move(100, 100);
          await pageCtx.page.mouse.move(900, 600);
          await pageCtx.page.locator("#urlInput").focus();
          await pageCtx.pasteText(
            `7.12 复制打开 ${ctx.fixture.baseUrl}/watch/with-subs`,
            "#urlInput",
          );
          await pageCtx.page.waitForTimeout(400);

          const snapAfter = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.equal(
            snapAfter,
            snapBefore,
            "Under prefers-reduced-motion: reduce, pointer/focus/paste must not trigger animated frame drift",
          );

          const durations = await pageCtx.page.evaluate(() => {
            const toMs = (s) => {
              const first = String(s || "0s")
                .split(",")[0]
                .trim();
              return first.endsWith("ms")
                ? Number.parseFloat(first)
                : Number.parseFloat(first) * 1000;
            };
            const glass = document.querySelector(".cmd-glass");
            const dlg = document.querySelector("#accountDialog");
            return {
              glassMs: glass ? toMs(window.getComputedStyle(glass).transitionDuration) : 0,
              dlgMs: dlg ? toMs(window.getComputedStyle(dlg).transitionDuration) : 0,
            };
          });
          assert.ok(
            durations.glassMs <= 10,
            `Expected glass transition <= 10ms, got ${durations.glassMs}`,
          );
          assert.ok(
            durations.dlgMs <= 100,
            `Expected dialog transition <= 100ms, got ${durations.dlgMs}`,
          );
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F13-04",
    feature,
    title: "Background tab visibilitychange throttle resilience (no dt explosion or blank canvas)",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/",
          reducedMotion: "no-preference",
        });
        try {
          await pageCtx.page.waitForTimeout(100);
          await pageCtx.page.evaluate(() => {
            Object.defineProperty(document, "visibilityState", {
              configurable: true,
              get: () => "hidden",
            });
            document.dispatchEvent(new Event("visibilitychange"));
          });

          await pageCtx.page.waitForTimeout(400);

          await pageCtx.page.evaluate(() => {
            Object.defineProperty(document, "visibilityState", {
              configurable: true,
              get: () => "visible",
            });
            document.dispatchEvent(new Event("visibilitychange"));
          });

          await pageCtx.page.waitForTimeout(120);
          const snap1 = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            if (!(canvas instanceof HTMLCanvasElement)) return null;
            const c2d = canvas.getContext("2d");
            let nonZero = 0;
            if (c2d && canvas.width > 0 && canvas.height > 0) {
              const data = c2d.getImageData(
                0,
                0,
                Math.min(200, canvas.width),
                Math.min(200, canvas.height),
              ).data;
              for (let i = 3; i < data.length; i += 4) {
                if (data[i] > 0) nonZero += 1;
              }
            }
            return { url: canvas.toDataURL(), nonZero };
          });
          assert.ok(snap1 && snap1.nonZero > 50, "Canvas must remain non-blank after tab resume");

          await pageCtx.page.waitForTimeout(250);
          const snap2 = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.notEqual(
            snap2,
            snap1.url,
            "Canvas must resume rAF animation smoothly after visible",
          );
          assert.deepEqual(pageCtx.consoleErrors, []);
          assert.deepEqual(pageCtx.pageErrors, []);
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F13-05",
    feature,
    title:
      "Theme toggle & resize in prefers-reduced-motion: reduce redraw static frame without starting rAF",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?theme=light",
          reducedMotion: "reduce",
          colorScheme: "light",
          viewport: { width: 1440, height: 900 },
        });
        try {
          await pageCtx.page.waitForTimeout(100);
          const snapA = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });

          await pageCtx.page.locator("#themeToggle").click();
          await pageCtx.page.waitForTimeout(80);
          const snapB = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.notEqual(snapB, snapA, "Theme toggle must redraw static frame in reduced-motion");

          await pageCtx.page.waitForTimeout(350);
          const snapC = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.equal(snapC, snapB, "Theme toggle must NOT start rAF loop under reduced-motion");

          await pageCtx.page.setViewportSize({ width: 1024, height: 768 });
          await pageCtx.page.waitForTimeout(100);
          const snapD = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.notEqual(snapD, snapC, "Resize must redraw static frame at new viewport");

          await pageCtx.page.waitForTimeout(300);
          const snapE = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.equal(snapE, snapD, "Resize must NOT start rAF loop under reduced-motion");
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
];
