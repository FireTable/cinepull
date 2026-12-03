import assert from "node:assert/strict";

import { openTier1Page } from "./_helpers.mjs";

export const feature = "F2";

export const tests = [
  {
    id: "T1-F02-01",
    feature,
    title: "Global window paste distills messy CJK share text and opens Active Stage",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, { path: "/" });
        try {
          const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
          const messyShare = `7.12 复制打开，看看【测试视频】 ${targetUrl}），快看！`;

          await pageCtx.page.evaluate(() => {
            if (document.activeElement instanceof HTMLElement) {
              document.activeElement.blur();
            }
          });

          await pageCtx.pasteText(messyShare);

          await pageCtx.page.waitForFunction(
            (expected) => {
              const input = document.querySelector("#urlInput");
              const stage = document.querySelector("#mediaStage");
              const ws = document.querySelector(".workspace");
              return (
                input instanceof HTMLInputElement &&
                input.value === expected &&
                stage instanceof HTMLElement &&
                !stage.hidden &&
                ws?.getAttribute("data-active") === "true"
              );
            },
            targetUrl,
            { timeout: 15_000 },
          );

          const state = await pageCtx.page.evaluate(() => {
            const input = document.querySelector("#urlInput");
            const glyph = document.querySelector("#platformGlyph");
            const platformsRow = document.querySelector("#platformsRow");
            const stage = document.querySelector("#mediaStage");
            const ws = document.querySelector(".workspace");
            return {
              inputValue: input instanceof HTMLInputElement ? input.value : "",
              glyphHidden: glyph instanceof HTMLElement ? glyph.hidden : true,
              platformsHidden: platformsRow instanceof HTMLElement ? platformsRow.hidden : false,
              stageHidden: stage instanceof HTMLElement ? stage.hidden : true,
              dataActive: ws?.getAttribute("data-active") || null,
            };
          });

          assert.equal(state.inputValue, targetUrl);
          assert.equal(
            state.glyphHidden,
            false,
            "#platformGlyph must be visible after distillation",
          );
          assert.equal(
            state.platformsHidden,
            true,
            "#platformsRow must be hidden when stage opens",
          );
          assert.equal(state.stageHidden, false, "#mediaStage must be visible");
          assert.equal(state.dataActive, "true", '.workspace must have data-active="true"');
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
    id: "T1-F02-02",
    feature,
    title: "Platform distillation & single monochrome SVG glyph per supported domain",
    async run(ctx) {
      const sampleIds = [
        "youtube-youtu-be-cjk-2",
        "bilibili-b23-wrapped-1",
        "douyin-messy-cjk-1",
        "tiktok-vm-share-1",
        "x-status-dot-1",
        "instagram-reel-1",
        "hls-m3u8-token-1",
      ];
      const selectedFixtures = sampleIds.map((id) => {
        const found = ctx.fixtures.shareTexts.find((item) => item.id === id);
        assert.ok(found, `Fixture ${id} not found in share-texts.mjs`);
        return found;
      });

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, { path: "/" });
        try {
          for (const fx of selectedFixtures) {
            await pageCtx.page.locator("#urlInput").fill(fx.raw);
            await pageCtx.page.waitForFunction(
              (expected) => {
                const input = document.querySelector("#urlInput");
                return input instanceof HTMLInputElement && input.value === expected;
              },
              fx.expectedCleanUrl,
              { timeout: 5_000 },
            );

            const ui = await pageCtx.page.evaluate(() => {
              const glyph = document.querySelector("#platformGlyph");
              const submit = document.querySelector("#submitBtn");
              const svg = glyph?.querySelector("svg");
              const glyphCs = glyph ? window.getComputedStyle(glyph) : null;
              const svgRect = svg ? svg.getBoundingClientRect() : null;
              return {
                glyphHidden: glyph instanceof HTMLElement ? glyph.hidden : true,
                svgCount: glyph ? glyph.querySelectorAll("svg").length : 0,
                glyphText: (glyph?.textContent || "").trim(),
                borderRadius: glyphCs?.borderRadius || "",
                svgWidth: svgRect?.width || 0,
                submitDisabled: submit instanceof HTMLButtonElement ? submit.disabled : true,
              };
            });

            assert.equal(ui.glyphHidden, false, `Expected #platformGlyph visible for ${fx.id}`);
            assert.equal(
              ui.svgCount,
              1,
              `Expected 1 monochrome SVG inside #platformGlyph for ${fx.id}`,
            );
            assert.equal(
              ui.glyphText,
              "",
              `Expected zero text label inside #platformGlyph for ${fx.id}`,
            );
            assert.ok(
              ui.svgWidth > 0 && ui.svgWidth <= 20,
              `Expected svg width <= 20px for ${fx.id}, got ${ui.svgWidth}`,
            );
            assert.notEqual(
              ui.borderRadius,
              "9999px",
              `Expected no capsule pill border-radius on glyph for ${fx.id}`,
            );
            assert.equal(ui.submitDisabled, false, `Expected #submitBtn enabled for ${fx.id}`);
          }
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
    id: "T1-F02-03",
    feature,
    title: "Idle command bar displays 6 monochrome platform icons (#platformsRow)",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, { path: "/" });
        try {
          const idleState = await pageCtx.page.evaluate(() => {
            const row = document.querySelector("#platformsRow");
            if (!(row instanceof HTMLElement)) {
              return { found: false };
            }
            const cs = window.getComputedStyle(row);
            const svgs = Array.from(row.querySelectorAll("svg"));
            return {
              found: true,
              hidden: row.hidden,
              display: cs.display,
              opacity: Number.parseFloat(cs.opacity),
              pointerEvents: cs.pointerEvents,
              svgCount: svgs.length,
              badgeCount: row.querySelectorAll('[class*="badge"], [class*="pill"]').length,
            };
          });

          assert.ok(idleState.found, "#platformsRow missing");
          assert.equal(idleState.hidden, false, "#platformsRow must be visible in idle state");
          assert.notEqual(
            idleState.display,
            "none",
            "#platformsRow must not have display:none in idle state",
          );
          assert.equal(
            idleState.svgCount,
            6,
            `Expected 6 monochrome platform SVGs, got ${idleState.svgCount}`,
          );
          assert.ok(
            idleState.opacity > 0.2 && idleState.opacity <= 0.65,
            `Unexpected idle row opacity: ${idleState.opacity}`,
          );
          assert.equal(
            idleState.pointerEvents,
            "none",
            "#platformsRow must have pointer-events: none",
          );
          assert.equal(idleState.badgeCount, 0, "Expected zero decorative badge/pill elements");

          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/watch/with-subs`);
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });

          const rowHiddenAfter = await pageCtx.page.evaluate(() => {
            const row = document.querySelector("#platformsRow");
            return row instanceof HTMLElement
              ? row.hidden || window.getComputedStyle(row).display === "none"
              : false;
          });
          assert.equal(rowHiddenAfter, true, "#platformsRow must hide once Active Stage opens");
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T1-F02-04",
    feature,
    title: "Plain non-URL text leaves submit disabled and ignores global paste",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, { path: "/" });
        try {
          await pageCtx.page.locator("#urlInput").fill("just some random text without url");
          const typedState = await pageCtx.page.evaluate(() => {
            const submit = document.querySelector("#submitBtn");
            const glyph = document.querySelector("#platformGlyph");
            const stage = document.querySelector("#mediaStage");
            return {
              submitDisabled: submit instanceof HTMLButtonElement ? submit.disabled : false,
              glyphHidden: glyph instanceof HTMLElement ? glyph.hidden : false,
              stageHidden: stage instanceof HTMLElement ? stage.hidden : false,
            };
          });
          assert.equal(
            typedState.submitDisabled,
            true,
            "Submit button must remain disabled for non-URL input",
          );
          assert.equal(
            typedState.glyphHidden,
            true,
            "Platform glyph must remain hidden for non-URL input",
          );
          assert.equal(typedState.stageHidden, true, "Stage must remain hidden for non-URL input");

          await pageCtx.page.locator("#urlInput").fill("");
          await pageCtx.page.evaluate(() => {
            if (document.activeElement instanceof HTMLElement) {
              document.activeElement.blur();
            }
          });
          await pageCtx.pasteText("纯中文无链接文案");
          await pageCtx.page.waitForTimeout(200);

          const pastedState = await pageCtx.page.evaluate(() => {
            const input = document.querySelector("#urlInput");
            const stage = document.querySelector("#mediaStage");
            const ws = document.querySelector(".workspace");
            return {
              inputValue: input instanceof HTMLInputElement ? input.value : "",
              stageHidden: stage instanceof HTMLElement ? stage.hidden : false,
              dataActive: ws?.getAttribute("data-active"),
            };
          });
          assert.equal(
            pastedState.inputValue,
            "",
            "Global paste of non-URL text must not populate #urlInput",
          );
          assert.equal(
            pastedState.stageHidden,
            true,
            "Global paste of non-URL text must not open stage",
          );
          assert.equal(pastedState.dataActive, "false", "Workspace must remain inactive");
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T1-F02-05",
    feature,
    title: "Global paste is suppressed when #accountDialog is open",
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

          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/watch/with-subs`);
          await pageCtx.page.waitForTimeout(200);

          const after = await pageCtx.page.evaluate(() => {
            const input = document.querySelector("#urlInput");
            const stage = document.querySelector("#mediaStage");
            const dlg = document.querySelector("#accountDialog");
            return {
              inputValue: input instanceof HTMLInputElement ? input.value : "",
              stageHidden: stage instanceof HTMLElement ? stage.hidden : false,
              dialogOpen: dlg instanceof HTMLDialogElement ? dlg.open : false,
            };
          });
          assert.equal(
            after.inputValue,
            "",
            "Global paste must be ignored while #accountDialog is open",
          );
          assert.equal(
            after.stageHidden,
            true,
            "#mediaStage must stay hidden while dialog is open",
          );
          assert.equal(after.dialogOpen, true, "#accountDialog must remain open");
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T1-F02-06",
    feature,
    title: "POST /api/probe distills raw messy share text server-side",
    async run(ctx) {
      const client = ctx.http.createClient();
      const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
      const raw = `【B站分享】\n${targetUrl}）。\n#tag`;

      const res = await client.post("/api/probe", {
        url: raw,
        ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
      });
      assert.equal(res.status, 200, `Expected 200 from /api/probe, got ${res.status}: ${res.text}`);
      assert.equal(
        res.data?.cleanUrl,
        targetUrl,
        `Expected cleanUrl=${targetUrl}, got ${res.data?.cleanUrl}`,
      );
      assert.ok(
        typeof res.data?.title === "string" && res.data.title.length > 0,
        "Expected non-empty title",
      );
      assert.ok(
        Array.isArray(res.data?.options?.video) && res.data.options.video.length > 0,
        "Expected non-empty options.video",
      );
    },
  },
];
