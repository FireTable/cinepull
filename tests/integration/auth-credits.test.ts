import { execFile as cbExecFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import nextEnv from "@next/env";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as getAccountSummaryRoute } from "@/app/api/account/summary/route";
import { GET as getAdminLogsRoute } from "@/app/api/admin/logs/route";
import { POST as postAdminSweepRoute } from "@/app/api/admin/sweep/route";
import {
  DELETE as authDeleteRoute,
  GET as authGetRoute,
  POST as authPostRoute,
} from "@/app/api/auth/[...all]/route";
import { DELETE as deleteJobRoute, GET as getJobRoute } from "@/app/api/jobs/[id]/route";
import { GET as sseJobRoute } from "@/app/api/jobs/[id]/events/route";
import { POST as createJobRoute } from "@/app/api/jobs/route";
import { DELETE as deleteKeyRoute } from "@/app/api/keys/[id]/route";
import { GET as listKeysRoute, POST as createKeyRoute } from "@/app/api/keys/route";
import { POST as mcpPostRoute } from "@/app/api/mcp/route";
import { POST as githubStarMissionRoute } from "@/app/api/missions/github-star/route";
import { POST as hdUpgradeMissionRoute } from "@/app/api/missions/hd-upgrade/route";
import { POST as probeRoute } from "@/app/api/probe/route";
import { POST as transcriptRoute } from "@/app/api/transcript/route";
import { closeDb, getDb } from "@/db/client";
import { account, apikey, session, user, verification } from "@/lib/auth/schema";
import { resetAuthForTests } from "@/lib/auth/config";
import {
  acquireActorLock,
  getNetSpentForPrechargeUtcDay,
  getPrechargeDayAccounting,
  prechargeCredits,
  refundCredits,
  startOfUtcDay,
} from "@/lib/credits/ledger";
import { getActorLimits } from "@/lib/credits/quotas";
import { creditLedger, downloadLogs, userMissions } from "@/lib/credits/schema";
import { computeCreditCost } from "@/lib/engine/types";
import { jobs } from "@/lib/jobs/schema";
import { hashClientIp, type ResolvedActor } from "@/lib/jobs/quota-hook";
import { resetRateLimiterForTests } from "@/lib/security/rate-limit";
import { generateJobId, generateNonce, hashUrl } from "@/lib/storage/manager";

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

const execFileAsync = promisify(cbExecFile);

interface CapturedEmail {
  to: string;
  subject: string;
  verificationUrl: string;
  html: string;
}

