import assert from "node:assert/strict";

import { getErrorCode, openTier2Page } from "./_helpers.mjs";

export const feature = "F2";

export const tests = [
  {
    id: "T2-F02-01",
    feature,
    title: "Full 30-fixture SHARE_TEXT_FIXTURES and 7 INVALID_SHARE_TEXT_FIXTURES boundary sweep",
    async run(ctx) {
      assert.equal(ctx.fixtures.shareTexts.length, 30, "Expected 30 SHARE_TEXT_FIXTURES");
      assert.equal(
        ctx.fixtures.invalidShareTexts.length,
        7,
        "Expected 7 INVALID_SHARE_TEXT_FIXTURES",
      );

      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, { path: "/" });
        try {
          for (const fx of ctx.fixtures.shareTexts) {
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
              const submit = document.querySelector("#submitBtn");
              const glyph = document.querySelector("#platformGlyph");
              return {
                submitDisabled: submit instanceof HTMLButtonElement ? submit.disabled : true,
                glyphHidden: glyph instanceof HTMLElement ? glyph.hidden : true,
                svgCount: glyph ? glyph.querySelectorAll("svg").length : 0,
              };
            });
            assert.equal(ui.submitDisabled, false, `Expected #submitBtn enabled for ${fx.id}`);
            assert.equal(ui.glyphHidden, false, `Expected #platformGlyph visible for ${fx.id}`);
            assert.equal(ui.svgCount, 1, `Expected 1 SVG glyph for ${fx.id}`);
          }

          for (const inv of ctx.fixtures.invalidShareTexts) {
            await pageCtx.page.locator("#urlInput").fill(inv.raw);
            await pageCtx.page.waitForTimeout(50);

            const ui = await pageCtx.page.evaluate(() => {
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
              ui.submitDisabled,
              true,
              `Expected #submitBtn disabled for invalid fixture ${inv.id}`,
            );
            assert.equal(
              ui.glyphHidden,
              true,
              `Expected #platformGlyph hidden for invalid fixture ${inv.id}`,
            );
            assert.equal(
              ui.stageHidden,
              true,
              `Expected #mediaStage hidden for invalid fixture ${inv.id}`,
            );

            const apiRes = await client.post("/api/probe", { url: inv.raw, ...turnstile });
            assert.ok(
              apiRes.status === 400 || apiRes.status === 403,
              `Expected 400 or 403 on POST /api/probe for ${inv.id}, got ${apiRes.status}: ${apiRes.text}`,
            );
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
    id: "T2-F02-02",
    feature,
    title: "Trailing CJK/ASCII punctuation and balanced vs unbalanced parens boundary",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const cases = [
        {
          raw: `【看】 ${ctx.fixture.baseUrl}/watch/with-subs?q=(1))）】。！？`,
          expected: `${ctx.fixture.baseUrl}/watch/with-subs?q=(1)`,
        },
        {
          raw: `${ctx.fixture.baseUrl}/watch/with-subs，；：」》】`,
          expected: `${ctx.fixture.baseUrl}/watch/with-subs`,
        },
      ];

      for (const c of cases) {
        const res = await client.post("/api/probe", { url: c.raw, ...turnstile });
        assert.equal(
          res.status,
          200,
          `Expected 200 probing "${c.raw}", got ${res.status}: ${res.text}`,
        );
        assert.equal(
          res.data?.cleanUrl,
          c.expected,
          `Expected cleanUrl="${c.expected}", got "${res.data?.cleanUrl}"`,
        );
      }

      const browser = await ctx.browser.launchBrowser();
      try {
        for (const c of cases) {
          const pageCtx = await openTier2Page(ctx, browser, { path: "/" });
          try {
            await pageCtx.page.evaluate(() => {
              if (document.activeElement instanceof HTMLElement) {
                document.activeElement.blur();
              }
            });
            await pageCtx.pasteText(c.raw);
            await pageCtx.page.waitForFunction(
              (expected) => {
                const input = document.querySelector("#urlInput");
                const stage = document.querySelector("#mediaStage");
                return (
                  input instanceof HTMLInputElement &&
                  input.value === expected &&
                  stage instanceof HTMLElement &&
                  !stage.hidden
                );
              },
              c.expected,
              { timeout: 15_000 },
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
  {
    id: "T2-F02-03",
    feature,
    title: "Global paste suppressed when #accountDialog is open and #authEmail is focused",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, { path: "/" });
        try {
          let probeRequests = 0;
          pageCtx.page.on("request", (req) => {
            if (req.url().includes("/api/probe") && req.method() === "POST") {
              probeRequests += 1;
            }
          });

          await pageCtx.page.locator("#authNavBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && dlg.open;
          });

          const hasAuthEmail = await pageCtx.page.locator("#authEmail").count();
          const targetSelector = hasAuthEmail > 0 ? "#authEmail" : "#accountDialog";
          await pageCtx.pasteText(`${ctx.fixture.baseUrl}/watch/with-subs`, targetSelector);
          await pageCtx.page.waitForTimeout(250);

          const state = await pageCtx.page.evaluate(() => {
            const input = document.querySelector("#urlInput");
            const stage = document.querySelector("#mediaStage");
            const dlg = document.querySelector("#accountDialog");
            return {
              inputValue: input instanceof HTMLInputElement ? input.value : "",
              stageHidden: stage instanceof HTMLElement ? stage.hidden : false,
              dialogOpen: dlg instanceof HTMLDialogElement ? dlg.open : false,
            };
          });

          assert.equal(state.inputValue, "", "#urlInput must remain empty");
          assert.equal(state.stageHidden, true, "#mediaStage must remain hidden");
          assert.equal(state.dialogOpen, true, "#accountDialog must remain open");
          assert.equal(
            probeRequests,
            0,
            `Expected 0 POST /api/probe requests, got ${probeRequests}`,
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
    id: "T2-F02-04",
    feature,
    title:
      "Global paste suppressed when #urlInput is focused (single POST /api/probe, no duplicate)",
    async run(ctx) {
      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, { path: "/" });
        try {
          let probeRequests = 0;
          pageCtx.page.on("request", (req) => {
            if (req.url().includes("/api/probe") && req.method() === "POST") {
              probeRequests += 1;
            }
          });

          const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
          await pageCtx.pasteText(`分享 ${targetUrl}！`, "#urlInput");

          await pageCtx.page.waitForFunction(
            (expected) => {
              const input = document.querySelector("#urlInput");
              const stage = document.querySelector("#mediaStage");
              return (
                input instanceof HTMLInputElement &&
                input.value === expected &&
                stage instanceof HTMLElement &&
                !stage.hidden
              );
            },
            targetUrl,
            { timeout: 15_000 },
          );
          await pageCtx.page.waitForTimeout(250);

          assert.equal(
            probeRequests,
            1,
            `Expected exactly 1 POST /api/probe request when pasting into focused #urlInput, got ${probeRequests}`,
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
    id: "T2-F02-05",
    feature,
    title: "4KB noisy share text with valid URL vs 4KB pure noise without URL",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
      const cjkNoise = "测试分享文案🎬🔥".repeat(220);
      const validPayload = `${cjkNoise} ${targetUrl} ${cjkNoise}`;
      const pureNoise = "无链接纯噪声文本🎬✨".repeat(410);
      assert.ok(validPayload.length > 2048, "validPayload must exceed 2KB");
      assert.ok(pureNoise.length > 2048, "pureNoise must exceed 2KB");

      const okRes = await client.post("/api/probe", { url: validPayload, ...turnstile });
      assert.equal(
        okRes.status,
        200,
        `Expected 200 on 4KB noisy share text, got ${okRes.status}: ${okRes.text}`,
      );
      assert.equal(okRes.data?.cleanUrl, targetUrl);

      const badRes = await client.post("/api/probe", { url: pureNoise, ...turnstile });
      assert.equal(
        badRes.status,
        400,
        `Expected 400 on 4KB pure noise, got ${badRes.status}: ${badRes.text}`,
      );
      assert.ok(
        ["INVALID_URL", "BAD_REQUEST"].includes(getErrorCode(badRes)),
        `Expected INVALID_URL or BAD_REQUEST, got ${badRes.text}`,
      );

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, { path: "/" });
        try {
          await pageCtx.page.locator("#urlInput").fill(pureNoise);
          const noiseUi = await pageCtx.page.evaluate(() => {
            const submit = document.querySelector("#submitBtn");
            const stage = document.querySelector("#mediaStage");
            return {
              submitDisabled: submit instanceof HTMLButtonElement ? submit.disabled : false,
              stageHidden: stage instanceof HTMLElement ? stage.hidden : false,
            };
          });
          assert.equal(
            noiseUi.submitDisabled,
            true,
            "Pure 4KB noise must keep #submitBtn disabled",
          );
          assert.equal(noiseUi.stageHidden, true, "Pure 4KB noise must keep #mediaStage hidden");

          await pageCtx.page.locator("#urlInput").fill("");
          await pageCtx.page.evaluate(() => {
            if (document.activeElement instanceof HTMLElement) {
              document.activeElement.blur();
            }
          });
          await pageCtx.pasteText(validPayload);
          await pageCtx.page.waitForFunction(
            (expected) => {
              const input = document.querySelector("#urlInput");
              const stage = document.querySelector("#mediaStage");
              return (
                input instanceof HTMLInputElement &&
                input.value === expected &&
                stage instanceof HTMLElement &&
                !stage.hidden
              );
            },
            targetUrl,
            { timeout: 15_000 },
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
    id: "T2-F02-06",
    feature,
    title: "Embedded non-HTTP schemes (javascript:, data:, file://) never trigger probe",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const badPayloads = [
        "javascript:alert(document.cookie)",
        "data:text/html;base64,PGgxPkZha2U8L2gxPg==",
        "file:///etc/passwd",
      ];

      for (const payload of badPayloads) {
        const res = await client.post("/api/probe", { url: payload, ...turnstile });
        assert.ok(
          res.status === 400 || res.status === 403,
          `Expected 400/403 for "${payload}", got ${res.status}: ${res.text}`,
        );
      }

      const validUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
      const mixedPayload = `note file:///etc/passwd or ${validUrl}`;
      const mixedRes = await client.post("/api/probe", { url: mixedPayload, ...turnstile });
      assert.equal(
        mixedRes.status,
        200,
        `Expected 200 extracting valid URL from mixed payload, got ${mixedRes.status}: ${mixedRes.text}`,
      );
      assert.equal(mixedRes.data?.cleanUrl, validUrl);

      const browser = await ctx.browser.launchBrowser();
      try {
        const pageCtx = await openTier2Page(ctx, browser, { path: "/" });
        try {
          for (const payload of badPayloads) {
            await pageCtx.page.evaluate(() => {
              if (document.activeElement instanceof HTMLElement) {
                document.activeElement.blur();
              }
            });
            await pageCtx.pasteText(payload);
            await pageCtx.page.waitForTimeout(100);
            const state = await pageCtx.page.evaluate(() => {
              const submit = document.querySelector("#submitBtn");
              const stage = document.querySelector("#mediaStage");
              return {
                submitDisabled: submit instanceof HTMLButtonElement ? submit.disabled : false,
                stageHidden: stage instanceof HTMLElement ? stage.hidden : false,
              };
            });
            assert.equal(state.submitDisabled, true, `Submit must stay disabled for ${payload}`);
            assert.equal(state.stageHidden, true, `Stage must stay hidden for ${payload}`);
          }

          await pageCtx.pasteText(mixedPayload);
          await pageCtx.page.waitForFunction(
            (expected) => {
              const input = document.querySelector("#urlInput");
              const stage = document.querySelector("#mediaStage");
              return (
                input instanceof HTMLInputElement &&
                input.value === expected &&
                stage instanceof HTMLElement &&
                !stage.hidden
              );
            },
            validUrl,
            { timeout: 15_000 },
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
