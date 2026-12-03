import { execFile as cbExecFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import nextEnv from "@next/env";

const { loadEnvConfig } = nextEnv;
(process.env as Record<string, string | undefined>).NODE_ENV ??= "test";
loadEnvConfig(process.cwd());

const execFileAsync = promisify(cbExecFile);

export interface E2EFixtureEnv {
  fixtureDir: string;
  storageDir: string;
  fixtureBaseUrl: string;
  sampleMp4Url: string;
  slowMp4Url: string;
  vttUrl: string;
  capturedEmails: Array<{ to: string; subject: string; verificationUrl?: string }>;
  close: () => Promise<void>;
}

export interface CinepullServerHandle {
  baseUrl: string;
  stop: () => Promise<void>;
}

export async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Failed to allocate ephemeral port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

export async function startE2EFixtures(): Promise<E2EFixtureEnv> {
  const rootTmp = path.join(process.cwd(), ".data-tmp");
  await mkdir(rootTmp, { recursive: true });
  const fixtureDir = await mkdtemp(path.join(rootTmp, "m4-e2e-fixtures-"));
  const storageDir = await mkdtemp(path.join(rootTmp, "m4-e2e-storage-"));

  const sampleMp4Path = path.join(fixtureDir, "sample.mp4");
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
    "-metadata",
    "title=Cinepull E2E Sample",
    "-metadata",
    "artist=Studio Monograph",
    sampleMp4Path,
  ]);
  const sampleMp4Bytes = await readFile(sampleMp4Path);
  const sampleMp4Size = (await stat(sampleMp4Path)).size;

  // Larger 4-second 1080p MP4 for throttled download progress testing
  const slowMp4Path = path.join(fixtureDir, "slow.mp4");
  await execFileAsync("ffmpeg", [
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=1920x1080:rate=30",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=520:duration=3",
    "-t",
    "3",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "ultrafast",
    "-crf",
    "10",
    "-c:a",
    "aac",
    "-movflags",
    "+faststart",
    "-metadata",
    "title=Designing Precision Hardware in 2026",
    "-metadata",
    "artist=Studio Monograph",
    slowMp4Path,
  ]);
  const slowMp4Size = (await stat(slowMp4Path)).size;

  const vttPath = path.join(fixtureDir, "en.vtt");
  await writeFile(
    vttPath,
    [
      "WEBVTT",
      "Kind: captions",
      "Language: en",
      "",
      "00:00:00.000 --> 00:00:01.500",
      "Welcome to Cinepull studio workflow.",
      "",
      "00:00:01.500 --> 00:00:03.000",
      "Transcripts export cleanly at zero credits.",
      "",
    ].join("\n"),
    "utf8",
  );
  const vttBytes = await readFile(vttPath);

  const capturedEmails: Array<{ to: string; subject: string; verificationUrl?: string }> = [];

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    if (reqUrl.pathname === "/media/sample.mp4") {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(sampleMp4Size),
          "accept-ranges": "bytes",
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "video/mp4",
        "content-length": String(sampleMp4Size),
        "accept-ranges": "bytes",
      });
      res.end(sampleMp4Bytes);
      return;
    }

    if (reqUrl.pathname === "/media/slow.mp4") {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(slowMp4Size),
          "accept-ranges": "bytes",
        });
        res.end();
        return;
      }

      const rangeHeader = req.headers.range;
      let start = 0;
      let end = slowMp4Size - 1;
      if (rangeHeader) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
        if (m) {
          start = Number(m[1]);
          if (m[2]) end = Math.min(end, Number(m[2]));
        }
      }
      const length = Math.max(0, end - start + 1);
      res.writeHead(rangeHeader ? 206 : 200, {
        "content-type": "video/mp4",
        "content-length": String(length),
        "accept-ranges": "bytes",
        ...(rangeHeader ? { "content-range": `bytes ${start}-${end}/${slowMp4Size}` } : {}),
      });

      const chunkSize = Math.max(8 * 1024, Math.floor(length / 10));
      const stream = createReadStream(slowMp4Path, { start, end, highWaterMark: chunkSize });
      stream.on("data", (chunk) => {
        stream.pause();
        res.write(chunk);
        setTimeout(() => {
          if (!res.destroyed) stream.resume();
        }, 120);
      });
      stream.on("end", () => res.end());
      stream.on("error", () => res.destroy());
      return;
    }

    if (reqUrl.pathname === "/subs/en.vtt") {
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "content-type": "text/vtt; charset=utf-8",
          "content-length": String(vttBytes.length),
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        "content-type": "text/vtt; charset=utf-8",
        "content-length": String(vttBytes.length),
      });
      res.end(vttBytes);
      return;
    }

    if (reqUrl.pathname === "/turnstile/siteverify" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        const ok = body.includes("XXXX.DUMMY.TOKEN.XXXX");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ success: ok }));
      });
      return;
    }

    if (reqUrl.pathname.startsWith("/github/user/starred/")) {
      res.writeHead(204);
      res.end();
      return;
    }

    if (reqUrl.pathname === "/email-sink" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => (body += String(c)));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(body) as {
            to: string;
            subject: string;
            verificationUrl?: string;
          };
          capturedEmails.push(parsed);
        } catch {
          // Ignore invalid JSON
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }

    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Fixture server failed to bind");
  }
  const fixtureBaseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    fixtureDir,
    storageDir,
    fixtureBaseUrl,
    sampleMp4Url: `${fixtureBaseUrl}/media/sample.mp4`,
    slowMp4Url: `${fixtureBaseUrl}/media/slow.mp4`,
    vttUrl: `${fixtureBaseUrl}/subs/en.vtt`,
    capturedEmails,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(fixtureDir, { recursive: true, force: true });
      await rm(storageDir, { recursive: true, force: true });
    },
  };
}

