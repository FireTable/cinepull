import http from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { assertQualityAllowedForActor, isQualityAllowedForTier } from "@/lib/credits/quotas";
import {
  computePrechargeSplit,
  computeRefundSplit,
  GUEST_DAILY_LIMIT,
  hasHdUnlockFromMissionKeys,
  SIGNED_DAILY_LIMIT,
  STARRED_DAILY_LIMIT,
} from "@/lib/credits/ledger";
import {
  GITHUB_STAR_BONUS,
  HD_UPGRADE_BONUS,
  isValidStarMissionId,
  STAR_MISSIONS,
  STAR_REPO_BONUS,
} from "@/lib/credits/missions";
import { sendVerificationEmail } from "@/lib/email/send-verification";
import { buildAudioOptions, computeCreditCost } from "@/lib/engine/types";
import { getPublicClientConfig, getServerConfig } from "@/lib/env";
import { extractClientIp, type ResolvedActor } from "@/lib/jobs/quota-hook";
import {
  applyRateLimitHeaders,
  checkRateLimit,
  RateLimitError,
  resetRateLimiterForTests,
} from "@/lib/security/rate-limit";
import { assertTurnstileIfRequired, verifyTurnstileToken } from "@/lib/security/turnstile";

describe("M3 credits, quotas, rate-limiter, turnstile & email unit tests", () => {
  let mockServer: http.Server;
  let mockBaseUrl = "";
  const capturedEmails: Array<Record<string, unknown>> = [];
  const capturedTurnstileBodies: string[] = [];

  beforeAll(async () => {
    mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (url.pathname === "/email-sink") {
        capturedEmails.push(JSON.parse(rawBody) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (url.pathname === "/email-sink-429") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "rate limit" }));
        return;
      }

      if (url.pathname === "/emails") {
        // Resend mock endpoint
        if (rawBody.includes("quota@example.com")) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ statusCode: 429, name: "rate_limit_exceeded", message: "Too many" }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "email_mock_123" }));
        return;
      }

      if (url.pathname === "/turnstile/siteverify") {
        capturedTurnstileBodies.push(rawBody);
        const form = new URLSearchParams(rawBody);
        const token = form.get("response");
        const ok = token === "valid-turnstile-token";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: ok }));
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockServer.address() as AddressInfo;
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    mockServer.closeAllConnections?.();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetRateLimiterForTests();
    capturedEmails.length = 0;
    capturedTurnstileBodies.length = 0;
  });

  it("computes exact credit costs (including size tiers), tight limits, and enforces tier quality locks", () => {
    expect(GUEST_DAILY_LIMIT).toBe(1);
    expect(SIGNED_DAILY_LIMIT).toBe(2);
    expect(STARRED_DAILY_LIMIT).toBe(6);
    expect(STAR_REPO_BONUS).toBe(1);
    expect(GITHUB_STAR_BONUS).toBe(1);
    expect(HD_UPGRADE_BONUS).toBe(1);
    expect(STAR_MISSIONS.map((m) => m.id)).toEqual([
      "cinepull",
      "comfy_colab_kit",
      "project_xiaochun",
    ]);
    expect(isValidStarMissionId("cinepull")).toBe(true);
    expect(isValidStarMissionId("comfy_colab_kit")).toBe(true);
    expect(isValidStarMissionId("project_xiaochun")).toBe(true);
    expect(isValidStarMissionId("x_follow")).toBe(false);
    expect(hasHdUnlockFromMissionKeys(["github_star"])).toBe(false);
    expect(hasHdUnlockFromMissionKeys(["github_star", "github_star_comfy_colab_kit"])).toBe(false);
    expect(
      hasHdUnlockFromMissionKeys([
        "github_star",
        "github_star_comfy_colab_kit",
        "github_star_project_xiaochun",
      ]),
    ).toBe(true);
    expect(hasHdUnlockFromMissionKeys(["hd_upgrade"])).toBe(true);

    const MIB = 1024 * 1024;
    const GIB = 1024 * MIB;

    // Base / <= 100 MiB / unknown size costs
    expect(computeCreditCost("video", "4k_mp4")).toBe(4);
    expect(computeCreditCost("video", "1080p_mp4")).toBe(2);
    expect(computeCreditCost("video", "720p_mp4")).toBe(1);
    expect(computeCreditCost("audio", "m4a")).toBe(1);
    expect(computeCreditCost("audio", "mp3_320k")).toBe(1);
    expect(computeCreditCost("text", "markdown")).toBe(0);
    expect(computeCreditCost("text", "srt")).toBe(0);

    // Size-tiered pricing boundaries
    expect(computeCreditCost("video", "720p_mp4", 100 * MIB)).toBe(1);
    expect(computeCreditCost("video", "720p_mp4", 100 * MIB + 1)).toBe(2);
    expect(computeCreditCost("video", "720p_mp4", 500 * MIB)).toBe(2);
    expect(computeCreditCost("video", "720p_mp4", 500 * MIB + 1)).toBe(3);
    expect(computeCreditCost("video", "720p_mp4", 1.5 * GIB)).toBe(3);
    expect(computeCreditCost("video", "720p_mp4", 1.5 * GIB + 1)).toBe(5);

    expect(computeCreditCost("video", "1080p_mp4", 100 * MIB)).toBe(2);
    expect(computeCreditCost("video", "1080p_mp4", 100 * MIB + 1)).toBe(3);
    expect(computeCreditCost("video", "1080p_mp4", 500 * MIB + 1)).toBe(4);
    expect(computeCreditCost("video", "1080p_mp4", 1.5 * GIB + 1)).toBe(6);

    expect(computeCreditCost("video", "4k_mp4", 100 * MIB)).toBe(4);
    expect(computeCreditCost("video", "4k_mp4", 100 * MIB + 1)).toBe(5);
    expect(computeCreditCost("video", "4k_mp4", 500 * MIB + 1)).toBe(6);
    expect(computeCreditCost("video", "4k_mp4", 1.5 * GIB + 1)).toBe(8);

    expect(computeCreditCost("audio", "m4a", 100 * MIB)).toBe(1);
    expect(computeCreditCost("audio", "m4a", 100 * MIB + 1)).toBe(2);
    expect(computeCreditCost("text", "markdown", 2 * GIB)).toBe(0);

    // Audio options estimate size from duration and price >100 MiB at 2 credits
    const shortAudio = buildAudioOptions(60);
    expect(shortAudio.map((o) => ({ id: o.id, cost: o.cost }))).toEqual([
      { id: "m4a", cost: 1 },
      { id: "mp3_320k", cost: 1 },
    ]);
    const longPodcast = buildAudioOptions(3600); // 320 kbps * 3600s / 8 = 144 MB (> 100 MiB)
    expect(longPodcast.find((o) => o.id === "m4a")?.cost).toBe(1);
    expect(longPodcast.find((o) => o.id === "mp3_320k")?.cost).toBe(2);

    expect(isQualityAllowedForTier("720p_mp4", "720p")).toBe(true);
    expect(isQualityAllowedForTier("1080p_mp4", "720p")).toBe(false);
    expect(isQualityAllowedForTier("4k_mp4", "720p")).toBe(false);
    expect(isQualityAllowedForTier("1080p_mp4", "1080p")).toBe(true);
    expect(isQualityAllowedForTier("4k_mp4", "1080p")).toBe(false);
    expect(isQualityAllowedForTier("4k_mp4", "4k")).toBe(true);

    vi.stubEnv("PUBLIC_MODE", "true");
    const guest: ResolvedActor = {
      type: "guest",
      roleId: "guest",
      ipHash: "ip1",
      tier: "guest",
      maxQuality: "720p",
      maxConcurrency: 1,
    };
    expect(() => assertQualityAllowedForActor(guest, "720p_mp4")).not.toThrow();
    expect(() => assertQualityAllowedForActor(guest, "1080p_mp4")).toThrow();

    const admin: ResolvedActor = {
      type: "user",
      userId: "u_admin",
      roleId: "admin",
      ipHash: "ip1",
      tier: "signed",
      maxQuality: "4k",
      maxConcurrency: 2,
    };
    expect(() => assertQualityAllowedForActor(admin, "4k_mp4")).not.toThrow();

    // Self-host PUBLIC_MODE=false unlocks 4K even for guest
    vi.stubEnv("PUBLIC_MODE", "false");
    expect(() => assertQualityAllowedForActor(guest, "4k_mp4")).not.toThrow();
  });

  it("conserves daily and bonus credits across precharge and reverse-order refunds", () => {
    // User with 8 daily limit and 10 bonus credits
    const p1 = computePrechargeSplit({
      cost: 4,
      dailyLimit: 8,
      netSpentToday: 0,
      bonusCredits: 10,
    });
    expect(p1).toEqual({
      allowed: true,
      fromDaily: 4,
      fromBonus: 0,
      dailyUsedAfter: 4,
      dailyRemainingAfter: 4,
      bonusAfter: 10,
      totalBalanceAfter: 14,
    });

    const p2 = computePrechargeSplit({
      cost: 4,
      dailyLimit: 8,
      netSpentToday: 4,
      bonusCredits: 10,
    });
    expect(p2).toEqual({
      allowed: true,
      fromDaily: 4,
      fromBonus: 0,
      dailyUsedAfter: 8,
      dailyRemainingAfter: 0,
      bonusAfter: 10,
      totalBalanceAfter: 10,
    });

    // Job 3 overflows into bonus credits
    const p3 = computePrechargeSplit({
      cost: 4,
      dailyLimit: 8,
      netSpentToday: 8,
      bonusCredits: 10,
    });
    expect(p3).toEqual({
      allowed: true,
      fromDaily: 0,
      fromBonus: 4,
      dailyUsedAfter: 8,
      dailyRemainingAfter: 0,
      bonusAfter: 6,
      totalBalanceAfter: 6,
    });

    // Job 2 (originally daily) fails BEFORE Job 3 (bonus): refund restores bonus first so total = 10
    const r2 = computeRefundSplit({
      refundAmount: 4,
      dailyLimit: 8,
      netSpentBeforeRefund: 12,
      bonusCredits: 6,
      sameUtcDay: true,
    });
    expect(r2.toBonus).toBe(4);
    expect(r2.bonusAfter).toBe(10);
    expect(r2.dailyRemainingAfter).toBe(0);
    expect(r2.totalBalanceAfter).toBe(10);

    // Job 3 fails next: now netSpentBeforeRefund=8 <= dailyLimit=8, so it restores daily, not bonus!
    const r3 = computeRefundSplit({
      refundAmount: 4,
      dailyLimit: 8,
      netSpentBeforeRefund: 8,
      bonusCredits: 10,
      sameUtcDay: true,
    });
    expect(r3.toBonus).toBe(0);
    expect(r3.toDaily).toBe(4);
    expect(r3.bonusAfter).toBe(10);
    expect(r3.dailyRemainingAfter).toBe(4);
    expect(r3.totalBalanceAfter).toBe(14);

    // Cannot spend more than available
    const denied = computePrechargeSplit({
      cost: 4,
      dailyLimit: 3,
      netSpentToday: 0,
      bonusCredits: 0,
    });
    expect(denied).toEqual({ allowed: false, needed: 4, available: 3 });

    // Cross-UTC-day refund only restores bonus portion, never grants extra daily credits
    const crossDay = computeRefundSplit({
      refundAmount: 4,
      dailyLimit: 8,
      netSpentBeforeRefund: 0,
      bonusCredits: 2,
      sameUtcDay: false,
      netSpentAtOriginalPrecharge: 10, // 2 over daily limit -> 2 from bonus, 2 from yesterday's daily
    });
    expect(crossDay.toBonus).toBe(2);
    expect(crossDay.toDaily).toBe(0);
    expect(crossDay.bonusAfter).toBe(4);

    // Probe 2e cross-UTC-midnight regression:
    // Day 1: dailyLimit=8, bonus=30. Job 1 (8) + Job 2 (4) precharged -> bonus=26.
    // Job 1 fails on Day 1 -> netBefore=12->4 -> toBonus=4 -> bonus=30.
    // Job 2 fails on Day 2 -> netOrigBefore (attributable to Day 1 precharges minus Day 1 refunds) = 12 - 8 = 4 <= 8 -> toBonus=0!
    const probe2eDay2 = computeRefundSplit({
      refundAmount: 4,
      dailyLimit: 8,
      netSpentBeforeRefund: 0,
      bonusCredits: 30,
      sameUtcDay: false,
      netSpentAtOriginalPrecharge: 4,
    });
    expect(probe2eDay2.toBonus).toBe(0);
    expect(probe2eDay2.toDaily).toBe(0);
    expect(probe2eDay2.bonusAfter).toBe(30);

    // Two Day-1 jobs (8 and 4) both failing on Day 2 conserve bonusCredits=30
    const bothDay2First = computeRefundSplit({
      refundAmount: 8,
      dailyLimit: 8,
      netSpentBeforeRefund: 8, // Day 2 already spent 8 daily
      bonusCredits: 26,
      sameUtcDay: false,
      netSpentAtOriginalPrecharge: 12,
    });
    expect(bothDay2First.toBonus).toBe(4);
    expect(bothDay2First.toDaily).toBe(0);
    expect(bothDay2First.bonusAfter).toBe(30);
    expect(bothDay2First.dailyRemainingAfter).toBe(0); // Day 1 refund on Day 2 does NOT inflate Day 2 daily

    const bothDay2Second = computeRefundSplit({
      refundAmount: 4,
      dailyLimit: 8,
      netSpentBeforeRefund: 8,
      bonusCredits: 30,
      sameUtcDay: false,
      netSpentAtOriginalPrecharge: 4,
    });
    expect(bothDay2Second.toBonus).toBe(0);
    expect(bothDay2Second.toDaily).toBe(0);
    expect(bothDay2Second.bonusAfter).toBe(30);
    expect(bothDay2Second.dailyRemainingAfter).toBe(0);
  });

  it("enforces 4D rate limits, isolates API key from IP bucket, emits headers, and resets after window", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    vi.stubEnv("RATE_LIMIT_WINDOW_MS", "150");
    vi.stubEnv("RATE_LIMIT_IP_MAX", "5");
    vi.stubEnv("RATE_LIMIT_USER_MAX", "4");
    vi.stubEnv("RATE_LIMIT_API_KEY_MAX", "2");

    // Verify default IP > API key ceiling when unset
    vi.unstubAllEnvs();
    const defaults = getServerConfig();
    expect(defaults.rateLimitIpMax).toBeGreaterThan(defaults.rateLimitApiKeyMax);

    vi.stubEnv("PUBLIC_MODE", "true");
    vi.stubEnv("RATE_LIMIT_WINDOW_MS", "150");
    vi.stubEnv("RATE_LIMIT_IP_MAX", "5");
    vi.stubEnv("RATE_LIMIT_USER_MAX", "4");
    vi.stubEnv("RATE_LIMIT_API_KEY_MAX", "2");

    const apiKeyActor: ResolvedActor = {
      type: "apikey",
      userId: "u_1",
      apiKeyId: "k_1",
      roleId: "user",
      ipHash: "shared_ip_hash",
      tier: "signed",
      maxQuality: "1080p",
      maxConcurrency: 1,
    };

    const guestSameIp: ResolvedActor = {
      type: "guest",
      roleId: "guest",
      ipHash: "shared_ip_hash",
      tier: "guest",
      maxQuality: "720p",
      maxConcurrency: 1,
    };

    const h1 = checkRateLimit(apiKeyActor);
    expect(h1).toMatchObject({ limit: 2, remaining: 1 });
    const h2 = checkRateLimit(apiKeyActor);
    expect(h2).toMatchObject({ limit: 2, remaining: 0 });

    let caught: RateLimitError | null = null;
    try {
      checkRateLimit(apiKeyActor);
    } catch (err) {
      caught = err as RateLimitError;
    }
    expect(caught).toBeInstanceOf(RateLimitError);
    expect(caught?.status).toBe(429);
    expect(caught?.code).toBe("RATE_LIMITED");

    const res429 = applyRateLimitHeaders(
      new Response("too many", { status: 429 }),
      caught?.rateLimit,
    );
    expect(res429.headers.get("x-ratelimit-limit")).toBe("2");
    expect(res429.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(Number(res429.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Guest on same IP was NOT exhausted by API-key requests
    const guestH1 = checkRateLimit(guestSameIp);
    expect(guestH1).toMatchObject({ limit: 5, remaining: 4 });

    // Global queue dimension
    expect(() => checkRateLimit(guestSameIp, { globalQueueCount: defaults.maxQueueDepth })).toThrow(
      RateLimitError,
    );

    // Wait for window expiry (150ms) -> API key bucket resets
    await new Promise((r) => setTimeout(r, 180));
    const afterReset = checkRateLimit(apiKeyActor);
    expect(afterReset).toMatchObject({ limit: 2, remaining: 1 });
  });

  it("gates X-Forwarded-For on TRUST_PROXY_TEST_IP in non-production", () => {
    const req = new Request("http://127.0.0.1/api/probe", {
      headers: { "x-forwarded-for": "203.0.113.55, 10.0.0.1" },
    });

    expect(extractClientIp(req)).toBe("127.0.0.1");

    vi.stubEnv("TRUST_PROXY_TEST_IP", "true");
    expect(extractClientIp(req)).toBe("203.0.113.55");
  });

  it("enforces Turnstile for guests when configured and bypasses for authenticated users and self-host", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "ts_secret_test");
    vi.stubEnv("TURNSTILE_VERIFY_URL", `${mockBaseUrl}/turnstile/siteverify`);

    const guest: ResolvedActor = {
      type: "guest",
      roleId: "guest",
      ipHash: "ip_guest",
      tier: "guest",
      maxQuality: "720p",
      maxConcurrency: 1,
    };

    await expect(
      assertTurnstileIfRequired(guest, new Request("http://127.0.0.1/api/jobs")),
    ).rejects.toMatchObject({ code: "TURNSTILE_FAILED", status: 403 });

    await expect(
      assertTurnstileIfRequired(guest, new Request("http://127.0.0.1/api/jobs"), "bad-token"),
    ).rejects.toMatchObject({ code: "TURNSTILE_FAILED", status: 403 });

    await expect(
      assertTurnstileIfRequired(
        guest,
        new Request("http://127.0.0.1/api/jobs"),
        "valid-turnstile-token",
      ),
    ).resolves.toBeUndefined();
    expect(capturedTurnstileBodies.at(-1)).toContain("secret=ts_secret_test");
    expect(capturedTurnstileBodies.at(-1)).toContain("response=valid-turnstile-token");

    // Authenticated user and API key bypass Turnstile
    const signedUser: ResolvedActor = { ...guest, type: "user", userId: "u_1", tier: "signed" };
    await expect(
      assertTurnstileIfRequired(signedUser, new Request("http://127.0.0.1/api/jobs")),
    ).resolves.toBeUndefined();

    // Direct verifyTurnstileToken
    expect(await verifyTurnstileToken("valid-turnstile-token", "203.0.113.1")).toBe(true);
    expect(await verifyTurnstileToken("invalid-token", "203.0.113.1")).toBe(false);

    // Self-host mode bypasses Turnstile
    vi.stubEnv("PUBLIC_MODE", "false");
    await expect(
      assertTurnstileIfRequired(guest, new Request("http://127.0.0.1/api/jobs")),
    ).resolves.toBeUndefined();
  });

  it("delivers escaped verification emails to EMAIL_TEST_SINK_URL, maps 429, and never leaks secrets", async () => {
    vi.stubEnv("EMAIL_TEST_SINK_URL", `${mockBaseUrl}/email-sink`);
    const okSink = await sendVerificationEmail({
      to: "user+<tag>@example.com",
      url: "http://127.0.0.1:3000/api/auth/verify-email?token=tok123&callbackURL=%2Flogin%2Fverified",
    });
    expect(okSink).toEqual({ ok: true });
    expect(capturedEmails).toHaveLength(1);
    expect(capturedEmails[0].to).toBe("user+<tag>@example.com");
    expect(String(capturedEmails[0].html)).toContain("&lt;tag&gt;");
    expect(String(capturedEmails[0].verificationUrl)).toContain("token=tok123");

    vi.stubEnv("EMAIL_TEST_SINK_URL", `${mockBaseUrl}/email-sink-429`);
    const sink429 = await sendVerificationEmail({
      to: "user@example.com",
      url: "http://127.0.0.1:3000/verify",
    });
    expect(sink429).toMatchObject({ ok: false, code: "EMAIL_QUOTA_EXCEEDED" });

    // Resend fallback with RESEND_API_BASE_URL
    vi.stubEnv("EMAIL_TEST_SINK_URL", "");
    vi.stubEnv("RESEND_API_KEY", "re_test_key_secret");
    vi.stubEnv("RESEND_API_BASE_URL", mockBaseUrl);
    const resendOk = await sendVerificationEmail({
      to: "ok@example.com",
      url: "http://127.0.0.1:3000/verify",
    });
    expect(resendOk).toEqual({ ok: true });

    const resend429 = await sendVerificationEmail({
      to: "quota@example.com",
      url: "http://127.0.0.1:3000/verify",
    });
    expect(resend429).toMatchObject({ ok: false, code: "EMAIL_QUOTA_EXCEEDED" });

    // Non-prod fallback with neither sink nor key logs warning and returns ok: true
    vi.stubEnv("RESEND_API_KEY", "");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const devSkip = await sendVerificationEmail({
      to: "dev@example.com",
      url: "http://127.0.0.1:3000/verify?token=secret_token_never_logged",
    });
    expect(devSkip).toEqual({ ok: true });
    expect(warnSpy).toHaveBeenCalled();
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("secret_token_never_logged");
    warnSpy.mockRestore();

    // Public client config never leaks secrets
    vi.stubEnv("TURNSTILE_SITE_KEY", "ts_public_site_key");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "ts_private_secret_value");
    vi.stubEnv("RESEND_API_KEY", "re_private_secret_value");
    vi.stubEnv("BETTER_AUTH_SECRET", "ba_private_secret_value");
    vi.stubEnv("GITHUB_CLIENT_ID", "gh_id");
    vi.stubEnv("GITHUB_CLIENT_SECRET", "gh_private_secret_value");
    vi.stubEnv("GOOGLE_CLIENT_ID", "gg_id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "gg_private_secret_value");

    const pub = getPublicClientConfig();
    const serialized = JSON.stringify(pub);
    expect(pub.turnstileSiteKey).toBe("ts_public_site_key");
    expect(pub.providers).toEqual({ github: true, google: true });
    expect(pub.xHandle).toBe("FireTablePlus");
    expect(serialized).not.toContain("ts_private_secret_value");
    expect(serialized).not.toContain("re_private_secret_value");
    expect(serialized).not.toContain("ba_private_secret_value");
    expect(serialized).not.toContain("gh_private_secret_value");
    expect(serialized).not.toContain("gg_private_secret_value");
  });
});
