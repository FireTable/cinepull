import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { makeScratchDir, openTier4Page, waitForStageOpen } from "./_helpers.mjs";

export const tests = [
  {
    id: "T4-02",
    feature: "T4",
    tags: ["F2", "F6", "F13", "F14", "F15", "F16"],
    title: "Mobile (390x844) zh-CN dark mode global paste and 0-credit Markdown transcript",
    async run(ctx) {
      const scratchDir = makeScratchDir(ctx);
      const savedMdPath = path.join(scratchDir, `t4-02-transcript-${Date.now()}.md`);
      let browser = null;
      let pageCtx = null;

      try {
        browser = await ctx.browser.launchBrowser();
        pageCtx = await openTier4Page(ctx, browser, {
          path: "/?lang=zh-CN&theme=dark",
          viewport: { width: 390, height: 844 },
          colorScheme: "dark",
          locale: "zh-CN",
        });

        const bootState = await pageCtx.page.evaluate(() => {
          const meta = document.querySelector('meta[name="color-scheme"]');
          const h1 = document.querySelector("h1");
          const h1Cs = h1 instanceof HTMLElement ? window.getComputedStyle(h1) : null;
          const bodyBg = window.getComputedStyle(document.body).backgroundColor;
          return {
            metaContent: meta?.getAttribute("content") || "",
            lang: document.documentElement.lang,
            h1Text: (h1?.textContent || "").trim(),
            h1Font: h1Cs?.fontFamily || "",
            h1Weight: h1Cs?.fontWeight || "",
            bodyBg,
          };
        });
        assert.equal(
          bootState.metaContent,
          "dark",
          'Expected <meta name="color-scheme" content="dark">',
        );
        assert.equal(bootState.lang, "zh-CN", 'Expected <html lang="zh-CN">');
        assert.equal(
          bootState.h1Text,
          "一贴即下。",
          `Unexpected zh-CN hero heading: "${bootState.h1Text}"`,
        );
        assert.ok(
          bootState.h1Font.includes("Noto Serif SC"),
          `Expected Noto Serif SC for zh-CN h1, got ${bootState.h1Font}`,
        );
        assert.equal(
          bootState.h1Weight,
          "600",
          `Expected zh-CN h1 weight 600, got ${bootState.h1Weight}`,
        );
        assert.match(
          bootState.bodyBg,
          /rgb\(10,\s*10,\s*14\)|rgba\(10,\s*10,\s*14/,
          `Expected dark body background, got ${bootState.bodyBg}`,
        );

        await pageCtx.page.waitForTimeout(100);
        const silkMobile = await pageCtx.page.evaluate(() => {
          const canvas = document.querySelector("#silkCanvas");
          if (!(canvas instanceof HTMLCanvasElement)) return { found: false };
          const cs = window.getComputedStyle(canvas);
          const rect = canvas.getBoundingClientRect();
          const c2d = canvas.getContext("2d");
          let nonZeroPixels = 0;
          if (c2d && canvas.width > 0 && canvas.height > 0) {
            const data = c2d.getImageData(
              0,
              0,
              Math.min(200, canvas.width),
              Math.min(200, canvas.height),
            ).data;
            for (let i = 3; i < data.length; i += 4) {
              if (data[i] > 0) nonZeroPixels += 1;
            }
          }
          return {
            found: true,
            position: cs.position,
            pointerEvents: cs.pointerEvents,
            ariaHidden: canvas.getAttribute("aria-hidden"),
            width: canvas.width,
            height: canvas.height,
            dprRatio: rect.width > 0 ? canvas.width / rect.width : 0,
            nonZeroPixels,
          };
        });
        assert.equal(silkMobile.found, true, "#silkCanvas missing in mobile zh-CN view");
        assert.equal(silkMobile.position, "fixed");
        assert.equal(silkMobile.pointerEvents, "none");
        assert.equal(silkMobile.ariaHidden, "true");
        assert.ok(
          silkMobile.width > 0 && silkMobile.height > 0,
          `Expected #silkCanvas dimensions > 0, got ${silkMobile.width}x${silkMobile.height}`,
        );
        assert.ok(
          silkMobile.dprRatio > 0 && silkMobile.dprRatio <= 2.05,
          `Expected #silkCanvas DPR <= 2, got ${silkMobile.dprRatio}`,
        );
        assert.ok(
          silkMobile.nonZeroPixels > 50,
          `Expected non-blank #silkCanvas pixels, got ${silkMobile.nonZeroPixels}`,
        );

        const cleanUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
        const douyinShare = `4.82 复制打开抖音，看看【Cinepull 字幕测试】 ${cleanUrl} 复制此链接，打开Dou音搜索！`;

        await pageCtx.page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
        });
        await pageCtx.pasteText(douyinShare);
        await waitForStageOpen(pageCtx);

        const activeValue = await pageCtx.page.evaluate(() => {
          const input = document.querySelector("#urlInput");
          return input instanceof HTMLInputElement ? input.value : "";
        });
        assert.equal(activeValue, cleanUrl, "Expected distilled URL in #urlInput");

        await pageCtx.assertNoHorizontalOverflow();
        await pageCtx.assertMobileSingleScreenFit(844);

        const mobileLayout = await pageCtx.page.evaluate(() => {
          const hero = document.querySelector(".hero-head");
          const platforms = document.querySelector("#platformsRow");
          const stage = document.querySelector("#mediaStage");
          return {
            heroDisplay: hero instanceof HTMLElement ? window.getComputedStyle(hero).display : "",
            platformsDisplay:
              platforms instanceof HTMLElement ? window.getComputedStyle(platforms).display : "",
            stageCols:
              stage instanceof HTMLElement
                ? window.getComputedStyle(stage).gridTemplateColumns
                : "",
          };
        });
        assert.equal(
          mobileLayout.heroDisplay,
          "none",
          ".hero-head must hide on mobile active view",
        );
        assert.equal(
          mobileLayout.platformsDisplay,
          "none",
          "#platformsRow must hide on mobile active view",
        );
        assert.ok(
          !mobileLayout.stageCols.trim().includes(" "),
          `Mobile stage must collapse to 1 column, got "${mobileLayout.stageCols}"`,
        );

        const textTab = pageCtx.page
          .locator('.mode-tab[data-mode="text"], .mode-tab:has-text("字幕稿")')
          .first();
        await textTab.click();
        await pageCtx.page.waitForFunction(() => {
          const tab = document.querySelector('.mode-tab[data-mode="text"]');
          return tab instanceof HTMLElement && tab.getAttribute("aria-selected") === "true";
        });

        const textModeMeta = await pageCtx.page.evaluate(() => ({
          source: document.querySelector("#stageSource")?.textContent?.trim() || "",
          ctaLeft: document.querySelector("#ctaLeft")?.textContent?.trim() || "",
        }));
        assert.ok(
          textModeMeta.source.includes("0 点额度"),
          `Expected "0 点额度" in #stageSource, got "${textModeMeta.source}"`,
        );
        assert.ok(
          textModeMeta.ctaLeft.includes("Markdown"),
          `Expected Markdown in #ctaLeft, got "${textModeMeta.ctaLeft}"`,
        );

        await pageCtx.assertNoHorizontalOverflow();
        await pageCtx.assertMobileSingleScreenFit(844);

        const [transcriptRes, download] = await Promise.all([
          pageCtx.page.waitForResponse(
            (res) => res.url().includes("/api/transcript") && res.request().method() === "POST",
            { timeout: 20_000 },
          ),
          pageCtx.page.waitForEvent("download", { timeout: 20_000 }),
          pageCtx.page.locator("#pullCta").click(),
        ]);
        assert.equal(
          transcriptRes.status(),
          200,
          `Expected 200 from POST /api/transcript, got ${transcriptRes.status()}`,
        );

        await download.saveAs(savedMdPath);
        const mdContent = fs.readFileSync(savedMdPath, "utf8");
        assert.ok(mdContent.trim().length > 0, "Downloaded Markdown transcript must be non-empty");
        assert.ok(!mdContent.includes("WEBVTT"), "Markdown transcript must strip WEBVTT header");
        assert.ok(!mdContent.includes("-->"), "Markdown transcript must strip VTT timing arrows");
        assert.ok(
          mdContent.includes("Cinepull") || mdContent.includes("欢迎使用"),
          `Expected fixture cue text inside Markdown transcript, got: ${mdContent}`,
        );

        await pageCtx.context.grantPermissions(["clipboard-read", "clipboard-write"]);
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
          copyToast.btn.includes("下载直链已复制") ||
            copyToast.btn.includes("Direct link copied") ||
            copyToast.btn.includes("已复制") ||
            copyToast.btn.includes("Copied") ||
            copyToast.expiry.includes("下载直链已复制") ||
            copyToast.expiry.includes("Direct link copied") ||
            copyToast.expiry.includes("已复制") ||
            copyToast.expiry.includes("Copied"),
          `Expected Chinese copy toast, got btn="${copyToast.btn}", expiry="${copyToast.expiry}"`,
        );

        await pageCtx.page.locator("#clearBtn").click();
        await pageCtx.page.waitForFunction(() => {
          const stage = document.querySelector("#mediaStage");
          const input = document.querySelector("#urlInput");
          const platforms = document.querySelector("#platformsRow");
          return (
            stage instanceof HTMLElement &&
            stage.hidden &&
            input instanceof HTMLInputElement &&
            input.value === "" &&
            platforms instanceof HTMLElement &&
            !platforms.hidden
          );
        });

        // Verify F13 prefers-reduced-motion: reduce static #silkCanvas fallback
        const reducedPageCtx = await openTier4Page(ctx, browser, {
          path: "/?lang=zh-CN&theme=dark",
          viewport: { width: 390, height: 844 },
          colorScheme: "dark",
          reducedMotion: "reduce",
          locale: "zh-CN",
        });
        try {
          await reducedPageCtx.page.waitForTimeout(100);
          const reducedSnap1 = await reducedPageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            if (!(canvas instanceof HTMLCanvasElement)) return null;
            const rect = canvas.getBoundingClientRect();
            const c2d = canvas.getContext("2d");
            let alpha = 0;
            if (c2d && canvas.width > 0 && canvas.height > 0) {
              const data = c2d.getImageData(
                0,
                0,
                Math.min(200, canvas.width),
                Math.min(200, canvas.height),
              ).data;
              for (let i = 3; i < data.length; i += 4) alpha += data[i];
            }
            return {
              width: canvas.width,
              height: canvas.height,
              dprRatio: rect.width > 0 ? canvas.width / rect.width : 0,
              alpha,
              url: canvas.toDataURL(),
            };
          });
          assert.ok(
            reducedSnap1 &&
              reducedSnap1.width > 0 &&
              reducedSnap1.height > 0 &&
              reducedSnap1.alpha > 0,
            "Reduced-motion #silkCanvas must draw 1 static non-blank frame",
          );
          assert.ok(
            reducedSnap1.dprRatio > 0 && reducedSnap1.dprRatio <= 2.05,
            `Expected reduced-motion DPR <= 2, got ${reducedSnap1.dprRatio}`,
          );
          await reducedPageCtx.page.waitForTimeout(300);
          const reducedSnap2 = await reducedPageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            return canvas instanceof HTMLCanvasElement ? canvas.toDataURL() : "";
          });
          assert.equal(
            reducedSnap2,
            reducedSnap1.url,
            "Reduced-motion #silkCanvas must remain static without rAF drift",
          );
          assert.deepEqual(reducedPageCtx.consoleErrors, []);
          assert.deepEqual(reducedPageCtx.pageErrors, []);
        } finally {
          await reducedPageCtx.close();
        }

        assert.deepEqual(
          pageCtx.consoleErrors,
          [],
          `Console errors: ${pageCtx.consoleErrors.join("; ")}`,
        );
        assert.deepEqual(pageCtx.pageErrors, [], `Page errors: ${pageCtx.pageErrors.join("; ")}`);
      } finally {
        fs.rmSync(savedMdPath, { force: true });
        if (pageCtx) await pageCtx.close().catch(() => {});
        if (browser) await browser.close().catch(() => {});
      }
    },
  },
];
