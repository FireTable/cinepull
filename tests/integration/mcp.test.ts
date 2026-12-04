import { execFile as cbExecFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import nextEnv from "@next/env";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET as wellKnownMcpRoute } from "@/app/.well-known/mcp.json/route";
import { GET as authGetRoute, POST as authPostRoute } from "@/app/api/auth/[...all]/route";
import { GET as downloadJobRoute } from "@/app/api/jobs/[id]/download/route";
import { POST as createKeyRoute } from "@/app/api/keys/route";
import {
  DELETE as mcpDeleteRoute,
  GET as mcpGetRoute,
  POST as mcpPostRoute,
} from "@/app/api/mcp/route";
import { GET as llmsTxtRoute } from "@/app/llms.txt/route";
import { GET as openApiRoute } from "@/app/openapi.json/route";
import { closeDb, getDb } from "@/db/client";
import { resetAuthForTests } from "@/lib/auth/config";
import { account, apikey, session, user, verification } from "@/lib/auth/schema";
import { creditLedger, downloadLogs, userMissions } from "@/lib/credits/schema";
import { jobs } from "@/lib/jobs/schema";
import { hashClientIp } from "@/lib/jobs/quota-hook";
import { resetRateLimiterForTests } from "@/lib/security/rate-limit";

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

const execFileAsync = promisify(cbExecFile);

interface CapturedEmail {
  to: string;
  subject: string;
  verificationUrl: string;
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

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = Array.isArray(result.content) ? result.content : [];
  const textPart = content.find(
    (item): item is { type: "text"; text: string } =>
      typeof item === "object" &&
      item !== null &&
      "type" in item &&
      item.type === "text" &&
      "text" in item &&
      typeof item.text === "string",
  );
  expect(textPart).toBeDefined();
  return JSON.parse(textPart!.text) as Record<string, unknown>;
}

async function nodeToWebRequest(req: http.IncomingMessage, origin: string): Promise<Request> {
  const method = req.method ?? "GET";
  const url = `${origin}${req.url ?? "/"}`;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }

  let body: Buffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    body = Buffer.concat(chunks);
  }

  return new Request(url, {
    method,
    headers,
    ...(body && body.length > 0 ? { body: new Uint8Array(body) } : {}),
  });
}

async function sendWebResponse(webRes: Response, res: http.ServerResponse): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  webRes.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const setCookies =
    typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : [];
  if (setCookies.length > 0) {
    headers["set-cookie"] = setCookies;
  }
  res.writeHead(webRes.status, headers);
  if (!webRes.body) {
    res.end();
    return;
  }
  const readable = Readable.fromWeb(
    webRes.body as unknown as import("node:stream/web").ReadableStream,
  );
  await new Promise<void>((resolve, reject) => {
    readable.on("error", reject);
    res.on("close", resolve);
    res.on("finish", resolve);
    readable.pipe(res);
  });
}

