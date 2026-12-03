import assert from "node:assert/strict";

import { openTier2Page, resetGuestQuotaForTest } from "./_helpers.mjs";

export const feature = "F14";

export const tests = [
  {
    id: "T2-F14-01",
    feature,
    title:
      '?theme=dark overrides localStorage["cinepull:color-scheme"]="light" without mutating localStorage',
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/",
          autoNavigate: false,
          colorScheme: "light",
        });
        try {
          await pageCtx.context.addInitScript(() => {
            try {
              localStorage.setItem("cinepull:color-scheme", "light");
            } catch {
              // ignore
            }
          });
          await pageCtx.goto("/?theme=dark");

          const darkState = await pageCtx.page.evaluate(() => ({
            meta:
              document.querySelector('meta[name="color-scheme"]')?.getAttribute("content") || "",
            bg: window.getComputedStyle(document.body).backgroundColor,
            stored: localStorage.getItem("cinepull:color-scheme"),
          }));
          assert.equal(darkState.meta, "dark", "?theme=dark must override meta color-scheme");
          assert.match(
            darkState.bg,
            /rgb\(10,\s*10,\s*14\)|rgba\(10,\s*10,\s*14/,
            `Expected dark bg, got ${darkState.bg}`,
          );
          assert.equal(
            darkState.stored,
            "light",
            "?theme=dark preview must not overwrite localStorage",
          );

          await pageCtx.goto("/?theme=invalid");
          const fallbackState = await pageCtx.page.evaluate(() => ({
            meta:
              document.querySelector('meta[name="color-scheme"]')?.getAttribute("content") || "",
          }));
          assert.ok(
            ["light", "dark", "light dark"].includes(fallbackState.meta),
            `Unexpected meta color-scheme on invalid ?theme=: ${fallbackState.meta}`,
          );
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
    id: "T2-F14-02",
    feature,
    title: "?lang=zh normalizes to zh-CN (Noto Serif SC) & unsupported ?lang=xx falls back safely",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/",
          autoNavigate: false,
        });
        try {
          await pageCtx.context.addInitScript(() => {
            try {
              localStorage.setItem("cinepull:lang", "en");
            } catch {
              // ignore
            }
          });

          await pageCtx.goto("/?lang=zh");
          const zh = await pageCtx.page.evaluate(() => {
            const h1 = document.querySelector("h1");
            const cs = h1 ? window.getComputedStyle(h1) : null;
            return {
              lang: document.documentElement.lang,
              font: cs?.fontFamily || "",
              weight: cs?.fontWeight || "",
            };
          });
          assert.equal(zh.lang, "zh-CN");
          assert.ok(zh.font.includes("Noto Serif SC"), `Expected Noto Serif SC, got ${zh.font}`);
          assert.equal(zh.weight, "600", `Expected fontWeight 600, got ${zh.weight}`);

          await pageCtx.goto("/?lang=zz-INVALID");
          const fallback = await pageCtx.page.evaluate(() => ({
            lang: document.documentElement.lang,
            bodyText: document.body.innerText,
          }));
          assert.ok(
            fallback.lang === "en" || fallback.lang === "zh-CN",
            `Unsupported ?lang= must fall back cleanly, got "${fallback.lang}"`,
          );
          assert.ok(
            !fallback.bodyText.includes("hero.title") && !fallback.bodyText.includes("undefined"),
            "Fallback UI must not expose raw i18n keys",
          );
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
    id: "T2-F14-03",
    feature,
    title:
      'Theme toggle matching OS clears localStorage["cinepull:color-scheme"] & restores "light dark"',
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/",
          autoNavigate: false,
          colorScheme: "dark",
        });
        try {
          await pageCtx.context.addInitScript(() => {
            try {
              localStorage.setItem("cinepull:color-scheme", "light");
            } catch {
              // ignore
            }
          });
          await pageCtx.goto("/");

          const before = await pageCtx.page.evaluate(() => ({
            meta:
              document.querySelector('meta[name="color-scheme"]')?.getAttribute("content") || "",
          }));
          assert.equal(before.meta, "light");

          // Toggle to dark, which matches OS colorScheme="dark"
          await pageCtx.page.locator("#themeToggle").click();
          await pageCtx.page.waitForFunction(() => {
            const meta = document.querySelector('meta[name="color-scheme"]');
            return meta?.getAttribute("content") === "light dark";
          });

          const after = await pageCtx.page.evaluate(() => ({
            meta:
              document.querySelector('meta[name="color-scheme"]')?.getAttribute("content") || "",
            stored: localStorage.getItem("cinepull:color-scheme"),
            bg: window.getComputedStyle(document.body).backgroundColor,
          }));
          assert.equal(after.meta, "light dark");
          assert.equal(
            after.stored,
            null,
            "localStorage cinepull:color-scheme should be cleared when matching OS preference",
          );
          assert.match(
            after.bg,
            /rgb\(10,\s*10,\s*14\)|rgba\(10,\s*10,\s*14/,
            `Body should render dark via OS preference, got ${after.bg}`,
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
    id: "T2-F14-04",
    feature,
    title: 'Language toggle mid-pulling preserves pct, --prog-ratio, & data-state="pulling"',
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await pageCtx.pasteText(
            `${ctx.fixture.baseUrl}/media/slow-720p.mp4?delayMs=80&f14_pull=${Date.now()}`,
          );
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });

          // Select 720p so guest works cleanly in PUBLIC_MODE=true
          const qBtn = pageCtx.page.locator("#qualityToggleBtn");
          const qText = (await qBtn.textContent()) || "";
          if (!qText.includes("720")) {
            await qBtn.click();
            const row720 = pageCtx.page.locator('#qualityDrawer .q-row:has-text("720")').first();
            if ((await row720.count()) > 0) await row720.click();
            else await qBtn.click();
          }

          await pageCtx.page.locator("#pullCta").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#pullCta")?.getAttribute("data-state") === "pulling",
            null,
            { timeout: 15_000 },
          );

          const before = await pageCtx.page.evaluate(() => {
            const cta = document.querySelector("#pullCta");
            const right = document.querySelector("#ctaRight")?.textContent?.trim() || "0%";
            const ratio = cta ? cta.style.getPropertyValue("--prog-ratio") : "0";
            return {
              pct: Number.parseInt(right, 10) || 0,
              ratio: Number.parseFloat(ratio) || 0,
            };
          });

          await pageCtx.page.locator("#langToggle").click();
          await pageCtx.page.waitForFunction(() => document.documentElement.lang === "zh-CN");

          const after = await pageCtx.page.evaluate(() => {
            const cta = document.querySelector("#pullCta");
            return {
              state: cta?.getAttribute("data-state"),
              left: document.querySelector("#ctaLeft")?.textContent?.trim() || "",
              right: document.querySelector("#ctaRight")?.textContent?.trim() || "",
              ratio: Number.parseFloat(cta?.style.getPropertyValue("--prog-ratio") || "0") || 0,
            };
          });

          assert.ok(
            after.state === "pulling" || after.state === "done",
            `Expected pulling/done state after lang toggle, got ${after.state}`,
          );
          if (after.state === "pulling") {
            assert.ok(
              after.left.includes("正在拉取"),
              `Expected localized "正在拉取" in #ctaLeft, got "${after.left}"`,
            );
            assert.match(after.right, /\d+%/);
            const afterPct = Number.parseInt(after.right, 10) || 0;
            assert.ok(
              afterPct >= before.pct,
              `Progress pct must not regress (${afterPct} < ${before.pct})`,
            );
            assert.ok(
              after.ratio >= before.ratio && after.ratio > 0,
              `--prog-ratio must not reset to 0 (before=${before.ratio}, after=${after.ratio})`,
            );
          }

          // Wait for job completion so cleanup can delete cleanly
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
    id: "T2-F14-05",
    feature,
    title: "Cross-tab storage event sync & localStorage SecurityError graceful degradation",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        // 1. Cross-tab storage sync
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
          colorScheme: "light",
        });
        try {
          await pageCtx.page.evaluate(() => localStorage.setItem("cinepull:color-scheme", "light"));
          const pageB = await pageCtx.context.newPage();
          await pageB.goto(`${ctx.baseUrl}/?lang=en`, { waitUntil: "domcontentloaded" });

          await pageCtx.page.locator("#themeToggle").click();
          await pageB.waitForFunction(() => {
            const meta = document.querySelector('meta[name="color-scheme"]');
            return meta?.getAttribute("content") === "dark";
          });
          await pageB.close();
        } finally {
          await pageCtx.close();
        }

        // 2. localStorage SecurityError resilience
        const blockedCtx = await openTier2Page(ctx, browser, {
          path: "/",
          autoNavigate: false,
        });
        try {
          await blockedCtx.context.addInitScript(() => {
            Storage.prototype.getItem = () => {
              throw new DOMException("Storage disabled", "SecurityError");
            };
            Storage.prototype.setItem = () => {
              throw new DOMException("Storage disabled", "SecurityError");
            };
            Storage.prototype.removeItem = () => {
              throw new DOMException("Storage disabled", "SecurityError");
            };
          });
          await blockedCtx.goto("/");
          await blockedCtx.page.locator("#themeToggle").click();
          await blockedCtx.page.locator("#langToggle").click();
          await blockedCtx.page.waitForFunction(() => document.documentElement.lang === "zh-CN");

          assert.deepEqual(
            blockedCtx.pageErrors,
            [],
            `Page errors when localStorage throws: ${blockedCtx.pageErrors.join("; ")}`,
          );
        } finally {
          await blockedCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F14-06",
    feature,
    title:
      "Zero transition: all / transition-property: all audit across light/dark, mobile, active & dialog states",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        for (const cfg of [
          { theme: "light", viewport: { width: 1440, height: 900 } },
          { theme: "dark", viewport: { width: 390, height: 844 } },
        ]) {
          const pageCtx = await openTier2Page(ctx, browser, {
            path: `/?theme=${cfg.theme}`,
            viewport: cfg.viewport,
            colorScheme: cfg.theme,
          });
          try {
            await pageCtx.pasteText(`${ctx.fixture.baseUrl}/watch/with-subs`);
            await pageCtx.page.waitForFunction(() => {
              const stage = document.querySelector("#mediaStage");
              return stage instanceof HTMLElement && !stage.hidden;
            });
            await pageCtx.page.locator("#authNavBtn").click();
            await pageCtx.page.waitForFunction(
              () => document.querySelector("#accountDialog")?.open === true,
            );

            const audit = await pageCtx.page.evaluate(() => {
              const violations = [];
              const inspect = (list) => {
                for (const rule of Array.from(list)) {
                  if (rule instanceof CSSStyleRule) {
                    if (
                      String(rule.style.transitionProperty || "")
                        .split(",")
                        .some((p) => p.trim().toLowerCase() === "all")
                    ) {
                      violations.push(rule.selectorText);
                    }
                  } else if ("cssRules" in rule && rule.cssRules) {
                    inspect(rule.cssRules);
                  }
                }
              };
              for (const sheet of Array.from(document.styleSheets)) {
                try {
                  if (sheet.cssRules) inspect(sheet.cssRules);
                } catch {
                  // cross-origin stylesheet
                }
              }
              const glass = document.querySelector(".cmd-glass");
              const boxShadow = glass ? window.getComputedStyle(glass).boxShadow : "none";
              return { violations, boxShadow };
            });

            assert.deepEqual(
              audit.violations,
              [],
              `Found transition-property: all in ${cfg.theme} (${cfg.viewport.width}x${cfg.viewport.height}): ${audit.violations.join(", ")}`,
            );
            assert.notEqual(
              audit.boxShadow,
              "none",
              `Expected non-none --shadow-glass boxShadow in ${cfg.theme} mode`,
            );
          } finally {
            await pageCtx.close();
          }
        }
      } finally {
        await browser.close();
      }
    },
  },
];
