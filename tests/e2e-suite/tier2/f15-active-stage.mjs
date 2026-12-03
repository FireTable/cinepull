import assert from "node:assert/strict";

import { openTier2Page, resetGuestQuotaForTest } from "./_helpers.mjs";

export const feature = "F15";

async function openWatchStage(pageCtx, url) {
  await pageCtx.pasteText(url);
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
    { timeout: 15_000 },
  );
}

export const tests = [
  {
    id: "T2-F15-01",
    feature,
    title:
      "v3d negative constraints hold across ALL modes (Video/Audio only/Transcript) & locales (en/zh-CN)",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await openWatchStage(pageCtx, `${ctx.fixture.baseUrl}/watch/with-subs`);

          for (const lang of ["en", "zh-CN"]) {
            if (lang === "zh-CN") {
              await pageCtx.page.locator("#langToggle").click();
              await pageCtx.page.waitForFunction(() => document.documentElement.lang === "zh-CN");
            }
            for (const mode of ["video", "audio", "text"]) {
              await pageCtx.page.locator(`.mode-tab[data-mode="${mode}"]`).first().click();
              const check = await pageCtx.page.evaluate(() => {
                const stage = document.querySelector("#mediaStage");
                const stageText = stage?.textContent || "";
                const col = document.querySelector(".preview-col");
                const dur = document.querySelector("#stageDuration");
                const bars = document.querySelectorAll(
                  ".progress-bar, progress, [role='progressbar']",
                );
                const dots = document.querySelectorAll(".notif-dot, .status-dot, [data-dot]");
                const pills = Array.from(document.querySelectorAll("#mediaStage *")).filter(
                  (el) => {
                    const cs = window.getComputedStyle(el);
                    return (
                      cs.borderRadius === "9999px" &&
                      el.tagName !== "INPUT" &&
                      el.tagName !== "BUTTON" &&
                      !el.classList.contains("cmd-glass")
                    );
                  },
                );
                return {
                  has4k60: stageText.includes("4K 60fps"),
                  barCount: bars.length,
                  dotCount: dots.length,
                  pillCount: pills.length,
                  colText: (col?.textContent || "").replace(/\s+/g, " ").trim(),
                  durText: (dur?.textContent || "").replace(/\s+/g, " ").trim(),
                };
              });

              assert.equal(check.has4k60, false, `Found "4K 60fps" in ${lang}/${mode}`);
              assert.equal(check.barCount, 0, `Found bottom progress bar in ${lang}/${mode}`);
              assert.equal(check.dotCount, 0, `Found notification dot in ${lang}/${mode}`);
              assert.equal(check.pillCount, 0, `Found decorative pill in ${lang}/${mode}`);
              assert.equal(
                check.colText,
                check.durText,
                `.preview-col must contain ONLY #stageDuration in ${lang}/${mode}`,
              );
            }
          }
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F15-02",
    feature,
    title: "Mode switch resets quality to best (idx 0) & resets CTA from done back to idle",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await openWatchStage(
            pageCtx,
            `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f15_mode_reset=${Date.now()}`,
          );

          await pageCtx.page.locator("#pullCta").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#pullCta")?.getAttribute("data-state") === "done",
            null,
            { timeout: 25_000 },
          );

          await pageCtx.page.locator('.mode-tab[data-mode="audio"]').first().click();
          await pageCtx.page.locator('.mode-tab[data-mode="video"]').first().click();

          const state = await pageCtx.page.evaluate(() => {
            const cta = document.querySelector("#pullCta");
            const right = document.querySelector("#ctaRight");
            const firstRow = document.querySelector("#qualityDrawer .q-row[role='radio']");
            return {
              ctaState: cta?.getAttribute("data-state"),
              rightHidden: right instanceof HTMLElement ? right.hidden : true,
              firstChecked: firstRow?.getAttribute("aria-checked"),
              ctaLeft: document.querySelector("#ctaLeft")?.textContent?.trim() || "",
            };
          });
          assert.equal(state.ctaState, "idle");
          assert.equal(state.rightHidden, true);
          assert.equal(state.firstChecked, "true");
          assert.ok(
            state.ctaLeft.includes("Download"),
            `Expected Download CTA, got ${state.ctaLeft}`,
          );

          await pageCtx.page
            .locator("#deleteJobBtn")
            .click()
            .catch(() => {});
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F15-03",
    feature,
    title:
      "Quality drawer aria-expanded / single aria-checked='true' & clicking CTA during pulling is a no-op",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await openWatchStage(
            pageCtx,
            `${ctx.fixture.baseUrl}/media/slow-720p.mp4?delayMs=70&f15_noop=${Date.now()}`,
          );

          // Toggle quality drawer open and closed twice
          const qBtn = pageCtx.page.locator("#qualityToggleBtn");
          for (let i = 0; i < 2; i++) {
            await qBtn.click();
            const openState = await pageCtx.page.evaluate(() => ({
              exp: document.querySelector("#qualityToggleBtn")?.getAttribute("aria-expanded"),
              hid: document.querySelector("#qualityDrawer")?.hidden,
              checkedCount: document.querySelectorAll(
                "#qualityDrawer .q-row[role='radio'][aria-checked='true']",
              ).length,
            }));
            assert.equal(openState.exp, "true");
            assert.equal(openState.hid, false);
            assert.equal(openState.checkedCount, 1);

            await qBtn.click();
            const closedState = await pageCtx.page.evaluate(() => ({
              exp: document.querySelector("#qualityToggleBtn")?.getAttribute("aria-expanded"),
              hid: document.querySelector("#qualityDrawer")?.hidden,
            }));
            assert.equal(closedState.exp, "false");
            assert.equal(closedState.hid, true);
          }

          // Count POST /api/jobs requests while clicking #pullCta during pulling
          let jobPosts = 0;
          pageCtx.page.on("request", (req) => {
            if (req.method() === "POST" && req.url().includes("/api/jobs")) {
              jobPosts += 1;
            }
          });

          await pageCtx.page.locator("#pullCta").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#pullCta")?.getAttribute("data-state") === "pulling",
            null,
            { timeout: 15_000 },
          );
          await pageCtx.page.locator("#pullCta").click();
          await pageCtx.page.locator("#pullCta").click();
          await pageCtx.page.waitForTimeout(100);

          assert.equal(
            jobPosts,
            1,
            `Clicking #pullCta during pulling must be a no-op (expected 1 POST /api/jobs, got ${jobPosts})`,
          );

          await pageCtx.page.waitForFunction(
            () => document.querySelector("#pullCta")?.getAttribute("data-state") === "done",
            null,
            { timeout: 25_000 },
          );
          await pageCtx.page
            .locator("#deleteJobBtn")
            .click()
            .catch(() => {});
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F15-04",
    feature,
    title: "Clipboard write failure (NotAllowedError) on #copyLinkBtn is non-fatal",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
          autoNavigate: false,
        });
        try {
          await pageCtx.context.addInitScript(() => {
            Object.defineProperty(navigator, "clipboard", {
              configurable: true,
              value: {
                writeText: () => Promise.reject(new DOMException("Denied", "NotAllowedError")),
              },
            });
          });
          await pageCtx.goto("/?lang=en");

          await openWatchStage(pageCtx, `${ctx.fixture.baseUrl}/watch/with-subs`);
          await pageCtx.page.locator("#copyLinkBtn").click();
          await pageCtx.page.waitForTimeout(100);

          const stillOpen = await pageCtx.page.evaluate(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });
          assert.equal(stillOpen, true, "#mediaStage must stay open after clipboard denial");
          assert.deepEqual(pageCtx.pageErrors, []);
          assert.deepEqual(pageCtx.consoleErrors, []);
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F15-05",
    feature,
    title: "Upstream pull failure exits pulling state cleanly & recovers on retry",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f15_retry=${Date.now()}`;
          await openWatchStage(pageCtx, mediaUrl);

          ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", { statusCode: 502 });
          await pageCtx.page.locator("#pullCta").click();

          await pageCtx.page.waitForFunction(
            () => {
              const cta = document.querySelector("#pullCta");
              const st = cta?.getAttribute("data-state");
              return st !== "pulling" && st !== null;
            },
            null,
            { timeout: 25_000 },
          );

          const failedState = await pageCtx.page.evaluate(() => {
            const cta = document.querySelector("#pullCta");
            return {
              state: cta?.getAttribute("data-state"),
              stageText: document.querySelector("#mediaStage")?.textContent || "",
            };
          });
          assert.notEqual(
            failedState.state,
            "pulling",
            "CTA must exit pulling state on upstream failure",
          );
          assert.notEqual(failedState.state, "done", "Failed upstream pull must not mark done");
          assert.deepEqual(pageCtx.pageErrors, []);

          // Clear upstream failure and retry -> reaches done
          ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", null);
          await pageCtx.page.locator("#pullCta").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#pullCta")?.getAttribute("data-state") === "done",
            null,
            { timeout: 25_000 },
          );
          await pageCtx.page
            .locator("#deleteJobBtn")
            .click()
            .catch(() => {});
        } finally {
          ctx.fixture.setMediaRouteBehavior("/media/sample-720p.mp4", null);
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F15-06",
    feature,
    title:
      "Minimal metadata fallback (no undefined), broken thumbnail fallback & SSRF paste inline error",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await openWatchStage(
            pageCtx,
            `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f15_min=${Date.now()}`,
          );

          const meta = await pageCtx.page.evaluate(() => {
            const source = document.querySelector("#stageSource")?.textContent || "";
            const title = document.querySelector("#stageTitle")?.textContent || "";
            const wrap = document.querySelector(".thumb-wrap");
            const rect = wrap ? wrap.getBoundingClientRect() : null;
            return {
              source,
              title,
              ratio: rect ? rect.width / Math.max(1, rect.height) : 0,
            };
          });
          assert.ok(
            !meta.source.includes("undefined") && !meta.source.includes("null"),
            `#stageSource leaked undefined/null: "${meta.source}"`,
          );
          assert.ok(
            !meta.title.includes("undefined") && !meta.title.includes("null"),
            `#stageTitle leaked undefined/null: "${meta.title}"`,
          );
          assert.ok(
            Math.abs(meta.ratio - 16 / 9) < 0.08,
            `Expected 16:9 .thumb-wrap aspect ratio, got ${meta.ratio}`,
          );

          // Simulate broken thumbnail load on /watch/with-subs via route.abort() -> fallback keeps 16:9 & duration visible
          await pageCtx.page.locator("#clearBtn").click();
          const consoleCountBeforeAbort = pageCtx.consoleErrors.length;
          const abortThumb = async (route) => {
            await route.abort();
          };
          await pageCtx.page.route("**/media/thumb.jpg*", abortThumb);
          try {
            await openWatchStage(
              pageCtx,
              `${ctx.fixture.baseUrl}/watch/with-subs?f15_broken_thumb=${Date.now()}`,
            );
            await pageCtx.page.waitForTimeout(150);

            const brokenThumbCheck = await pageCtx.page.evaluate(() => {
              const wrap = document.querySelector(".thumb-wrap");
              const dur = document.querySelector("#stageDuration");
              const img = wrap ? wrap.querySelector("img") : null;
              const rect = wrap ? wrap.getBoundingClientRect() : null;
              const durCs = dur ? window.getComputedStyle(dur) : null;
              return {
                ratio: rect ? rect.width / Math.max(1, rect.height) : 0,
                durVisible:
                  dur instanceof HTMLElement &&
                  !dur.hidden &&
                  durCs?.display !== "none" &&
                  durCs?.visibility !== "hidden" &&
                  (dur.textContent || "").trim().length > 0,
                imgOk:
                  !img ||
                  window.getComputedStyle(img).display === "none" ||
                  img.hidden ||
                  img.naturalWidth === 0,
              };
            });
            assert.ok(
              Math.abs(brokenThumbCheck.ratio - 16 / 9) < 0.08,
              `Expected 16:9 .thumb-wrap ratio on broken thumb fallback, got ${brokenThumbCheck.ratio}`,
            );
            assert.equal(
              brokenThumbCheck.durVisible,
              true,
              "#stageDuration must remain visible on broken thumbnail fallback",
            );
            assert.equal(
              brokenThumbCheck.imgOk,
              true,
              "Broken thumbnail image must degrade gracefully",
            );
          } finally {
            await pageCtx.page.unroute("**/media/thumb.jpg*", abortThumb).catch(() => {});
            // Filter out expected network-abort console error emitted solely during intentional route.abort()
            pageCtx.consoleErrors.splice(
              consoleCountBeforeAbort,
              pageCtx.consoleErrors.length - consoleCountBeforeAbort,
            );
          }

          // Reset stage, then paste SSRF metadata URL -> must not open broken stage or crash
          await pageCtx.page.locator("#clearBtn").click();
          await pageCtx.pasteText("http://169.254.169.254/latest/meta-data/", "#urlInput");
          await pageCtx.page.waitForTimeout(400);

          const afterSsrf = await pageCtx.page.evaluate(() => {
            const stage = document.querySelector("#mediaStage");
            return {
              stageHidden: stage instanceof HTMLElement ? stage.hidden : true,
            };
          });
          assert.equal(afterSsrf.stageHidden, true, "SSRF paste must not open #mediaStage");
          assert.deepEqual(pageCtx.pageErrors, []);
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
];
