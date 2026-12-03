import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createCompletedJobViaApi, getErrorCode } from "./_helpers.mjs";

export const tests = [
  {
    id: "T4-08",
    feature: "T4",
    tags: ["F3", "F4", "F9", "F12"],
    title: "Admin audit, banned user enforcement, SSRF redirect traps & argv injection defense",
    async run(ctx) {
      const admin = await ctx.helpers.provisionVerifiedUser({ roleId: "admin", bonusCredits: 20 });
      const regular = await ctx.helpers.provisionVerifiedUser({ roleId: "user", bonusCredits: 20 });
      const banned = await ctx.helpers.provisionVerifiedUser({ name: "Banned Actor" });
      await ctx.db.setUserBanned(banned.userId, true);

      const canaryPath = path.join(ctx.env.dataTmpDir, `t4-08-canary-${Date.now()}.txt`);
      let regularJob = null;
      let flaggedJob = null;

      try {
        // 1. Verify INITIAL_ADMIN_EMAIL promotion when explicitly configured
        const initialAdminEmail = process.env.INITIAL_ADMIN_EMAIL?.trim();
        if (initialAdminEmail) {
          let row = await ctx.db.getUserByEmail(initialAdminEmail);
          if (!row) {
            const c = ctx.http.createClient();
            const su = await c.post("/api/auth/sign-up/email", {
              email: initialAdminEmail,
              password: "AdminBootstrap123!",
              name: "Initial Admin",
            });
            assert.ok(su.status >= 200 && su.status < 300);
            await ctx.db.setUserEmailVerified(initialAdminEmail, true);
            row = await ctx.db.getUserByEmail(initialAdminEmail);
          }
          assert.equal(row?.role_id, "admin", "INITIAL_ADMIN_EMAIL must promote to admin");
        }

        // 2. Populate download_logs via regular user job
        regularJob = await createCompletedJobViaApi(ctx, regular.client, {
          url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4?t4_admin_log=${Date.now()}`,
          mode: "video",
          quality: "720p",
        });

        // 3. Admin audit & manual sweep
        const adminLogs = await admin.client.get("/api/admin/logs");
        assert.equal(
          adminLogs.status,
          200,
          `Expected 200 from /api/admin/logs, got ${adminLogs.status}: ${adminLogs.text}`,
        );
        assert.ok(Array.isArray(adminLogs.data?.logs), "Expected logs array");
        assert.ok(
          typeof adminLogs.data?.storageBytes === "number" ||
            typeof adminLogs.data?.storage?.usedBytes === "number" ||
            typeof adminLogs.data?.storage?.bytes === "number" ||
            typeof adminLogs.data?.diskUsageBytes === "number",
          "Expected storage stats in /api/admin/logs",
        );
        assert.ok(
          adminLogs.data?.ipSummary !== undefined ||
            adminLogs.data?.anomalousIps !== undefined ||
            adminLogs.data?.ipAnomalies !== undefined ||
            adminLogs.data?.topIps !== undefined,
          "Expected IP summary/anomalies in /api/admin/logs",
        );

        const adminSweep = await admin.client.post("/api/admin/sweep", {});
        assert.equal(adminSweep.status, 200);
        assert.equal(typeof adminSweep.data?.deletedCount, "number");
        assert.ok(
          typeof adminSweep.data?.totalBytesAfter === "number" ||
            typeof adminSweep.data?.freedBytes === "number",
          `Expected totalBytesAfter or freedBytes, got ${adminSweep.text}`,
        );

        // 4. Role enforcement: regular user -> 403, guest -> 401
        assert.equal((await regular.client.get("/api/admin/logs")).status, 403);
        assert.equal((await regular.client.post("/api/admin/sweep", {})).status, 403);

        const guest = ctx.http.createClient();
        assert.equal((await guest.get("/api/admin/logs")).status, 401);
        assert.equal((await guest.post("/api/admin/sweep", {})).status, 401);

        // 5. Banned user rejected
        const bannedClient = ctx.http.createClient();
        const bannedLogin = await bannedClient.post("/api/auth/sign-in/email", {
          email: banned.email,
          password: banned.password,
        });
        assert.equal(
          bannedLogin.status,
          403,
          `Expected 403 for banned login, got ${bannedLogin.status}`,
        );
        assert.ok(
          (getErrorCode(bannedLogin) || bannedLogin.text).includes("USER_BANNED"),
          `Expected USER_BANNED, got ${bannedLogin.text}`,
        );
        const bannedSum = await bannedClient.get("/api/account/summary");
        assert.ok(
          bannedSum.status === 401 ||
            (bannedSum.status === 200 &&
              bannedSum.data?.authenticated === false &&
              bannedSum.data?.user === null),
          `Banned login must not grant session on /api/account/summary, got ${bannedSum.status}`,
        );
        assert.equal((await bannedClient.get("/api/keys")).status, 401);

        // 6. SSRF direct private CIDRs & fixture redirect traps
        const ssrfTargets = [
          "http://169.254.169.254/latest/meta-data/",
          "http://100.64.0.1/",
          "http://127.0.0.1:9/",
          "http://[::1]:3000/",
          "http://[fc00::1]/",
          `${ctx.fixture.baseUrl}/ssrf/redirect-loopback`,
          `${ctx.fixture.baseUrl}/ssrf/redirect-metadata`,
          `${ctx.fixture.baseUrl}/ssrf/redirect-tailscale`,
          `${ctx.fixture.baseUrl}/ssrf/redirect-chain-6`,
        ];
        for (const target of ssrfTargets) {
          const probeRes = await regular.client.post("/api/probe", { url: target });
          assert.equal(
            probeRes.status,
            403,
            `Expected 403 SSRF_BLOCKED for ${target}, got ${probeRes.status}: ${probeRes.text}`,
          );
          assert.equal(
            getErrorCode(probeRes),
            "SSRF_BLOCKED",
            `Expected SSRF_BLOCKED for ${target}, got ${probeRes.text}`,
          );
        }

        // 7. Argv injection defenses
        const badFormatRes = await regular.client.post("/api/jobs", {
          url: `${ctx.fixture.baseUrl}/media/sample-720p.mp4`,
          mode: "video",
          quality: "720p",
          formatId: "137; rm -rf /",
        });
        assert.equal(
          badFormatRes.status,
          400,
          `Expected 400 for shell-injected formatId, got ${badFormatRes.status}`,
        );

        const flaggedUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?--exec=touch+${encodeURIComponent(canaryPath)}`;
        flaggedJob = await createCompletedJobViaApi(ctx, regular.client, {
          url: flaggedUrl,
          mode: "video",
          quality: "720p",
        });
        assert.equal(
          fs.existsSync(canaryPath),
          false,
          "Flag-like URL query must never execute shell commands",
        );
      } finally {
        fs.rmSync(canaryPath, { force: true });
        for (const j of [regularJob, flaggedJob]) {
          if (j?.jobId) {
            await regular.client
              .del(`/api/jobs/${j.jobId}`, { jobToken: j.jobToken })
              .catch(() => {});
          }
        }
      }
    },
  },
];
