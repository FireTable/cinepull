import assert from "node:assert/strict";

import { openTier3Page, openWatchStage, resetGuestQuotaForTest, signInViaUi } from "./_helpers.mjs";

export const tests = [
  {
    id: "T3-17",
    feature: "F2+F13",
    title: "Global paste distillation triggers #silkCanvas focus tension & 500ms surge cleanly",
    tags: ["pairwise", "distill", "canvas", "ui"],
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier3Page(ctx, browser, {
          path: "/",
          viewport: { width: 1440, height: 900 },
          reducedMotion: "no-preference",
        });
        try {
          await pageCtx.page.waitForTimeout(150);

          const canvasMeta = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            if (!(canvas instanceof HTMLCanvasElement)) return { found: false };
            const cs = window.getComputedStyle(canvas);
            const c2d = canvas.getContext("2d");
            let nonZeroPixels = 0;
            if (c2d && canvas.width > 0 && canvas.height > 0) {
              const data = c2d.getImageData(
                0,
                0,
                Math.min(canvas.width, 250),
                Math.min(canvas.height, 250),
              ).data;
              for (let i = 3; i < data.length; i += 4) {
                if (data[i] > 0) nonZeroPixels += 1;
              }
            }
            return {
              found: true,
              position: cs.position,
              pointerEvents: cs.pointerEvents,
              zIndex: cs.zIndex,
              nonZeroPixels,
            };
          });

          assert.equal(canvasMeta.found, true, "#silkCanvas missing");
          assert.equal(canvasMeta.position, "fixed");
          assert.equal(canvasMeta.pointerEvents, "none");
          assert.equal(canvasMeta.zIndex, "0");
          assert.ok(canvasMeta.nonZeroPixels > 50, "Expected non-blank silk canvas");

          await pageCtx.page.locator("#urlInput").focus();
          await pageCtx.page.mouse.move(350, 300);
          await pageCtx.page.mouse.move(860, 480);

          const snap1 = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });

          const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
          const messy = `7.12 复制打开，看看【测试视频】\n${targetUrl}），快看！`;
          await pageCtx.pasteText(messy);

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

          const after = await pageCtx.page.evaluate(() => {
            const input = document.querySelector("#urlInput");
            const glyph = document.querySelector("#platformGlyph");
            const canvas = document.querySelector("#silkCanvas");
            return {
              inputValue: input instanceof HTMLInputElement ? input.value : "",
              glyphHidden: glyph instanceof HTMLElement ? glyph.hidden : true,
              glyphSvgCount: glyph ? glyph.querySelectorAll("svg").length : 0,
              snap2: canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "",
            };
          });

          assert.equal(after.inputValue, targetUrl, "Expected #urlInput to hold distilled URL");
          assert.equal(after.glyphHidden, false, "#platformGlyph must be visible");
          assert.equal(after.glyphSvgCount, 1, "Expected 1 monochrome SVG inside #platformGlyph");
          assert.ok(after.snap2.startsWith("data:image/png"));
          assert.notEqual(
            snap1,
            after.snap2,
            "#silkCanvas must update across focus tension and distill surge",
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
    id: "T3-18",
    feature: "F13+F14",
    title:
      "#themeToggle & #langToggle re-palette #silkCanvas, switch serif fonts & persist under prefers-reduced-motion: reduce",
    tags: ["pairwise", "canvas", "theme", "i18n", "reduced-motion"],
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier3Page(ctx, browser, {
          path: "/?theme=light&lang=en",
          reducedMotion: "reduce",
          colorScheme: "light",
        });
        try {
          await pageCtx.page.waitForTimeout(120);
          const initial = await pageCtx.page.evaluate(() => {
            const meta = document.querySelector('meta[name="color-scheme"]');
            const h1 = document.querySelector("h1");
            const canvas = document.querySelector("#silkCanvas");
            const h1Cs = h1 ? window.getComputedStyle(h1) : null;
            return {
              metaContent: meta?.getAttribute("content") || "",
              lang: document.documentElement.lang,
              h1Font: h1Cs?.fontFamily || "",
              h1Weight: h1Cs?.fontWeight || "",
              snap: canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "",
            };
          });

          assert.equal(initial.metaContent, "light");
          assert.equal(initial.lang, "en");
          assert.ok(
            initial.h1Font.includes("Instrument Serif"),
            `Expected Instrument Serif for en h1, got ${initial.h1Font}`,
          );
          assert.equal(initial.h1Weight, "400");

          await pageCtx.page.locator("#themeToggle").click();
          await pageCtx.page.waitForFunction(() => {
            const meta = document.querySelector('meta[name="color-scheme"]');
            return meta?.getAttribute("content") === "dark";
          });
          await pageCtx.page.waitForTimeout(80);

          const afterTheme = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return {
              storedTheme: localStorage.getItem("cinepull:color-scheme"),
              snap: canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "",
            };
          });
          assert.equal(afterTheme.storedTheme, "dark");
          assert.notEqual(
            afterTheme.snap,
            initial.snap,
            "#silkCanvas must re-palette immediately on theme toggle even under reduced-motion: reduce",
          );

          await pageCtx.page.locator("#langToggle").click();
          await pageCtx.page.waitForFunction(() => document.documentElement.lang === "zh-CN");

          const afterLang = await pageCtx.page.evaluate(() => {
            const h1 = document.querySelector("h1");
            const h1Cs = h1 ? window.getComputedStyle(h1) : null;
            return {
              lang: document.documentElement.lang,
              storedLang: localStorage.getItem("cinepull:lang"),
              h1Font: h1Cs?.fontFamily || "",
              h1Weight: h1Cs?.fontWeight || "",
            };
          });
          assert.equal(afterLang.lang, "zh-CN");
          assert.equal(afterLang.storedLang, "zh-CN");
          assert.ok(
            afterLang.h1Font.includes("Noto Serif SC"),
            `Expected Noto Serif SC for zh-CN h1, got ${afterLang.h1Font}`,
          );
          assert.equal(afterLang.h1Weight, "600");

          await pageCtx.page.waitForTimeout(350);
          const stableSnap = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.equal(
            stableSnap,
            afterTheme.snap,
            "#silkCanvas must remain static without rAF drift under prefers-reduced-motion: reduce",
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
    id: "T3-19",
    feature: "F7+F15",
    title: "Active Stage #pullCta (oklab gradient) <-> SSE events <-> Copy link & DELETE DB sync",
    tags: ["pairwise", "stage", "sse", "oklab", "delete"],
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier3Page(ctx, browser, {
          path: "/?lang=en",
          viewport: { width: 1440, height: 900 },
        });
        try {
          await pageCtx.context.grantPermissions(["clipboard-read", "clipboard-write"]);

          const mediaUrl = `${ctx.fixture.baseUrl}/media/slow-720p.mp4?delayMs=35&t3_19=${Date.now()}`;
          await openWatchStage(pageCtx, mediaUrl);

          const qBtn = pageCtx.page.locator("#qualityToggleBtn");
          const qText = (await qBtn.textContent()) || "";
          if (!qText.includes("720")) {
            await qBtn.click();
            const row720 = pageCtx.page.locator('#qualityDrawer .q-row:has-text("720")').first();
            if ((await row720.count()) > 0) {
              await row720.click();
            } else {
              await qBtn.click();
            }
          }

          await pageCtx.page.locator("#pullCta").click();
          await pageCtx.page.waitForFunction(() => {
            const cta = document.querySelector("#pullCta");
            const state = cta?.getAttribute("data-state");
            return state === "pulling" || state === "done";
          });

          const midState = await pageCtx.page.evaluate(() => {
            const cta = document.querySelector("#pullCta");
            const wash = document.querySelector(".cta-wash");
            const bottomBar = document.querySelector(
              ".progress-bar, progress, [role='progressbar']",
            );
            return {
              state: cta?.getAttribute("data-state") || "",
              washBg: wash ? window.getComputedStyle(wash).backgroundImage : "",
              hasBottomBar: Boolean(bottomBar),
            };
          });
          assert.equal(midState.hasBottomBar, false, "Must never render a bottom progress bar");
          if (midState.state === "pulling") {
            assert.ok(
              midState.washBg.includes("oklab"),
              `Expected oklab gradient on .cta-wash, got "${midState.washBg}"`,
            );
          }

          await pageCtx.page.waitForFunction(
            () => document.querySelector("#pullCta")?.getAttribute("data-state") === "done",
            null,
            { timeout: 30_000 },
          );

          const expiry = (await pageCtx.page.locator("#expiryText").textContent()) || "";
          assert.match(expiry, /\d+h\s*\d+m/, `Expected TTL countdown, got "${expiry}"`);

          await pageCtx.page.locator("#copyLinkBtn").click();
          await pageCtx.page.waitForFunction(
            () => {
              const expiryText = document.querySelector("#expiryText")?.textContent || "";
              const btnText = document.querySelector("#copyLinkBtn")?.textContent || "";
              const combined = `${expiryText}\n${btnText}`;
              return (
                combined.includes("Direct link copied") ||
                combined.includes("下载直链已复制") ||
                combined.includes("Copied") ||
                combined.includes("已复制")
              );
            },
            null,
            { timeout: 3000 },
          );
          const copyToast = await pageCtx.page.evaluate(() => ({
            btn: document.querySelector("#copyLinkBtn")?.textContent || "",
            expiry: document.querySelector("#expiryText")?.textContent || "",
          }));
          assert.ok(
            copyToast.btn.includes("Direct link copied") ||
              copyToast.btn.includes("下载直链已复制") ||
              copyToast.btn.includes("Copied") ||
              copyToast.btn.includes("已复制") ||
              copyToast.expiry.includes("Direct link copied") ||
              copyToast.expiry.includes("下载直链已复制") ||
              copyToast.expiry.includes("Copied") ||
              copyToast.expiry.includes("已复制"),
            `Expected copy toast feedback, got btn="${copyToast.btn}", expiry="${copyToast.expiry}"`,
          );

          const copiedUrl = await pageCtx.page.evaluate(() => navigator.clipboard.readText());
          const idMatch = /\/api\/jobs\/([^/]+)\/download/.exec(String(copiedUrl || ""));
          let jobId = idMatch?.[1] || null;
          if (!jobId) {
            const rows = await ctx.db.queryJson(
              'SELECT id FROM "jobs" ORDER BY created_at DESC LIMIT 1',
            );
            jobId = rows[0]?.id || null;
          }
          assert.ok(jobId, `Unable to determine created jobId from clipboard (${copiedUrl}) or DB`);

          const preDelRow = await ctx.db.getJob(jobId);
          assert.equal(preDelRow?.status, "completed");

          await pageCtx.page.locator("#deleteJobBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            const ws = document.querySelector(".workspace");
            return (
              stage instanceof HTMLElement &&
              stage.hidden &&
              ws?.getAttribute("data-active") === "false"
            );
          });

          const postDelUi = await pageCtx.page.evaluate(() => {
            const input = document.querySelector("#urlInput");
            return {
              inputValue: input instanceof HTMLInputElement ? input.value : null,
              activeId: document.activeElement?.id || null,
            };
          });
          assert.equal(postDelUi.inputValue, "");
          assert.equal(postDelUi.activeId, "urlInput");

          const postDelRow = await ctx.db.getJob(jobId);
          assert.equal(
            postDelRow?.status,
            "deleted",
            `Expected PG jobs.status === "deleted", got ${postDelRow?.status}`,
          );
          assert.deepEqual(pageCtx.consoleErrors, []);
          assert.deepEqual(pageCtx.pageErrors, []);
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T3-20",
    feature: "F6+F15",
    title:
      "Active Stage Transcript / 字幕稿 tab -> POST /api/transcript (0 credits) -> zero credit loss",
    tags: ["pairwise", "transcript", "stage", "credits"],
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
      const preBal = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(
        preBal.balance,
        13,
        `Expected initial balance 13 (dailyLimit 8 + bonusCredits 5), got ${preBal.balance}`,
      );
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier3Page(ctx, browser, {
          path: "/?lang=zh-CN",
          viewport: { width: 1440, height: 900 },
        });
        try {
          await signInViaUi(pageCtx, user);
          await pageCtx.page.locator("#closeDialogBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && !dlg.open;
          });

          await openWatchStage(pageCtx, `${ctx.fixture.baseUrl}/watch/with-subs`);

          const textTab = pageCtx.page.locator('.mode-tab[data-mode="text"]').first();
          await textTab.click();

          const tabState = await pageCtx.page.evaluate(() => {
            const selected = document.querySelector('.mode-tab[data-mode="text"]');
            const source = document.querySelector("#stageSource")?.textContent?.trim() || "";
            const ctaLeft = document.querySelector("#ctaLeft")?.textContent?.trim() || "";
            return {
              ariaSelected: selected?.getAttribute("aria-selected"),
              source,
              ctaLeft,
            };
          });
          assert.equal(tabState.ariaSelected, "true");
          assert.ok(
            tabState.source.includes("0 点额度"),
            `Expected "0 点额度" in #stageSource, got "${tabState.source}"`,
          );
          assert.ok(
            tabState.ctaLeft.includes("Markdown"),
            `Expected "Markdown" in #ctaLeft, got "${tabState.ctaLeft}"`,
          );

          const [txResponse] = await Promise.all([
            pageCtx.page.waitForResponse(
              (res) => res.url().includes("/api/transcript") && res.request().method() === "POST",
              { timeout: 15_000 },
            ),
            pageCtx.page.locator("#pullCta").click(),
          ]);
          assert.equal(
            txResponse.status(),
            200,
            `Expected 200 from POST /api/transcript, got ${txResponse.status()}`,
          );

          const postBal = await ctx.db.getUserCreditBalance(user.userId);
          assert.equal(
            postBal.balance,
            13,
            `Transcript action must charge 0 credits (expected 13, got ${postBal.balance})`,
          );
          assert.equal(postBal.balance, preBal.balance, "Transcript action must charge 0 credits");
          const ledger = await ctx.db.getCreditLedger({ userId: user.userId });
          assert.equal(ledger.filter((r) => Number(r.delta) < 0).length, 0);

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
    id: "T3-21",
    feature: "F14+F16",
    title:
      "Bilingual (en/zh-CN) & Dark/Light <dialog closedby='any'> on Desktop (1440x900) & Mobile (390x844)",
    tags: ["pairwise", "dialog", "i18n", "theme", "responsive"],
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      await ctx.helpers.provisionApiKey({ client: user.client, name: "t3-21-dialog-key" });

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier3Page(ctx, browser, {
          path: "/?lang=en&theme=light",
          viewport: { width: 1440, height: 900 },
          colorScheme: "light",
        });
        try {
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && dlg.open;
          });

          const guestTabular = await pageCtx.page.evaluate(() =>
            Array.from(document.querySelectorAll(".tier-table .tabular")).map(
              (el) => window.getComputedStyle(el).fontVariantNumeric,
            ),
          );
          assert.ok(guestTabular.length > 0, "Expected .tier-table .tabular cells");
          for (const fvn of guestTabular) {
            assert.ok(fvn.includes("tabular-nums"), `Expected tabular-nums, got "${fvn}"`);
          }
          await pageCtx.page.locator("#closeDialogBtn").click();

          await signInViaUi(pageCtx, user);

          const subFvn = await pageCtx.getComputedStyle("#accountSub", "font-variant-numeric");
          assert.ok(
            subFvn.includes("tabular-nums"),
            `Expected tabular-nums on #accountSub, got "${subFvn}"`,
          );

          await pageCtx.page
            .locator(
              '.u-tab[data-panel="missions"], .u-tab[data-tab="missions"], .u-tab:has-text("Missions")',
            )
            .first()
            .click();
          await pageCtx.page
            .locator(
              '.u-tab[data-panel="agent"], .u-tab[data-tab="agent"], .u-tab:has-text("Agent")',
            )
            .first()
            .click();
          await pageCtx.page.waitForFunction(() => {
            const p = document.querySelector("#panelAgent");
            return p instanceof HTMLElement && !p.hidden;
          });
          const agentText = (await pageCtx.page.locator("#panelAgent").textContent()) || "";
          assert.ok(agentText.includes("cp_live_"), "Expected cp_live_ prefix in Agent tab");
          assert.ok(agentText.includes("/api/mcp"), "Expected /api/mcp in Agent tab");

          await pageCtx.page
            .locator('.u-tab[data-panel="logs"], .u-tab[data-tab="logs"], .u-tab:has-text("Logs")')
            .first()
            .click();
          await pageCtx.page.waitForFunction(() => {
            const p = document.querySelector("#panelLogs");
            return p instanceof HTMLElement && !p.hidden;
          });
          const enHeaders = await pageCtx.page.evaluate(() =>
            Array.from(document.querySelectorAll("#panelLogs th")).map((th) =>
              th.textContent?.trim(),
            ),
          );
          assert.deepEqual(enHeaders, ["Source", "Target", "Credits", "Retention"]);

          await pageCtx.page.locator("#closeDialogBtn").click();
          await pageCtx.page.locator("#langToggle").click();
          await pageCtx.page.waitForFunction(() => document.documentElement.lang === "zh-CN");
          await pageCtx.page.locator("#themeToggle").click();
          await pageCtx.page.waitForFunction(() => {
            const meta = document.querySelector('meta[name="color-scheme"]');
            return meta?.getAttribute("content") === "dark";
          });

          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && dlg.open;
          });
          await pageCtx.page
            .locator('.u-tab[data-panel="logs"], .u-tab[data-tab="logs"]')
            .first()
            .click();
          await pageCtx.page.waitForFunction(() => {
            const p = document.querySelector("#panelLogs");
            return p instanceof HTMLElement && !p.hidden;
          });
          const zhHeaders = await pageCtx.page.evaluate(() =>
            Array.from(document.querySelectorAll("#panelLogs th")).map((th) =>
              th.textContent?.trim(),
            ),
          );
          assert.equal(zhHeaders.length, 4, "Expected 4 localized Logs columns in zh-CN");
          assert.notDeepEqual(zhHeaders, enHeaders, "Logs headers must translate to zh-CN");
          await pageCtx.assertNoHorizontalOverflow();

          await pageCtx.page.keyboard.press("Escape");
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && !dlg.open;
          });

          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && dlg.open;
          });
          await pageCtx.page.mouse.click(5, 5);
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && !dlg.open;
          });

          await pageCtx.page.setViewportSize({ width: 390, height: 844 });
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && dlg.open;
          });
          await pageCtx.assertNoHorizontalOverflow();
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
    id: "T3-22",
    feature: "F15+F16",
    title:
      "Mobile (390x844) Active Stage single-screen fit with inline quality drawer open/closed & zero overflow",
    tags: ["pairwise", "mobile", "stage", "drawer"],
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier3Page(ctx, browser, {
          path: "/?lang=zh-CN&theme=dark",
          viewport: { width: 390, height: 844 },
          colorScheme: "dark",
        });
        try {
          await openWatchStage(pageCtx, `${ctx.fixture.baseUrl}/hls/master.m3u8`);

          await pageCtx.assertNoHorizontalOverflow();
          const metrics = await pageCtx.page.evaluate(() => {
            const hero = document.querySelector(".hero-head");
            const platforms = document.querySelector("#platformsRow");
            const stage = document.querySelector("#mediaStage");
            const cta = document.querySelector("#pullCta");
            const foot = document.querySelector(".stage-foot");
            return {
              heroDisplay: hero ? window.getComputedStyle(hero).display : "",
              platformsDisplay: platforms ? window.getComputedStyle(platforms).display : "",
              stageCols: stage ? window.getComputedStyle(stage).gridTemplateColumns : "",
              scrollWidth: document.documentElement.scrollWidth,
              scrollHeight: document.documentElement.scrollHeight,
              ctaBottom: cta ? cta.getBoundingClientRect().bottom : 9999,
              footBottom: foot ? foot.getBoundingClientRect().bottom : 9999,
            };
          });

          assert.equal(metrics.heroDisplay, "none");
          assert.equal(metrics.platformsDisplay, "none");
          assert.ok(
            !metrics.stageCols.trim().includes(" "),
            `Expected 1-column mobile stage, got "${metrics.stageCols}"`,
          );
          assert.ok(metrics.scrollWidth <= 390, `Overflow: ${metrics.scrollWidth} > 390`);
          assert.ok(metrics.scrollHeight <= 844, `ScrollHeight ${metrics.scrollHeight} > 844`);
          assert.ok(metrics.ctaBottom <= 844, `ctaBottom ${metrics.ctaBottom} > 844`);
          assert.ok(metrics.footBottom <= 844, `footBottom ${metrics.footBottom} > 844`);

          await pageCtx.page.locator("#qualityToggleBtn").click();
          const drawerOpen = await pageCtx.page.evaluate(() => {
            const btn = document.querySelector("#qualityToggleBtn");
            const drawer = document.querySelector("#qualityDrawer");
            return {
              expanded: btn?.getAttribute("aria-expanded"),
              hidden: drawer instanceof HTMLElement ? drawer.hidden : true,
              rowCount: document.querySelectorAll("#qualityDrawer .q-row[role='radio']").length,
            };
          });
          assert.equal(drawerOpen.expanded, "true");
          assert.equal(drawerOpen.hidden, false);
          assert.ok(
            drawerOpen.rowCount >= 2,
            `Expected >= 2 quality rows, got ${drawerOpen.rowCount}`,
          );
          await pageCtx.assertNoHorizontalOverflow();

          const targetRow = pageCtx.page.locator('#qualityDrawer .q-row:has-text("720")').first();
          const pickedRow =
            (await targetRow.count()) > 0
              ? targetRow
              : pageCtx.page.locator("#qualityDrawer .q-row[role='radio']").nth(1);
          const pickedText = ((await pickedRow.textContent()) || "").trim();
          await pickedRow.click();

          const afterPick = await pageCtx.page.evaluate(() => {
            const btn = document.querySelector("#qualityToggleBtn");
            const drawer = document.querySelector("#qualityDrawer");
            return {
              expanded: btn?.getAttribute("aria-expanded"),
              hidden: drawer instanceof HTMLElement ? drawer.hidden : false,
              btnText: btn?.textContent?.trim() || "",
            };
          });
          assert.equal(afterPick.expanded, "false");
          assert.equal(afterPick.hidden, true);
          assert.ok(
            pickedText.includes(afterPick.btnText.replace("▾", "").trim()),
            `Expected #qualityToggleBtn "${afterPick.btnText}" to reflect "${pickedText}"`,
          );

          await pageCtx.assertNoHorizontalOverflow();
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
];
