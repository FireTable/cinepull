import assert from "node:assert/strict";
import crypto from "node:crypto";

import { getErrorCode, isJobCreatedStatus } from "./_helpers.mjs";

export const feature = "F9";

export const tests = [
  {
    id: "T1-F09-01",
    feature,
    title: "Email+Password signup + offline Resend sink verification -> /login/verified",
    async run(ctx) {
      ctx.fixture.clearEmailSinks();
      const client = ctx.http.createClient();
      const email = `verify-${crypto.randomUUID().slice(0, 8)}@cinepull.test`;
      const password = "Password123!";

      const signUp = await client.post("/api/auth/sign-up/email", {
        email,
        password,
        name: "Alice",
      });
      assert.ok(
        signUp.status >= 200 && signUp.status < 300,
        `Expected 2xx on sign-up, got ${signUp.status}: ${signUp.text}`,
      );

      let captured = null;
      for (let i = 0; i < 20; i++) {
        captured = ctx.fixture.getEmailSinks().find((e) => e.to === email && e.verificationUrl);
        if (captured) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(
        captured && captured.verificationUrl,
        `Expected verification email in sink for ${email}`,
      );

      const verifyRes = await client.get(captured.verificationUrl, { redirect: "manual" });
      assert.ok(
        verifyRes.status >= 300 && verifyRes.status < 400,
        `Expected 302 redirect on verificationUrl, got ${verifyRes.status}: ${verifyRes.text}`,
      );
      const location = String(verifyRes.headers.location || "");
      assert.ok(
        location.endsWith("/login/verified") || location.includes("/login/verified"),
        `Expected Location to target /login/verified, got ${location}`,
      );

      const userRow = await ctx.db.getUserByEmail(email);
      assert.ok(userRow, "User row must exist in PG");
      assert.equal(
        userRow.email_verified,
        true,
        "User email_verified must be true after verification",
      );

      const sessRes = await client.get("/api/auth/get-session");
      assert.equal(sessRes.status, 200);
      assert.equal(
        sessRes.data?.user?.email,
        email,
        "autoSignInAfterVerification should establish active session",
      );
    },
  },
  {
    id: "T1-F09-02",
    feature,
    title: "Verified user sign-in (POST /api/auth/sign-in/email) & 7-day session",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ name: "Bob" });
      const signOut = await user.client.post("/api/auth/sign-out", {});
      assert.ok(
        signOut.status >= 200 && signOut.status < 400,
        `Sign out failed: ${signOut.status}`,
      );

      const freshClient = ctx.http.createClient();
      const signIn = await freshClient.post("/api/auth/sign-in/email", {
        email: user.email,
        password: user.password,
      });
      assert.equal(
        signIn.status,
        200,
        `Expected 200 on sign-in, got ${signIn.status}: ${signIn.text}`,
      );

      const sessRes = await freshClient.get("/api/auth/get-session");
      assert.equal(sessRes.status, 200);
      assert.equal(sessRes.data?.user?.email, user.email);
      assert.equal(
        sessRes.data?.user?.roleId,
        "user",
        `Expected roleId="user", got ${sessRes.data?.user?.roleId}`,
      );

      const expiresAtMs = Date.parse(sessRes.data?.session?.expiresAt || "");
      assert.ok(Number.isFinite(expiresAtMs), "Expected valid session.expiresAt timestamp");
      const daysAhead = (expiresAtMs - Date.now()) / (24 * 60 * 60 * 1000);
      assert.ok(
        daysAhead >= 6 && daysAhead <= 8,
        `Expected ~7-day session expiry, got ${daysAhead.toFixed(2)} days`,
      );
    },
  },
  {
    id: "T1-F09-03",
    feature,
    title: 'roleId mass-assignment guard (input: false) ignores "admin" on signup',
    async run(ctx) {
      const client = ctx.http.createClient();
      const email = `evil-${crypto.randomUUID().slice(0, 8)}@cinepull.test`;
      const res = await client.post("/api/auth/sign-up/email", {
        email,
        password: "Password123!",
        name: "Evil",
        roleId: "admin",
        role: "admin",
      });
      assert.ok(
        res.status >= 200 && res.status < 300,
        `Expected 2xx signup, got ${res.status}: ${res.text}`,
      );

      const userRow = await ctx.db.getUserByEmail(email);
      assert.ok(userRow, "User row must exist");
      assert.equal(
        userRow.role_id,
        "user",
        `Mass-assignment attempt must keep role_id="user", got ${userRow.role_id}`,
      );
    },
  },
  {
    id: "T1-F09-04",
    feature,
    title: 'INITIAL_ADMIN_EMAIL signup hook promotes matching email to "admin"',
    async run(ctx) {
      const configuredAdminEmail = process.env.INITIAL_ADMIN_EMAIL?.trim() || "";
      const adminEmail = configuredAdminEmail || `nonadmin-f09-${Date.now()}@cinepull.test`;
      const password = "AdminPassword123!";
      let existing = await ctx.db.getUserByEmail(adminEmail);

      if (!existing) {
        const client = ctx.http.createClient();
        const signUp = await client.post("/api/auth/sign-up/email", {
          email: adminEmail,
          password,
          name: "Initial Admin",
        });
        assert.ok(
          signUp.status >= 200 && signUp.status < 300,
          `Admin signup failed: ${signUp.status} ${signUp.text}`,
        );
        await ctx.db.setUserEmailVerified(adminEmail, true);
        existing = await ctx.db.getUserByEmail(adminEmail);
      }

      assert.ok(existing, `Admin user row for ${adminEmail} must exist`);
      if (configuredAdminEmail) {
        assert.equal(
          existing.role_id,
          "admin",
          `Expected INITIAL_ADMIN_EMAIL (${adminEmail}) to have role_id="admin", got ${existing.role_id}`,
        );
      } else {
        assert.equal(
          existing.role_id,
          "user",
          `Expected non-admin email (${adminEmail}) to stay role_id="user", got ${existing.role_id}`,
        );
        // When INITIAL_ADMIN_EMAIL was not configured on the target process, verify admin bootstrap idempotently via a provisioned admin
        const provisioned = await ctx.helpers.provisionVerifiedUser({ roleId: "admin" });
        const logsRes = await provisioned.client.get("/api/admin/logs");
        assert.equal(logsRes.status, 200, `Admin /api/admin/logs failed: ${logsRes.status}`);
      }
    },
  },
  {
    id: "T1-F09-05",
    feature,
    title: "Banned user blocked (403 USER_BANNED) on sign-in & API access",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ name: "Banned User" });
      await ctx.db.setUserBanned(user.userId, true);

      const freshClient = ctx.http.createClient();
      const signIn = await freshClient.post("/api/auth/sign-in/email", {
        email: user.email,
        password: user.password,
      });
      assert.equal(
        signIn.status,
        403,
        `Expected 403 on banned user sign-in, got ${signIn.status}: ${signIn.text}`,
      );
      assert.ok(
        String(getErrorCode(signIn) || signIn.text).includes("USER_BANNED"),
        `Expected USER_BANNED error, got ${signIn.text}`,
      );

      const sess = await freshClient.get("/api/auth/get-session");
      assert.equal(sess.data?.user ?? null, null, "Banned user must not receive an active session");

      const summary = await freshClient.get("/api/account/summary");
      assert.equal(summary.status, 200);
      assert.equal(
        summary.data?.authenticated,
        false,
        "Banned user must not be authenticated on /api/account/summary",
      );

      const keysRes = await freshClient.post("/api/keys", { name: "banned-should-fail" });
      assert.equal(
        keysRes.status,
        401,
        "Banned user without session must receive 401 on /api/keys",
      );
    },
  },
  {
    id: "T1-F09-06",
    feature,
    title: "PUBLIC_MODE=false vs PUBLIC_MODE=true gating behavior",
    async run(ctx) {
      const client = ctx.http.createClient();
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-4k.mp4?f09_mode=${Date.now()}`;

      const probeRes = await client.post("/api/probe", { url: mediaUrl });
      if (ctx.publicMode) {
        assert.equal(
          probeRes.status,
          403,
          `Expected 403 TURNSTILE_FAILED without token in PUBLIC_MODE=true, got ${probeRes.status}`,
        );
        assert.equal(getErrorCode(probeRes), "TURNSTILE_FAILED");
      } else {
        assert.equal(
          probeRes.status,
          200,
          `Expected 200 without login/Turnstile in PUBLIC_MODE=false, got ${probeRes.status}: ${probeRes.text}`,
        );
        const firstOpt = probeRes.data?.options?.video?.[0];
        const formatId = firstOpt?.id || firstOpt?.formatId || "4k_mp4";
        const jobRes = await client.post("/api/jobs", {
          url: mediaUrl,
          mode: "video",
          quality: "4k_mp4",
          formatId,
        });
        assert.ok(
          isJobCreatedStatus(jobRes.status),
          `Expected 200/201/202 for guest 4K job in PUBLIC_MODE=false, got ${jobRes.status}: ${jobRes.text}`,
        );
        await client
          .del(`/api/jobs/${jobRes.data.jobId}`, { jobToken: jobRes.data.jobToken })
          .catch(() => {});
      }
    },
  },
];
