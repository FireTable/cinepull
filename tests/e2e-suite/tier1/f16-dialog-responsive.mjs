import assert from "node:assert/strict";

import { openTier1Page } from "./_helpers.mjs";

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
    id: "T1-F16-01",
    feature,
    title: "Native <dialog closedby='any'> open, inside-click retain, backdrop & Escape dismiss",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, { path: "/" });
        try {
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && dlg.open;
          });

          const attr = await pageCtx.page.locator("#accountDialog").getAttribute("closedby");
          assert.equal(attr, "any", '<dialog> must declare closedby="any"');

          // Click inside dialog head -> must stay open
          await pageCtx.page.locator(".dialog-head h2, #accountTitle").first().click();
          await pageCtx.page.waitForTimeout(80);
          const stillOpen = await pageCtx.page.evaluate(
            () => document.querySelector("#accountDialog")?.open,
          );
          assert.equal(stillOpen, true, "Inside click must keep dialog open");

          // Escape key -> must dismiss
          await pageCtx.page.keyboard.press("Escape");
          await pageCtx.page.waitForFunction(() => !document.querySelector("#accountDialog")?.open);

          // Reopen and click outside dialog bounding box (backdrop) -> must dismiss
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#accountDialog")?.open === true,
          );
          await pageCtx.page.mouse.click(5, 5);
          await pageCtx.page.waitForFunction(() => !document.querySelector("#accountDialog")?.open);

          // Reopen and click #closeDialogBtn -> must dismiss
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#accountDialog")?.open === true,
          );
          await pageCtx.page.locator("#closeDialogBtn").click();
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
    id: "T1-F16-02",
    feature,
    title: "Guest Auth dialog renders OAuth, Email form & 3-row Tier table",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#accountDialog")?.open === true,
          );

          const authDom = await pageCtx.page.evaluate(() => {
            const av = document.querySelector("#authView");
            const gh = document.querySelector("#githubSignBtn");
            const gg = document.querySelector("#googleSignBtn");
            const form = document.querySelector("#emailAuthForm");
            const email = document.querySelector("#authEmail");
            const pass = document.querySelector("#authPass");
            const tierRows = Array.from(
              document.querySelectorAll("#authView .tier-table tbody tr"),
            ).map((tr) => tr.textContent?.replace(/\s+/g, " ").trim());
            const authText = av?.textContent || "";
            return {
              authViewVisible: av instanceof HTMLElement && !av.hidden,
              hasGh: Boolean(gh),
              hasGg: Boolean(gg),
              hasForm: Boolean(form),
              emailRequired: email instanceof HTMLInputElement && email.required,
              passRequired: pass instanceof HTMLInputElement && pass.required,
              mentionsBetterAuth: authText.includes("Better Auth"),
              tierRows,
            };
          });

          assert.equal(authDom.authViewVisible, true, "#authView must be visible for guest");
          assert.equal(authDom.hasGh, true, "#githubSignBtn missing");
          assert.equal(authDom.hasGg, true, "#googleSignBtn missing");
          assert.equal(authDom.hasForm, true, "#emailAuthForm missing");
          assert.equal(authDom.emailRequired, true, "#authEmail must have required attribute");
          assert.equal(authDom.passRequired, true, "#authPass must have required attribute");
          assert.equal(authDom.mentionsBetterAuth, true, "Expected Better Auth note in #authView");
          assert.equal(
            authDom.tierRows.length,
            3,
            `Expected 3 tier rows, got ${authDom.tierRows.length}`,
          );
          assert.ok(
            authDom.tierRows[0]?.includes("Guest") && authDom.tierRows[0]?.includes("720p"),
          );
          assert.ok(
            authDom.tierRows[1]?.includes("Signed") && authDom.tierRows[1]?.includes("1080p"),
          );
          assert.ok(
            authDom.tierRows[2]?.includes("Starred") && authDom.tierRows[2]?.includes("4K"),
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
    id: "T1-F16-03",
    feature,
    title: "Signed-in Account dialog tabs (Missions, Agent & API, Logs) & Sign out",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ name: "DialogTester" });
      await ctx.helpers.provisionApiKey({ client: user.client, name: "ui-test-key" });

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await signInViaUi(pageCtx, user);

          const navLabel = (await pageCtx.page.locator("#authNavBtn").textContent()) || "";
          assert.ok(
            navLabel.includes("@") &&
              (navLabel.includes("cr") || navLabel.includes("点") || navLabel.includes("∞")),
            `Unexpected #authNavBtn label: "${navLabel}"`,
          );

          // Switch to Agent & API tab
          const agentTab = pageCtx.page
            .locator('.u-tab:has-text("Agent"), [data-tab="agent"]')
            .first();
          await agentTab.click();
          await pageCtx.page.waitForFunction(() => {
            const p = document.querySelector("#panelAgent");
            return (
              p instanceof HTMLElement && !p.hidden && (p.textContent || "").includes("cp_live_")
            );
          });

          const agentText = await pageCtx.page.locator("#panelAgent").textContent();
          assert.ok(
            agentText?.includes("cp_live_"),
            `Expected cp_live_ prefix in #panelAgent, got "${agentText}"`,
          );
          assert.ok(
            agentText?.includes("/api/mcp"),
            `Expected /api/mcp in #panelAgent, got "${agentText}"`,
          );
          assert.ok(
            agentText?.includes("curl"),
            `Expected curl example in #panelAgent, got "${agentText}"`,
          );

          await pageCtx.context.grantPermissions(["clipboard-read", "clipboard-write"]);
          const copyBtn = pageCtx.page.locator("#panelAgent [data-copy]").first();
          await copyBtn.click();
          await pageCtx.page.waitForFunction(
            () => {
              const btn = document.querySelector("#panelAgent [data-copy]");
              const text = (btn?.textContent || "").trim();
              return text === "Copied" || text === "已复制";
            },
            null,
            { timeout: 3000 },
          );
          const copyLabel = (await copyBtn.textContent())?.trim();
          assert.ok(
            copyLabel === "Copied" || copyLabel === "已复制",
            `Expected Copied label, got "${copyLabel}"`,
          );

          // Sign out -> returns to #authView
          await pageCtx.page.locator("#signOutBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const authView = document.querySelector("#authView");
            return authView instanceof HTMLElement && !authView.hidden;
          });
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T1-F16-04",
    feature,
    title: "Desktop (1440x900) zero overflow & 0 console errors across all states",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/",
          viewport: { width: 1440, height: 900 },
        });
        try {
          // 1. Idle state
          await pageCtx.assertNoHorizontalOverflow();

          // 2. Active Stage
          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/watch/with-subs`);
          await pageCtx.page.waitForFunction(() => !document.querySelector("#mediaStage")?.hidden);
          await pageCtx.assertNoHorizontalOverflow();

          // 3. Open Dialog
          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#accountDialog")?.open === true,
          );
          await pageCtx.assertNoHorizontalOverflow();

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
    id: "T1-F16-05",
    feature,
    title: "Mobile (390x844) Active Stage single-screen fit & zero overflow",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/",
          viewport: { width: 390, height: 844 },
        });
        try {
          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/watch/with-subs`);
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });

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

          assert.equal(
            metrics.heroDisplay,
            "none",
            ".hero-head must be hidden on mobile active view",
          );
          assert.equal(
            metrics.platformsDisplay,
            "none",
            "#platformsRow must be hidden on mobile active view",
          );
          assert.ok(
            !metrics.stageCols.trim().includes(" "),
            `Mobile .stage must collapse to 1 column, got "${metrics.stageCols}"`,
          );
          assert.ok(
            metrics.scrollWidth <= 390,
            `Mobile overflow: scrollWidth=${metrics.scrollWidth} > 390`,
          );
          assert.ok(
            metrics.scrollHeight <= 844,
            `Mobile active view must fit in 844px single screen, got scrollHeight=${metrics.scrollHeight}`,
          );
          assert.ok(
            metrics.ctaBottom <= 844,
            `#pullCta exceeds mobile fold (${metrics.ctaBottom} > 844)`,
          );
          assert.ok(
            metrics.footBottom <= 844,
            `.stage-foot exceeds mobile fold (${metrics.footBottom} > 844)`,
          );
          assert.deepEqual(
            pageCtx.consoleErrors,
            [],
            `Console errors: ${pageCtx.consoleErrors.join("; ")}`,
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
    id: "T1-F16-06",
    feature,
    title: "Signed-in Missions & Logs UI interaction",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 0 });
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await signInViaUi(pageCtx, user);

          const missionsTab = pageCtx.page
            .locator('.u-tab:has-text("Missions"), [data-tab="missions"]')
            .first();
          await missionsTab.click();

          const xBtn = pageCtx.page.locator("#xMissionBtn");
          await xBtn.click();
          await pageCtx.page.waitForFunction(() => {
            const btn = document.querySelector("#xMissionBtn");
            return btn instanceof HTMLButtonElement && btn.getAttribute("data-done") === "true";
          });

          const xText = (await xBtn.textContent())?.trim();
          assert.ok(
            xText === "Claimed" || xText === "已领取",
            `Expected Claimed label, got "${xText}"`,
          );

          const ledgerAfter = await ctx.db.getUserCreditBalance(user.userId);
          assert.ok(
            ledgerAfter.balance >= 15,
            `Expected +15 credits from X mission, got ${ledgerAfter.balance}`,
          );

          // Switch to Logs tab
          const logsTab = pageCtx.page
            .locator('.u-tab:has-text("Logs"), [data-tab="logs"]')
            .first();
          await logsTab.click();
          await pageCtx.page.waitForFunction(() => {
            const p = document.querySelector("#panelLogs");
            return p instanceof HTMLElement && !p.hidden;
          });
          const headers = await pageCtx.page.evaluate(() =>
            Array.from(document.querySelectorAll("#panelLogs th")).map((th) =>
              th.textContent?.trim(),
            ),
          );
          assert.deepEqual(headers, ["Source", "Target", "Credits", "Retention"]);
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
];
