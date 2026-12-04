import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";

import { expect, type Page, test } from "@playwright/test";
import { eq } from "drizzle-orm";

import { closeDb, getDb } from "@/db/client";
import { account, user } from "@/lib/auth/schema";
import {
  type CinepullServerHandle,
  type E2EFixtureEnv,
  startCinepullServer,
  startE2EFixtures,
} from "@/tests/e2e/fixtures";

function attachErrorCollector(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  return errors;
}

async function selectLang(page: Page, lang: "en" | "zh-CN" | "ja" | "ko") {
  await page.locator("#langToggle").click();
  await page.locator(`#langMenu button[data-lang="${lang}"]`).click();
}

test.describe("Cinepull M4 v3d UI & E2E", () => {
  let fixtures: E2EFixtureEnv;

  test.beforeAll(async () => {
    fixtures = await startE2EFixtures();
  });

  test.afterAll(async () => {
    await fixtures.close();
    await closeDb();
  });

  test.describe("PUBLIC_MODE=false full v3d flow, i18n, theme, reduced motion, responsive & SEO", () => {
    let server: CinepullServerHandle;

    test.beforeAll(async () => {
      server = await startCinepullServer({
        publicMode: false,
        fixtureBaseUrl: fixtures.fixtureBaseUrl,
        storageDir: fixtures.storageDir,
      });
    });

    test.afterAll(async () => {
      await server.stop();
    });

    test("paste -> distill -> stage -> mode/quality -> oklab progress -> download -> copy -> delete", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = attachErrorCollector(page);

      let probeCount = 0;
      page.on("request", (req) => {
        if (req.url().endsWith("/api/probe") && req.method() === "POST") {
          probeCount += 1;
        }
      });

      await page.goto(server.baseUrl, { waitUntil: "networkidle" });

      // Check CSS tokens, zero transition-property: all, pointer-events: none, fonts
      const cssCheck = await page.evaluate(() => {
        const pullForm = document.getElementById("pullForm")!;
        const platformsRow = document.getElementById("platformsRow")!;
        const glyph = document.getElementById("platformGlyph")!;
        const h1 = document.querySelector("h1")!;
        const allTransitions: string[] = [];
        for (const sheet of Array.from(document.styleSheets)) {
          try {
            for (const rule of Array.from(sheet.cssRules)) {
              if (rule instanceof CSSStyleRule && rule.style.transitionProperty === "all") {
                allTransitions.push(rule.selectorText);
              }
            }
          } catch {
            // Skip cross-origin font stylesheets
          }
        }
        return {
          boxShadow: getComputedStyle(pullForm).boxShadow,
          platformsPointerEvents: getComputedStyle(platformsRow).pointerEvents,
          glyphText: glyph.textContent ?? "",
          h1Font: getComputedStyle(h1).fontFamily,
          bodyFont: getComputedStyle(document.body).fontFamily,
          allTransitions,
          scrollWidth: document.documentElement.scrollWidth,
        };
      });

      expect(cssCheck.boxShadow).not.toBe("none");
      expect(cssCheck.platformsPointerEvents).toBe("none");
      expect(cssCheck.allTransitions).toEqual([]);
      expect(cssCheck.h1Font).toContain("Instrument Serif");
      expect(cssCheck.bodyFont).toContain("Inter");
      expect(cssCheck.scrollWidth).toBeLessThanOrEqual(1440);

      // Fill messy share text -> distills locally without triggering POST /api/probe
      const messyDouyin = "7.64 复制打开抖音 https://v.douyin.com/iRNB8x/ 棒极了";
      await page.locator("#urlInput").fill(messyDouyin);
      await expect(page.locator("#urlInput")).toHaveValue("https://v.douyin.com/iRNB8x/");
      await expect(page.locator("#submitBtn")).toBeEnabled();
      expect(probeCount).toBe(0);

      // Typing messy share text or leading-space URL character-by-character must NOT mangle the URL
      await page.locator("#clearBtn").click();
      const typedBili = "看B站视频 https://b23.tv/BV1xx411c7mD 好赞";
      await page.locator("#urlInput").pressSequentially(typedBili, { delay: 5 });
      await expect(page.locator("#urlInput")).toHaveValue(typedBili);
      await expect(page.locator("#platformGlyph")).toBeVisible();
      await expect(page.locator("#submitBtn")).toBeEnabled();
      expect(probeCount).toBe(0);

      await page.locator("#clearBtn").click();
      const typedLeadingSpaceYt = " https://www.youtube.com/watch?v=dQw4w9WgXcQ";
      await page.locator("#urlInput").pressSequentially(typedLeadingSpaceYt, { delay: 5 });
      await expect(page.locator("#urlInput")).toHaveValue(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      );
      await expect(page.locator("#platformGlyph")).toBeVisible();
      await expect(page.locator("#submitBtn")).toBeEnabled();
      expect(probeCount).toBe(0);

      // Typing messy share text for local fixture URL -> preserves while typing, submits clean URL
      await page.locator("#clearBtn").click();
      const typedLocalShare = `看视频 ${fixtures.sampleMp4Url} 好赞`;
      await page.locator("#urlInput").pressSequentially(typedLocalShare, { delay: 5 });
      await expect(page.locator("#urlInput")).toHaveValue(typedLocalShare);
      await expect(page.locator("#submitBtn")).toBeEnabled();
      expect(probeCount).toBe(0);

      const [typedProbeReq, typedProbeRes] = await Promise.all([
        page.waitForRequest((r) => r.url().endsWith("/api/probe") && r.method() === "POST"),
        page.waitForResponse(
          (r) => r.url().endsWith("/api/probe") && r.request().method() === "POST",
        ),
        page.locator("#submitBtn").click(),
      ]);
      expect(typedProbeReq.postDataJSON()).toMatchObject({ url: fixtures.sampleMp4Url });
      expect(typedProbeRes.status()).toBe(200);
      await expect(page.locator("#urlInput")).toHaveValue(fixtures.sampleMp4Url);
      await expect(page.locator("#mediaStage")).toBeVisible();
      probeCount = 0;

      // Fill messy share text -> distills locally without triggering POST /api/probe
      await page.locator("#clearBtn").click();
      const messyShare = `7.12 复制打开抖音，看看【Cinepull】${fixtures.slowMp4Url}，复制此链接！`;
      await page.locator("#urlInput").fill(messyShare);
      await expect(page.locator("#urlInput")).toHaveValue(fixtures.slowMp4Url);
      await expect(page.locator("#platformGlyph")).toBeVisible();
      expect((await page.locator("#platformGlyph").textContent()) ?? "").toBe("");
      const glyphBox = await page.locator("#platformGlyph").boundingBox();
      expect(glyphBox).not.toBeNull();
      expect(glyphBox!.width).toBeLessThanOrEqual(20);
      await expect(page.locator("#submitBtn")).toBeEnabled();
      expect(probeCount).toBe(0);

      // Submit -> fires 1 POST /api/probe -> opens #mediaStage
      const [probeRes] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith("/api/probe") && r.request().method() === "POST",
        ),
        page.locator("#submitBtn").click(),
      ]);
      expect(probeRes.status()).toBe(200);
      expect(probeCount).toBe(1);

      await expect(page.locator("#workspace")).toHaveAttribute("data-active", "true");
      await expect(page.locator("#mediaStage")).toBeVisible();
      await expect(page.locator("#platformsRow")).toBeHidden();

      // Left column contains ONLY 16:9 thumbnail + #stageDuration
      const stageCheck = await page.evaluate(() => {
        const previewCol = document.querySelector(".preview-col")!;
        const thumbWrap = document.getElementById("thumbWrap")!;
        const dur = document.getElementById("stageDuration")!;
        const title = document.getElementById("stageTitle")!.textContent ?? "";
        const source = document.getElementById("stageSource")!.textContent ?? "";
        const rect = thumbWrap.getBoundingClientRect();
        return {
          previewText: previewCol.textContent?.trim(),
          durText: dur.textContent?.trim(),
          aspect: rect.width / rect.height,
          title,
          source,
        };
      });
      expect(stageCheck.previewText).toBe(stageCheck.durText);
      expect(Math.abs(stageCheck.aspect - 16 / 9)).toBeLessThan(0.1);
      expect(stageCheck.title).not.toContain("undefined");
      expect(stageCheck.source).not.toContain("4K 60fps");

      // Open quality drawer, switch to 720p MP4
      await page.locator("#qualityToggleBtn").click();
      await expect(page.locator("#qualityToggleBtn")).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator("#qualityDrawer")).toBeVisible();
      const radio720 = page.locator("#qualityDrawer .q-row", { hasText: "720p MP4" });
      await radio720.click();
      await expect(page.locator("#qualityDrawer")).toBeHidden();
      await expect(page.locator("#pullCta")).toContainText("Download 720p MP4");

      // Start pull -> observe pulling state, oklab wash & lang toggle mid-pull
      await page.locator("#pullCta").click();
      await expect(page.locator("#pullCta")).toHaveAttribute("data-state", "pulling");

      const washCheck = await page.evaluate(() => {
        const wash = document.querySelector(".cta-wash")!;
        return getComputedStyle(wash).backgroundImage;
      });
      expect(washCheck).toContain("linear-gradient");

      // Toggle lang to zh-CN while pulling -> preserves pulling state
      await selectLang(page, "zh-CN");
      await expect(page.locator("#pullCta")).toHaveAttribute("data-state", "pulling");
      await expect(page.locator("#ctaLeft")).toContainText("正在拉取");
      await expect(page.locator("#ctaLeft")).not.toContainText("Starting");
      await selectLang(page, "en");

      // Wait for completion -> Save -> download
      await expect(page.locator("#pullCta")).toHaveAttribute("data-state", "done", {
        timeout: 25_000,
      });
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        page.locator("#pullCta").click(),
      ]);
      const dlPath = await download.path();
      expect(dlPath).toBeTruthy();
      expect((await stat(dlPath!)).size).toBeGreaterThan(1024);

      // Copy link
      await page.locator("#copyLinkBtn").click();
      await expect(page.locator("#expiryText")).toContainText("copied");

      // Delete job -> resets workspace & focuses #urlInput
      const [delRes] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().includes("/api/jobs/") && r.request().method() === "DELETE",
        ),
        page.locator("#deleteJobBtn").click(),
      ]);
      expect(delRes.status()).toBe(200);
      await expect(page.locator("#workspace")).toHaveAttribute("data-active", "false");
      await expect(page.locator("#mediaStage")).toBeHidden();
      await expect(page.locator("#platformsRow")).toBeVisible();
      await expect(page.locator("#urlInput")).toBeFocused();

      // Transcript 0-credit .md download
      await page.locator("#urlInput").fill(fixtures.vttUrl);
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/probe")),
        page.locator("#submitBtn").click(),
      ]);
      await expect(page.locator('.mode-tab[data-mode="text"]')).toHaveAttribute(
        "aria-selected",
        "true",
      );
      const [txRes, txDownload] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/transcript")),
        page.waitForEvent("download"),
        page.locator("#pullCta").click(),
      ]);
      expect(txRes.status()).toBe(200);
      expect(txDownload.suggestedFilename()).toMatch(/\.md$/);

      expect(errors).toEqual([]);

      // SSRF blocked check -> inline alert, stage stays hidden (403 response expected)
      await page.locator("#clearBtn").click();
      await page.locator("#urlInput").fill("http://169.254.169.254/latest/meta-data");
      const [ssrfRes] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/probe")),
        page.locator("#submitBtn").click(),
      ]);
      expect(ssrfRes.status()).toBe(403);
      await expect(page.locator("#workspaceError")).toBeVisible();
      await expect(page.locator("#mediaStage")).toBeHidden();
    });

    test("FOUC-free theme & lang toggles, reduced motion, 390x844 mobile fit & 4 SEO pages", async ({
      page,
    }) => {
      const errors = attachErrorCollector(page);

      // ?theme=dark&lang=zh bootstrap
      await page.goto(`${server.baseUrl}/?theme=dark&lang=zh`, { waitUntil: "networkidle" });
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute("content", "dark");
      const h1FontZh = await page.evaluate(
        () => getComputedStyle(document.querySelector("h1")!).fontFamily,
      );
      expect(h1FontZh).toContain("Noto Serif SC");

      // Toggle theme & lang and verify persistence across reload
      await page.goto(server.baseUrl, { waitUntil: "networkidle" });
      await page.locator("#themeToggle").click();
      await selectLang(page, "zh-CN");
      await page.reload({ waitUntil: "networkidle" });
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      const schemeAfterReload = await page
        .locator('meta[name="color-scheme"]')
        .getAttribute("content");
      expect(schemeAfterReload).toBe("dark");

      // Reduced motion static canvas + resize(0,0) guard
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(server.baseUrl, { waitUntil: "networkidle" });
      await page.setViewportSize({ width: 0, height: 0 });
      await page.setViewportSize({ width: 390, height: 844 });

      // Mobile 390x844 active stage single-screen fit in both en & zh-CN
      await page.locator("#urlInput").fill(fixtures.sampleMp4Url);
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/probe")),
        page.locator("#submitBtn").click(),
      ]);
      await expect(page.locator("#mediaStage")).toBeVisible();

      for (const targetLang of ["en", "zh-CN"] as const) {
        const currentLang = await page.locator("html").getAttribute("lang");
        if (currentLang !== targetLang) {
          await selectLang(page, targetLang);
        }
        const mobileMetrics = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          scrollHeight: document.documentElement.scrollHeight,
          heroDisplay: getComputedStyle(document.querySelector(".hero-head")!).display,
          platformsDisplay: getComputedStyle(document.getElementById("platformsRow")!).display,
          stageCols: getComputedStyle(document.getElementById("mediaStage")!).gridTemplateColumns,
        }));
        expect(mobileMetrics.scrollWidth).toBeLessThanOrEqual(390);
        expect(mobileMetrics.scrollHeight).toBeLessThanOrEqual(844);
        expect(mobileMetrics.heroDisplay).toBe("none");
        expect(mobileMetrics.platformsDisplay).toBe("none");
        expect(mobileMetrics.stageCols.split(" ").length).toBe(1);
      }

      // 4 SEO pages
      for (const route of [
        "/youtube-downloader",
        "/douyin-downloader",
        "/bilibili-downloader",
        "/agent-skill",
      ]) {
        const res = await page.goto(`${server.baseUrl}${route}`, { waitUntil: "networkidle" });
        expect(res?.status()).toBe(200);
        const title = await page.title();
        expect(title.length).toBeGreaterThan(10);
        const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
        expect(canonical).toBeTruthy();
        expect(new URL(canonical!, server.baseUrl).pathname).toBe(route);
        const jsonLdRaw = await page.locator('script[type="application/ld+json"]').textContent();
        expect(jsonLdRaw).toBeTruthy();
        const parsedJsonLd = JSON.parse(jsonLdRaw!) as Record<string, unknown>;
        expect(parsedJsonLd["@context"]).toBe("https://schema.org");
        await expect(page.locator('a.seo-cta[href="/"]')).toBeVisible();
      }

      await expect(page.locator('a[href="/api/mcp"]')).toBeVisible();
      await expect(page.locator('a[href="/llms.txt"]')).toBeVisible();

      // ?url= prefill
      await page.goto(`${server.baseUrl}/?url=${encodeURIComponent(fixtures.sampleMp4Url)}`, {
        waitUntil: "networkidle",
      });
      await expect(page.locator("#mediaStage")).toBeVisible();

      expect(errors).toEqual([]);
    });

    test("ignores same-tick double-clicks on #pullCta and aborts stale in-flight job creation on mode switch", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = attachErrorCollector(page);

      let jobsPostCount = 0;
      let transcriptPostCount = 0;
      const eventsOpened: string[] = [];
      let notifyJobsRouteEntered!: () => void;
      const jobsRouteEntered = new Promise<void>((resolve) => {
        notifyJobsRouteEntered = resolve;
      });
      let releaseJobsRoute!: () => void;
      const jobsRouteGate = new Promise<void>((resolve) => {
        releaseJobsRoute = resolve;
      });

      await page.addInitScript(() => {
        const OrigEventSource = window.EventSource;
        const opened: string[] = [];
        (window as unknown as { __openedEventSources?: string[] }).__openedEventSources = opened;
        window.EventSource = class extends OrigEventSource {
          constructor(url: string | URL, init?: EventSourceInit) {
            opened.push(String(url));
            super(url, init);
          }
        };
      });

      await page.route("**/api/jobs", async (route) => {
        if (route.request().method() === "POST") {
          jobsPostCount += 1;
          notifyJobsRouteEntered();
          await jobsRouteGate;
          try {
            await route.fulfill({
              status: 202,
              contentType: "application/json",
              body: JSON.stringify({
                jobId: "cpj_e2e_stale_race",
                status: "queued",
                mode: "video",
                quality: "720p_mp4",
                formatLabel: "720p MP4",
                cacheHit: false,
                creditCost: 0,
                expiresAt: new Date(Date.now() + 3600_000).toISOString(),
                jobToken: "tok_stale",
              }),
            });
          } catch {
            // Request may already be aborted by mode switch
          }
          return;
        }
        await route.continue();
      });

      await page.route("**/api/transcript", async (route) => {
        if (route.request().method() === "POST") {
          transcriptPostCount += 1;
          await new Promise((r) => setTimeout(r, 200));
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              title: "Sync Click VTT",
              author: "Tester",
              platform: "direct",
              language: "en",
              durationSec: 2,
              markdown: "# Transcript\n\nHello",
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.goto(server.baseUrl, { waitUntil: "networkidle" });

      // 1. Probe sample MP4 -> same-tick double-click #pullCta fires only 1 POST /api/jobs,
      //    and switching to audio mode 50ms later aborts/invalidates it with 0 EventSource connections
      await page.locator("#urlInput").fill(fixtures.sampleMp4Url);
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/probe")),
        page.locator("#submitBtn").click(),
      ]);
      await expect(page.locator("#mediaStage")).toBeVisible();

      await page.evaluate(() => {
        const btn = document.getElementById("pullCta") as HTMLButtonElement;
        btn.click();
        btn.click();
      });
      await jobsRouteEntered;
      await page.locator('.mode-tab[data-mode="audio"]').click();
      await expect(page.locator('.mode-tab[data-mode="audio"]')).toHaveAttribute(
        "aria-selected",
        "true",
      );
      releaseJobsRoute();
      await page.waitForTimeout(200);

      expect(jobsPostCount).toBe(1);
      await expect(page.locator("#pullCta")).toHaveAttribute("data-state", "idle");
      const openedAfterSwitch = await page.evaluate(
        () => (window as unknown as { __openedEventSources?: string[] }).__openedEventSources ?? [],
      );
      expect(openedAfterSwitch).toEqual(eventsOpened);

      // 2. Probe VTT -> same-tick double-click #pullCta fires only 1 POST /api/transcript
      await page.locator("#clearBtn").click();
      await page.locator("#urlInput").fill(fixtures.vttUrl);
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/probe")),
        page.locator("#submitBtn").click(),
      ]);
      await expect(page.locator('.mode-tab[data-mode="text"]')).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await page.evaluate(() => {
        const btn = document.getElementById("pullCta") as HTMLButtonElement;
        btn.click();
        btn.click();
      });
      await expect(page.locator("#pullCta")).toHaveAttribute("data-state", "done", {
        timeout: 10_000,
      });
      expect(transcriptPostCount).toBe(1);

      expect(errors).toEqual([]);
    });
  });

  test.describe("PUBLIC_MODE=true auth dialog, missions, API keys, Turnstile & 4K pull", () => {
    let server: CinepullServerHandle;
    const testEmail = `m4-e2e-${Date.now()}@example.com`;
    const testPass = "CinepullTest2026!";

    test.beforeAll(async () => {
      server = await startCinepullServer({
        publicMode: true,
        fixtureBaseUrl: fixtures.fixtureBaseUrl,
        storageDir: fixtures.storageDir,
        turnstileSiteKey: "1x00000000000000000000AA",
        turnstileSecretKey: "1x0000000000000000000000000000000AA",
      });
    });

    test.afterAll(async () => {
      const db = getDb();
      await db
        .delete(user)
        .where(eq(user.email, testEmail))
        .catch(() => {});
      await server.stop();
    });

    test("auth dialog, sign-up/verify, missions, cp_live_ key, Turnstile & sign-out", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1440, height: 900 });
      const errors = attachErrorCollector(page);

      // Stub Turnstile external script so offline Chrome executes cleanly with dummy token
      await page.route("https://challenges.cloudflare.com/turnstile/**", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/javascript",
          body: `(function() {
            var seq = 0;
            var active = {};
            var containers = {};
            window.turnstile = {
              render: function(el, opts) {
                var id = "w" + (++seq);
                active[id] = "XXXX.DUMMY.TOKEN.XXXX";
                if (el && el.setAttribute) {
                  el.setAttribute("data-turnstile-rendered", id);
                  var box = document.createElement("div");
                  box.setAttribute("data-widget-id", id);
                  box.style.width = "120px";
                  box.style.height = "24px";
                  el.replaceChildren(box);
                  containers[id] = el;
                }
                if (opts && opts.callback) opts.callback(active[id]);
                return id;
              },
              getResponse: function(id) {
                return id ? active[id] : undefined;
              },
              reset: function(id) {
                if (id && active[id]) active[id] = "XXXX.DUMMY.TOKEN.XXXX";
              },
              remove: function(id) {
                if (id) {
                  delete active[id];
                  if (containers[id]) {
                    containers[id].replaceChildren();
                    delete containers[id];
                  }
                }
              }
            };
          })();`,
        });
      });

      await page.goto(server.baseUrl, { waitUntil: "networkidle" });
      await expect(page.locator(".turnstile-slot")).toHaveAttribute(
        "data-turnstile-rendered",
        "w1",
      );

      // Open #accountDialog, verify closedby="any" and Escape dismissal
      await page.locator("#authNavBtn").click();
      await expect(page.locator("#accountDialog")).toBeVisible();
      await expect(page.locator("#accountDialog")).toHaveAttribute("closedby", "any");
      await page.keyboard.press("Escape");
      await expect(page.locator("#accountDialog")).toBeHidden();

      // Re-open, test invalid sign-in error (expected HTTP 401 console resource error)
      expect(errors).toEqual([]);
      await page.locator("#authNavBtn").click();
      await page.locator("#authEmail").fill("nonexistent@example.com");
      await page.locator("#authPass").fill("wrongpassword");
      await page.locator('#emailAuthForm button[type="submit"]').click();
      await expect(page.locator("#authError")).toBeVisible();
      errors.length = 0;

      // Switch to Sign up and create user
      await page.locator("#authModeToggle").click();
      await page.locator("#authName").fill("firetable_e2e");
      await page.locator("#authEmail").fill(testEmail);
      await page.locator("#authPass").fill(testPass);
      await page.locator('#emailAuthForm button[type="submit"]').click();
      await expect(page.locator("#authNotice")).toBeVisible();

      // Verify email via captured sink URL and link GitHub account in PG for GitHub Star mission
      expect(fixtures.capturedEmails.length).toBeGreaterThan(0);
      const verificationUrl = fixtures.capturedEmails.find(
        (e) => e.to === testEmail,
      )?.verificationUrl;
      expect(verificationUrl).toBeTruthy();

      const verifyRes = await page.request.get(verificationUrl!);
      expect(verifyRes.ok()).toBe(true);

      const db = getDb();
      const [createdUser] = await db.select().from(user).where(eq(user.email, testEmail)).limit(1);
      expect(createdUser).toBeTruthy();

      await db.insert(account).values({
        id: `acc_${randomBytes(8).toString("hex")}`,
        accountId: "999999",
        providerId: "github",
        userId: createdUser!.id,
        accessToken: "gho_e2e_test_token",
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // Clear any auto-sign-in cookie from verification so we genuinely test email/password sign-in
      await page.context().clearCookies();
      await page.goto(server.baseUrl, { waitUntil: "networkidle" });
      await page.locator("#authNavBtn").click();
      await page.locator("#authEmail").fill(testEmail);
      await page.locator("#authPass").fill(testPass);
      await page.locator('#emailAuthForm button[type="submit"]').click();

      await expect(page.locator("#accountView")).toBeVisible();
      await expect(page.locator("#authView")).toBeHidden();

      // Claim all 3 GitHub Star missions (with same-tick double-click dedup on #starMissionBtn) -> unlocks 4K +4 bonus
      let starMissionPosts = 0;
      page.on("request", (req) => {
        if (req.method() === "POST" && req.url().endsWith("/api/missions/github-star")) {
          starMissionPosts += 1;
        }
      });

      await page.evaluate(() => {
        const btn = document.getElementById("starMissionBtn") as HTMLButtonElement;
        btn.click();
        btn.click();
      });
      await expect(page.locator("#starMissionBtn")).toHaveAttribute("data-done", "true");
      expect(starMissionPosts).toBe(1);

      await page.locator('[data-mission="comfy_colab_kit"]').click();
      await expect(page.locator('[data-mission="comfy_colab_kit"]')).toHaveAttribute(
        "data-done",
        "true",
      );

      await page.locator('[data-mission="project_xiaochun"]').click();
      await expect(page.locator('[data-mission="project_xiaochun"]')).toHaveAttribute(
        "data-done",
        "true",
      );
      await expect(page.locator("#hdUpgradeBtn")).toHaveAttribute("data-done", "true");
      await expect(page.locator("#accountSub")).toContainText("4K UHD");
      await expect(page.locator("#accountSub")).toContainText("(6+4)");

      // Agent & API tab -> create cp_live_ key
      await page.locator('.u-tab[data-panel="agent"]').click();
      await expect(page.locator("#panelAgent")).toBeVisible();
      await expect(page.locator("#panelAgent")).toContainText("/api/mcp");

      await page.locator("#apiKeyNameInput").fill("e2e-agent");
      await page.locator("#createApiKeyBtn").click();
      await expect(page.locator("#createdApiKeyValue")).toContainText("cp_live_");

      // Logs tab -> 4 headers
      await page.locator('.u-tab[data-panel="logs"]').click();
      const headers = await page.locator("#panelLogs thead th").allTextContents();
      expect(headers).toEqual(["Source", "Target", "Credits", "Retention"]);

      // Close dialog, pull media as signed-in starred user
      await page.locator("#closeDialogBtn").click();
      await expect(page.locator("#accountDialog")).toBeHidden();

      await page.locator("#urlInput").fill(fixtures.sampleMp4Url);
      await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/api/probe")),
        page.locator("#submitBtn").click(),
      ]);
      await expect(page.locator("#mediaStage")).toBeVisible();
      await page.locator("#pullCta").click();
      await expect(page.locator("#pullCta")).toHaveAttribute("data-state", "done", {
        timeout: 25_000,
      });

      // Sign out
      await page.locator("#authNavBtn").click();
      await page.locator("#signOutBtn").click();
      await expect(page.locator("#authView")).toBeVisible();

      // Close dialog, verify fresh Turnstile widget re-renders and guest probe succeeds (200)
      await page.locator("#closeDialogBtn").click();
      await expect(page.locator("#accountDialog")).toBeHidden();
      await expect(page.locator(".turnstile-slot")).toBeVisible();
      await expect(page.locator(".turnstile-slot")).toHaveAttribute(
        "data-turnstile-rendered",
        "w2",
      );

      await page.locator("#clearBtn").click();
      await page.locator("#urlInput").fill(fixtures.sampleMp4Url);
      const [guestProbeReq, guestProbeRes] = await Promise.all([
        page.waitForRequest((r) => r.url().endsWith("/api/probe") && r.method() === "POST"),
        page.waitForResponse(
          (r) => r.url().endsWith("/api/probe") && r.request().method() === "POST",
        ),
        page.locator("#submitBtn").click(),
      ]);
      expect(guestProbeReq.postDataJSON()).toMatchObject({
        url: fixtures.sampleMp4Url,
        turnstileToken: "XXXX.DUMMY.TOKEN.XXXX",
      });
      expect(guestProbeRes.status()).toBe(200);
      await expect(page.locator("#mediaStage")).toBeVisible();

      expect(errors).toEqual([]);
    });
  });
});
