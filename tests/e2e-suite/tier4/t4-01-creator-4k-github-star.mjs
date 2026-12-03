import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  makeScratchDir,
  openTier4Page,
  signInViaDialog,
  waitForCtaDone,
  waitForStageOpen,
  withModeServer,
} from "./_helpers.mjs";

export const tests = [
  {
    id: "T4-01",
    feature: "T4",
    tags: ["F2", "F5", "F7", "F9", "F11", "F13", "F15", "F16"],
    title: "Creator 4K workflow after email verification and GitHub Star mission",
    async run(ctx) {
      await withModeServer(ctx, true, async (mCtx) => {
        mCtx.fixture.clearEmailSinks();
        const email = `creator-${crypto.randomUUID().slice(0, 8)}@cinepull.test`;
        const password = "CreatorPass123!";
        const ghToken = `gho_t4_01_${Date.now()}`;
        const scratchDir = makeScratchDir(mCtx);
        const downloadedFile = path.join(scratchDir, `t4-01-4k-${Date.now()}.mp4`);

        let browser = null;
        let pageCtx = null;
        let createdJobId = null;

        try {
          const authClient = mCtx.http.createClient();
          const signUp = await authClient.post("/api/auth/sign-up/email", {
            email,
            password,
            name: "Creator 4K",
          });
          assert.ok(
            signUp.status >= 200 && signUp.status < 300,
            `Sign-up failed: HTTP ${signUp.status} ${signUp.text}`,
          );

          let capturedEmail = null;
          for (let i = 0; i < 30; i++) {
            capturedEmail = mCtx.fixture
              .getEmailSinks()
              .find((e) => e.to === email && e.verificationUrl);
            if (capturedEmail) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          assert.ok(
            capturedEmail?.verificationUrl,
            `Expected offline verification email for ${email}`,
          );

          const verifyRes = await authClient.get(capturedEmail.verificationUrl, {
            redirect: "manual",
          });
          assert.ok(
            verifyRes.status >= 300 && verifyRes.status < 400,
            `Expected 302 from verificationUrl, got ${verifyRes.status}: ${verifyRes.text}`,
          );
          const verifyLoc = String(verifyRes.headers.location || "");
          assert.ok(
            verifyLoc.includes("/login/verified"),
            `Expected redirect to /login/verified, got ${verifyLoc}`,
          );

          const userRow = await mCtx.db.getUserByEmail(email);
          assert.ok(userRow?.id, `User row missing for ${email}`);
          assert.equal(
            userRow.email_verified,
            true,
            "User email_verified must be true after clicking verificationUrl",
          );

          await mCtx.db.linkGithubAccountForTest(userRow.id, { accessToken: ghToken });
          mCtx.fixture.setGithubStarState(ghToken, true);

          browser = await mCtx.browser.launchBrowser();
          pageCtx = await openTier4Page(mCtx, browser, {
            path: "/?lang=en",
            viewport: { width: 1440, height: 900 },
          });

          await signInViaDialog(pageCtx, { email, password });

          const missionsTab = pageCtx.page
            .locator(
              '.u-tab[data-tab="missions"], .u-tab[data-panel="missions"], .u-tab:has-text("Missions")',
            )
            .first();
          await missionsTab.click();

          const starBtn = pageCtx.page.locator("#starMissionBtn");
          await starBtn.click();
          await pageCtx.page.waitForFunction(
            () => {
              const btn = document.querySelector("#starMissionBtn");
              return (
                btn instanceof HTMLButtonElement &&
                btn.getAttribute("data-done") === "true" &&
                btn.disabled
              );
            },
            null,
            { timeout: 15_000 },
          );
          const starBtnText = (await starBtn.textContent())?.trim() || "";
          assert.ok(
            starBtnText === "Unlocked" || starBtnText === "已解锁",
            `Expected Unlocked button label after GitHub Star mission, got "${starBtnText}"`,
          );

          const missions = await mCtx.db.getUserMissions(userRow.id);
          assert.ok(
            missions.some((m) => m.mission_key === "github_star"),
            "Expected github_star mission row in PG user_missions",
          );
          const postStarLedger = await mCtx.db.getCreditLedger({ userId: userRow.id });
          assert.ok(
            postStarLedger.some(
              (r) => r.reason === "mission_github_star" && Number(r.delta) === 30,
            ),
            "Expected +30 mission_github_star row in PG credit_ledger",
          );

          const summaryClient = mCtx.http.createClient();
          const apiSignIn = await summaryClient.post("/api/auth/sign-in/email", {
            email,
            password,
          });
          assert.equal(apiSignIn.status, 200);
          const summaryRes = await summaryClient.get("/api/account/summary");
          assert.equal(summaryRes.status, 200);
          assert.equal(
            summaryRes.data?.maxQuality,
            "4k",
            "Expected 4k unlocked after star mission",
          );
          assert.equal(summaryRes.data?.dailyLimit, 20, "Expected 20/day limit after star mission");

          await pageCtx.page.locator("#closeDialogBtn").click();
          await pageCtx.page.waitForFunction(() => {
            const dlg = document.querySelector("#accountDialog");
            return dlg instanceof HTMLDialogElement && !dlg.open;
          });

          const silkBefore = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            if (!(canvas instanceof HTMLCanvasElement)) return { found: false };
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
              width: canvas.width,
              height: canvas.height,
              dprRatio: rect.width > 0 ? canvas.width / rect.width : 0,
              nonZeroPixels,
              snap: canvas.toDataURL(),
            };
          });
          assert.equal(silkBefore.found, true, "#silkCanvas missing in T4-01");
          assert.ok(
            silkBefore.width > 0 && silkBefore.height > 0,
            `Expected #silkCanvas width/height > 0, got ${silkBefore.width}x${silkBefore.height}`,
          );
          assert.ok(
            silkBefore.dprRatio > 0 && silkBefore.dprRatio <= 2.05,
            `Expected #silkCanvas DPR <= 2, got ${silkBefore.dprRatio}`,
          );
          assert.ok(
            silkBefore.nonZeroPixels > 50,
            `Expected non-blank #silkCanvas pixels, got ${silkBefore.nonZeroPixels}`,
          );

          const targetUrl = `${mCtx.fixture.baseUrl}/media/sample-4k.mp4?t4_01=${Date.now()}`;
          const messyShare = `4.82 复制打开，看看【4K 样片】 ${targetUrl}），快看！`;

          await pageCtx.page.evaluate(() => {
            if (document.activeElement instanceof HTMLElement) {
              document.activeElement.blur();
            }
          });
          await pageCtx.pasteText(messyShare);
          await waitForStageOpen(pageCtx);

          const stageOpenState = await pageCtx.page.evaluate(() => {
            const input = document.querySelector("#urlInput");
            const glyph = document.querySelector("#platformGlyph");
            const platforms = document.querySelector("#platformsRow");
            const ws = document.querySelector(".workspace");
            return {
              inputValue: input instanceof HTMLInputElement ? input.value : "",
              glyphHidden: glyph instanceof HTMLElement ? glyph.hidden : true,
              platformsHidden: platforms instanceof HTMLElement ? platforms.hidden : false,
              dataActive: ws instanceof HTMLElement ? ws.getAttribute("data-active") : null,
            };
          });
          assert.equal(stageOpenState.inputValue, targetUrl, "Distilled URL mismatch in #urlInput");
          assert.equal(stageOpenState.glyphHidden, false, "#platformGlyph should be visible");
          assert.equal(stageOpenState.platformsHidden, true, "#platformsRow should be hidden");
          assert.equal(
            stageOpenState.dataActive,
            "true",
            '.workspace should have data-active="true"',
          );

          // Ensure 4K option is selected
          const qBtn = pageCtx.page.locator("#qualityToggleBtn");
          const currentQText = (await qBtn.textContent()) || "";
          if (!/4k|2160/i.test(currentQText)) {
            await qBtn.click();
            const row4k = pageCtx.page
              .locator(
                '#qualityDrawer .q-row[role="radio"]:has-text("4K"), #qualityDrawer .q-row[role="radio"]:has-text("2160")',
              )
              .first();
            assert.ok((await row4k.count()) > 0, "Expected 4K option inside #qualityDrawer");
            await row4k.click();
          }

          const metaState = await pageCtx.page.evaluate(() => ({
            source: document.querySelector("#stageSource")?.textContent?.trim() || "",
            stageText: document.querySelector("#mediaStage")?.textContent || "",
          }));
          assert.match(
            metaState.source,
            /^.+ · .+ · 4 (Credits|点额度)$/,
            `Expected 4 Credits in #stageSource, got "${metaState.source}"`,
          );
          assert.ok(
            !metaState.stageText.includes("4K 60fps"),
            "Active stage must never render '4K 60fps'",
          );

          await pageCtx.page.locator("#pullCta").click();
          await pageCtx.page.waitForFunction(
            () => {
              const cta = document.querySelector("#pullCta");
              const st = cta instanceof HTMLElement ? cta.getAttribute("data-state") : null;
              return st === "pulling" || st === "done";
            },
            null,
            { timeout: 10_000 },
          );

          const pullCheck = await pageCtx.page.evaluate(() => {
            const cta = document.querySelector("#pullCta");
            const wash = document.querySelector(".cta-wash");
            const bottomBar = document.querySelector(
              ".progress-bar, progress, [role='progressbar']",
            );
            return {
              state: cta instanceof HTMLElement ? cta.getAttribute("data-state") : null,
              washBg:
                wash instanceof HTMLElement ? window.getComputedStyle(wash).backgroundImage : "",
              hasBottomBar: Boolean(bottomBar),
            };
          });
          assert.equal(pullCheck.hasBottomBar, false, "Must NOT render thin bottom progress bar");
          if (pullCheck.state === "pulling") {
            assert.ok(
              pullCheck.washBg.includes("oklab"),
              `Expected oklab gradient on .cta-wash, got "${pullCheck.washBg}"`,
            );
          }

          await waitForCtaDone(pageCtx, 30_000);

          const silkAfterPull = await pageCtx.page.evaluate(() => {
            const canvas = document.querySelector("#silkCanvas");
            if (!(canvas instanceof HTMLCanvasElement)) return { found: false };
            return {
              found: true,
              width: canvas.width,
              height: canvas.height,
              snap: canvas.toDataURL(),
            };
          });
          assert.equal(silkAfterPull.found, true);
          assert.ok(silkAfterPull.width > 0 && silkAfterPull.height > 0);
          assert.notEqual(
            silkAfterPull.snap,
            silkBefore.snap,
            "#silkCanvas should animate across distill and pull flow",
          );

          const expiry = (await pageCtx.page.locator("#expiryText").textContent()) || "";
          assert.match(
            expiry,
            /\d+h\s*\d+m/,
            `Expected TTL countdown in #expiryText, got "${expiry}"`,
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
            copyToast.btn.includes("Direct link copied") ||
              copyToast.btn.includes("下载直链已复制") ||
              copyToast.btn.includes("Copied") ||
              copyToast.btn.includes("已复制") ||
              copyToast.expiry.includes("Direct link copied") ||
              copyToast.expiry.includes("下载直链已复制") ||
              copyToast.expiry.includes("Copied") ||
              copyToast.expiry.includes("已复制"),
            `Expected copy feedback, got btn="${copyToast.btn}", expiry="${copyToast.expiry}"`,
          );

          const [download] = await Promise.all([
            pageCtx.page.waitForEvent("download", { timeout: 25_000 }),
            pageCtx.page.locator("#pullCta").click(),
          ]);
          await download.saveAs(downloadedFile);
          assert.equal(fs.existsSync(downloadedFile), true, "Saved 4K download file missing");

          const ff = await mCtx.helpers.probeMediaFile(downloadedFile);
          const vStream = ff.streams.find((s) => s.codec_type === "video");
          const aStream = ff.streams.find((s) => s.codec_type === "audio");
          assert.ok(vStream, "Missing video stream in downloaded 4K MP4");
          assert.equal(vStream.width, 3840, `Expected width 3840, got ${vStream.width}`);
          assert.equal(vStream.height, 2160, `Expected height 2160, got ${vStream.height}`);
          assert.equal(vStream.codec_name, "h264", `Expected h264, got ${vStream.codec_name}`);
          assert.equal(
            aStream?.codec_name,
            "aac",
            `Expected aac audio, got ${aStream?.codec_name}`,
          );

          const logs = await mCtx.db.getDownloadLogs({ userId: userRow.id });
          assert.ok(logs.length > 0, "Expected download_logs entry for creator 4K download");
          createdJobId = logs[0].job_id;
          assert.match(String(logs[0].quality || ""), /4k|2160/i);

          const finalLedger = await mCtx.db.getCreditLedger({ userId: userRow.id });
          assert.ok(
            finalLedger.some(
              (r) => Number(r.delta) === -4 && String(r.reason || "").includes("download"),
            ),
            `Expected -4 credit debit row in credit_ledger, got ${JSON.stringify(finalLedger)}`,
          );

          const jobDir = path.join(mCtx.env.dataTmpDir, createdJobId);
          await pageCtx.page.locator("#deleteJobBtn").click();
          await pageCtx.page.waitForFunction(
            () => {
              const stage = document.querySelector("#mediaStage");
              const ws = document.querySelector(".workspace");
              return (
                stage instanceof HTMLElement &&
                stage.hidden &&
                ws instanceof HTMLElement &&
                ws.getAttribute("data-active") === "false"
              );
            },
            null,
            { timeout: 15_000 },
          );
          assert.equal(
            fs.existsSync(jobDir),
            false,
            `Expected job directory ${jobDir} to be removed on #deleteJobBtn`,
          );

          assert.deepEqual(
            pageCtx.consoleErrors,
            [],
            `Console errors: ${pageCtx.consoleErrors.join("; ")}`,
          );
          assert.deepEqual(pageCtx.pageErrors, [], `Page errors: ${pageCtx.pageErrors.join("; ")}`);
        } finally {
          fs.rmSync(downloadedFile, { force: true });
          if (createdJobId) {
            const cleanupClient = mCtx.http.createClient();
            await cleanupClient
              .post("/api/auth/sign-in/email", { email, password })
              .catch(() => {});
            await cleanupClient.del(`/api/jobs/${createdJobId}`).catch(() => {});
          }
          mCtx.fixture.resetStubs();
          if (pageCtx) await pageCtx.close().catch(() => {});
          if (browser) await browser.close().catch(() => {});
        }
      });
    },
  },
];