export async function startCinepullServer(opts: {
  publicMode: boolean;
  fixtureBaseUrl: string;
  storageDir: string;
  turnstileSiteKey?: string;
  turnstileSecretKey?: string;
}): Promise<CinepullServerHandle> {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dbUrl =
    process.env.DATABASE_URL_TEST ||
    process.env.DATABASE_URL ||
    "postgresql://postgres:postgres@127.0.0.1:5433/cinepull_test";
  const secret = randomBytes(32).toString("hex");
  const dlSecret = randomBytes(32).toString("hex");

  const nextBin = path.join(process.cwd(), "node_modules", ".bin", "next");
  const child: ChildProcess = spawn(
    nextBin,
    ["dev", "--turbopack", "-p", String(port), "-H", "127.0.0.1"],
    {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        NODE_ENV: "development",
        PORT: String(port),
        DATABASE_URL: dbUrl,
        DATABASE_URL_TEST: dbUrl,
        BETTER_AUTH_SECRET: secret,
        DOWNLOAD_HMAC_SECRET: dlSecret,
        BETTER_AUTH_URL: baseUrl,
        PUBLIC_MODE: opts.publicMode ? "true" : "false",
        DELIVERY_MODE: "local",
        DATA_TMP_DIR: opts.storageDir,
        SSRF_TEST_ALLOW_ORIGINS: opts.fixtureBaseUrl,
        GITHUB_API_BASE_URL: `${opts.fixtureBaseUrl}/github`,
        TURNSTILE_VERIFY_URL: `${opts.fixtureBaseUrl}/turnstile/siteverify`,
        EMAIL_TEST_SINK_URL: `${opts.fixtureBaseUrl}/email-sink`,
        TRUST_PROXY_TEST_IP: "true",
        ...(opts.turnstileSiteKey ? { TURNSTILE_SITE_KEY: opts.turnstileSiteKey } : {}),
        ...(opts.turnstileSecretKey ? { TURNSTILE_SECRET_KEY: opts.turnstileSecretKey } : {}),
      },
    },
  );

  let stderrBuf = "";
  child.stderr?.on("data", (chunk) => {
    stderrBuf += String(chunk);
  });

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Next server exited early (${child.exitCode}): ${stderrBuf}`);
    }
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) {
        await fetch(`${baseUrl}/`).catch(() => {});
        return {
          baseUrl,
          stop: async () => {
            if (child.exitCode === null) {
              child.kill("SIGTERM");
              await new Promise<void>((resolve) => {
                const t = setTimeout(() => {
                  child.kill("SIGKILL");
                  resolve();
                }, 4000);
                child.once("exit", () => {
                  clearTimeout(t);
                  resolve();
                });
              });
            }
          },
        };
      }
    } catch {
      // Wait for server socket
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  child.kill("SIGKILL");
  throw new Error(`Timed out waiting for Next server on ${baseUrl}: ${stderrBuf}`);
}
