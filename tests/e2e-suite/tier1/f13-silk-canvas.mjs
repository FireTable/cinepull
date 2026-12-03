import assert from "node:assert/strict";

import { openTier1Page } from "./_helpers.mjs";

export const feature = "F13";

export const tests = [
  {
    id: "T1-F13-01",
    feature,
    title: "#silkCanvas mounts full-bleed, pointer-events: none, aria-hidden, non-blank",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/",
          viewport: { width: 1440, height: 900 },
          reducedMotion: "no-preference",
        });
        try {
          await pageCtx.page.waitForTimeout(150);
          const info = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            if (!(canvas instanceof HTMLCanvasElement)) return { found: false };
            const cs = window.getComputedStyle(canvas);
            const c2d = canvas.getContext("2d");
            let nonZeroPixels = 0;
            if (c2d && canvas.width > 0 && canvas.height > 0) {
              const sampleW = Math.min(canvas.width, 300);
              const sampleH = Math.min(canvas.height, 300);
              const data = c2d.getImageData(0, 0, sampleW, sampleH).data;
              for (let i = 3; i < data.length; i += 4) {
                if (data[i] > 0) nonZeroPixels += 1;
              }
            }
            return {
              found: true,
              position: cs.position,
              pointerEvents: cs.pointerEvents,
              zIndex: cs.zIndex,
              ariaHidden: canvas.getAttribute("aria-hidden"),
              width: canvas.width,
              height: canvas.height,
              nonZeroPixels,
            };
          });

          assert.equal(info.found, true, "#silkCanvas must exist in DOM");
          assert.equal(info.position, "fixed", "#silkCanvas must be position: fixed");
          assert.equal(info.pointerEvents, "none", "#silkCanvas must have pointer-events: none");
          assert.equal(info.zIndex, "0", "#silkCanvas must have z-index: 0");
          assert.equal(info.ariaHidden, "true", '#silkCanvas must have aria-hidden="true"');
          assert.ok(info.width > 0 && info.height > 0, "Canvas dimensions must be > 0");
          assert.ok(
            info.nonZeroPixels > 50,
            `Expected non-blank silk canvas pixels, found ${info.nonZeroPixels}`,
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
    id: "T1-F13-02",
    feature,
    title: "Idle silk canvas animates smoothly across time (rAF active)",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/",
          reducedMotion: "no-preference",
        });
        try {
          await pageCtx.page.waitForTimeout(100);
          const snap1 = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          await pageCtx.page.waitForTimeout(350);
          const snap2 = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });

          assert.ok(snap1.startsWith("data:image/png"), "Expected PNG data URL from #silkCanvas");
          assert.notEqual(
            snap1,
            snap2,
            "Idle #silkCanvas must animate smoothly across 350ms via rAF",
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
    id: "T1-F13-03",
    feature,
    title: "prefers-reduced-motion: reduce draws 1 static frame and stops rAF drift",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/",
          reducedMotion: "reduce",
        });
        try {
          await pageCtx.page.waitForTimeout(120);
          const snap1 = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            if (!(canvas instanceof HTMLCanvasElement)) return null;
            const c2d = canvas.getContext("2d");
            const px = c2d
              ? c2d.getImageData(0, 0, Math.min(200, canvas.width), Math.min(200, canvas.height))
                  .data
              : [];
            let alpha = 0;
            for (let i = 3; i < px.length; i += 4) alpha += px[i];
            return { url: canvas.toDataURL(), alpha };
          });
          assert.ok(
            snap1 && snap1.alpha > 0,
            "Reduced-motion canvas must still render 1 static non-blank frame",
          );

          await pageCtx.page.waitForTimeout(350);
          const snap2 = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.equal(snap1.url, snap2, "Reduced-motion canvas must NOT run rAF animation drift");

          const durations = await pageCtx.page.evaluate(() => {
            const parseMs = (val) => {
              const s = String(val || "0s")
                .split(",")[0]
                .trim();
              return s.endsWith("ms") ? Number.parseFloat(s) : Number.parseFloat(s) * 1000;
            };
            const glass = document.querySelector(".cmd-glass");
            const cta = document.querySelector(".sweep-cta");
            const dlg = document.querySelector("#accountDialog");
            return {
              glassMs: glass ? parseMs(window.getComputedStyle(glass).transitionDuration) : 0,
              ctaMs: cta ? parseMs(window.getComputedStyle(cta).transitionDuration) : 0,
              dlgMs: dlg ? parseMs(window.getComputedStyle(dlg).transitionDuration) : 0,
            };
          });
          assert.ok(
            durations.glassMs <= 10,
            `Expected .cmd-glass transitionDuration <= 10ms, got ${durations.glassMs}ms`,
          );
          assert.ok(
            durations.ctaMs <= 10,
            `Expected .sweep-cta transitionDuration <= 10ms, got ${durations.ctaMs}ms`,
          );
          assert.ok(
            durations.dlgMs <= 100,
            `Expected dialog transitionDuration <= 100ms, got ${durations.dlgMs}ms`,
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
    id: "T1-F13-04",
    feature,
    title: "Focus tension & 500ms distill pulse update canvas without errors",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/",
          reducedMotion: "no-preference",
        });
        try {
          await pageCtx.page.locator("#urlInput").focus();
          await pageCtx.page.mouse.move(400, 320);
          await pageCtx.page.mouse.move(900, 500);
          const beforeDistill = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });

          const messy = `7.12 复制打开 ${ctx.fixture.baseUrl}/watch/with-subs）`;
          await pageCtx.pasteText(messy, "#urlInput");

          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });

          const afterDistill = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.ok(afterDistill.startsWith("data:image/png"));
          assert.notEqual(
            beforeDistill,
            afterDistill,
            "Canvas should continue updating smoothly on focus/distill",
          );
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
    id: "T1-F13-05",
    feature,
    title: "Theme toggle immediately redraws #silkCanvas even under reducedMotion: reduce",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?theme=light",
          reducedMotion: "reduce",
          colorScheme: "light",
        });
        try {
          await pageCtx.page.waitForTimeout(100);
          const lightSnap = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });

          await pageCtx.page.locator("#themeToggle").click();
          await pageCtx.page.waitForTimeout(80);
          const darkSnap = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });

          assert.notEqual(
            lightSnap,
            darkSnap,
            "Theme toggle must immediately redraw #silkCanvas even under prefers-reduced-motion: reduce",
          );
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
];
