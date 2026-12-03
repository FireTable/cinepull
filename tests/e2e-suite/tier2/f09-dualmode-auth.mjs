import assert from "node:assert/strict";
import crypto from "node:crypto";

import { getErrorCode, isJobCreatedStatus } from "./_helpers.mjs";

export const feature = "F9";

export const tests = [
  {
    id: "T2-F09-01",
    feature,
    title: "Password < 8 chars and malformed email rejected on POST /api/auth/sign-up/email",
    async run(ctx) {
      const client = ctx.http.createClient();

      const shortEmail = `short-${crypto.randomUUID().slice(0, 8)}@cinepull.test`;
      const shortRes = await client.post("/api/auth/sign-up/email", {
        email: shortEmail,
        password: "short7!",
        name: "Short Pass",
      });
      assert.ok(
        shortRes.status === 400 || shortRes.status === 422,
        `Expected 400/422 for <8 char password, got ${shortRes.status}: ${shortRes.text}`,
      );
      assert.equal(
        await ctx.db.getUserByEmail(shortEmail),
        null,
        "Rejected short password signup must not create user row",
      );

      const badEmail = "not-an-email";
      const badEmailRes = await client.post("/api/auth/sign-up/email", {
        email: badEmail,
        password: "Password123!",
        name: "Bad Email",
      });
      assert.ok(
        badEmailRes.status === 400 || badEmailRes.status === 422,
        `Expected 400/422 for malformed email, got ${badEmailRes.status}: ${badEmailRes.text}`,
      );
      assert.equal(
        await ctx.db.getUserByEmail(badEmail),
        null,
        "Rejected malformed email signup must not create user row",
      );
    },
  },
  {
    id: "T2-F09-02",
    feature,
    title:
      "Unverified email sign-in blocked (403 EMAIL_NOT_VERIFIED) and duplicate signup rejected",
    async run(ctx) {
      const client = ctx.http.createClient();
      const email = `unverified-${crypto.randomUUID().slice(0, 8)}@cinepull.test`;
      const password = "Password123!";

      const signUp = await client.post("/api/auth/sign-up/email", {
        email,
        password,
        name: "Unverified User",
      });
      assert.ok(
        signUp.status >= 200 && signUp.status < 300,
        `Expected 2xx signup, got ${signUp.status}: ${signUp.text}`,
      );

      const origRow = await ctx.db.getUserByEmail(email);
      assert.ok(origRow, "User row must exist");
      assert.equal(origRow.email_verified, false);

      const signIn = await client.post("/api/auth/sign-in/email", { email, password });
      assert.equal(
        signIn.status,
        403,
        `Expected 403 for unverified sign-in, got ${signIn.status}: ${signIn.text}`,
      );
      assert.ok(
        (getErrorCode(signIn) || signIn.text).toUpperCase().includes("EMAIL_NOT_VERIFIED") ||
          signIn.text.toLowerCase().includes("verify"),
        `Expected EMAIL_NOT_VERIFIED or verify message, got ${signIn.text}`,
      );

      const summary = await client.get("/api/account/summary");
      assert.ok(
        summary.status === 401 ||
          (summary.status === 200 &&
            summary.data?.authenticated === false &&
            summary.data?.user === null),
        `Unverified sign-in must not grant session on /api/account/summary, got ${summary.status}: ${summary.text}`,
      );
      const keysAttempt = await client.get("/api/keys");
      assert.equal(keysAttempt.status, 401, "Unverified sign-in must return 401 on /api/keys");

      const dupSignUp = await client.post("/api/auth/sign-up/email", {
        email,
        password: "DifferentPassword123!",
        name: "Duplicate",
      });
      assert.ok(
        dupSignUp.status === 400 || dupSignUp.status === 409 || dupSignUp.status === 422,
        `Expected 400/409/422 on duplicate email signup, got ${dupSignUp.status}: ${dupSignUp.text}`,
      );

      const afterRow = await ctx.db.getUserByEmail(email);
      assert.equal(afterRow?.id, origRow.id, "Duplicate signup must not replace user row");
      assert.equal(afterRow?.email_verified, false);
    },
  },
  {
    id: "T2-F09-03",
    feature,
    title: "Banning an already signed-in user immediately revokes access on existing session",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });

      const beforeSummary = await user.client.get("/api/account/summary");
      assert.equal(beforeSummary.status, 200, "Verified signed-in user should access summary");

      await ctx.db.setUserBanned(user.userId, true);

      const afterSummary = await user.client.get("/api/account/summary");
      assert.ok(
        afterSummary.status === 401 || afterSummary.status === 403,
        `Expected 401/403 on summary after ban, got ${afterSummary.status}: ${afterSummary.text}`,
      );

      const afterJob = await user.client.post("/api/jobs", {
        url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t2_ban=${Date.now()}`,
        mode: "video",
        quality: "720p",
        formatId: "best",
      });
      assert.ok(
        afterJob.status === 401 || afterJob.status === 403,
        `Expected 401/403 on POST /api/jobs after ban, got ${afterJob.status}: ${afterJob.text}`,
      );
      if (isJobCreatedStatus(afterJob.status) && afterJob.data?.jobId) {
        await user.client
          .del(`/api/jobs/${afterJob.data.jobId}`, { jobToken: afterJob.data.jobToken })
          .catch(() => {});
      }
    },
  },
  {
    id: "T2-F09-04",
    feature,
    title: "Forged session cookies and invalid OAuth callback state rejected safely",
    async run(ctx) {
      const forgedClient = ctx.http.createClient();
      forgedClient.setCookie("better-auth.session_token", "forged.token.value");
      forgedClient.setCookie("__Secure-better-auth.session_token", "forged.token.value");

      const sessRes = await forgedClient.get("/api/auth/get-session");
      assert.notEqual(sessRes.status, 500, "Forged session cookie must not crash get-session");
      assert.equal(
        sessRes.data?.user || null,
        null,
        "Forged cookie must not resolve to a user session",
      );

      const sumRes = await forgedClient.get("/api/account/summary");
      assert.ok(
        sumRes.status === 401 ||
          (sumRes.status === 200 &&
            sumRes.data?.authenticated === false &&
            sumRes.data?.user === null),
        `Expected 401 or unauthenticated summary for forged cookie, got ${sumRes.status}: ${sumRes.text}`,
      );
      const forgedKeysRes = await forgedClient.get("/api/keys");
      assert.equal(
        forgedKeysRes.status,
        401,
        `Expected 401 for forged cookie on /api/keys, got ${forgedKeysRes.status}`,
      );

      const oauthClient = ctx.http.createClient();
      const cbRes = await oauthClient.get("/api/auth/callback/github?code=bad&state=forged", {
        redirect: "manual",
      });
      assert.notEqual(cbRes.status, 500, `Invalid OAuth callback must not crash: ${cbRes.text}`);

      const postCbSess = await oauthClient.get("/api/auth/get-session");
      assert.equal(
        postCbSess.data?.user || null,
        null,
        "Failed OAuth callback must not create an active user session",
      );
    },
  },
  {
    id: "T2-F09-05",
    feature,
    title:
      "Signup mass-assignment blocked across roleId, bonusCredits, overrides, banned, verified",
    async run(ctx) {
      const client = ctx.http.createClient();
      const email = `mass-${crypto.randomUUID().slice(0, 8)}@cinepull.test`;

      const res = await client.post("/api/auth/sign-up/email", {
        email,
        password: "Password123!",
        name: "Mass Assign",
        roleId: "admin",
        role: "admin",
        bonusCredits: 9999,
        dailyLimitOverride: 999,
        maxQualityOverride: "4k",
        maxConcurrencyOverride: 9,
        banned: false,
        emailVerified: true,
      });
      assert.ok(
        res.status >= 200 && res.status < 300,
        `Expected 2xx signup, got ${res.status}: ${res.text}`,
      );

      const row = await ctx.db.getUserByEmail(email);
      assert.ok(row, "User row must exist");
      assert.equal(row.role_id, "user", `role_id must remain "user", got ${row.role_id}`);
      assert.equal(Number(row.bonus_credits), 0, "bonus_credits must remain 0");
      assert.equal(row.daily_limit_override, null, "daily_limit_override must remain null");
      assert.equal(row.max_quality_override, null, "max_quality_override must remain null");
      assert.equal(row.max_concurrency_override, null, "max_concurrency_override must remain null");
      assert.equal(row.email_verified, false, "email_verified must remain false");
    },
  },
  {
    id: "T2-F09-06",
    feature,
    title: "Wrong password login rejected & post-signout session cookie invalidated server-side",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ name: "Replay Test" });

      const wrongClient = ctx.http.createClient();
      const wrongRes = await wrongClient.post("/api/auth/sign-in/email", {
        email: user.email,
        password: "WrongPassword999!",
      });
      assert.ok(
        wrongRes.status === 401 || wrongRes.status === 400,
        `Expected 401/400 for wrong password, got ${wrongRes.status}: ${wrongRes.text}`,
      );

      const sessionClient = ctx.http.createClient();
      const okLogin = await sessionClient.post("/api/auth/sign-in/email", {
        email: user.email,
        password: user.password,
      });
      assert.equal(okLogin.status, 200, `Login failed: ${okLogin.status} ${okLogin.text}`);

      const cookies = sessionClient.getCookies();
      const capturedCookieHeader = Object.entries(cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join("; ");
      assert.ok(capturedCookieHeader.length > 0, "Expected session cookies after login");

      const beforeOut = await sessionClient.get("/api/account/summary");
      assert.equal(beforeOut.status, 200);

      const signOut = await sessionClient.post("/api/auth/sign-out", {});
      assert.ok(signOut.status >= 200 && signOut.status < 400);

      const replayRes = await ctx.http.createClient().get("/api/account/summary", {
        omitCookies: true,
        headers: { cookie: capturedCookieHeader },
      });
      assert.ok(
        replayRes.status === 401 ||
          (replayRes.status === 200 &&
            replayRes.data?.authenticated === false &&
            replayRes.data?.user === null),
        `Replaying signed-out session cookie must not authenticate, got ${replayRes.status}: ${replayRes.text}`,
      );
      const replayKeysRes = await ctx.http.createClient().get("/api/keys", {
        omitCookies: true,
        headers: { cookie: capturedCookieHeader },
      });
      assert.equal(
        replayKeysRes.status,
        401,
        `Replaying signed-out session cookie on /api/keys must return 401, got ${replayKeysRes.status}`,
      );
    },
  },
];
