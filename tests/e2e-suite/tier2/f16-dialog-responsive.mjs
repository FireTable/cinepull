import assert from "node:assert/strict";

import { openTier2Page } from "./_helpers.mjs";

export const feature = "F16";

async function signInViaUi(pageCtx, user) {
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

export const tests = [
  {
    id: "T2-F16-01",
    feature,
    title:
      "Clicking inside <dialog> inner edges/body does NOT dismiss; outside click & Escape dismiss",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, { path: "/" });
        try {
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#accountDialog")?.open === true,
          );

          const rect = await pageCtx.page.evaluate(() => {
            const dlg = document.querySelector("#accountDialog");
            if (!(dlg instanceof HTMLDialogElement)) return null;
            const r = dlg.getBoundingClientRect();
            return { left: r.left, top: r.top, width: r.width, height: r.height };
          });
          assert.ok(rect && rect.width > 0 && rect.height > 0, "Dialog bounding box invalid");

          // Inside inner edge & center -> stays open
          await pageCtx.page.mouse.click(rect.left + 8, rect.top + 8);
          await pageCtx.page.waitForTimeout(80);
          assert.equal(
            await pageCtx.page.evaluate(() => document.querySelector("#accountDialog")?.open),
            true,
            "Clicking inside dialog edge must NOT dismiss",
          );

          await pageCtx.page.mouse.click(rect.left + rect.width / 2, rect.top + rect.height / 2);
          await pageCtx.page.waitForTimeout(80);
          assert.equal(
            await pageCtx.page.evaluate(() => document.querySelector("#accountDialog")?.open),
            true,
            "Clicking inside dialog body must NOT dismiss",
          );

          // Outside dialog box -> dismisses
          await pageCtx.page.mouse.click(Math.max(2, rect.left - 12), Math.max(2, rect.top - 12));
          await pageCtx.page.waitForFunction(() => !document.querySelector("#accountDialog")?.open);

          // Reopen and press Escape -> dismisses
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#accountDialog")?.open === true,
          );
          await pageCtx.page.keyboard.press("Escape");
          await pageCtx.page.waitForFunction(() => !document.querySelector("#accountDialog")?.open);
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T2-F16-02",
    feature,
    title:
      "Mobile 390x844 active stage preserves hidden .hero-head/.platforms-row & single-screen fit across mode/lang switches",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
          viewport: { width: 390, height: 844 },
        });
        try {
          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/watch/with-subs`);
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });

          for (const lang of ["en", "zh-CN"]) {
            if (lang === "zh-CN") {
              await pageCtx.page.locator("#langToggle").click();
              await pageCtx.page.waitForFunction(() => document.documentElement.lang === "zh-CN");
            }
            for (const mode of ["video", "audio", "text"]) {
              await pageCtx.page.locator(`.mode-tab[data-mode="${mode}"]`).first().click();
              const metrics = await pageCtx.page.evaluate(() => {
                const hero = document.querySelector(".hero-head");
                const platforms = document.querySelector("#platformsRow");
                const cta = document.querySelector("#pullCta");
                const foot = document.querySelector(".stage-foot");
                return {
                  heroDisplay: hero ? window.getComputedStyle(hero).display : "",
                  platformsDisplay: platforms ? window.getComputedStyle(platforms).display : "",
                  scrollWidth: document.documentElement.scrollWidth,
                  scrollHeight: document.documentElement.scrollHeight,
                  ctaBottom: cta ? cta.getBoundingClientRect().bottom : 9999,
                  footBottom: foot ? foot.getBoundingClientRect().bottom : 9999,
                };
              });

              assert.equal(
                metrics.heroDisplay,
                "none",
                `.hero-head must stay hidden on 390x844 (${lang}/${mode})`,
              );
              assert.equal(
                metrics.platformsDisplay,
                "none",
                `#platformsRow must stay hidden on 390x844 (${lang}/${mode})`,
              );
              assert.ok(
                metrics.scrollWidth <= 390,
                `Horizontal overflow at 390x844 (${lang}/${mode}): ${metrics.scrollWidth}`,
              );
              assert.ok(
                metrics.scrollHeight <= 844,
                `Exceeds 844px single screen (${lang}/${mode}): ${metrics.scrollHeight}`,
              );
              assert.ok(
                metrics.ctaBottom <= 844,
                `#pullCta exceeds 844px (${lang}/${mode}): ${metrics.ctaBottom}`,
              );
              assert.ok(
                metrics.footBottom <= 844,
                `.stage-foot exceeds 844px (${lang}/${mode}): ${metrics.footBottom}`,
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
    id: "T2-F16-03",
    feature,
    title:
      "Desktop 1440x900 zero horizontal overflow with quality drawer open & all signed-in dialog tabs",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ name: "DesktopOverflowTester" });
      await ctx.helpers.provisionApiKey({ client: user.client, name: "long-desktop-key" });

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
          viewport: { width: 1440, height: 900 },
        });
        try {
          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/hls/master.m3u8`);
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });
          await pageCtx.page.locator("#qualityToggleBtn").click();
          await pageCtx.assertNoHorizontalOverflow();

          await signInViaUi(pageCtx, user);
          for (const sel of [
            '.u-tab[data-panel="missions"], .u-tab:has-text("Missions")',
            '.u-tab[data-panel="agent"], .u-tab:has-text("Agent")',
            '.u-tab[data-panel="logs"], .u-tab:has-text("Logs")',
          ]) {
            await pageCtx.page.locator(sel).first().click();
            if (sel.includes("agent")) {
              await pageCtx.page.waitForFunction(() => {
                const p = document.querySelector("#panelAgent");
                return (
                  p instanceof HTMLElement &&
                  !p.hidden &&
                  (p.textContent || "").includes("cp_live_")
                );
              });
            }
            await pageCtx.assertNoHorizontalOverflow();
          }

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
    id: "T2-F16-04",
    feature,
    title:
      "Mobile 390x844 <dialog> collapses .auth-layout to 1 column with zero overflow (guest & signed-in)",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ name: "MobileDialogTester" });
      await ctx.helpers.provisionApiKey({ client: user.client, name: "mobile-key" });

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
          viewport: { width: 390, height: 844 },
        });
        try {
          // Guest auth dialog
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#accountDialog")?.open === true,
          );
          const guestMetrics = await pageCtx.page.evaluate(() => {
            const layout = document.querySelector(".auth-layout");
            return {
              cols: layout ? window.getComputedStyle(layout).gridTemplateColumns : "",
              scrollWidth: document.documentElement.scrollWidth,
            };
          });
          assert.ok(
            !guestMetrics.cols.trim().includes(" "),
            `Mobile .auth-layout must collapse to 1 column, got "${guestMetrics.cols}"`,
          );
          assert.ok(
            guestMetrics.scrollWidth <= 390,
            `Guest mobile dialog overflow: ${guestMetrics.scrollWidth}`,
          );
          await pageCtx.page.locator("#closeDialogBtn").click();

          // Signed-in tabs at 390x844
          await signInViaUi(pageCtx, user);
          for (const sel of [
            '.u-tab[data-panel="missions"], .u-tab:has-text("Missions")',
            '.u-tab[data-panel="agent"], .u-tab:has-text("Agent")',
            '.u-tab[data-panel="logs"], .u-tab:has-text("Logs")',
          ]) {
            await pageCtx.page.locator(sel).first().click();
            const sw = await pageCtx.page.evaluate(() => document.documentElement.scrollWidth);
            assert.ok(sw <= 390, `Signed-in mobile tab overflow (${sel}): scrollWidth=${sw}`);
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
    id: "T2-F16-05",
    feature,
    title: "Email form HTML5 validation & invalid-password error keep dialog open without crash",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({
        password: "ValidPassword123!",
      });

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#accountDialog")?.open === true,
          );

          // 1. Empty form submit -> HTML5 :invalid prevents submit, dialog remains open
          const submitBtn = pageCtx.page
            .locator('#emailAuthForm button[type="submit"], #emailAuthForm [type="submit"]')
            .first();
          await submitBtn.click();
          const emptyCheck = await pageCtx.page.evaluate(() => ({
            open: document.querySelector("#accountDialog")?.open,
            emailInvalid: document.querySelector("#authEmail")?.matches(":invalid"),
          }));
          assert.equal(emptyCheck.open, true);
          assert.equal(emptyCheck.emailInvalid, true);

          // 2. Valid email + short 3-char password -> stays open (HTML5 invalid or inline error)
          await pageCtx.page.locator("#authEmail").fill(user.email);
          await pageCtx.page.locator("#authPass").fill("abc");
          await submitBtn.click();
          await pageCtx.page.waitForTimeout(150);
          const shortCheck = await pageCtx.page.evaluate(() => ({
            open: document.querySelector("#accountDialog")?.open,
            accountHidden: document.querySelector("#accountView")?.hidden,
          }));
          assert.equal(shortCheck.open, true);
          assert.equal(shortCheck.accountHidden, true);

          // 3. Provisioned email + wrong 10-char password -> submits, shows inline error, stays open
          await pageCtx.page.locator("#authPass").fill("WrongPass9");
          await submitBtn.click();
          await pageCtx.page.waitForTimeout(400);
          const wrongCheck = await pageCtx.page.evaluate(() => ({
            open: document.querySelector("#accountDialog")?.open,
            authVisible: !document.querySelector("#authView")?.hidden,
            accountHidden: document.querySelector("#accountView")?.hidden,
          }));
          assert.equal(wrongCheck.open, true, "Dialog must remain open on invalid password");
          assert.equal(wrongCheck.authVisible, true);
          assert.equal(wrongCheck.accountHidden, true);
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
    id: "T2-F16-06",
    feature,
    title:
      "Pasting into #authEmail & Escape-dismissing dialog preserves an open #mediaStage behind it",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/watch/with-subs`);
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return (
              stage instanceof HTMLElement &&
              !stage.hidden &&
              (document.querySelector("#stageTitle")?.textContent || "").trim().length > 0
            );
          });

          const before = await pageCtx.page.evaluate(() => ({
            inputValue: document.querySelector("#urlInput")?.value || "",
            title: document.querySelector("#stageTitle")?.textContent?.trim() || "",
          }));

          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#accountDialog")?.open === true,
          );

          await pageCtx.pasteText("user@cinepull.test", "#authEmail");
          await pageCtx.page.waitForTimeout(150);

          await pageCtx.page.keyboard.press("Escape");
          await pageCtx.page.waitForFunction(() => !document.querySelector("#accountDialog")?.open);

          const after = await pageCtx.page.evaluate(() => {
            const stage = document.querySelector("#mediaStage");
            return {
              stageHidden: stage instanceof HTMLElement ? stage.hidden : true,
              inputValue: document.querySelector("#urlInput")?.value || "",
              title: document.querySelector("#stageTitle")?.textContent?.trim() || "",
            };
          });
          assert.equal(after.stageHidden, false, "#mediaStage must remain open after Escape");
          assert.equal(
            after.inputValue,
            before.inputValue,
            "Pasting in #authEmail must not overwrite #urlInput",
          );
          assert.equal(after.title, before.title, "#stageTitle must remain unchanged");
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
];