describe("M5 Streamable HTTP MCP Server & Agent Discovery Integration", () => {
  let fixtureServer: http.Server;
  let appBridgeServer: http.Server;
  let fixtureBaseUrl = "";
  let appBaseUrl = "";
  let fixtureDir = "";
  let storageDir = "";
  let sampleMp4Path = "";
  let sampleMp4Size = 0;

  const capturedEmails: CapturedEmail[] = [];
  const createdUserEmails: string[] = [];
  const createdJobIds: string[] = [];
  const testIpHashes: string[] = [];

  async function signupAndCreateApiKey(params: {
    email: string;
    password: string;
    name: string;
    keyName: string;
  }): Promise<{ userId: string; apiKey: string }> {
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
    const signUpBody = (await signUpRes.json()) as { user: { id: string } };

    for (let i = 0; i < 30 && capturedEmails.length <= emailsBefore; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const emailEntry = capturedEmails.find(
      (e) => e.to.toLowerCase() === params.email.toLowerCase(),
    );
    expect(emailEntry).toBeDefined();

    const jar = new Map<string, string>();
    const verifyRes = await authGetRoute(
      new Request(emailEntry!.verificationUrl, {
        method: "GET",
        headers: { origin: "http://127.0.0.1:3000" },
      }),
    );
    expect(verifyRes.status).toBe(302);
    mergeCookies(jar, verifyRes);

    const keyRes = await createKeyRoute(
      new Request("http://127.0.0.1:3000/api/keys", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: cookieHeader(jar),
          origin: "http://127.0.0.1:3000",
        },
        body: JSON.stringify({ name: params.keyName }),
      }),
    );
    expect(keyRes.status).toBe(201);
    const keyBody = (await keyRes.json()) as { key: string };
    expect(keyBody.key.startsWith("cp_live_")).toBe(true);

    return { userId: signUpBody.user.id, apiKey: keyBody.key };
  }

  beforeAll(async () => {
    const rootTmp = path.join(process.cwd(), ".data-tmp");
    await mkdir(rootTmp, { recursive: true });
    fixtureDir = await mkdtemp(path.join(rootTmp, "m5-mcp-fixtures-"));
    storageDir = await mkdtemp(path.join(rootTmp, "m5-mcp-storage-"));

    sampleMp4Path = path.join(fixtureDir, "sample.mp4");
    await execFileAsync("ffmpeg", [
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "mandelbrot=size=1280x720:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-t",
      "2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-preset",
      "ultrafast",
      "-crf",
      "14",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      sampleMp4Path,
    ]);
    sampleMp4Size = (await stat(sampleMp4Path)).size;

    const hlsDir = path.join(fixtureDir, "hls");
    await mkdir(hlsDir, { recursive: true });
    await execFileAsync("ffmpeg", [
      "-nostdin",
      "-y",
      "-i",
      sampleMp4Path,
      "-c",
      "copy",
      "-f",
      "hls",
      "-hls_time",
      "1",
      "-hls_list_size",
      "0",
      "-hls_segment_filename",
      path.join(hlsDir, "seg_%03d.ts"),
      path.join(hlsDir, "720p.m3u8"),
    ]);
    await writeFile(
      path.join(hlsDir, "master.m3u8"),
      "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\n720p.m3u8\n",
      "utf8",
    );

    fixtureServer = http.createServer(async (req, res) => {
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

      if (url.pathname.startsWith("/hls/")) {
        const relName = url.pathname.slice("/hls/".length);
        const safeName = path.basename(relName);
        const filePath = path.join(hlsDir, safeName);
        try {
          const data = await readFile(filePath);
          const contentType = safeName.endsWith(".m3u8")
            ? "application/vnd.apple.mpegurl"
            : "video/mp2t";
          res.writeHead(200, {
            "content-type": contentType,
            "content-length": String(data.length),
          });
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          res.end(data);
        } catch {
          res.writeHead(404).end();
        }
        return;
      }

      if (url.pathname === "/subs.vtt") {
        const vtt = [
          "WEBVTT",
          "",
          "00:00:00.000 --> 00:00:01.500",
          "MCP zero-credit transcript verification.",
          "",
        ].join("\n");
        res.writeHead(200, { "content-type": "text/vtt; charset=utf-8" });
        res.end(vtt);
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => fixtureServer.listen(0, "127.0.0.1", () => resolve()));
    fixtureBaseUrl = `http://127.0.0.1:${(fixtureServer.address() as AddressInfo).port}`;

    appBridgeServer = http.createServer(async (req, res) => {
      try {
        const webReq = await nodeToWebRequest(req, appBaseUrl);
        const url = new URL(webReq.url);

        if (url.pathname === "/api/mcp") {
          if (req.method === "POST") {
            await sendWebResponse(await mcpPostRoute(webReq), res);
            return;
          }
          if (req.method === "GET") {
            await sendWebResponse(await mcpGetRoute(webReq), res);
            return;
          }
          if (req.method === "DELETE") {
            await sendWebResponse(await mcpDeleteRoute(webReq), res);
            return;
          }
        }

        const dlMatch = /^\/api\/jobs\/([^/]+)\/download$/.exec(url.pathname);
        if (dlMatch && req.method === "GET") {
          const webRes = await downloadJobRoute(webReq, {
            params: Promise.resolve({ id: dlMatch[1]! }),
          });
          await sendWebResponse(webRes, res);
          return;
        }

        if (url.pathname === "/llms.txt" && req.method === "GET") {
          await sendWebResponse(await llmsTxtRoute(webReq), res);
          return;
        }
        if (url.pathname === "/openapi.json" && req.method === "GET") {
          await sendWebResponse(await openApiRoute(webReq), res);
          return;
        }
        if (url.pathname === "/.well-known/mcp.json" && req.method === "GET") {
          await sendWebResponse(await wellKnownMcpRoute(webReq), res);
          return;
        }

        res.writeHead(404).end("Not found");
      } catch (err) {
        res.writeHead(500).end(err instanceof Error ? err.message : "Bridge error");
      }
    });

    await new Promise<void>((resolve) => appBridgeServer.listen(0, "127.0.0.1", () => resolve()));
    appBaseUrl = `http://127.0.0.1:${(appBridgeServer.address() as AddressInfo).port}`;
  }, 60_000);

  beforeEach(() => {
    vi.unstubAllEnvs();
    resetAuthForTests();
    resetRateLimiterForTests();
    vi.stubEnv("DATA_TMP_DIR", storageDir);
    vi.stubEnv("SSRF_TEST_ALLOW_ORIGINS", fixtureBaseUrl);
    vi.stubEnv("DELIVERY_MODE", "local");
    vi.stubEnv("BETTER_AUTH_URL", "http://127.0.0.1:3000");
    vi.stubEnv("BETTER_AUTH_SECRET", "test_secret_aabbccddeeff00112233445566778899");
    vi.stubEnv("DOWNLOAD_HMAC_SECRET", "test_hmac_secret_00112233445566778899aabbccddeeff");
    vi.stubEnv("EMAIL_TEST_SINK_URL", `${fixtureBaseUrl}/email-sink`);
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
    if (testIpHashes.length > 0) {
      await db.delete(downloadLogs).where(inArray(downloadLogs.clientIpHash, testIpHashes));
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
    if (appBridgeServer) {
      appBridgeServer.closeAllConnections?.();
      await new Promise<void>((resolve) => appBridgeServer.close(() => resolve()));
    }
    if (fixtureServer) {
      fixtureServer.closeAllConnections?.();
      await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    }
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
    if (storageDir) await rm(storageDir, { recursive: true, force: true });
  });

  it("serves dynamic origin-aware /llms.txt, /openapi.json, and /.well-known/mcp.json", async () => {
    const customHeaders = {
      "x-forwarded-host": "cinepull.example.com",
      "x-forwarded-proto": "https",
    };

    const llmsRes = await llmsTxtRoute(
      new Request("http://127.0.0.1:3000/llms.txt", { headers: customHeaders }),
    );
    expect(llmsRes.status).toBe(200);
    expect(llmsRes.headers.get("content-type")).toContain("text/plain");
    const llmsText = await llmsRes.text();
    expect(llmsText).toContain("https://cinepull.example.com/api/mcp");
    expect(llmsText).toContain("cinepull_probe");
    expect(llmsText).toContain("cinepull_download");
    expect(llmsText).toContain("cinepull_transcript");
    expect(llmsText).toContain("cinepull_job_status");

    const openApiRes = await openApiRoute(
      new Request("http://127.0.0.1:3000/openapi.json", { headers: customHeaders }),
    );
    expect(openApiRes.status).toBe(200);
    const spec = (await openApiRes.json()) as {
      openapi: string;
      servers: Array<{ url: string }>;
      paths: Record<string, unknown>;
    };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.servers[0]?.url).toBe("https://cinepull.example.com");
    expect(spec.paths).toHaveProperty("/api/health");
    expect(spec.paths).toHaveProperty("/api/probe");
    expect(spec.paths).toHaveProperty("/api/transcript");
    expect(spec.paths).toHaveProperty("/api/jobs");
    expect(spec.paths).toHaveProperty("/api/jobs/{id}");
    expect(spec.paths).toHaveProperty("/api/jobs/{id}/events");
    expect(spec.paths).toHaveProperty("/api/jobs/{id}/download");
    expect(spec.paths).toHaveProperty("/api/account/summary");
    expect(spec.paths).toHaveProperty("/api/keys");
    expect(spec.paths).toHaveProperty("/api/keys/{id}");
    expect(spec.paths).toHaveProperty("/api/missions/github-star");
    expect(spec.paths).toHaveProperty("/api/missions/hd-upgrade");
    expect(spec.paths).not.toHaveProperty("/api/missions/x-follow");
    expect(spec.paths).toHaveProperty("/api/mcp");

    const wellKnownRes = await wellKnownMcpRoute(
      new Request("http://127.0.0.1:3000/.well-known/mcp.json", { headers: customHeaders }),
    );
    expect(wellKnownRes.status).toBe(200);
    const card = (await wellKnownRes.json()) as {
      name: string;
      transport: string;
      url: string;
      tools: Array<{ name: string }>;
    };
    expect(card.name).toBe("cinepull");
    expect(card.transport).toBe("streamable-http");
    expect(card.url).toBe("https://cinepull.example.com/api/mcp");
    expect(card.tools.map((t) => t.name)).toEqual([
      "cinepull_probe",
      "cinepull_download",
      "cinepull_transcript",
      "cinepull_job_status",
    ]);
  });

  it("completes full Streamable HTTP MCP flow in PUBLIC_MODE=false (initialize, tools/list, all 4 tools, download, dedup, HLS, SSRF)", async () => {
    vi.stubEnv("PUBLIC_MODE", "false");
    const ip = "203.0.113.71";
    testIpHashes.push(hashClientIp(ip));

    const client = new Client({ name: "cinepull-test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${appBaseUrl}/api/mcp`), {
      requestInit: { headers: { "x-forwarded-for": ip } },
    });

    await client.connect(transport);

    try {
      const listRes = await client.listTools();
      const toolNames = listRes.tools.map((t) => t.name);
      expect(toolNames).toContain("cinepull_probe");
      expect(toolNames).toContain("cinepull_download");
      expect(toolNames).toContain("cinepull_transcript");
      expect(toolNames).toContain("cinepull_job_status");

      // 1. cinepull_probe
      const probeCall = await client.callTool({
        name: "cinepull_probe",
        arguments: { url: `${fixtureBaseUrl}/sample.mp4` },
      });
      expect(probeCall.isError).not.toBe(true);
      const probeJson = parseToolJson(probeCall);
      expect(probeJson.platform).toBe("direct");
      expect(probeJson.cleanUrl).toBe(`${fixtureBaseUrl}/sample.mp4`);

      // 2. cinepull_download (MP4 + real HTTP download via signed URL)
      const dlCall = await client.callTool({
        name: "cinepull_download",
        arguments: {
          url: `${fixtureBaseUrl}/sample.mp4`,
          mode: "video",
          quality: "720p_mp4",
          waitForCompletion: true,
        },
      });
      expect(dlCall.isError).not.toBe(true);
      const dlJson = parseToolJson(dlCall);
      const jobId = dlJson.jobId as string;
      const jobToken = dlJson.jobToken as string;
      createdJobIds.push(jobId);

      expect(dlJson.status).toBe("completed");
      expect(dlJson.cacheHit).toBe(false);
      expect(dlJson.creditCost).toBe(0);
      expect(typeof dlJson.downloadUrl).toBe("string");
      expect((dlJson.downloadUrl as string).startsWith(appBaseUrl)).toBe(true);

      const fileRes = await fetch(dlJson.downloadUrl as string);
      expect(fileRes.status).toBe(200);
      const fileBuf = Buffer.from(await fileRes.arrayBuffer());
      expect(fileBuf.length).toBeGreaterThan(1000);
      expect(fileBuf.includes(Buffer.from("ftyp"))).toBe(true);

      // 3. Dedup cacheHit: true on repeat cinepull_download
      const dedupCall = await client.callTool({
        name: "cinepull_download",
        arguments: {
          url: `${fixtureBaseUrl}/sample.mp4`,
          mode: "video",
          quality: "720p_mp4",
          waitForCompletion: true,
        },
      });
      expect(dedupCall.isError).not.toBe(true);
      const dedupJson = parseToolJson(dedupCall);
      createdJobIds.push(dedupJson.jobId as string);
      expect(dedupJson.cacheHit).toBe(true);
      expect(dedupJson.status).toBe("completed");

      // 4. HLS download via cinepull_download
      const hlsCall = await client.callTool({
        name: "cinepull_download",
        arguments: {
          url: `${fixtureBaseUrl}/hls/master.m3u8`,
          mode: "video",
          quality: "720p_mp4",
          waitForCompletion: true,
        },
      });
      expect(hlsCall.isError).not.toBe(true);
      const hlsJson = parseToolJson(hlsCall);
      createdJobIds.push(hlsJson.jobId as string);
      expect(hlsJson.status).toBe("completed");
      expect(typeof hlsJson.downloadUrl).toBe("string");

      // 5. cinepull_job_status
      const statusCall = await client.callTool({
        name: "cinepull_job_status",
        arguments: { jobId, jobToken },
      });
      expect(statusCall.isError).not.toBe(true);
      const statusJson = parseToolJson(statusCall);
      expect(statusJson.jobId).toBe(jobId);
      expect(statusJson.status).toBe("completed");
      expect((statusJson.downloadUrl as string).startsWith(appBaseUrl)).toBe(true);

      // 6. cinepull_transcript (0 credits + download_logs source='mcp')
      const txCall = await client.callTool({
        name: "cinepull_transcript",
        arguments: { url: `${fixtureBaseUrl}/subs.vtt`, format: "md" },
      });
      expect(txCall.isError).not.toBe(true);
      const txJson = parseToolJson(txCall);
      expect(txJson.creditCost).toBe(0);
      expect(txJson.markdown).toContain("MCP zero-credit transcript verification.");

      const txLogs = await getDb()
        .select()
        .from(downloadLogs)
        .where(eq(downloadLogs.clientIpHash, hashClientIp(ip)));
      const txMcpLog = txLogs.find((l) => l.source === "mcp" && l.quality === "markdown");
      expect(txMcpLog).toBeDefined();
      expect(txMcpLog?.creditDelta).toBe(0);

      // 7. SSRF block (169.254.169.254)
      const ssrfProbe = await client.callTool({
        name: "cinepull_probe",
        arguments: { url: "http://169.254.169.254/latest/meta-data/" },
      });
      expect(ssrfProbe.isError).toBe(true);
      const ssrfJson = parseToolJson(ssrfProbe);
      expect((ssrfJson.error as { code: string }).code).toBe("SSRF_BLOCKED");
    } finally {
      await transport.close();
    }
  }, 60_000);

  it("enforces Bearer cp_live_... auth, ban check, quality limits, credit_ledger, download_logs, and cross-user isolation in PUBLIC_MODE=true", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");

    // 1. Missing auth -> 401 across POST/GET/DELETE
    const noAuthPost = await fetch(`${appBaseUrl}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(noAuthPost.status).toBe(401);

    const noAuthGet = await fetch(`${appBaseUrl}/api/mcp`, {
      method: "GET",
      headers: { accept: "text/event-stream" },
    });
    expect(noAuthGet.status).toBe(401);

    const noAuthDelete = await fetch(`${appBaseUrl}/api/mcp`, { method: "DELETE" });
    expect(noAuthDelete.status).toBe(401);

    // 2. Invalid key -> 401
    const badAuthPost = await fetch(`${appBaseUrl}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer cp_live_definitely_invalid_key",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(badAuthPost.status).toBe(401);

    // 3. Create verified userA & userB with cp_live_ API keys
    const userA = await signupAndCreateApiKey({
      email: "m5-mcp-a@example.com",
      password: "Password123!",
      name: "MCP User A",
      keyName: "mcp-key-a",
    });
    const userB = await signupAndCreateApiKey({
      email: "m5-mcp-b@example.com",
      password: "Password123!",
      name: "MCP User B",
      keyName: "mcp-key-b",
    });

    // 4. Banned user -> 403 USER_BANNED
    await getDb().update(user).set({ banned: true }).where(eq(user.id, userA.userId));
    const bannedRes = await fetch(`${appBaseUrl}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${userA.apiKey}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(bannedRes.status).toBe(403);
    const bannedBody = (await bannedRes.json()) as { error: { code: string } };
    expect(bannedBody.error.code).toBe("USER_BANNED");

    await getDb().update(user).set({ banned: false }).where(eq(user.id, userA.userId));

    // 5. Connect authenticated MCP clients
    const clientA = new Client({ name: "mcp-client-a", version: "1.0.0" });
    const transportA = new StreamableHTTPClientTransport(new URL(`${appBaseUrl}/api/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${userA.apiKey}` } },
    });
    await clientA.connect(transportA);

    const clientB = new Client({ name: "mcp-client-b", version: "1.0.0" });
    const transportB = new StreamableHTTPClientTransport(new URL(`${appBaseUrl}/api/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${userB.apiKey}` } },
    });
    await clientB.connect(transportB);

    try {
      // 6. Signed-in tier (1080p max) rejects 4k_mp4 with QUALITY_NOT_ALLOWED
      const overTierCall = await clientA.callTool({
        name: "cinepull_download",
        arguments: {
          url: `${fixtureBaseUrl}/sample.mp4`,
          mode: "video",
          quality: "4k_mp4",
          waitForCompletion: true,
        },
      });
      expect(overTierCall.isError).toBe(true);
      const overTierJson = parseToolJson(overTierCall);
      expect((overTierJson.error as { code: string }).code).toBe("QUALITY_NOT_ALLOWED");

      // 7. 720p_mp4 download succeeds, charges 1 credit, logs source='mcp'
      const dlCall = await clientA.callTool({
        name: "cinepull_download",
        arguments: {
          url: `${fixtureBaseUrl}/sample.mp4`,
          mode: "video",
          quality: "720p_mp4",
          waitForCompletion: true,
        },
      });
      expect(dlCall.isError).not.toBe(true);
      const dlJson = parseToolJson(dlCall);
      const jobId = dlJson.jobId as string;
      const jobToken = dlJson.jobToken as string;
      createdJobIds.push(jobId);

      expect(dlJson.status).toBe("completed");
      expect(dlJson.creditCost).toBe(1);

      const [jobRow] = await getDb().select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      expect(jobRow).toBeDefined();
      expect(jobRow?.source).toBe("mcp");
      expect(jobRow?.userId).toBe(userA.userId);
      expect(jobRow?.apiKeyId).toBeTruthy();

      const ledgerRows = await getDb()
        .select()
        .from(creditLedger)
        .where(eq(creditLedger.jobId, jobId));
      expect(ledgerRows.length).toBe(1);
      expect(ledgerRows[0]?.delta).toBe(-1);

      const logRows = await getDb()
        .select()
        .from(downloadLogs)
        .where(eq(downloadLogs.jobId, jobId));
      expect(logRows.length).toBe(1);
      expect(logRows[0]?.source).toBe("mcp");
      expect(logRows[0]?.creditDelta).toBe(-1);

      // 8. Cross-user cinepull_job_status denied (FORBIDDEN) even if jobToken is passed
      const crossUserStatus = await clientB.callTool({
        name: "cinepull_job_status",
        arguments: { jobId, jobToken },
      });
      expect(crossUserStatus.isError).toBe(true);
      const crossJson = parseToolJson(crossUserStatus);
      expect((crossJson.error as { code: string }).code).toBe("FORBIDDEN");
    } finally {
      await transportA.close();
      await transportB.close();
    }
  }, 60_000);
});