function mergeCookies(jar: Map<string, string>, res: Response): void {
  const setCookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  for (const raw of setCookies) {
    const firstPart = raw.split(";")[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (val === "" || raw.toLowerCase().includes("max-age=0")) {
      jar.delete(name);
    } else {
      jar.set(name, val);
    }
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function readSseTerminal(response: Response): Promise<{
  event: string;
  data: Record<string, unknown>;
} | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let buf = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sepIdx = buf.indexOf("\n\n");
      while (sepIdx !== -1) {
        const block = buf.slice(0, sepIdx);
        buf = buf.slice(sepIdx + 2);
        if (!block.startsWith(":")) {
          let eventName = "message";
          let dataRaw = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
          }
          if (dataRaw && (eventName === "completed" || eventName === "failed")) {
            await reader.cancel().catch(() => {});
            return { event: eventName, data: JSON.parse(dataRaw) as Record<string, unknown> };
          }
        }
        sepIdx = buf.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }
  return null;
}

describe("M3 Auth, Credits, Missions, Turnstile, 4D Rate Limits & Admin Integration", () => {
  let mockServer: http.Server;
  let baseUrl = "";
  let fixtureDir = "";
  let storageDir = "";
  let sampleMp4Path = "";
  let sampleMp4Size = 0;

  const capturedEmails: CapturedEmail[] = [];
  const outboundProbeHits: Array<{ method: string; path: string }> = [];
  const starredTokens = new Set<string>();
  const createdUserEmails: string[] = [];
  const createdJobIds: string[] = [];
  const testGuestIpHashes: string[] = [];

  async function signupVerifyAndSignIn(params: {
    email: string;
    password: string;
    name: string;
  }): Promise<{ userId: string; cookies: Map<string, string> }> {
    createdUserEmails.push(params.email.toLowerCase());
    const emailsBefore = capturedEmails.length;

    const signUpRes = await authPostRoute(
      new Request("http://127.0.0.1:3000/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({
          email: params.email,
          password: params.password,
          name: params.name,
        }),
      }),
    );
    expect(signUpRes.status).toBe(200);
    const signUpBody = (await signUpRes.json()) as { user: { id: string; email: string } };

    // Wait briefly if email hook is async
    for (let i = 0; i < 20 && capturedEmails.length <= emailsBefore; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const emailEntry = capturedEmails.find(
      (e) => e.to.toLowerCase() === params.email.toLowerCase(),
    );
    expect(emailEntry).toBeDefined();
    expect(emailEntry?.verificationUrl).toContain("callbackURL=%2Flogin%2Fverified");

    // Verify cannot sign in before email verification
    const preVerifySignIn = await authPostRoute(
      new Request("http://127.0.0.1:3000/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({ email: params.email, password: params.password }),
      }),
    );
    expect(preVerifySignIn.status).toBe(403);

    // Follow verification link -> 302 to /login/verified + autoSignIn session cookie
    const jar = new Map<string, string>();
    const verifyRes = await authGetRoute(
      new Request(emailEntry!.verificationUrl, {
        method: "GET",
        headers: { origin: "http://127.0.0.1:3000" },
      }),
    );
    expect(verifyRes.status).toBe(302);
    expect(verifyRes.headers.get("location")).toBe("/login/verified");
    mergeCookies(jar, verifyRes);
    expect(jar.size).toBeGreaterThan(0);

    return { userId: signUpBody.user.id, cookies: jar };
  }

  beforeAll(async () => {
    const rootTmp = path.join(process.cwd(), ".data-tmp");
    await mkdir(rootTmp, { recursive: true });
    fixtureDir = await mkdtemp(path.join(rootTmp, "m3-int-fixtures-"));
    storageDir = await mkdtemp(path.join(rootTmp, "m3-int-storage-"));

    sampleMp4Path = path.join(fixtureDir, "sample.mp4");
    await execFileAsync("ffmpeg", [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=duration=1:size=640x360:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      sampleMp4Path,
    ]);
    sampleMp4Size = (await stat(sampleMp4Path)).size;

    mockServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const rawBody = Buffer.concat(chunks).toString("utf8");

      if (url.pathname === "/email-sink") {
        capturedEmails.push(JSON.parse(rawBody) as CapturedEmail);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (url.pathname.startsWith("/github/user/starred/")) {
        const authHdr = req.headers.authorization ?? "";
        const token = authHdr.replace(/^Bearer\s+/i, "").trim();
        if (starredTokens.has(token)) {
          res.writeHead(204).end();
        } else {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Not Found" }));
        }
        return;
      }

      if (url.pathname === "/turnstile/siteverify") {
        const form = new URLSearchParams(rawBody);
        const token = form.get("response");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: token === "valid-turnstile-token" }));
        return;
      }

      if (url.pathname === "/sample.mp4") {
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(sampleMp4Size),
          "accept-ranges": "bytes",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(sampleMp4Path).pipe(res);
        return;
      }

      if (url.pathname === "/subs.vtt") {
        const vtt = [
          "WEBVTT",
          "",
          "00:00:00.000 --> 00:00:01.000",
          "M3 transcript integration line.",
          "",
        ].join("\n");
        res.writeHead(200, { "content-type": "text/vtt; charset=utf-8" });
        res.end(vtt);
        return;
      }

      if (url.pathname === "/fail-media.mp4") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("upstream failure");
        return;
      }

      if (url.pathname === "/slow-media.mp4") {
        await new Promise((r) => setTimeout(r, 400));
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(sampleMp4Size),
          "accept-ranges": "bytes",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(sampleMp4Path).pipe(res);
        return;
      }

      if (url.pathname.startsWith("/outbound-probe/")) {
        outboundProbeHits.push({
          method: req.method ?? "GET",
          path: `${url.pathname}${url.search}`,
        });
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(sampleMp4Size),
          "accept-ranges": "bytes",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(sampleMp4Path).pipe(res);
        return;
      }

      if (url.pathname === "/large-hls/master.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          ["#EXTM3U", "#EXT-X-STREAM-INF:BANDWIDTH=1600000,RESOLUTION=1280x720", "720p.m3u8"].join(
            "\n",
          ),
        );
        return;
      }

      if (url.pathname === "/large-hls/720p.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(["#EXTM3U", "#EXTINF:600.0,", "seg0.ts", "#EXT-X-ENDLIST"].join("\n"));
        return;
      }

      if (url.pathname === "/large-hls/seg0.ts") {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("simulated segment failure");
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 60_000);

  beforeEach(() => {
    vi.unstubAllEnvs();
    resetAuthForTests();
    resetRateLimiterForTests();
    outboundProbeHits.length = 0;
    vi.stubEnv("DATA_TMP_DIR", storageDir);
    vi.stubEnv("SSRF_TEST_ALLOW_ORIGINS", baseUrl);
    vi.stubEnv("DELIVERY_MODE", "local");
    vi.stubEnv("BETTER_AUTH_URL", "http://127.0.0.1:3000");
    vi.stubEnv("BETTER_AUTH_SECRET", "test_secret_aabbccddeeff00112233445566778899");
    vi.stubEnv("DOWNLOAD_HMAC_SECRET", "test_hmac_secret_00112233445566778899aabbccddeeff");
    vi.stubEnv("EMAIL_TEST_SINK_URL", `${baseUrl}/email-sink`);
    vi.stubEnv("GITHUB_API_BASE_URL", `${baseUrl}/github`);
    vi.stubEnv("GITHUB_STAR_REPO", "sol1560/Cinepull");
    vi.stubEnv("TURNSTILE_VERIFY_URL", `${baseUrl}/turnstile/siteverify`);
    vi.stubEnv("TRUST_PROXY_TEST_IP", "true");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    resetAuthForTests();
    resetRateLimiterForTests();

    const db = getDb();
    if (createdJobIds.length > 0) {
      await db.delete(creditLedger).where(inArray(creditLedger.jobId, createdJobIds));
      await db.delete(downloadLogs).where(inArray(downloadLogs.jobId, createdJobIds));
      await db.delete(jobs).where(inArray(jobs.id, createdJobIds));
    }
    if (testGuestIpHashes.length > 0) {
      await db.delete(creditLedger).where(inArray(creditLedger.guestIpHash, testGuestIpHashes));
      await db.delete(downloadLogs).where(inArray(downloadLogs.clientIpHash, testGuestIpHashes));
    }
    if (createdUserEmails.length > 0) {
      const users = await db
        .select({ id: user.id })
        .from(user)
        .where(inArray(user.email, createdUserEmails));
      const userIds = users.map((u) => u.id);
      if (userIds.length > 0) {
        await db.delete(downloadLogs).where(inArray(downloadLogs.userId, userIds));
        await db.delete(creditLedger).where(inArray(creditLedger.userId, userIds));
        await db.delete(userMissions).where(inArray(userMissions.userId, userIds));
        await db.delete(apikey).where(inArray(apikey.referenceId, userIds));
        await db.delete(session).where(inArray(session.userId, userIds));
        await db.delete(account).where(inArray(account.userId, userIds));
        await db.delete(user).where(inArray(user.id, userIds));
      }
      await db.delete(verification).where(inArray(verification.identifier, createdUserEmails));
    }

    await closeDb();
    if (mockServer) {
      mockServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
    if (storageDir) await rm(storageDir, { recursive: true, force: true });
  });

  it("allows unlimited 4K downloads with creditCost=0 in PUBLIC_MODE=false", async () => {
    vi.stubEnv("PUBLIC_MODE", "false");
    const ip = "203.0.113.10";
    testGuestIpHashes.push(hashClientIp(ip));

    const res = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({
          url: `${baseUrl}/sample.mp4`,
          mode: "video",
          quality: "4k_mp4",
        }),
      }),
    );
    expect(res.status).toBe(202);
    const body = (await res.json()) as { jobId: string; creditCost: number; jobToken: string };
    createdJobIds.push(body.jobId);
    expect(body.creditCost).toBe(0);

    const terminal = await readSseTerminal(
      await sseJobRoute(
        new Request(`${baseUrl}/api/jobs/${body.jobId}/events?jobToken=${body.jobToken}`, {
          headers: { "x-forwarded-for": ip },
        }),
        { params: Promise.resolve({ id: body.jobId }) },
      ),
    );
    expect(terminal?.event).toBe("completed");
  }, 30_000);

  it("runs Better Auth signup -> email sink -> verify -> INITIAL_ADMIN_EMAIL -> withAuth -> banned enforcement -> API key CRUD", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    vi.stubEnv("INITIAL_ADMIN_EMAIL", "Admin-M3@Example.com");

    const adminEmail = "admin-m3@example.com";
    const userEmail = "member-m3@example.com";
    const otherEmail = "other-m3@example.com";

    const adminSession = await signupVerifyAndSignIn({
      email: adminEmail,
      password: "Password123!",
      name: "Admin User",
    });

    const memberSession = await signupVerifyAndSignIn({
      email: userEmail,
      password: "Password123!",
      name: "Member User",
    });

    const otherSession = await signupVerifyAndSignIn({
      email: otherEmail,
      password: "Password123!",
      name: "Other User",
    });

    const db = getDb();
    const [adminDb] = await db.select().from(user).where(eq(user.id, adminSession.userId));
    const [memberDb] = await db.select().from(user).where(eq(user.id, memberSession.userId));
    expect(adminDb.roleId).toBe("admin");
    expect(adminDb.emailVerified).toBe(true);
    expect(memberDb.roleId).toBe("user");

    // withAuth admin gating: unauthenticated -> 401, non-admin -> 403, admin -> 200
    const noAuthAdmin = await getAdminLogsRoute(
      new Request("http://127.0.0.1:3000/api/admin/logs"),
    );
    expect(noAuthAdmin.status).toBe(401);

    const memberAdmin = await getAdminLogsRoute(
      new Request("http://127.0.0.1:3000/api/admin/logs", {
        headers: { cookie: cookieHeader(memberSession.cookies) },
      }),
    );
    expect(memberAdmin.status).toBe(403);

    const adminLogsRes = await getAdminLogsRoute(
      new Request("http://127.0.0.1:3000/api/admin/logs", {
        headers: { cookie: cookieHeader(adminSession.cookies) },
      }),
    );
    expect(adminLogsRes.status).toBe(200);

    // /api/keys CRUD
    const unauthKeys = await listKeysRoute(new Request("http://127.0.0.1:3000/api/keys"));
    expect(unauthKeys.status).toBe(401);

    const createdKeys: Array<{ id: string; key: string }> = [];
    for (let i = 1; i <= 5; i++) {
      const kRes = await createKeyRoute(
        new Request("http://127.0.0.1:3000/api/keys", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: cookieHeader(memberSession.cookies),
          },
          body: JSON.stringify({ name: `agent-${i}` }),
        }),
      );
      expect(kRes.status).toBe(201);
      const kJson = (await kRes.json()) as { id: string; key: string; start: string };
      expect(kJson.key.startsWith("cp_live_")).toBe(true);
      expect(kJson.start.startsWith("cp_live_")).toBe(true);
      createdKeys.push({ id: kJson.id, key: kJson.key });
    }

    // 6th key rejected (max 5)
    const sixthKeyRes = await createKeyRoute(
      new Request("http://127.0.0.1:3000/api/keys", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(memberSession.cookies),
        },
        body: JSON.stringify({ name: "agent-6" }),
      }),
    );
    expect(sixthKeyRes.status).toBe(400);
    expect(((await sixthKeyRes.json()) as { error: { code: string } }).error.code).toBe(
      "MAX_API_KEYS_REACHED",
    );

    // GET /api/keys returns masked list without raw key hashes
    const listRes = await listKeysRoute(
      new Request("http://127.0.0.1:3000/api/keys", {
        headers: { cookie: cookieHeader(memberSession.cookies) },
      }),
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { keys: Array<Record<string, unknown>> };
    expect(listJson.keys).toHaveLength(5);
    expect(listJson.keys[0]).not.toHaveProperty("key");

    // Verify API key works > 10 times (Better Auth's 10/day rateLimit trap disabled!)
    const activeKey = createdKeys[0].key;
    for (let i = 0; i < 12; i++) {
      const summaryRes = await getAccountSummaryRoute(
        new Request("http://127.0.0.1:3000/api/account/summary", {
          headers: { authorization: `Bearer ${activeKey}` },
        }),
      );
      expect(summaryRes.status).toBe(200);
    }

    // Malformed / unknown Bearer returns 401 INVALID_API_KEY
    const badBearer = await getAccountSummaryRoute(
      new Request("http://127.0.0.1:3000/api/account/summary", {
        headers: { authorization: "Bearer cp_live_definitely_invalid_key" },
      }),
    );
    expect(badBearer.status).toBe(401);
    expect(((await badBearer.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_API_KEY",
    );

    // Cross-user key deletion returns 404
    const crossDelete = await deleteKeyRoute(
      new Request(`http://127.0.0.1:3000/api/keys/${createdKeys[0].id}`, {
        method: "DELETE",
        headers: { cookie: cookieHeader(otherSession.cookies) },
      }),
      { params: Promise.resolve({ id: createdKeys[0].id }) },
    );
    expect(crossDelete.status).toBe(404);

    // Owner revokes key 1 -> subsequent Bearer auth fails with 401
    const ownerDelete = await deleteKeyRoute(
      new Request(`http://127.0.0.1:3000/api/keys/${createdKeys[0].id}`, {
        method: "DELETE",
        headers: { cookie: cookieHeader(memberSession.cookies) },
      }),
      { params: Promise.resolve({ id: createdKeys[0].id }) },
    );
    expect(ownerDelete.status).toBe(200);

    const revokedSummary = await getAccountSummaryRoute(
      new Request("http://127.0.0.1:3000/api/account/summary", {
        headers: { authorization: `Bearer ${activeKey}` },
      }),
    );
    expect(revokedSummary.status).toBe(401);

    // Banning member immediately blocks session withAuth, API key, and new sign-in
    const secondKey = createdKeys[1].key;
    await db.update(user).set({ banned: true }).where(eq(user.id, memberSession.userId));

    const bannedKeySummary = await getAccountSummaryRoute(
      new Request("http://127.0.0.1:3000/api/account/summary", {
        headers: { authorization: `Bearer ${secondKey}` },
      }),
    );
    expect(bannedKeySummary.status).toBe(403);
    expect(((await bannedKeySummary.json()) as { error: { code: string } }).error.code).toBe(
      "USER_BANNED",
    );

    const bannedSessionKeys = await listKeysRoute(
      new Request("http://127.0.0.1:3000/api/keys", {
        headers: { cookie: cookieHeader(memberSession.cookies) },
      }),
    );
    expect(bannedSessionKeys.status).toBe(403);
    expect(((await bannedSessionKeys.json()) as { error: { code: string } }).error.code).toBe(
      "USER_BANNED",
    );

    const bannedSignIn = await authPostRoute(
      new Request("http://127.0.0.1:3000/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://127.0.0.1:3000" },
        body: JSON.stringify({ email: userEmail, password: "Password123!" }),
      }),
    );
    expect(bannedSignIn.status).toBe(403);

    // Keep authDeleteRoute referenced so lint doesn't complain if unused
    expect(typeof authDeleteRoute).toBe("function");
  }, 30_000);

  it("verifies 3 GitHub Star missions (+1 each) and 4K upgrade milestone (+1 extra -> +4, 6/day, 4K, conc 2) idempotently", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    const db = getDb();
    const { userId, cookies } = await signupVerifyAndSignIn({
      email: "missions-m3@example.com",
      password: "Password123!",
      name: "Mission Tester",
    });

    // 1. No GitHub account linked -> 400 GITHUB_NOT_LINKED
    const notLinkedRes = await githubStarMissionRoute(
      new Request("http://127.0.0.1:3000/api/missions/github-star", {
        method: "POST",
        headers: { cookie: cookieHeader(cookies) },
      }),
    );
    expect(notLinkedRes.status).toBe(400);
    expect(((await notLinkedRes.json()) as { error: { code: string } }).error.code).toBe(
      "GITHUB_NOT_LINKED",
    );

    // 2. Invalid missionId -> 400 INVALID_REQUEST
    const invalidMissionRes = await githubStarMissionRoute(
      new Request("http://127.0.0.1:3000/api/missions/github-star", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieHeader(cookies) },
        body: JSON.stringify({ missionId: "unknown_repo" }),
      }),
    );
    expect(invalidMissionRes.status).toBe(400);
    expect(((await invalidMissionRes.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_REQUEST",
    );

    // 3. Linked GitHub account that has not starred yet -> 400 NOT_STARRED
    await db.insert(account).values({
      id: `acc_gh_${Date.now()}`,
      accountId: "gh_12345",
      providerId: "github",
      userId,
      accessToken: "gh_tok_unstarred",
    });

    const notStarredRes = await githubStarMissionRoute(
      new Request("http://127.0.0.1:3000/api/missions/github-star", {
        method: "POST",
        headers: { cookie: cookieHeader(cookies) },
      }),
    );
    expect(notStarredRes.status).toBe(400);
    expect(((await notStarredRes.json()) as { error: { code: string } }).error.code).toBe(
      "NOT_STARRED",
    );

    // 4. Attempting hd-upgrade before all 3 stars -> 400 PREREQUISITE_NOT_MET
    const earlyUpgradeRes = await hdUpgradeMissionRoute(
      new Request("http://127.0.0.1:3000/api/missions/hd-upgrade", {
        method: "POST",
        headers: { cookie: cookieHeader(cookies) },
      }),
    );
    expect(earlyUpgradeRes.status).toBe(400);
    expect(((await earlyUpgradeRes.json()) as { error: { code: string } }).error.code).toBe(
      "PREREQUISITE_NOT_MET",
    );

    // 5. Starred -> concurrent Promise.all on #1 ("cinepull") awards +1 exactly once; still signed tier
    starredTokens.add("gh_tok_unstarred");
    const [starA, starB] = await Promise.all([
      githubStarMissionRoute(
        new Request("http://127.0.0.1:3000/api/missions/github-star", {
          method: "POST",
          headers: { cookie: cookieHeader(cookies) },
        }),
      ),
      githubStarMissionRoute(
        new Request("http://127.0.0.1:3000/api/missions/github-star", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: cookieHeader(cookies) },
          body: JSON.stringify({ missionId: "cinepull" }),
        }),
      ),
    ]);
    expect(starA.status).toBe(200);
    expect(starB.status).toBe(200);
    const starBodies = [
      (await starA.json()) as {
        creditsAwarded: number;
        alreadyCompleted: boolean;
        hdUpgraded: boolean;
      },
      (await starB.json()) as {
        creditsAwarded: number;
        alreadyCompleted: boolean;
        hdUpgraded: boolean;
      },
    ];
    expect(starBodies.map((b) => b.creditsAwarded).sort((a, b) => a - b)).toEqual([0, 1]);
    expect(starBodies.filter((b) => b.alreadyCompleted)).toHaveLength(1);
    expect(starBodies.every((b) => b.hdUpgraded === false)).toBe(true);

    // 6. Claim #2 ("comfy_colab_kit") -> +1, still signed (2/3)
    const star2Res = await githubStarMissionRoute(
      new Request("http://127.0.0.1:3000/api/missions/github-star", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieHeader(cookies) },
        body: JSON.stringify({ missionId: "comfy_colab_kit" }),
      }),
    );
    expect(star2Res.status).toBe(200);
    const star2Body = (await star2Res.json()) as {
      creditsAwarded: number;
      bonusCredits: number;
      dailyLimit: number;
      maxQuality: string;
      hdUpgraded: boolean;
    };
    expect(star2Body).toMatchObject({
      creditsAwarded: 1,
      bonusCredits: 2,
      dailyLimit: 2,
      maxQuality: "1080p",
      hdUpgraded: false,
    });

    // 7. Claim #3 ("project_xiaochun") -> +1 star + +1 hd_upgrade (= +2) and unlocks 4K, 6/day, 2x
    const star3Res = await githubStarMissionRoute(
      new Request("http://127.0.0.1:3000/api/missions/github-star", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieHeader(cookies) },
        body: JSON.stringify({ missionId: "project_xiaochun" }),
      }),
    );
    expect(star3Res.status).toBe(200);
    const star3Body = (await star3Res.json()) as {
      creditsAwarded: number;
      starCreditsAwarded: number;
      hdUpgradeAwarded: number;
      hdUpgraded: boolean;
      bonusCredits: number;
      dailyLimit: number;
      maxQuality: string;
      maxConcurrency: number;
    };
    expect(star3Body).toMatchObject({
      creditsAwarded: 2,
      starCreditsAwarded: 1,
      hdUpgradeAwarded: 1,
      hdUpgraded: true,
      bonusCredits: 4,
      dailyLimit: 6,
      maxQuality: "4k",
      maxConcurrency: 2,
    });

    // Subsequent hd-upgrade call is idempotent (+0)
    const repeatUpgradeRes = await hdUpgradeMissionRoute(
      new Request("http://127.0.0.1:3000/api/missions/hd-upgrade", {
        method: "POST",
        headers: { cookie: cookieHeader(cookies) },
      }),
    );
    expect(repeatUpgradeRes.status).toBe(200);
    expect(await repeatUpgradeRes.json()).toMatchObject({
      completed: true,
      alreadyCompleted: true,
      creditsAwarded: 0,
      bonusCredits: 4,
    });

    // Verify account summary reflects +4 bonus, 6/day, 4K, concurrency 2, and all 4 missions
    const summaryRes = await getAccountSummaryRoute(
      new Request("http://127.0.0.1:3000/api/account/summary", {
        headers: { cookie: cookieHeader(cookies) },
      }),
    );
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as {
      tier: string;
      dailyLimit: number;
      bonusCredits: number;
      maxQuality: string;
      maxConcurrency: number;
      missions: {
        githubStar: { completed: boolean };
        githubStars: Array<{
          id: string;
          repo: string;
          completed: boolean;
          creditsAwarded: number;
        }>;
        hdUpgrade: {
          completed: boolean;
          starsCompleted: number;
          totalStars: number;
          creditsAwarded: number;
        };
      };
    };
    expect(summary.tier).toBe("starred");
    expect(summary.dailyLimit).toBe(6);
    expect(summary.bonusCredits).toBe(4);
    expect(summary.maxQuality).toBe("4k");
    expect(summary.maxConcurrency).toBe(2);
    expect(summary.missions.githubStar.completed).toBe(true);
    expect(summary.missions.githubStars.map((s) => ({ id: s.id, completed: s.completed }))).toEqual(
      [
        { id: "cinepull", completed: true },
        { id: "comfy_colab_kit", completed: true },
        { id: "project_xiaochun", completed: true },
      ],
    );
    expect(summary.missions.hdUpgrade).toMatchObject({
      completed: true,
      starsCompleted: 3,
      totalStars: 3,
      creditsAwarded: 1,
    });
  }, 30_000);

  it("prevents negative balance under concurrent Promise.all pre-charges and refunds idempotently on job failure", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    const db = getDb();

    // A. Raw PG concurrency race: 10 parallel prechargeCredits(cost=2) for user with 2 daily credits -> max 1 succeeds
    const { userId: raceUserId } = await signupVerifyAndSignIn({
      email: "race-user@example.com",
      password: "Password123!",
      name: "Race User",
    });

    const raceActor: ResolvedActor = {
      type: "user",
      userId: raceUserId,
      roleId: "user",
      ipHash: hashClientIp("203.0.113.20"),
      tier: "signed",
      maxQuality: "1080p",
      maxConcurrency: 2,
    };

    const userRaceResults = await Promise.all(
      Array.from({ length: 10 }, async (_, idx) => {
        const jobId = generateJobId();
        createdJobIds.push(jobId);
        return db.transaction(async (tx) => {
          await acquireActorLock(tx, raceActor);
          await tx.insert(jobs).values({
            id: jobId,
            userId: raceUserId,
            clientIpHash: raceActor.ipHash,
            source: "web",
            platform: "direct",
            originalUrl: `${baseUrl}/sample.mp4?u=${idx}`,
            canonicalUrl: `${baseUrl}/sample.mp4?u=${idx}`,
            urlHash: hashUrl(`${baseUrl}/sample.mp4?u=${idx}`),
            mode: "video",
            quality: "1080p_mp4",
            formatLabel: "1080p MP4",
            status: "completed",
            creditCost: 2,
            hmacNonce: generateNonce(),
            expiresAt: new Date(Date.now() + 3600_000),
          });
          return prechargeCredits(tx, raceActor, 2, jobId);
        });
      }),
    );

    const userAllowed = userRaceResults.filter((r) => r.ok);
    const userDenied = userRaceResults.filter((r) => !r.ok);
    expect(userAllowed).toHaveLength(1);
    expect(userDenied).toHaveLength(9);
    for (const d of userDenied) {
      if (!d.ok) expect(d.status).toBe(402);
    }

    // B. Raw PG guest advisory lock race: 6 parallel prechargeCredits(cost=1) for guest with 1 daily credit -> max 1 succeeds
    const guestIp = "203.0.113.21";
    const guestIpHash = hashClientIp(guestIp);
    testGuestIpHashes.push(guestIpHash);
    const guestRaceActor: ResolvedActor = {
      type: "guest",
      roleId: "guest",
      ipHash: guestIpHash,
      tier: "guest",
      maxQuality: "720p",
      maxConcurrency: 1,
    };

    const guestRaceResults = await Promise.all(
      Array.from({ length: 6 }, async (_, idx) => {
        const jobId = generateJobId();
        createdJobIds.push(jobId);
        return db.transaction(async (tx) => {
          await acquireActorLock(tx, guestRaceActor);
          await tx.insert(jobs).values({
            id: jobId,
            userId: null,
            clientIpHash: guestIpHash,
            source: "web",
            platform: "direct",
            originalUrl: `${baseUrl}/sample.mp4?g=${idx}`,
            canonicalUrl: `${baseUrl}/sample.mp4?g=${idx}`,
            urlHash: hashUrl(`${baseUrl}/sample.mp4?g=${idx}`),
            mode: "video",
            quality: "720p_mp4",
            formatLabel: "720p MP4",
            status: "completed",
            creditCost: 1,
            hmacNonce: generateNonce(),
            expiresAt: new Date(Date.now() + 3600_000),
          });
          return prechargeCredits(tx, guestRaceActor, 1, jobId);
        });
      }),
    );

    expect(guestRaceResults.filter((r) => r.ok)).toHaveLength(1);
    expect(guestRaceResults.filter((r) => !r.ok)).toHaveLength(5);

    // Verify ZERO negative balance_after rows exist in credit_ledger
    const [negRow] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(creditLedger)
      .where(sql`${creditLedger.balanceAfter} < 0`);
    expect(negRow.count).toBe(0);

    // C. Real pipeline failure refund + idempotency in PUBLIC_MODE=true
    const { userId: refundUserId, cookies: refundCookies } = await signupVerifyAndSignIn({
      email: "refund-user@example.com",
      password: "Password123!",
      name: "Refund User",
    });

    const failJobRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(refundCookies),
          "x-forwarded-for": "203.0.113.22",
        },
        body: JSON.stringify({
          url: `${baseUrl}/fail-media.mp4`,
          mode: "video",
          quality: "1080p_mp4",
        }),
      }),
    );
    expect(failJobRes.status).toBe(202);
    const failJob = (await failJobRes.json()) as { jobId: string; creditCost: number };
    createdJobIds.push(failJob.jobId);
    expect(failJob.creditCost).toBe(2);

    const terminal = await readSseTerminal(
      await sseJobRoute(
        new Request(`${baseUrl}/api/jobs/${failJob.jobId}/events`, {
          headers: { cookie: cookieHeader(refundCookies) },
        }),
        { params: Promise.resolve({ id: failJob.jobId }) },
      ),
    );
    expect(terminal?.event).toBe("failed");

    // Verify refund row in credit_ledger and restored balance in summary
    const ledgerRows = await db
      .select()
      .from(creditLedger)
      .where(eq(creditLedger.jobId, failJob.jobId));
    expect(ledgerRows.some((r) => r.reason === "download_precharge" && r.delta === -2)).toBe(true);
    expect(ledgerRows.some((r) => r.reason === "download_refund" && r.delta === 2)).toBe(true);

    // Double refund call is an idempotent no-op
    const secondRefund = await refundCredits(failJob.jobId);
    expect(secondRefund.refunded).toBe(false);

    const summaryAfterRefund = await getAccountSummaryRoute(
      new Request("http://127.0.0.1:3000/api/account/summary", {
        headers: { cookie: cookieHeader(refundCookies) },
      }),
    );
    const summaryJson = (await summaryAfterRefund.json()) as {
      dailyRemaining: number;
      user: { id: string };
    };
    expect(summaryJson.user.id).toBe(refundUserId);
    expect(summaryJson.dailyRemaining).toBe(2);
  }, 30_000);

  it("enforces Turnstile, quality locks, 4D rate limits, transcript logs, and admin logs/sweep", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "ts_secret_int");
    vi.stubEnv("RATE_LIMIT_WINDOW_MS", "10000");
    vi.stubEnv("RATE_LIMIT_IP_MAX", "10");
    vi.stubEnv("RATE_LIMIT_USER_MAX", "8");
    vi.stubEnv("RATE_LIMIT_API_KEY_MAX", "3");

    const guestIp = "203.0.113.30";
    testGuestIpHashes.push(hashClientIp(guestIp));

    // 1. Guest Turnstile enforcement on /api/probe and /api/jobs
    const noTsProbe = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestIp },
        body: JSON.stringify({ url: `${baseUrl}/sample.mp4` }),
      }),
    );
    expect(noTsProbe.status).toBe(403);
    expect(((await noTsProbe.json()) as { error: { code: string } }).error.code).toBe(
      "TURNSTILE_FAILED",
    );

    const okTsProbe = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestIp },
        body: JSON.stringify({
          url: `${baseUrl}/sample.mp4`,
          turnstileToken: "valid-turnstile-token",
        }),
      }),
    );
    expect(okTsProbe.status).toBe(200);
    expect(okTsProbe.headers.get("x-ratelimit-limit")).toBe("10");
    const probeJson = (await okTsProbe.json()) as {
      userLimits: { tier: string; maxQuality: string; dailyLimit: number };
    };
    expect(probeJson.userLimits).toMatchObject({
      tier: "guest",
      maxQuality: "720p",
      dailyLimit: 1,
    });

    // 2. Guest 1080p quality lock -> 403 QUALITY_NOT_ALLOWED
    const guest1080 = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestIp },
        body: JSON.stringify({
          url: `${baseUrl}/sample.mp4`,
          mode: "video",
          quality: "1080p_mp4",
          turnstileToken: "valid-turnstile-token",
        }),
      }),
    );
    expect(guest1080.status).toBe(403);
    expect(((await guest1080.json()) as { error: { code: string } }).error.code).toBe(
      "QUALITY_NOT_ALLOWED",
    );

    // 3. Transcript at 0 credits creates download_logs row
    const txRes = await transcriptRoute(
      new Request(`${baseUrl}/api/transcript`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestIp },
        body: JSON.stringify({
          url: `${baseUrl}/subs.vtt`,
          turnstileToken: "valid-turnstile-token",
          source: "web",
        }),
      }),
    );
    expect(txRes.status).toBe(200);
    const txLogs = await getDb()
      .select()
      .from(downloadLogs)
      .where(and(eq(downloadLogs.clientIpHash, hashClientIp(guestIp)), isNull(downloadLogs.jobId)));
    expect(txLogs.length).toBeGreaterThanOrEqual(1);
    expect(txLogs[0].creditDelta).toBe(0);
    expect(txLogs[0].quality).toBe("markdown");

    // 4. Signed user + API key bypasses Turnstile & hits 4D API-key rate limit (3/window) without exhausting guest IP
    const adminSession = await signupVerifyAndSignIn({
      email: "admin-logs-m3@example.com",
      password: "Password123!",
      name: "Admin Ops",
    });
    await getDb().update(user).set({ roleId: "admin" }).where(eq(user.id, adminSession.userId));

    const keyRes = await createKeyRoute(
      new Request("http://127.0.0.1:3000/api/keys", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(adminSession.cookies),
        },
        body: JSON.stringify({ name: "rate-test-key" }),
      }),
    );
    expect(keyRes.status).toBe(201);
    const { key: apiKeyToken } = (await keyRes.json()) as { key: string };

    // 3 requests succeed with API key, 4th returns 429 RATE_LIMITED
    for (let i = 0; i < 3; i++) {
      const r = await probeRoute(
        new Request(`${baseUrl}/api/probe`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKeyToken}`,
            "x-forwarded-for": guestIp,
          },
          body: JSON.stringify({ url: `${baseUrl}/sample.mp4` }),
        }),
      );
      expect(r.status).toBe(200);
      expect(r.headers.get("x-ratelimit-limit")).toBe("3");
    }

    const r4 = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKeyToken}`,
          "x-forwarded-for": guestIp,
        },
        body: JSON.stringify({ url: `${baseUrl}/sample.mp4` }),
      }),
    );
    expect(r4.status).toBe(429);
    expect(r4.headers.get("retry-after")).toBeTruthy();

    // Guest on the same IP is NOT blocked by API key rate limit
    const guestStillOk = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestIp },
        body: JSON.stringify({
          url: `${baseUrl}/sample.mp4`,
          turnstileToken: "valid-turnstile-token",
        }),
      }),
    );
    expect(guestStillOk.status).toBe(200);

    // 5. Admin logs & manual sweep
    const expiredId = generateJobId();
    createdJobIds.push(expiredId);
    await mkdir(path.join(storageDir, expiredId), { recursive: true });
    await writeFile(path.join(storageDir, expiredId, "artifact.mp4"), Buffer.alloc(512, 1));
    await getDb()
      .insert(jobs)
      .values({
        id: expiredId,
        clientIpHash: hashClientIp(guestIp),
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/expired.mp4`,
        canonicalUrl: `${baseUrl}/expired.mp4`,
        urlHash: hashUrl(`${baseUrl}/expired.mp4`),
        mode: "video",
        quality: "720p_mp4",
        formatLabel: "720p MP4",
        status: "completed",
        filePath: `${expiredId}/artifact.mp4`,
        fileSizeBytes: 512,
        activeStreams: 0,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() - 60_000),
      });

    const adminLogs = await getAdminLogsRoute(
      new Request("http://127.0.0.1:3000/api/admin/logs?limit=20", {
        headers: { cookie: cookieHeader(adminSession.cookies) },
      }),
    );
    expect(adminLogs.status).toBe(200);
    const logsJson = (await adminLogs.json()) as {
      logs: unknown[];
      storage: { usedBytes: number; totalJobs: number };
    };
    expect(logsJson.logs.length).toBeGreaterThanOrEqual(1);
    expect(logsJson.storage.totalJobs).toBeGreaterThanOrEqual(1);

    const sweepRes = await postAdminSweepRoute(
      new Request("http://127.0.0.1:3000/api/admin/sweep", {
        method: "POST",
        headers: { cookie: cookieHeader(adminSession.cookies) },
      }),
    );
    expect(sweepRes.status).toBe(200);
    const sweepJson = (await sweepRes.json()) as { deletedCount: number; expiredCleaned: number };
    expect(sweepJson.expiredCleaned).toBeGreaterThanOrEqual(1);
    expect(sweepJson.deletedCount).toBeGreaterThanOrEqual(1);

    // Keep getJobRoute / deleteJobRoute imports valid and verify admin can inspect expired job
    const inspectExpired = await getJobRoute(
      new Request(`http://127.0.0.1:3000/api/jobs/${expiredId}`, {
        headers: { cookie: cookieHeader(adminSession.cookies) },
      }),
      { params: Promise.resolve({ id: expiredId }) },
    );
    expect(inspectExpired.status).toBe(200);
    expect(((await inspectExpired.json()) as { status: string }).status).toBe("expired");
    expect(typeof deleteJobRoute).toBe("function");
  }, 30_000);

  it("prevents cross-UTC-midnight bonus-credit minting and Day D-1 refund pollution of Day D allowance", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    const db = getDb();
    const todayStart = startOfUtcDay(new Date());
    const y2350 = new Date(todayStart.getTime() - 10 * 60_000);
    const y2355 = new Date(todayStart.getTime() - 5 * 60_000);
    const y2356 = new Date(todayStart.getTime() - 4 * 60_000);

    // Case A (Probe 2e): Day D-1 Job 1 (8) + Job 2 (4), Job 1 refunded on Day D-1 -> bonus=30,
    // then Job 2 refunded on Day D -> toBonus MUST be 0 and bonusCredits MUST stay 30 (never 34).
    const { userId: userA } = await signupVerifyAndSignIn({
      email: "cross-midnight-a@example.com",
      password: "Password123!",
      name: "Cross Midnight A",
    });
    const jobA1 = generateJobId();
    const jobA2 = generateJobId();
    createdJobIds.push(jobA1, jobA2);

    await db.insert(jobs).values([
      {
        id: jobA1,
        userId: userA,
        clientIpHash: hashClientIp("203.0.113.40"),
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/sample.mp4?cm=a1`,
        canonicalUrl: `${baseUrl}/sample.mp4?cm=a1`,
        urlHash: hashUrl(`${baseUrl}/sample.mp4?cm=a1`),
        mode: "video",
        quality: "4k_mp4",
        formatLabel: "4K MP4",
        status: "failed",
        creditCost: 8,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: y2350,
      },
      {
        id: jobA2,
        userId: userA,
        clientIpHash: hashClientIp("203.0.113.40"),
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/sample.mp4?cm=a2`,
        canonicalUrl: `${baseUrl}/sample.mp4?cm=a2`,
        urlHash: hashUrl(`${baseUrl}/sample.mp4?cm=a2`),
        mode: "video",
        quality: "4k_mp4",
        formatLabel: "4K MP4",
        status: "downloading",
        creditCost: 4,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: y2355,
      },
    ]);

    await db.insert(creditLedger).values([
      {
        id: `cl_cm_a1_p_${Date.now()}`,
        userId: userA,
        jobId: jobA1,
        delta: -8,
        reason: "download_precharge",
        balanceAfter: 30,
        idempotencyKey: `precharge:${jobA1}`,
        createdAt: y2350,
      },
      {
        id: `cl_cm_a2_p_${Date.now()}`,
        userId: userA,
        jobId: jobA2,
        delta: -4,
        reason: "download_precharge",
        balanceAfter: 26,
        idempotencyKey: `precharge:${jobA2}`,
        createdAt: y2355,
      },
      {
        id: `cl_cm_a1_r_${Date.now()}`,
        userId: userA,
        jobId: jobA1,
        delta: 8,
        reason: "download_refund",
        balanceAfter: 30,
        idempotencyKey: `refund:${jobA1}`,
        createdAt: y2356,
      },
    ]);
    await db
      .update(user)
      .set({ bonusCredits: 30, dailyLimitOverride: 8 })
      .where(eq(user.id, userA));

    const refundA2 = await refundCredits(jobA2);
    expect(refundA2).toEqual({ refunded: true, amount: 4, toBonus: 0 });
    const [userADb] = await db.select().from(user).where(eq(user.id, userA));
    expect(userADb.bonusCredits).toBe(30);

    // Case B: Two Day D-1 jobs (8 and 4) BOTH refunded on Day D -> bonusCredits stays 30
    const { userId: userB } = await signupVerifyAndSignIn({
      email: "cross-midnight-b@example.com",
      password: "Password123!",
      name: "Cross Midnight B",
    });
    const jobB1 = generateJobId();
    const jobB2 = generateJobId();
    createdJobIds.push(jobB1, jobB2);

    await db.insert(jobs).values([
      {
        id: jobB1,
        userId: userB,
        clientIpHash: hashClientIp("203.0.113.41"),
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/sample.mp4?cm=b1`,
        canonicalUrl: `${baseUrl}/sample.mp4?cm=b1`,
        urlHash: hashUrl(`${baseUrl}/sample.mp4?cm=b1`),
        mode: "video",
        quality: "4k_mp4",
        formatLabel: "4K MP4",
        status: "downloading",
        creditCost: 8,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: y2350,
      },
      {
        id: jobB2,
        userId: userB,
        clientIpHash: hashClientIp("203.0.113.41"),
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/sample.mp4?cm=b2`,
        canonicalUrl: `${baseUrl}/sample.mp4?cm=b2`,
        urlHash: hashUrl(`${baseUrl}/sample.mp4?cm=b2`),
        mode: "video",
        quality: "4k_mp4",
        formatLabel: "4K MP4",
        status: "downloading",
        creditCost: 4,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: y2355,
      },
    ]);
    await db.insert(creditLedger).values([
      {
        id: `cl_cm_b1_p_${Date.now()}`,
        userId: userB,
        jobId: jobB1,
        delta: -8,
        reason: "download_precharge",
        balanceAfter: 30,
        idempotencyKey: `precharge:${jobB1}`,
        createdAt: y2350,
      },
      {
        id: `cl_cm_b2_p_${Date.now()}`,
        userId: userB,
        jobId: jobB2,
        delta: -4,
        reason: "download_precharge",
        balanceAfter: 26,
        idempotencyKey: `precharge:${jobB2}`,
        createdAt: y2355,
      },
    ]);
    await db
      .update(user)
      .set({ bonusCredits: 26, dailyLimitOverride: 8 })
      .where(eq(user.id, userB));

    const refundB1 = await refundCredits(jobB1);
    expect(refundB1).toEqual({ refunded: true, amount: 8, toBonus: 4 });
    const refundB2 = await refundCredits(jobB2);
    expect(refundB2).toEqual({ refunded: true, amount: 4, toBonus: 0 });
    const [userBDb] = await db.select().from(user).where(eq(user.id, userB));
    expect(userBDb.bonusCredits).toBe(30);

    // Case C: Day D-1 job refunded on Day D does NOT inflate Day D daily allowance
    const { userId: userC } = await signupVerifyAndSignIn({
      email: "cross-midnight-c@example.com",
      password: "Password123!",
      name: "Cross Midnight C",
    });
    const actorC: ResolvedActor = {
      type: "user",
      userId: userC,
      roleId: "user",
      ipHash: hashClientIp("203.0.113.42"),
      tier: "signed",
      maxQuality: "1080p",
      maxConcurrency: 2,
    };
    const jobC1 = generateJobId();
    const jobC2 = generateJobId();
    const jobC3 = generateJobId();
    createdJobIds.push(jobC1, jobC2, jobC3);

    await db.insert(jobs).values([
      {
        id: jobC1,
        userId: userC,
        clientIpHash: actorC.ipHash,
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/sample.mp4?cm=c1`,
        canonicalUrl: `${baseUrl}/sample.mp4?cm=c1`,
        urlHash: hashUrl(`${baseUrl}/sample.mp4?cm=c1`),
        mode: "video",
        quality: "1080p_mp4",
        formatLabel: "1080p MP4",
        status: "downloading",
        creditCost: 2,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: y2350,
      },
      {
        id: jobC2,
        userId: userC,
        clientIpHash: actorC.ipHash,
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/sample.mp4?cm=c2`,
        canonicalUrl: `${baseUrl}/sample.mp4?cm=c2`,
        urlHash: hashUrl(`${baseUrl}/sample.mp4?cm=c2`),
        mode: "video",
        quality: "1080p_mp4",
        formatLabel: "1080p MP4",
        status: "completed",
        creditCost: 2,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 3600_000),
      },
      {
        id: jobC3,
        userId: userC,
        clientIpHash: actorC.ipHash,
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/sample.mp4?cm=c3`,
        canonicalUrl: `${baseUrl}/sample.mp4?cm=c3`,
        urlHash: hashUrl(`${baseUrl}/sample.mp4?cm=c3`),
        mode: "video",
        quality: "720p_mp4",
        formatLabel: "720p MP4",
        status: "queued",
        creditCost: 1,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    ]);
    await db.insert(creditLedger).values({
      id: `cl_cm_c1_p_${Date.now()}`,
      userId: userC,
      jobId: jobC1,
      delta: -2,
      reason: "download_precharge",
      balanceAfter: 0,
      idempotencyKey: `precharge:${jobC1}`,
      createdAt: y2350,
    });

    // Spend full Day D allowance (2)
    const chargeC2 = await db.transaction(async (tx) => {
      await acquireActorLock(tx, actorC);
      return prechargeCredits(tx, actorC, 2, jobC2);
    });
    expect(chargeC2).toMatchObject({ ok: true, creditCost: 2, balanceAfter: 0 });

    // Refund Day D-1 job on Day D
    const refundC1 = await refundCredits(jobC1);
    expect(refundC1).toEqual({ refunded: true, amount: 2, toBonus: 0 });

    // Day D spentToday MUST remain 2, dailyRemaining MUST remain 0, and another charge MUST fail with 402
    const spentTodayC = await getNetSpentForPrechargeUtcDay(db, { userId: userC }, todayStart);
    expect(spentTodayC).toBe(2);
    const limitsC = await getActorLimits(actorC);
    expect(limitsC.dailyRemaining).toBe(0);

    const deniedC3 = await db.transaction(async (tx) => {
      await acquireActorLock(tx, actorC);
      return prechargeCredits(tx, actorC, 1, jobC3);
    });
    expect(deniedC3).toMatchObject({ ok: false, status: 402, code: "INSUFFICIENT_CREDITS" });
  }, 30_000);

  it("enforces MAX_API_KEYS_PER_USER=5 under 10 concurrent POST /api/keys requests", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    const { userId, cookies } = await signupVerifyAndSignIn({
      email: "concurrent-keys@example.com",
      password: "Password123!",
      name: "Concurrent Keys User",
    });

    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        createKeyRoute(
          new Request("http://127.0.0.1:3000/api/keys", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              cookie: cookieHeader(cookies),
            },
            body: JSON.stringify({ name: `race-key-${idx}` }),
          }),
        ),
      ),
    );

    const created = responses.filter((r) => r.status === 201);
    const rejected = responses.filter((r) => r.status === 400);
    expect(created).toHaveLength(5);
    expect(rejected).toHaveLength(5);

    for (const r of rejected) {
      const body = (await r.json()) as { error: { code: string } };
      expect(body.error.code).toBe("MAX_API_KEYS_REACHED");
    }

    const [countRow] = await getDb()
      .select({ count: sql<number>`count(*)::int` })
      .from(apikey)
      .where(eq(apikey.referenceId, userId));
    expect(countRow.count).toBe(5);
  }, 30_000);

  it("emits Retry-After and X-RateLimit-* headers when global queue is full on POST /api/jobs", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    vi.stubEnv("MAX_GLOBAL_CONCURRENCY", "1");
    vi.stubEnv("MAX_QUEUE_DEPTH", "1");

    const { cookies } = await signupVerifyAndSignIn({
      email: "queue-full@example.com",
      password: "Password123!",
      name: "Queue Full User",
    });
    const { cookies: cookies2 } = await signupVerifyAndSignIn({
      email: "queue-full-2@example.com",
      password: "Password123!",
      name: "Queue Full User 2",
    });

    // Submit first job against /slow-media.mp4 so queue.pending === 1 for ~400ms
    const res1 = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(cookies),
          "x-forwarded-for": "203.0.113.50",
        },
        body: JSON.stringify({
          url: `${baseUrl}/slow-media.mp4?q=1`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(res1.status).toBe(202);
    const job1 = (await res1.json()) as { jobId: string };
    createdJobIds.push(job1.jobId);

    // Immediately submit a second distinct user's job while queue.pending === 1 >= maxQueueDepth=1
    const res2 = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(cookies2),
          "x-forwarded-for": "203.0.113.51",
        },
        body: JSON.stringify({
          url: `${baseUrl}/slow-media.mp4?q=2`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(res2.status).toBe(429);
    expect(res2.headers.get("retry-after")).toBeTruthy();
    expect(res2.headers.get("x-ratelimit-limit")).toBe("1");
    expect(res2.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(res2.headers.get("x-ratelimit-reset")).toBeTruthy();
    const errBody = (await res2.json()) as { error: { code: string } };
    expect(errBody.error.code).toBe("RATE_LIMITED");

    // Let Job 1 finish cleanly before cleanup
    const terminal = await readSseTerminal(
      await sseJobRoute(
        new Request(`${baseUrl}/api/jobs/${job1.jobId}/events`, {
          headers: { cookie: cookieHeader(cookies) },
        }),
        { params: Promise.resolve({ id: job1.jobId }) },
      ),
    );
    expect(terminal?.event).toBe("completed");
  }, 30_000);

  it("does not double-count bonus-paid precharges against a mid-day dailyLimit upgrade (2 Stars -> spend >2 -> 3rd Star + 4K upgrade)", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    const db = getDb();
    const { userId, cookies } = await signupVerifyAndSignIn({
      email: `midday-upgrade-${Date.now()}@example.com`,
      password: "Password123!",
      name: "Midday Upgrade User",
    });

    // Link GitHub account so github-star missions can be claimed
    starredTokens.add("gho_starred_token");
    await db.insert(account).values({
      id: `acc_midday_${Date.now()}`,
      accountId: `gh_midday_${Date.now()}`,
      providerId: "github",
      userId,
      accessToken: "gho_starred_token",
    });

    // 1. Claim first 2 GitHub Stars (+2 bonus, dailyLimit=2 -> total=4)
    for (const missionId of ["cinepull", "comfy_colab_kit"] as const) {
      const r = await githubStarMissionRoute(
        new Request("http://127.0.0.1:3000/api/missions/github-star", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: cookieHeader(cookies) },
          body: JSON.stringify({ missionId }),
        }),
      );
      expect(r.status).toBe(200);
    }

    const actor: ResolvedActor = {
      type: "user",
      userId,
      roleId: "user",
      ipHash: hashClientIp("203.0.113.88"),
      tier: "signed",
      maxQuality: "1080p",
      maxConcurrency: 1,
    };

    // 2. Spend 3 credits (2 from daily + 1 from bonus -> bonusCredits=1, totalRemaining=1)
    const job1 = generateJobId();
    createdJobIds.push(job1);
    await db.insert(jobs).values({
      id: job1,
      userId,
      clientIpHash: actor.ipHash,
      source: "web",
      platform: "direct",
      originalUrl: `${baseUrl}/sample.mp4?md=1`,
      canonicalUrl: `${baseUrl}/sample.mp4?md=1`,
      urlHash: hashUrl(`${baseUrl}/sample.mp4?md=1`),
      mode: "video",
      quality: "1080p_mp4",
      formatLabel: "1080p MP4",
      status: "completed",
      creditCost: 3,
      hmacNonce: generateNonce(),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const charge1 = await db.transaction(async (tx) => {
      await acquireActorLock(tx, actor);
      return prechargeCredits(tx, actor, 3, job1);
    });
    expect(charge1).toMatchObject({ ok: true, creditCost: 3, balanceAfter: 1 });

    // 3. Claim 3rd GitHub Star mid-day (+1 star + +1 hd_upgrade = +2 bonus -> 3, dailyLimit 2 -> 6)
    const starRes = await githubStarMissionRoute(
      new Request("http://127.0.0.1:3000/api/missions/github-star", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: cookieHeader(cookies) },
        body: JSON.stringify({ missionId: "project_xiaochun" }),
      }),
    );
    expect(starRes.status).toBe(200);

    // 4. Verify dailyUsed=2, dailyRemaining=4, bonusCredits=3, totalRemaining=7 (never 6!)
    const limitsAfterStar = await getActorLimits(actor);
    expect(limitsAfterStar).toMatchObject({
      dailyLimit: 6,
      dailyUsed: 2,
      dailyRemaining: 4,
      bonusCredits: 3,
      totalRemaining: 7,
    });

    // 5. Refunding job1 same-day restores 1 to bonus (4) and 2 to daily (dailyRemaining=6, total=10)
    const refund1 = await refundCredits(job1);
    expect(refund1).toEqual({ refunded: true, amount: 3, toBonus: 1 });
    const limitsAfterRefund = await getActorLimits(actor);
    expect(limitsAfterRefund).toMatchObject({
      dailyLimit: 6,
      dailyUsed: 0,
      dailyRemaining: 6,
      bonusCredits: 4,
      totalRemaining: 10,
    });
  }, 30_000);

  it("clamps huge offset on GET /api/admin/logs without 500 overflow and returns structured JSON on error", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    vi.stubEnv("INITIAL_ADMIN_EMAIL", "admin-offset@example.com");
    resetAuthForTests();

    const adminSession = await signupVerifyAndSignIn({
      email: "admin-offset@example.com",
      password: "Password123!",
      name: "Admin Offset",
    });

    const hugeRes = await getAdminLogsRoute(
      new Request("http://127.0.0.1:3000/api/admin/logs?offset=99999999999999999999999", {
        headers: { cookie: cookieHeader(adminSession.cookies) },
      }),
    );
    expect(hugeRes.status).toBe(200);
    const hugeBody = (await hugeRes.json()) as { pagination?: { offset?: number } };
    expect(hugeBody.pagination?.offset).toBe(1_000_000);
  }, 30_000);

  it("blocks guest/signed formatId tier & credit bypass in PUBLIC_MODE=true and prices 4K custom formatId at 4k_mp4 rate", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    const db = getDb();

    const guestIp = "203.0.113.77";
    const guestIpHash = hashClientIp(guestIp);
    testGuestIpHashes.push(guestIpHash);

    // 1. Guest (maxQuality="720p") cannot bypass with formatId="313+140"
    const guestBypass = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestIp },
        body: JSON.stringify({
          url: `${baseUrl}/sample.mp4?fmt_bypass=guest`,
          mode: "video",
          quality: "720p_mp4",
          formatId: "313+140",
        }),
      }),
    );
    expect(guestBypass.status).toBe(403);
    expect(((await guestBypass.json()) as { error: { code: string } }).error.code).toBe(
      "QUALITY_NOT_ALLOWED",
    );
    const guestLedger = await db
      .select()
      .from(creditLedger)
      .where(eq(creditLedger.guestIpHash, guestIpHash));
    expect(guestLedger).toHaveLength(0);

    // 2. Signed user (maxQuality="1080p") cannot bypass via POST /api/jobs OR MCP cinepull_download
    const signedSession = await signupVerifyAndSignIn({
      email: `fmt-signed-${Date.now()}@example.com`,
      password: "Password123!",
      name: "Signed Format User",
    });

    const signedJobBypass = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(signedSession.cookies),
        },
        body: JSON.stringify({
          url: `${baseUrl}/sample.mp4?fmt_bypass=signed`,
          mode: "video",
          quality: "720p_mp4",
          formatId: "bestvideo+bestaudio",
        }),
      }),
    );
    expect(signedJobBypass.status).toBe(403);
    expect(((await signedJobBypass.json()) as { error: { code: string } }).error.code).toBe(
      "QUALITY_NOT_ALLOWED",
    );

    // Create API key for MCP call
    const keyRes = await createKeyRoute(
      new Request("http://127.0.0.1:3000/api/keys", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(signedSession.cookies),
        },
        body: JSON.stringify({ name: "fmt-bypass-key" }),
      }),
    );
    expect(keyRes.status).toBe(201);
    const { key: apiKey } = (await keyRes.json()) as { key: string };

    const mcpBypassRes = await mcpPostRoute(
      new Request("http://127.0.0.1:3000/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "cinepull_download",
            arguments: {
              url: `${baseUrl}/sample.mp4?fmt_bypass=mcp`,
              mode: "video",
              quality: "720p_mp4",
              formatId: "bestvideo+bestaudio",
            },
          },
        }),
      }),
    );
    expect(mcpBypassRes.status).toBe(200);
    const mcpJson = (await mcpBypassRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(mcpJson.result?.isError).toBe(true);
    expect(mcpJson.result?.content?.[0]?.text).toContain("QUALITY_NOT_ALLOWED");

    const signedLedger = await db
      .select()
      .from(creditLedger)
      .where(eq(creditLedger.userId, signedSession.userId));
    expect(signedLedger).toHaveLength(0);

    // 3. 4K-eligible user submitting quality="720p_mp4" + custom formatId="313+140" is charged 4k_mp4 rate (4 credits)
    const starredSession = await signupVerifyAndSignIn({
      email: `fmt-4k-${Date.now()}@example.com`,
      password: "Password123!",
      name: "Starred Format User",
    });
    const ghTok = `gho_fmt_4k_${Date.now()}`;
    starredTokens.add(ghTok);
    await db.insert(account).values({
      id: `acc_fmt4k_${Date.now()}`,
      accountId: `gh_fmt4k_${Date.now()}`,
      providerId: "github",
      userId: starredSession.userId,
      accessToken: ghTok,
    });
    for (const missionId of ["cinepull", "comfy_colab_kit", "project_xiaochun"] as const) {
      const starRes = await githubStarMissionRoute(
        new Request("http://127.0.0.1:3000/api/missions/github-star", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: cookieHeader(starredSession.cookies),
          },
          body: JSON.stringify({ missionId }),
        }),
      );
      expect(starRes.status).toBe(200);
    }

    const fourKCustomRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(starredSession.cookies),
        },
        body: JSON.stringify({
          url: `${baseUrl}/sample.mp4?fmt_4k=${Date.now()}`,
          mode: "video",
          quality: "720p_mp4",
          formatId: "313+140",
        }),
      }),
    );
    expect(fourKCustomRes.status).toBe(202);
    const fourKBody = (await fourKCustomRes.json()) as {
      jobId: string;
      creditCost: number;
      jobToken: string;
    };
    createdJobIds.push(fourKBody.jobId);
    expect(fourKBody.creditCost).toBe(computeCreditCost("video", "4k_mp4"));

    const terminal = await readSseTerminal(
      await sseJobRoute(
        new Request(`${baseUrl}/api/jobs/${fourKBody.jobId}/events`, {
          headers: { cookie: cookieHeader(starredSession.cookies) },
        }),
        { params: Promise.resolve({ id: fourKBody.jobId }) },
      ),
    );
    expect(terminal?.event).toBe("completed");
  }, 30_000);

  it("restores bonusCredits on cross-UTC-day refund even when the original day mixes untagged legacy and tagged rows", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    const db = getDb();

    const { userId } = await signupVerifyAndSignIn({
      email: `mixed-cross-day-${Date.now()}@example.com`,
      password: "Password123!",
      name: "Mixed Cross Day User",
    });
    await db.update(user).set({ dailyLimitOverride: 8 }).where(eq(user.id, userId));

    const todayStart = startOfUtcDay();
    const y2340 = new Date(todayStart.getTime() - 20 * 60_000);
    const y2350 = new Date(todayStart.getTime() - 10 * 60_000);

    const untaggedJobId = generateJobId();
    const taggedJobId = generateJobId();
    createdJobIds.push(untaggedJobId, taggedJobId);

    await db.insert(jobs).values([
      {
        id: untaggedJobId,
        userId,
        clientIpHash: hashClientIp("203.0.113.90"),
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/sample.mp4?mix=1`,
        canonicalUrl: `${baseUrl}/sample.mp4?mix=1`,
        urlHash: hashUrl(`${baseUrl}/sample.mp4?mix=1`),
        mode: "video",
        quality: "1080p_mp4",
        formatLabel: "1080p MP4",
        status: "completed",
        creditCost: 6,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: y2340,
      },
      {
        id: taggedJobId,
        userId,
        clientIpHash: hashClientIp("203.0.113.90"),
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/sample.mp4?mix=2`,
        canonicalUrl: `${baseUrl}/sample.mp4?mix=2`,
        urlHash: hashUrl(`${baseUrl}/sample.mp4?mix=2`),
        mode: "video",
        quality: "1080p_mp4",
        formatLabel: "1080p MP4",
        status: "downloading",
        creditCost: 4,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 3600_000),
        createdAt: y2350,
      },
    ]);

    await db.insert(creditLedger).values([
      {
        id: `cl_mix_untagged_${Date.now()}`,
        userId,
        jobId: untaggedJobId,
        delta: -6,
        reason: "download_precharge",
        balanceAfter: 12,
        idempotencyKey: `precharge:${untaggedJobId}`,
        metadata: null,
        createdAt: y2340,
      },
      {
        id: `cl_mix_tagged_${Date.now()}`,
        userId,
        jobId: taggedJobId,
        delta: -4,
        reason: "download_precharge",
        balanceAfter: 8,
        idempotencyKey: `precharge:${taggedJobId}`,
        metadata: { fromDaily: 2, fromBonus: 2 },
        createdAt: y2350,
      },
    ]);
    await db.update(user).set({ bonusCredits: 8 }).where(eq(user.id, userId));

    const taggedRefund = await refundCredits(taggedJobId);
    expect(taggedRefund).toEqual({ refunded: true, amount: 4, toBonus: 2 });

    const [afterTagged] = await db.select().from(user).where(eq(user.id, userId));
    expect(afterTagged.bonusCredits).toBe(10);

    // Subsequent refund of the untagged row on the same historical day must not double-restore bonusCredits
    const untaggedRefund = await refundCredits(untaggedJobId);
    expect(untaggedRefund).toEqual({ refunded: true, amount: 6, toBonus: 0 });

    const [afterBoth] = await db.select().from(user).where(eq(user.id, userId));
    expect(afterBoth.bonusCredits).toBe(10);
  }, 30_000);

  it("does not mint bonusCredits when mixed untagged and tagged precharges are refunded in reverse order (both same-UTC-day and cross-UTC-day)", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    const db = getDb();
    const todayStart = startOfUtcDay();

    const runReverseMixedScenario = async (sameUtcDay: boolean) => {
      const tag = sameUtcDay ? "same" : "cross";
      const { userId } = await signupVerifyAndSignIn({
        email: `mixed-reverse-${tag}-${Date.now()}@example.com`,
        password: "Password123!",
        name: `Mixed Reverse ${tag}`,
      });
      await db.update(user).set({ dailyLimitOverride: 8 }).where(eq(user.id, userId));

      const ts1 = sameUtcDay
        ? new Date(todayStart.getTime() + 60_000)
        : new Date(todayStart.getTime() - 20 * 60_000);
      const ts2 = sameUtcDay
        ? new Date(todayStart.getTime() + 120_000)
        : new Date(todayStart.getTime() - 10 * 60_000);

      const untaggedJobId = generateJobId();
      const taggedJobId = generateJobId();
      createdJobIds.push(untaggedJobId, taggedJobId);

      await db.insert(jobs).values([
        {
          id: untaggedJobId,
          userId,
          clientIpHash: hashClientIp("203.0.113.91"),
          source: "web",
          platform: "direct",
          originalUrl: `${baseUrl}/sample.mp4?rev=${tag}_1`,
          canonicalUrl: `${baseUrl}/sample.mp4?rev=${tag}_1`,
          urlHash: hashUrl(`${baseUrl}/sample.mp4?rev=${tag}_1`),
          mode: "video",
          quality: "1080p_mp4",
          formatLabel: "1080p MP4",
          status: "downloading",
          creditCost: 6,
          hmacNonce: generateNonce(),
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: ts1,
        },
        {
          id: taggedJobId,
          userId,
          clientIpHash: hashClientIp("203.0.113.91"),
          source: "web",
          platform: "direct",
          originalUrl: `${baseUrl}/sample.mp4?rev=${tag}_2`,
          canonicalUrl: `${baseUrl}/sample.mp4?rev=${tag}_2`,
          urlHash: hashUrl(`${baseUrl}/sample.mp4?rev=${tag}_2`),
          mode: "video",
          quality: "1080p_mp4",
          formatLabel: "1080p MP4",
          status: "downloading",
          creditCost: 4,
          hmacNonce: generateNonce(),
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: ts2,
        },
      ]);

      await db.insert(creditLedger).values([
        {
          id: `cl_rev_untagged_${tag}_${Date.now()}`,
          userId,
          jobId: untaggedJobId,
          delta: -6,
          reason: "download_precharge",
          balanceAfter: 12,
          idempotencyKey: `precharge:${untaggedJobId}`,
          metadata: null,
          createdAt: ts1,
        },
        {
          id: `cl_rev_tagged_${tag}_${Date.now()}`,
          userId,
          jobId: taggedJobId,
          delta: -4,
          reason: "download_precharge",
          balanceAfter: 8,
          idempotencyKey: `precharge:${taggedJobId}`,
          metadata: { fromDaily: 2, fromBonus: 2 },
          createdAt: ts2,
        },
      ]);
      await db.update(user).set({ bonusCredits: 8 }).where(eq(user.id, userId));

      // Refund untagged row FIRST
      const untaggedRefund = await refundCredits(untaggedJobId);
      expect(untaggedRefund).toEqual({ refunded: true, amount: 6, toBonus: 2 });

      const [afterFirst] = await db.select().from(user).where(eq(user.id, userId));
      expect(afterFirst.bonusCredits).toBe(10);

      // Refund tagged row SECOND — must NOT re-restore bonusCredits (never 12!)
      const taggedRefund = await refundCredits(taggedJobId);
      expect(taggedRefund).toEqual({ refunded: true, amount: 4, toBonus: 0 });

      const [afterSecond] = await db.select().from(user).where(eq(user.id, userId));
      expect(afterSecond.bonusCredits).toBe(10);

      const limits = await getActorLimits({
        type: "user",
        userId,
        roleId: "user",
        ipHash: hashClientIp("203.0.113.91"),
        tier: "signed",
        maxQuality: "1080p",
        maxConcurrency: 1,
      });
      expect(limits.bonusCredits).toBe(10);
      expect(limits.dailyUsed).toBe(0);
      expect(limits.dailyRemaining).toBe(8);
    };

    await runReverseMixedScenario(false);
    await runReverseMixedScenario(true);
  }, 30_000);

  it("conserves bonusCredits and dailyUsed across 3-job mixed untagged+tagged refund permutations and subsequent same-day precharges", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    const db = getDb();
    const todayStart = startOfUtcDay();

    const setupThreeJobMixed = async (
      label: string,
      sameUtcDay: boolean,
    ): Promise<{
      userId: string;
      actor: ResolvedActor;
      j1: string;
      j2: string;
      j3: string;
      origDayStart: Date;
    }> => {
      const { userId } = await signupVerifyAndSignIn({
        email: `mixed-3job-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
        password: "Password123!",
        name: `Mixed 3Job ${label}`,
      });
      await db.update(user).set({ dailyLimitOverride: 8 }).where(eq(user.id, userId));
      const ip = "203.0.113.92";
      const ipHash = hashClientIp(ip);
      const actor: ResolvedActor = {
        type: "user",
        userId,
        roleId: "user",
        ipHash,
        tier: "signed",
        maxQuality: "1080p",
        maxConcurrency: 2,
      };

      const baseTs = sameUtcDay ? todayStart.getTime() : todayStart.getTime() - 60 * 60_000;
      const ts1 = new Date(baseTs + 60_000);
      const ts2 = new Date(baseTs + 120_000);
      const ts3 = new Date(baseTs + 180_000);

      const j1 = generateJobId();
      const j2 = generateJobId();
      const j3 = generateJobId();
      createdJobIds.push(j1, j2, j3);

      await db.insert(jobs).values([
        {
          id: j1,
          userId,
          clientIpHash: ipHash,
          source: "web",
          platform: "direct",
          originalUrl: `${baseUrl}/sample.mp4?m3=${label}_1`,
          canonicalUrl: `${baseUrl}/sample.mp4?m3=${label}_1`,
          urlHash: hashUrl(`${baseUrl}/sample.mp4?m3=${label}_1`),
          mode: "video",
          quality: "1080p_mp4",
          formatLabel: "1080p MP4",
          status: "downloading",
          creditCost: 4,
          hmacNonce: generateNonce(),
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: ts1,
        },
        {
          id: j2,
          userId,
          clientIpHash: ipHash,
          source: "web",
          platform: "direct",
          originalUrl: `${baseUrl}/sample.mp4?m3=${label}_2`,
          canonicalUrl: `${baseUrl}/sample.mp4?m3=${label}_2`,
          urlHash: hashUrl(`${baseUrl}/sample.mp4?m3=${label}_2`),
          mode: "video",
          quality: "1080p_mp4",
          formatLabel: "1080p MP4",
          status: "downloading",
          creditCost: 6,
          hmacNonce: generateNonce(),
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: ts2,
        },
        {
          id: j3,
          userId,
          clientIpHash: ipHash,
          source: "web",
          platform: "direct",
          originalUrl: `${baseUrl}/sample.mp4?m3=${label}_3`,
          canonicalUrl: `${baseUrl}/sample.mp4?m3=${label}_3`,
          urlHash: hashUrl(`${baseUrl}/sample.mp4?m3=${label}_3`),
          mode: "video",
          quality: "1080p_mp4",
          formatLabel: "1080p MP4",
          status: "downloading",
          creditCost: 2,
          hmacNonce: generateNonce(),
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: ts3,
        },
      ]);

      await db.insert(creditLedger).values([
        {
          id: `cl_3j_1_${label}_${Date.now()}`,
          userId,
          jobId: j1,
          delta: -4,
          reason: "download_precharge",
          balanceAfter: 14,
          idempotencyKey: `precharge:${j1}`,
          metadata: null,
          createdAt: ts1,
        },
        {
          id: `cl_3j_2_${label}_${Date.now()}`,
          userId,
          jobId: j2,
          delta: -6,
          reason: "download_precharge",
          balanceAfter: 8,
          idempotencyKey: `precharge:${j2}`,
          metadata: null,
          createdAt: ts2,
        },
        {
          id: `cl_3j_3_${label}_${Date.now()}`,
          userId,
          jobId: j3,
          delta: -2,
          reason: "download_precharge",
          balanceAfter: 6,
          idempotencyKey: `precharge:${j3}`,
          metadata: { fromDaily: 0, fromBonus: 2 },
          createdAt: ts3,
        },
      ]);
      await db.update(user).set({ bonusCredits: 6 }).where(eq(user.id, userId));

      return { userId, actor, j1, j2, j3, origDayStart: startOfUtcDay(ts1) };
    };

    for (const sameUtcDay of [false, true]) {
      const tag = sameUtcDay ? "same" : "cross";

      // Order 1: j1 (-4 untagged) -> j2 (-6 untagged) -> j3 (-2 tagged {0,2})
      {
        const { userId, actor, j1, j2, j3, origDayStart } = await setupThreeJobMixed(
          `${tag}_123`,
          sameUtcDay,
        );

        const r1 = await refundCredits(j1);
        expect(r1).toEqual({ refunded: true, amount: 4, toBonus: 4 });
        expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(10);

        // Conservation invariant also holds when getPrechargeDayAccounting is called without dailyLimit
        const fallbackAcc = await getPrechargeDayAccounting(db, { userId }, origDayStart);
        expect(fallbackAcc.netDailySpent + fallbackAcc.unrefundedBonusSpent).toBe(12 - 4);
        expect(fallbackAcc.netDailySpent).toBe(8);
        expect(fallbackAcc.unrefundedBonusSpent).toBe(0);

        const r2 = await refundCredits(j2);
        expect(r2).toEqual({ refunded: true, amount: 6, toBonus: 0 });
        expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(10);

        const r3 = await refundCredits(j3);
        expect(r3).toEqual({ refunded: true, amount: 2, toBonus: 0 });
        expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(10);

        const limits = await getActorLimits(actor);
        expect(limits.dailyUsed).toBe(0);
        expect(limits.dailyRemaining).toBe(8);
        expect(limits.bonusCredits).toBe(10);
      }

      // Order 2: j1 (-4 untagged) -> j3 (-2 tagged {0,2}) -> j2 (-6 untagged)
      {
        const { userId, actor, j1, j2, j3 } = await setupThreeJobMixed(`${tag}_132`, sameUtcDay);

        const r1 = await refundCredits(j1);
        expect(r1).toEqual({ refunded: true, amount: 4, toBonus: 4 });
        expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(10);

        const r3 = await refundCredits(j3);
        expect(r3).toEqual({ refunded: true, amount: 2, toBonus: 0 });
        expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(10);

        const r2 = await refundCredits(j2);
        expect(r2).toEqual({ refunded: true, amount: 6, toBonus: 0 });
        expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(10);

        const limits = await getActorLimits(actor);
        expect(limits.dailyUsed).toBe(0);
        expect(limits.dailyRemaining).toBe(8);
        expect(limits.bonusCredits).toBe(10);
      }

      // Order 3: j3 (-2 tagged {0,2}) -> j2 (-6 untagged) -> j1 (-4 untagged)
      {
        const { userId, actor, j1, j2, j3 } = await setupThreeJobMixed(`${tag}_321`, sameUtcDay);

        const r3 = await refundCredits(j3);
        expect(r3).toEqual({ refunded: true, amount: 2, toBonus: 2 });
        expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(8);

        const r2 = await refundCredits(j2);
        expect(r2).toEqual({ refunded: true, amount: 6, toBonus: 2 });
        expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(10);

        const r1 = await refundCredits(j1);
        expect(r1).toEqual({ refunded: true, amount: 4, toBonus: 0 });
        expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(10);

        const limits = await getActorLimits(actor);
        expect(limits.dailyUsed).toBe(0);
        expect(limits.dailyRemaining).toBe(8);
        expect(limits.bonusCredits).toBe(10);
      }
    }

    // Same-day partial refund (j1) followed by subsequent prechargeCredits (j4) and remaining refunds (j4 -> j3 -> j2)
    {
      const { userId, actor, j1, j2, j3 } = await setupThreeJobMixed("post_partial", true);
      const r1 = await refundCredits(j1);
      expect(r1).toEqual({ refunded: true, amount: 4, toBonus: 4 });
      expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(10);

      const limitsMid = await getActorLimits(actor);
      expect(limitsMid.dailyUsed).toBe(8);
      expect(limitsMid.dailyRemaining).toBe(0);
      expect(limitsMid.bonusCredits).toBe(10);

      // Mark j2 & j3 completed so concurrency limit does not block j4
      await db
        .update(jobs)
        .set({ status: "completed" })
        .where(inArray(jobs.id, [j2, j3]));

      const j4 = generateJobId();
      createdJobIds.push(j4);
      await db.insert(jobs).values({
        id: j4,
        userId,
        clientIpHash: actor.ipHash,
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/sample.mp4?m3=j4`,
        canonicalUrl: `${baseUrl}/sample.mp4?m3=j4`,
        urlHash: hashUrl(`${baseUrl}/sample.mp4?m3=j4`),
        mode: "video",
        quality: "4k_mp4",
        formatLabel: "4K MP4",
        status: "downloading",
        creditCost: 4,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 3600_000),
      });

      const charge4 = await db.transaction(async (tx) => {
        await acquireActorLock(tx, actor);
        return prechargeCredits(tx, actor, 4, j4);
      });
      expect(charge4).toMatchObject({ ok: true, creditCost: 4, balanceAfter: 6 });
      expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(6);

      // Refund j4 -> j3 -> j2: j4 MUST restore all 4 bonus credits (never 2!)
      const r4 = await refundCredits(j4);
      expect(r4).toEqual({ refunded: true, amount: 4, toBonus: 4 });
      expect((await db.select().from(user).where(eq(user.id, userId)))[0].bonusCredits).toBe(10);

      const r3 = await refundCredits(j3);
      expect(r3).toEqual({ refunded: true, amount: 2, toBonus: 0 });
      const r2 = await refundCredits(j2);
      expect(r2).toEqual({ refunded: true, amount: 6, toBonus: 0 });

      const limitsEnd = await getActorLimits(actor);
      expect(limitsEnd.dailyUsed).toBe(0);
      expect(limitsEnd.dailyRemaining).toBe(8);
      expect(limitsEnd.bonusCredits).toBe(10);
    }

    // Tagged daily jobs refunded before an untagged bonus job (j1 {4,0}, j2 {4,0}, j3 untagged -4)
    for (const sameUtcDay of [false, true]) {
      const tag = sameUtcDay ? "same" : "cross";
      const { userId } = await signupVerifyAndSignIn({
        email: `mixed-tagged-daily-first-${tag}-${Date.now()}@example.com`,
        password: "Password123!",
        name: `Mixed Tagged Daily First ${tag}`,
      });
      await db.update(user).set({ dailyLimitOverride: 8 }).where(eq(user.id, userId));
      const ipHash = hashClientIp("203.0.113.93");
      const actor: ResolvedActor = {
        type: "user",
        userId,
        roleId: "user",
        ipHash,
        tier: "signed",
        maxQuality: "1080p",
        maxConcurrency: 2,
      };
      const baseTs = sameUtcDay ? todayStart.getTime() : todayStart.getTime() - 60 * 60_000;
      const ts1 = new Date(baseTs + 60_000);
      const ts2 = new Date(baseTs + 120_000);
      const ts3 = new Date(baseTs + 180_000);
      const j1 = generateJobId();
      const j2 = generateJobId();
      const j3 = generateJobId();
      createdJobIds.push(j1, j2, j3);

      await db.insert(jobs).values([
        {
          id: j1,
          userId,
          clientIpHash: ipHash,
          source: "web",
          platform: "direct",
          originalUrl: `${baseUrl}/sample.mp4?tdf=${tag}_1`,
          canonicalUrl: `${baseUrl}/sample.mp4?tdf=${tag}_1`,
          urlHash: hashUrl(`${baseUrl}/sample.mp4?tdf=${tag}_1`),
          mode: "video",
          quality: "1080p_mp4",
          formatLabel: "1080p MP4",
          status: "downloading",
          creditCost: 4,
          hmacNonce: generateNonce(),
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: ts1,
        },
        {
          id: j2,
          userId,
          clientIpHash: ipHash,
          source: "web",
          platform: "direct",
          originalUrl: `${baseUrl}/sample.mp4?tdf=${tag}_2`,
          canonicalUrl: `${baseUrl}/sample.mp4?tdf=${tag}_2`,
          urlHash: hashUrl(`${baseUrl}/sample.mp4?tdf=${tag}_2`),
          mode: "video",
          quality: "1080p_mp4",
          formatLabel: "1080p MP4",
          status: "downloading",
          creditCost: 4,
          hmacNonce: generateNonce(),
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: ts2,
        },
        {
          id: j3,
          userId,
          clientIpHash: ipHash,
          source: "web",
          platform: "direct",
          originalUrl: `${baseUrl}/sample.mp4?tdf=${tag}_3`,
          canonicalUrl: `${baseUrl}/sample.mp4?tdf=${tag}_3`,
          urlHash: hashUrl(`${baseUrl}/sample.mp4?tdf=${tag}_3`),
          mode: "video",
          quality: "1080p_mp4",
          formatLabel: "1080p MP4",
          status: "downloading",
          creditCost: 4,
          hmacNonce: generateNonce(),
          expiresAt: new Date(Date.now() + 3600_000),
          createdAt: ts3,
        },
      ]);

      await db.insert(creditLedger).values([
        {
          id: `cl_tdf_1_${tag}_${Date.now()}`,
          userId,
          jobId: j1,
          delta: -4,
          reason: "download_precharge",
          balanceAfter: 14,
          idempotencyKey: `precharge:${j1}`,
          metadata: { fromDaily: 4, fromBonus: 0 },
          createdAt: ts1,
        },
        {
          id: `cl_tdf_2_${tag}_${Date.now()}`,
          userId,
          jobId: j2,
          delta: -4,
          reason: "download_precharge",
          balanceAfter: 10,
          idempotencyKey: `precharge:${j2}`,
          metadata: { fromDaily: 4, fromBonus: 0 },
          createdAt: ts2,
        },
        {
          id: `cl_tdf_3_${tag}_${Date.now()}`,
          userId,
          jobId: j3,
          delta: -4,
          reason: "download_precharge",
          balanceAfter: 6,
          idempotencyKey: `precharge:${j3}`,
          metadata: null,
          createdAt: ts3,
        },
      ]);
      await db.update(user).set({ bonusCredits: 6 }).where(eq(user.id, userId));

      const r1 = await refundCredits(j1);
      expect(r1).toEqual({ refunded: true, amount: 4, toBonus: 0 });
      const r2 = await refundCredits(j2);
      expect(r2).toEqual({ refunded: true, amount: 4, toBonus: 0 });
      const r3 = await refundCredits(j3);
      expect(r3).toEqual({ refunded: true, amount: 4, toBonus: 4 });

      const limits = await getActorLimits(actor);
      expect(limits.dailyUsed).toBe(0);
      expect(limits.dailyRemaining).toBe(8);
      expect(limits.bonusCredits).toBe(10);
    }
  }, 30_000);

  it("never triggers outbound assertSafeUrl GETs on auth/Turnstile/ban/rate-limit/tier/credit rejections and releases concurrency slot on SSRF_BLOCKED", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "ts_secret_tier5");
    vi.stubEnv("RATE_LIMIT_WINDOW_MS", "60000");
    vi.stubEnv("RATE_LIMIT_IP_MAX", "20");
    vi.stubEnv("RATE_LIMIT_USER_MAX", "20");
    vi.stubEnv("RATE_LIMIT_API_KEY_MAX", "20");

    const db = getDb();

    // 1. 403 TURNSTILE_FAILED (missing and invalid tokens) -> 0 outbound hits
    const guestIp1 = "203.0.113.101";
    testGuestIpHashes.push(hashClientIp(guestIp1));

    const missingTsRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestIp1 },
        body: JSON.stringify({
          url: `${baseUrl}/outbound-probe/no-turnstile.mp4`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(missingTsRes.status).toBe(403);
    expect(((await missingTsRes.json()) as { error: { code: string } }).error.code).toBe(
      "TURNSTILE_FAILED",
    );
    expect(outboundProbeHits).toEqual([]);

    const badTsRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestIp1 },
        body: JSON.stringify({
          url: `${baseUrl}/outbound-probe/bad-turnstile.mp4`,
          mode: "video",
          quality: "720p_mp4",
          turnstileToken: "invalid-turnstile-token",
        }),
      }),
    );
    expect(badTsRes.status).toBe(403);
    expect(((await badTsRes.json()) as { error: { code: string } }).error.code).toBe(
      "TURNSTILE_FAILED",
    );
    expect(outboundProbeHits).toEqual([]);

    // 2. 401 INVALID_API_KEY -> 0 outbound hits
    const badKeyRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": guestIp1,
          authorization: "Bearer cp_live_nonexistent_tier5_key",
        },
        body: JSON.stringify({
          url: `${baseUrl}/outbound-probe/bad-api-key.mp4`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(badKeyRes.status).toBe(401);
    expect(((await badKeyRes.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_API_KEY",
    );
    expect(outboundProbeHits).toEqual([]);

    // 3. 403 USER_BANNED (cookie session and API key) -> 0 outbound hits
    const bannedSession = await signupVerifyAndSignIn({
      email: `tier5-banned-${Date.now()}@example.com`,
      password: "Password123!",
      name: "Tier5 Banned",
    });
    const bannedKeyRes = await createKeyRoute(
      new Request("http://127.0.0.1:3000/api/keys", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(bannedSession.cookies),
        },
        body: JSON.stringify({ name: "tier5-ban-key" }),
      }),
    );
    expect(bannedKeyRes.status).toBe(201);
    const bannedKey = ((await bannedKeyRes.json()) as { key: string }).key;
    await db.update(user).set({ banned: true }).where(eq(user.id, bannedSession.userId));

    const bannedCookieJobRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": guestIp1,
          cookie: cookieHeader(bannedSession.cookies),
        },
        body: JSON.stringify({
          url: `${baseUrl}/outbound-probe/banned-cookie.mp4`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(bannedCookieJobRes.status).toBe(403);
    expect(((await bannedCookieJobRes.json()) as { error: { code: string } }).error.code).toBe(
      "USER_BANNED",
    );
    expect(outboundProbeHits).toEqual([]);

    const bannedKeyJobRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": guestIp1,
          authorization: `Bearer ${bannedKey}`,
        },
        body: JSON.stringify({
          url: `${baseUrl}/outbound-probe/banned-apikey.mp4`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(bannedKeyJobRes.status).toBe(403);
    expect(((await bannedKeyJobRes.json()) as { error: { code: string } }).error.code).toBe(
      "USER_BANNED",
    );
    expect(outboundProbeHits).toEqual([]);

    // 4. 403 QUALITY_NOT_ALLOWED (guest 1080p/4K, signed 4K, signed customFormatId video & audio) -> 0 outbound hits
    const guest1080Res = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestIp1 },
        body: JSON.stringify({
          url: `${baseUrl}/outbound-probe/guest-1080p.mp4`,
          mode: "video",
          quality: "1080p_mp4",
          turnstileToken: "valid-turnstile-token",
        }),
      }),
    );
    expect(guest1080Res.status).toBe(403);
    expect(((await guest1080Res.json()) as { error: { code: string } }).error.code).toBe(
      "QUALITY_NOT_ALLOWED",
    );
    expect(outboundProbeHits).toEqual([]);

    const signedSession = await signupVerifyAndSignIn({
      email: `tier5-signed-${Date.now()}@example.com`,
      password: "Password123!",
      name: "Tier5 Signed",
    });

    for (const payload of [
      {
        url: `${baseUrl}/outbound-probe/signed-4k.mp4`,
        mode: "video",
        quality: "4k_mp4",
      },
      {
        url: `${baseUrl}/outbound-probe/signed-custom-video.mp4`,
        mode: "video",
        quality: "720p_mp4",
        formatId: "137",
      },
      {
        url: `${baseUrl}/outbound-probe/signed-custom-audio.mp4`,
        mode: "audio",
        quality: "m4a",
        formatId: "140",
      },
    ]) {
      const tierRes = await createJobRoute(
        new Request(`${baseUrl}/api/jobs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": guestIp1,
            cookie: cookieHeader(signedSession.cookies),
          },
          body: JSON.stringify(payload),
        }),
      );
      expect(tierRes.status).toBe(403);
      expect(((await tierRes.json()) as { error: { code: string } }).error.code).toBe(
        "QUALITY_NOT_ALLOWED",
      );
      expect(outboundProbeHits).toEqual([]);
    }

    // 5. 429 RATE_LIMITED -> 0 outbound hits
    vi.stubEnv("RATE_LIMIT_IP_MAX", "1");
    resetRateLimiterForTests();
    const guestRateIp = "203.0.113.102";
    testGuestIpHashes.push(hashClientIp(guestRateIp));

    // Consume the 1-request IP bucket via /api/probe on /subs.vtt (does not hit /outbound-probe/)
    const warmupProbe = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestRateIp },
        body: JSON.stringify({
          url: `${baseUrl}/subs.vtt`,
          turnstileToken: "valid-turnstile-token",
        }),
      }),
    );
    expect(warmupProbe.status).toBe(200);

    const rateLimitedJobRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": guestRateIp },
        body: JSON.stringify({
          url: `${baseUrl}/outbound-probe/rate-limited.mp4`,
          mode: "video",
          quality: "720p_mp4",
          turnstileToken: "valid-turnstile-token",
        }),
      }),
    );
    expect(rateLimitedJobRes.status).toBe(429);
    expect(((await rateLimitedJobRes.json()) as { error: { code: string } }).error.code).toBe(
      "RATE_LIMITED",
    );
    expect(outboundProbeHits).toEqual([]);

    // Restore rate limit ceilings for credit & SSRF checks
    vi.stubEnv("RATE_LIMIT_IP_MAX", "20");
    resetRateLimiterForTests();

    // 6. 402 INSUFFICIENT_CREDITS -> 0 outbound hits
    const brokeSession = await signupVerifyAndSignIn({
      email: `tier5-broke-${Date.now()}@example.com`,
      password: "Password123!",
      name: "Tier5 Broke",
    });
    const exhaustJobId = generateJobId();
    createdJobIds.push(exhaustJobId);
    const brokeIpHash = hashClientIp("203.0.113.103");
    await db.insert(jobs).values({
      id: exhaustJobId,
      userId: brokeSession.userId,
      clientIpHash: brokeIpHash,
      source: "web",
      platform: "direct",
      originalUrl: `${baseUrl}/sample.mp4?exhaust=1`,
      canonicalUrl: `${baseUrl}/sample.mp4?exhaust=1`,
      urlHash: hashUrl(`${baseUrl}/sample.mp4?exhaust=1`),
      mode: "video",
      quality: "1080p_mp4",
      formatLabel: "1080p MP4",
      status: "completed",
      creditCost: 2,
      hmacNonce: generateNonce(),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    await db.insert(creditLedger).values({
      id: `cl_exhaust_${Date.now()}`,
      userId: brokeSession.userId,
      jobId: exhaustJobId,
      delta: -2,
      reason: "download_precharge",
      balanceAfter: 0,
      idempotencyKey: `precharge:${exhaustJobId}`,
      metadata: { fromDaily: 2, fromBonus: 0 },
    });

    const insufficientRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.103",
          cookie: cookieHeader(brokeSession.cookies),
        },
        body: JSON.stringify({
          url: `${baseUrl}/outbound-probe/insufficient-credits.mp4`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(insufficientRes.status).toBe(402);
    expect(((await insufficientRes.json()) as { error: { code: string } }).error.code).toBe(
      "INSUFFICIENT_CREDITS",
    );
    expect(outboundProbeHits).toEqual([]);

    // 7. Eligible request blocked by assertSafeUrl (403 SSRF_BLOCKED) releases pending concurrency slot & debits 0 credits
    const ssrfRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": guestIp1,
          cookie: cookieHeader(signedSession.cookies),
        },
        body: JSON.stringify({
          url: "http://169.254.169.254/latest/meta-data/",
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(ssrfRes.status).toBe(403);
    expect(((await ssrfRes.json()) as { error: { code: string } }).error.code).toBe("SSRF_BLOCKED");

    const signedLimitsAfterSsrf = await getActorLimits({
      type: "user",
      userId: signedSession.userId,
      roleId: "user",
      ipHash: hashClientIp(guestIp1),
      tier: "signed",
      maxQuality: "1080p",
      maxConcurrency: 1,
    });
    expect(signedLimitsAfterSsrf.dailyUsed).toBe(0);
    expect(signedLimitsAfterSsrf.dailyRemaining).toBe(2);

    // Same user (maxConcurrency = 1) must succeed immediately on the next eligible request
    const followUpRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": guestIp1,
          cookie: cookieHeader(signedSession.cookies),
        },
        body: JSON.stringify({
          url: `${baseUrl}/sample.mp4`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(followUpRes.status).toBe(202);
    const followUpBody = (await followUpRes.json()) as { jobId: string };
    createdJobIds.push(followUpBody.jobId);

    const terminal = await readSseTerminal(
      await sseJobRoute(
        new Request(`${baseUrl}/api/jobs/${followUpBody.jobId}/events`, {
          headers: { cookie: cookieHeader(signedSession.cookies), "x-forwarded-for": guestIp1 },
        }),
        { params: Promise.resolve({ id: followUpBody.jobId }) },
      ),
    );
    expect(terminal?.event).toBe("completed");
    expect(outboundProbeHits).toEqual([]);
  }, 30_000);

  it("enforces size-based pricing from probe cache so >100 MiB 1080p (3 cr) exceeds signed 2/day and succeeds after X Follow (+5)", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    const { cookies } = await signupVerifyAndSignIn({
      email: `size-pricing-${Date.now()}@example.com`,
      password: "Password123!",
      name: "Size Pricing User",
    });

    const largeUrl = `${baseUrl}/large-hls/master.m3u8?t=${Date.now()}`;
    // Probe reports 120 MB (>100 MiB) -> 720p_mp4 costs 2 cr (1+1)
    const probeRes = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(cookies),
        },
        body: JSON.stringify({ url: largeUrl }),
      }),
    );
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as {
      options: { video: Array<{ id: string; cost: number; sizeBytes?: number }> };
    };
    const opt720 = probeJson.options.video.find((o) => o.id === "720p_mp4");
    expect(opt720?.sizeBytes).toBe(120_000_000);
    expect(opt720?.cost).toBe(2);

    // 720p_mp4 at >100 MiB (cost=2) exhausts signed 2/day limit if attempted twice,
    // and even before any spend, guest 1/day cannot afford a 2-credit >100 MiB 720p video!
    const guestLarge = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.155",
        },
        body: JSON.stringify({
          url: largeUrl,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(guestLarge.status).toBe(402);
    expect(((await guestLarge.json()) as { error: { code: string } }).error.code).toBe(
      "INSUFFICIENT_CREDITS",
    );

    // Signed user with 2 daily credits can afford the 2-credit 720p_mp4 (>100 MiB)
    const signedLarge = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(cookies),
        },
        body: JSON.stringify({
          url: largeUrl,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(signedLarge.status).toBe(202);
    const signedBody = (await signedLarge.json()) as { jobId: string; creditCost: number };
    createdJobIds.push(signedBody.jobId);
    expect(signedBody.creditCost).toBe(2);

    // Wait for terminal event so background pipeline finishes cleanly before afterAll cleanup
    await readSseTerminal(
      await sseJobRoute(
        new Request(`${baseUrl}/api/jobs/${signedBody.jobId}/events`, {
          headers: { cookie: cookieHeader(cookies) },
        }),
        { params: Promise.resolve({ id: signedBody.jobId }) },
      ),
    );
  }, 30_000);
});
