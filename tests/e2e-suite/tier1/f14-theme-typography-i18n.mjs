import assert from "node:assert/strict";

import { openTier1Page } from "./_helpers.mjs";

export const feature = "F14";

export const tests = [
  {
    id: "T1-F14-01",
    feature,
    title: "FOUC-free <head> bootstrap resolves ?theme= and ?lang= before paint",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?theme=dark&lang=zh",
          colorScheme: "light",
        });
        try {
          const state = await pageCtx.page.evaluate(() => {
            const meta = document.querySelector('meta[name="color-scheme"]');
            const bg = window.getComputedStyle(document.body).backgroundColor;
            return {
              metaContent: meta?.getAttribute("content") || "",
              lang: document.documentElement.lang,
              bg,
            };
          });

          assert.equal(
            state.metaContent,
            "dark",
            'Expected <meta name="color-scheme" content="dark">',
          );
          assert.equal(state.lang, "zh-CN", 'Expected <html lang="zh-CN"> for ?lang=zh');
          assert.notEqual(
            state.bg,
            "rgb(247, 246, 242)",
            "Dark mode body must not flash light #f7f6f2 background",
          );
          assert.match(
            state.bg,
            /rgb\(10,\s*10,\s*14\)|rgba\(10,\s*10,\s*14/,
            `Unexpected dark body bg: ${state.bg}`,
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
    id: "T1-F14-02",
    feature,
    title: "#themeToggle switches light <-> dark, updates CSS-only label, & syncs localStorage",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?theme=light&lang=en",
          colorScheme: "light",
        });
        try {
          const initial = await pageCtx.page.evaluate(() => {
            const btn = document.querySelector("#themeToggle");
            const meta = document.querySelector('meta[name="color-scheme"]');
            return {
              btnText: (btn instanceof HTMLElement ? btn.innerText : btn?.textContent || "").trim(),
              metaContent: meta?.getAttribute("content") || "",
              bg: window.getComputedStyle(document.body).backgroundColor,
            };
          });
          assert.equal(
            initial.btnText,
            "Dark",
            `Expected #themeToggle label "Dark" in light mode, got "${initial.btnText}"`,
          );
          assert.equal(initial.metaContent, "light");

          await pageCtx.page.locator("#themeToggle").click();
          await pageCtx.page.waitForFunction(() => {
            const meta = document.querySelector('meta[name="color-scheme"]');
            return meta?.getAttribute("content") === "dark";
          });

          const toggled = await pageCtx.page.evaluate(() => {
            const btn = document.querySelector("#themeToggle");
            const meta = document.querySelector('meta[name="color-scheme"]');
            return {
              btnText: (btn instanceof HTMLElement ? btn.innerText : btn?.textContent || "").trim(),
              metaContent: meta?.getAttribute("content") || "",
              stored: localStorage.getItem("cinepull:color-scheme"),
              bg: window.getComputedStyle(document.body).backgroundColor,
            };
          });
          assert.equal(
            toggled.btnText,
            "Light",
            `Expected #themeToggle label "Light" in dark mode, got "${toggled.btnText}"`,
          );
          assert.equal(toggled.metaContent, "dark");
          assert.equal(
            toggled.stored,
            "dark",
            'Expected localStorage["cinepull:color-scheme"] === "dark"',
          );
          assert.notEqual(toggled.bg, initial.bg, "Body background must change on dark toggle");
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T1-F14-03",
    feature,
    title: "Complete 68-key en / zh-CN i18n toggle across idle, stage, and dialog",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          const idleEn = await pageCtx.page.evaluate(() => ({
            lang: document.documentElement.lang,
            hero: document.querySelector("h1")?.textContent?.trim(),
            langBtn: document.querySelector("#langToggle")?.textContent?.trim(),
            agentNav: document.querySelector("#agentNavBtn")?.textContent?.trim(),
            authNav: document.querySelector("#authNavBtn")?.textContent?.trim(),
            submit: document.querySelector("#submitBtn")?.textContent?.trim(),
          }));
          assert.equal(idleEn.lang, "en");
          assert.equal(idleEn.hero, "Pull any video.");
          assert.equal(idleEn.langBtn, "中文");
          assert.equal(idleEn.agentNav, "Agent");
          assert.equal(idleEn.authNav, "Sign in");
          assert.equal(idleEn.submit, "Pull");

          // Open Active Stage
          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/watch/with-subs`);
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });

          const stageEn = await pageCtx.page.evaluate(() => ({
            tabs: Array.from(document.querySelectorAll(".mode-tab")).map((el) =>
              el.textContent?.trim(),
            ),
            copyBtn: document.querySelector("#copyLinkBtn")?.textContent?.trim(),
            delBtn: document.querySelector("#deleteJobBtn")?.textContent?.trim(),
          }));
          assert.deepEqual(stageEn.tabs, ["Video", "Audio only", "Transcript"]);
          assert.equal(stageEn.copyBtn, "Copy link");
          assert.equal(stageEn.delBtn, "Delete");

          // Toggle to zh-CN
          await pageCtx.page.locator("#langToggle").click();
          await pageCtx.page.waitForFunction(() => document.documentElement.lang === "zh-CN");

          const zhState = await pageCtx.page.evaluate(() => ({
            lang: document.documentElement.lang,
            stored: localStorage.getItem("cinepull:lang"),
            hero: document.querySelector("h1")?.textContent?.trim(),
            langBtn: document.querySelector("#langToggle")?.textContent?.trim(),
            tabs: Array.from(document.querySelectorAll(".mode-tab")).map((el) =>
              el.textContent?.trim(),
            ),
            copyBtn: document.querySelector("#copyLinkBtn")?.textContent?.trim(),
            delBtn: document.querySelector("#deleteJobBtn")?.textContent?.trim(),
            bodyText: document.body.innerText,
          }));
          assert.equal(zhState.stored, "zh-CN");
          assert.equal(zhState.hero, "一贴即下。");
          assert.equal(zhState.langBtn, "EN");
          assert.deepEqual(zhState.tabs, ["视频", "仅音频", "字幕稿"]);
          assert.equal(zhState.copyBtn, "复制直链");
          assert.equal(zhState.delBtn, "立即删除");
          assert.ok(
            !zhState.bodyText.includes("nav.agent") && !zhState.bodyText.includes("undefined"),
            "Raw i18n keys must not leak",
          );

          // Open auth dialog in zh-CN then toggle back to en
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && dlg.open;
          });
          const dlgZhTitle = await pageCtx.page.locator("#accountTitle").textContent();
          assert.equal(dlgZhTitle?.trim(), "登录 Cinepull");

          await pageCtx.page.locator("#closeDialogBtn").click();
          await pageCtx.page.locator("#langToggle").click();
          await pageCtx.page.waitForFunction(() => document.documentElement.lang === "en");
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T1-F14-04",
    feature,
    title: "Locale-aware fonts (Instrument Serif, Noto Serif SC, Inter)",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          const enFonts = await pageCtx.page.evaluate(() => {
            const h1 = document.querySelector("h1");
            if (!h1) {
              return { found: false };
            }
            const h1Cs = window.getComputedStyle(h1);
            const bodyCs = window.getComputedStyle(document.body);
            return {
              found: true,
              h1Font: h1Cs.fontFamily,
              h1Weight: h1Cs.fontWeight,
              bodyFont: bodyCs.fontFamily,
            };
          });
          assert.ok(enFonts.found, "h1 missing");
          assert.ok(
            enFonts.h1Font.includes("Instrument Serif"),
            `Expected Instrument Serif for en h1, got ${enFonts.h1Font}`,
          );
          assert.equal(
            enFonts.h1Weight,
            "400",
            `Expected weight 400 for en h1, got ${enFonts.h1Weight}`,
          );
          assert.ok(
            enFonts.bodyFont.includes("Inter"),
            `Expected Inter for body, got ${enFonts.bodyFont}`,
          );

          await pageCtx.page.locator("#langToggle").click();
          await pageCtx.page.waitForFunction(() => document.documentElement.lang === "zh-CN");

          const zhFonts = await pageCtx.page.evaluate(() => {
            const h1 = document.querySelector("h1");
            if (!h1) {
              return { found: false };
            }
            const h1Cs = window.getComputedStyle(h1);
            return {
              found: true,
              h1Font: h1Cs.fontFamily,
              h1Weight: h1Cs.fontWeight,
            };
          });
          assert.ok(zhFonts.found, "h1 missing after zh-CN toggle");
          assert.ok(
            zhFonts.h1Font.includes("Noto Serif SC"),
            `Expected Noto Serif SC for zh-CN h1, got ${zhFonts.h1Font}`,
          );
          assert.equal(
            zhFonts.h1Weight,
            "600",
            `Expected weight 600 for zh-CN h1, got ${zhFonts.h1Weight}`,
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
    id: "T1-F14-05",
    feature,
    title: "Numeric elements compute font-variant-numeric: tabular-nums",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/",
        });
        try {
          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/watch/with-subs`);
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });

          const stageTabular = await pageCtx.page.evaluate(() => {
            const ids = ["#stageDuration", "#stageSource", "#expiryText"];
            return ids.map((sel) => {
              const el = document.querySelector(sel);
              return { sel, fvn: el ? window.getComputedStyle(el).fontVariantNumeric : "" };
            });
          });
          for (const item of stageTabular) {
            assert.ok(
              item.fvn.includes("tabular-nums"),
              `Expected tabular-nums on ${item.sel}, got "${item.fvn}"`,
            );
          }

          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && dlg.open;
          });
          const dialogTabular = await pageCtx.page.evaluate(() => {
            const sub = document.querySelector("#accountSub");
            const cells = Array.from(document.querySelectorAll(".tier-table .tabular"));
            return {
              sub: sub ? window.getComputedStyle(sub).fontVariantNumeric : "",
              cells: cells.map((c) => window.getComputedStyle(c).fontVariantNumeric),
            };
          });
          assert.ok(
            dialogTabular.sub.includes("tabular-nums"),
            `Expected tabular-nums on #accountSub, got "${dialogTabular.sub}"`,
          );
          assert.ok(dialogTabular.cells.length > 0, "Expected .tabular cells inside .tier-table");
          for (const fvn of dialogTabular.cells) {
            assert.ok(
              fvn.includes("tabular-nums"),
              `Expected tabular-nums on .tier-table cell, got "${fvn}"`,
            );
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
    id: "T1-F14-06",
    feature,
    title: "CSS audit: zero transition-property: all & valid --shadow-glass",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/",
        });
        try {
          const audit = await pageCtx.page.evaluate(() => {
            const allViolations = [];
            for (const sheet of Array.from(document.styleSheets)) {
              let rules;
              try {
                rules = sheet.cssRules;
              } catch {
                continue;
              }
              if (!rules) continue;
              const inspectList = (list) => {
                for (const rule of Array.from(list)) {
                  if (rule instanceof CSSStyleRule) {
                    const tp = rule.style.transitionProperty;
                    if (tp === "all") {
                      allViolations.push(rule.selectorText);
                    }
                  } else if ("cssRules" in rule && rule.cssRules) {
                    inspectList(rule.cssRules);
                  }
                }
              };
              inspectList(rules);
            }
            const glass = document.querySelector(".cmd-glass");
            const boxShadow = glass ? window.getComputedStyle(glass).boxShadow : "none";
            return { allViolations, boxShadow };
          });

          assert.deepEqual(
            audit.allViolations,
            [],
            `Found forbidden transition-property: all on selectors: ${audit.allViolations.join(", ")}`,
          );
          assert.notEqual(
            audit.boxShadow,
            "none",
            "Expected .cmd-glass to have computed box-shadow (--shadow-glass must not be broken inside light-dark())",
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
