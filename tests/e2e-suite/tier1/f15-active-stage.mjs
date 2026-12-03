import assert from "node:assert/strict";

import { openTier1Page, resetGuestQuotaForTest } from "./_helpers.mjs";

export const feature = "F15";

async function openWatchStage(pageCtx, fixtureBaseUrl) {
  await pageCtx.pasteText(`${fixtureBaseUrl}/watch/with-subs`);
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
    id: "T1-F15-01",
    feature,
    title: "Left column negative constraints: ONLY 16:9 thumbnail + bottom-right duration",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
          viewport: { width: 1440, height: 900 },
        });
        try {
          await openWatchStage(pageCtx, ctx.fixture.baseUrl);
          const left = await pageCtx.page.evaluate(() => {
            const col = document.querySelector(".preview-col");
            const thumbWrap = col?.querySelector(".thumb-wrap");
            const dur = col?.querySelector("#stageDuration");
            if (!col || !thumbWrap || !dur) return { valid: false };
            const thumbRect = thumbWrap.getBoundingClientRect();
            const durRect = dur.getBoundingClientRect();
            const ratio = thumbRect.width / Math.max(1, thumbRect.height);
            return {
              valid: true,
              ratio,
              colText: (col.textContent || "").replace(/\s+/g, " ").trim(),
              durText: (dur.textContent || "").replace(/\s+/g, " ").trim(),
              durBottomDist: Math.abs(thumbRect.bottom - durRect.bottom),
              durRightDist: Math.abs(thumbRect.right - durRect.right),
              durInside: durRect.left >= thumbRect.left && durRect.top >= thumbRect.top,
            };
          });

          assert.equal(left.valid, true, ".preview-col, .thumb-wrap, or #stageDuration missing");
          assert.ok(
            Math.abs(left.ratio - 16 / 9) < 0.05,
            `Expected 16:9 thumbnail aspect ratio (~1.778), got ${left.ratio}`,
          );
          assert.ok(left.durText.length > 0, "Expected non-empty #stageDuration");
          assert.equal(
            left.colText,
            left.durText,
            `.preview-col must contain ONLY #stageDuration text, found "${left.colText}"`,
          );
          assert.equal(left.durInside, true, "#stageDuration must sit inside .thumb-wrap");
          assert.ok(
            left.durBottomDist <= 24 && left.durRightDist <= 24,
            "#stageDuration must sit at bottom-right",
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
    id: "T1-F15-02",
    feature,
    title: "Right column metadata & negative constraints (no 4K 60fps, no dots, no pills)",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await openWatchStage(pageCtx, ctx.fixture.baseUrl);
          const right = await pageCtx.page.evaluate(() => {
            const title = document.querySelector("#stageTitle")?.textContent?.trim() || "";
            const source = document.querySelector("#stageSource")?.textContent?.trim() || "";
            const stageText = document.querySelector("#mediaStage")?.textContent || "";
            const pills = Array.from(document.querySelectorAll("#mediaStage *, .topbar *")).filter(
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
            const dots = document.querySelectorAll(".notif-dot, .status-dot, [data-dot]");
            return { title, source, stageText, pillCount: pills.length, dotCount: dots.length };
          });

          assert.ok(right.title.length > 0, "#stageTitle must be non-empty");
          assert.match(
            right.source,
            /^.+ · .+ · \d+ (Credits|点额度)$/,
            `#stageSource must match "<author> · <size> · <cost> Credits", got "${right.source}"`,
          );
          assert.ok(!right.stageText.includes("4K 60fps"), "Stage must never contain '4K 60fps'");
          assert.equal(right.dotCount, 0, "Expected 0 notification/status dots");
          assert.equal(right.pillCount, 0, "Expected 0 decorative capsule pills");
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
      }
    },
  },
  {
    id: "T1-F15-03",
    feature,
    title: "Mode tabs auto-pick best option; Transcript mode shows 0 Credits",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await openWatchStage(pageCtx, ctx.fixture.baseUrl);

          const audioTab = pageCtx.page
            .locator('.mode-tab[data-mode="audio"], .mode-tab:has-text("Audio only")')
            .first();
          await audioTab.click();
          const audioState = await pageCtx.page.evaluate(() => ({
            selected: document
              .querySelector('.mode-tab[aria-selected="true"]')
              ?.textContent?.trim(),
            qBtn: document.querySelector("#qualityToggleBtn")?.textContent?.trim(),
            ctaLeft: document.querySelector("#ctaLeft")?.textContent?.trim(),
          }));
          assert.equal(audioState.selected, "Audio only");
          assert.ok(
            audioState.qBtn && audioState.qBtn.length > 0,
            "Quality button must update for audio mode",
          );
          assert.ok(
            audioState.ctaLeft?.includes("Download"),
            `Expected Download CTA in audio mode, got "${audioState.ctaLeft}"`,
          );

          const textTab = pageCtx.page
            .locator('.mode-tab[data-mode="text"], .mode-tab:has-text("Transcript")')
            .first();
          await textTab.click();
          const textState = await pageCtx.page.evaluate(() => ({
            selected: document
              .querySelector('.mode-tab[aria-selected="true"]')
              ?.textContent?.trim(),
            source: document.querySelector("#stageSource")?.textContent?.trim(),
            ctaLeft: document.querySelector("#ctaLeft")?.textContent?.trim(),
          }));
          assert.equal(textState.selected, "Transcript");
          assert.ok(
            textState.source?.includes("0 Credits") || textState.source?.includes("0 点额度"),
            `Expected 0 Credits in Transcript #stageSource, got "${textState.source}"`,
          );
          assert.ok(
            textState.ctaLeft?.includes("Markdown"),
            `Expected Markdown CTA in Transcript mode, got "${textState.ctaLeft}"`,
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
    id: "T1-F15-04",
    feature,
    title: "Inline quality drawer toggle & radio selection",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/hls/master.m3u8`);
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });

          await pageCtx.page.locator("#qualityToggleBtn").click();
          const opened = await pageCtx.page.evaluate(() => ({
            expanded: document.querySelector("#qualityToggleBtn")?.getAttribute("aria-expanded"),
            drawerHidden: document.querySelector("#qualityDrawer")?.hidden,
            rows: document.querySelectorAll("#qualityDrawer .q-row[role='radio']").length,
          }));
          assert.equal(opened.expanded, "true");
          assert.equal(opened.drawerHidden, false);
          assert.ok(opened.rows >= 2, `Expected >= 2 quality radio rows, got ${opened.rows}`);

          const secondRow = pageCtx.page.locator("#qualityDrawer .q-row[role='radio']").nth(1);
          const secondText = (await secondRow.textContent()) || "";
          await secondRow.click();

          const afterPick = await pageCtx.page.evaluate(() => ({
            expanded: document.querySelector("#qualityToggleBtn")?.getAttribute("aria-expanded"),
            drawerHidden: document.querySelector("#qualityDrawer")?.hidden,
            checkedSecond: document
              .querySelectorAll("#qualityDrawer .q-row[role='radio']")[1]
              ?.getAttribute("aria-checked"),
            qBtnText: document.querySelector("#qualityToggleBtn")?.textContent?.trim(),
            ctaLeft: document.querySelector("#ctaLeft")?.textContent?.trim(),
          }));

          assert.equal(afterPick.expanded, "false", "Drawer must collapse after selecting quality");
          assert.equal(afterPick.drawerHidden, true);
          assert.equal(afterPick.checkedSecond, "true", "Selected row must have aria-checked=true");
          assert.ok(
            secondText.includes((afterPick.qBtnText || "").replace("▾", "").trim()),
            `Quality toggle "${afterPick.qBtnText}" should reflect selected row "${secondText}"`,
          );
          assert.ok(
            afterPick.ctaLeft?.includes("Download"),
            `Expected CTA update, got "${afterPick.ctaLeft}"`,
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
    id: "T1-F15-05",
    feature,
    title: "Single dominant #pullCta oklab gradient & NO thin bottom progress bar",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/media/slow-720p.mp4?delayMs=30`);
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });

          // Ensure 720p is selected so guest in PUBLIC_MODE=true can pull cleanly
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
            return (
              cta?.getAttribute("data-state") === "pulling" ||
              cta?.getAttribute("data-state") === "done"
            );
          });

          const duringOrDone = await pageCtx.page.evaluate(() => {
            const cta = document.querySelector("#pullCta");
            const wash = document.querySelector(".cta-wash");
            const left = document.querySelector("#ctaLeft");
            const right = document.querySelector("#ctaRight");
            const bottomBar = document.querySelector(
              ".progress-bar, progress, [role='progressbar']",
            );
            const washBg = wash ? window.getComputedStyle(wash).backgroundImage : "";
            return {
              state: cta?.getAttribute("data-state"),
              washBg,
              leftText: left?.textContent?.trim() || "",
              rightText: right?.textContent?.trim() || "",
              hasBottomBar: Boolean(bottomBar),
            };
          });
          assert.equal(
            duringOrDone.hasBottomBar,
            false,
            "Must NOT render a thin bottom progress bar",
          );
          if (duringOrDone.state === "pulling") {
            assert.ok(
              duringOrDone.washBg.includes("oklab"),
              `Expected oklab gradient on .cta-wash, got "${duringOrDone.washBg}"`,
            );
            assert.ok(
              duringOrDone.leftText.includes("Pulling") ||
                duringOrDone.leftText.includes("正在拉取"),
              `Expected Pulling status in #ctaLeft, got "${duringOrDone.leftText}"`,
            );
            assert.match(
              duringOrDone.rightText,
              /\d+%/,
              `Expected percentage in #ctaRight, got "${duringOrDone.rightText}"`,
            );
          }

          await pageCtx.page.waitForFunction(
            () => document.querySelector("#pullCta")?.getAttribute("data-state") === "done",
            null,
            { timeout: 25_000 },
          );
          const doneState = await pageCtx.page.evaluate(() => {
            const cta = document.querySelector("#pullCta");
            const left = document.querySelector("#ctaLeft");
            return {
              state: cta?.getAttribute("data-state"),
              bg: cta ? window.getComputedStyle(cta).backgroundColor : "",
              leftText: left?.textContent?.trim() || "",
            };
          });
          assert.equal(doneState.state, "done");
          assert.ok(
            doneState.leftText.includes("Save") || doneState.leftText.includes("保存到本地"),
          );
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
    id: "T1-F15-06",
    feature,
    title: "TTL footer, Copy link toast & Delete resets stage",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier1Page(ctx, browser, {
          path: "/?lang=en",
        });
        try {
          await pageCtx.context.grantPermissions(["clipboard-read", "clipboard-write"]);
          await pageCtx.pasteText(
            `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f15_foot=${Date.now()}`,
          );
          await pageCtx.page.waitForFunction(() => {
            const stage = document.querySelector("#mediaStage");
            return stage instanceof HTMLElement && !stage.hidden;
          });

          await pageCtx.page.locator("#pullCta").click();
          await pageCtx.page.waitForFunction(
            () => document.querySelector("#pullCta")?.getAttribute("data-state") === "done",
            null,
            { timeout: 25_000 },
          );

          const expiry = await pageCtx.page.locator("#expiryText").textContent();
          assert.match(
            String(expiry || ""),
            /\d+h\s*\d+m/,
            `Expected TTL countdown in #expiryText, got "${expiry}"`,
          );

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
            `Expected copy toast label, got btn="${copyToast.btn}", expiry="${copyToast.expiry}"`,
          );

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

          const resetState = await pageCtx.page.evaluate(() => ({
            platformsHidden: document.querySelector("#platformsRow")?.hidden,
            inputValue: document.querySelector("#urlInput")?.value,
            activeId: document.activeElement?.id,
          }));
          assert.equal(
            resetState.platformsHidden,
            false,
            "#platformsRow must reappear after Delete",
          );
          assert.equal(resetState.inputValue, "", "#urlInput must be cleared after Delete");
          assert.equal(
            resetState.activeId,
            "urlInput",
            "Focus must return to #urlInput after Delete",
          );
        } finally {
          await pageCtx.close();
        }
      } finally {
        await browser.close();
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
];
