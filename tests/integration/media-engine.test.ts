import { execFile as cbExecFile } from "node:child_process";
import { createCipheriv } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import nextEnv from "@next/env";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { GET as getHealthRoute } from "@/app/api/health/route";
import { DELETE as deleteJobRoute, GET as getJobRoute } from "@/app/api/jobs/[id]/route";
import { GET as downloadJobRoute } from "@/app/api/jobs/[id]/download/route";
import { GET as sseJobRoute } from "@/app/api/jobs/[id]/events/route";
import { POST as createJobRoute } from "@/app/api/jobs/route";
import { POST as probeRoute } from "@/app/api/probe/route";
import { POST as transcriptRoute } from "@/app/api/transcript/route";
import * as dbModule from "@/db/client";
import { closeDb, getDb } from "@/db/client";
import { downloadLogs } from "@/lib/credits/schema";
import * as aria2Module from "@/lib/engine/aria2";
import { downloadWithAria2 } from "@/lib/engine/aria2";
import {
  downloadWithFfmpeg,
  inspectM3u8AndValidateUrls,
  probeWithFfprobe,
} from "@/lib/engine/ffmpeg";
import * as probeModule from "@/lib/engine/probe";
import { probeMedia } from "@/lib/engine/probe";
import { MediaEngineError } from "@/lib/engine/types";
import { withSsrfProxy } from "@/lib/engine/ssrf-proxy";
import { getQuotaPolicy } from "@/lib/jobs/quota-hook";
import { jobs } from "@/lib/jobs/schema";
import { buildJobDownloadUrl } from "@/lib/jobs/events";
import { signJobAccessToken } from "@/lib/jobs/ownership";
import * as execModule from "@/lib/security/exec";
import { runSafeBinary } from "@/lib/security/exec";
import { signDownloadToken } from "@/lib/security/hmac";
import {
  ensureJobDir,
  generateJobId,
  generateNonce,
  hashUrl,
  sanitizeDisplayFilename,
} from "@/lib/storage/manager";
import { sweepExpiredAndEvict } from "@/lib/storage/sweeper";

const { loadEnvConfig } = nextEnv;
loadEnvConfig(process.cwd());

const execFileAsync = promisify(cbExecFile);

interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

async function readSseToTerminal(response: Response): Promise<ParsedSseEvent[]> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("SSE response missing body");

  const decoder = new TextDecoder();
  const events: ParsedSseEvent[] = [];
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
          if (dataRaw) {
            const parsed = JSON.parse(dataRaw) as Record<string, unknown>;
            events.push({ event: eventName, data: parsed });
            if (eventName === "completed" || eventName === "failed") {
              await reader.cancel().catch(() => {});
              return events;
            }
          }
        }

        sepIdx = buf.indexOf("\n\n");
      }
    }
  } finally {
    reader.releaseLock();
  }

  return events;
}

describe("M2 Media Engine, Storage Lifecycle & SSE Integration", () => {
  let server: http.Server;
  let httpsServer: https.Server;
  let serverB: http.Server;
  let baseUrl = "";
  let httpsBaseUrl = "";
  let blockedBaseUrl = "";
  let blockedPort = 0;
  let tlsCertPem = "";
  const serverBHits: string[] = [];
  const liveKeyHits: string[] = [];
  const aesKeyBytes = Buffer.from("0123456789abcdef", "utf8");
  const aesIvBytes = Buffer.from("00000000000000000000000000000001", "hex");
  let encryptedSeg0 = Buffer.alloc(0);
  let seqRedirCount = 0;
  let httpsSeqRedirCount = 0;
  let slowStreamClosed = false;
  let fixtureDir = "";
  let storageDir = "";
  let sampleMp4Path = "";
  let sampleMp4Size = 0;
  let sampleWebmPath = "";
  let sampleWebmSize = 0;
  const createdJobIds: string[] = [];

  beforeAll(async () => {
    const rootTmp = path.join(process.cwd(), ".data-tmp");
    await mkdir(rootTmp, { recursive: true });
    fixtureDir = await mkdtemp(path.join(rootTmp, "m2-int-fixtures-"));
    storageDir = await mkdtemp(path.join(rootTmp, "m2-int-storage-"));

    // Generate deterministic 2-second 720p MP4 with audio (>200 KiB so streaming backpressure can hold active_streams > 0)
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
      "12",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      sampleMp4Path,
    ]);
    sampleMp4Size = (await stat(sampleMp4Path)).size;

    // Generate HLS variant + master playlist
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
    const seg0Bytes = await readFile(path.join(hlsDir, "seg_000.ts"));
    const cipher = createCipheriv("aes-128-cbc", aesKeyBytes, aesIvBytes);
    encryptedSeg0 = Buffer.concat([cipher.update(seg0Bytes), cipher.final()]);

    // 1080p HLS fixture for downscale regression check (720p_mp4 on 1080p HLS)
    const sample1080pPath = path.join(fixtureDir, "sample1080p.mp4");
    await execFileAsync("ffmpeg", [
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:size=1920x1080:rate=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-t",
      "1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-preset",
      "ultrafast",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      sample1080pPath,
    ]);
    const hls1080Dir = path.join(fixtureDir, "hls1080");
    await mkdir(hls1080Dir, { recursive: true });
    await execFileAsync("ffmpeg", [
      "-nostdin",
      "-y",
      "-i",
      sample1080pPath,
      "-c",
      "copy",
      "-f",
      "hls",
      "-hls_time",
      "1",
      "-hls_list_size",
      "0",
      "-hls_segment_filename",
      path.join(hls1080Dir, "seg1080_%03d.ts"),
      path.join(hls1080Dir, "1080p.m3u8"),
    ]);
    await writeFile(
      path.join(hls1080Dir, "master1080.m3u8"),
      "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080\n1080p.m3u8\n",
      "utf8",
    );

    // WebM fixture for extensionless Content-Type inference
    sampleWebmPath = path.join(fixtureDir, "sample.webm");
    await execFileAsync("ffmpeg", [
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=green:size=320x180:rate=15",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=330:sample_rate=48000:duration=1",
      "-t",
      "1",
      "-c:v",
      "libvpx",
      "-c:a",
      "libopus",
      sampleWebmPath,
    ]);
    sampleWebmSize = (await stat(sampleWebmPath)).size;

    // Non-allowlisted Server B to assert 0 hits on SSRF blocks
    serverB = http.createServer((req, res) => {
      serverBHits.push(
        `${req.method ?? "GET"} ${req.url ?? "/"} UA=${req.headers["user-agent"] ?? ""}`,
      );
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("INTERNAL_SECRET");
    });
    await new Promise<void>((resolve) => serverB.listen(0, "127.0.0.1", () => resolve()));
    const addrB = serverB.address() as AddressInfo;
    blockedPort = addrB.port;
    blockedBaseUrl = `http://127.0.0.1:${addrB.port}`;

    const vttContent = `WEBVTT
Kind: captions
Language: en

00:00:00.000 --> 00:00:01.000
<c>Hello</c> Cinepull integration test.

00:00:01.000 --> 00:00:02.000
Hello Cinepull integration test.
Real PostgreSQL and media binaries work.
`;

    server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;

      if (pathname === "/sample.mp4" || pathname === "/no-subs.mp4") {
        const range = req.headers.range;
        if (range) {
          const match = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (!match) {
            res.writeHead(416, { "content-range": `bytes */${sampleMp4Size}` });
            res.end();
            return;
          }
          const start = Number.parseInt(match[1], 10);
          const end = match[2]
            ? Math.min(sampleMp4Size - 1, Number.parseInt(match[2], 10))
            : sampleMp4Size - 1;
          res.writeHead(206, {
            "content-type": "video/mp4",
            "content-length": String(end - start + 1),
            "content-range": `bytes ${start}-${end}/${sampleMp4Size}`,
            "accept-ranges": "bytes",
          });
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          createReadStream(sampleMp4Path, { start, end }).pipe(res);
          return;
        }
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

      if (pathname.startsWith("/hls/")) {
        const rel = pathname.slice("/hls/".length);
        if (rel.includes("..") || rel.includes("/")) {
          res.writeHead(404).end();
          return;
        }
        const file = path.join(hlsDir, rel);
        try {
          const st = await stat(file);
          res.writeHead(200, {
            "content-type": rel.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t",
            "content-length": String(st.size),
          });
          createReadStream(file).pipe(res);
        } catch {
          res.writeHead(404).end();
        }
        return;
      }

      if (pathname === "/subs.vtt") {
        res.writeHead(200, { "content-type": "text/vtt; charset=utf-8" });
        res.end(vttContent);
        return;
      }

      if (pathname === "/watch.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><head><title>Local Sample Video</title></head><body><video src="${baseUrl}/sample.mp4"></video></body></html>`,
        );
        return;
      }

      if (pathname === "/ssrf-redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }

      if (pathname === "/ssrf-m3u8.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end("#EXTM3U\n#EXTINF:1.0,\nhttp://10.0.0.1/secret.ts\n#EXT-X-ENDLIST\n");
        return;
      }

      if (pathname === "/master-variant-bypass.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n${baseUrl}/hls/720p.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360\n${baseUrl}/evil-child.m3u8\n`,
        );
        return;
      }

      if (pathname === "/master-ext-media-bypass.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="eng",URI="${baseUrl}/evil-child.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/master-iframe-bypass.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI="${baseUrl}/evil-child.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/master-session-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI="${blockedBaseUrl}/key"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/llhls-part-ssrf.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART:DURATION=0.5,URI="${blockedBaseUrl}/llhls-part.ts"\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/llhls-hint-ssrf.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI="${blockedBaseUrl}/llhls-hint.ts"\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/llhls-rendition-ssrf.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-RENDITION-REPORT:URI="${blockedBaseUrl}/llhls-report.m3u8",LAST-MSN=1\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/unquoted-uri.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI=${blockedBaseUrl}/unquoted-key\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/xuri-spoof.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,XURI="${baseUrl}/hls/seg_000.ts",URI="${blockedBaseUrl}/xuri-secret-key"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/unquoted-part.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART:DURATION=0.5,URI=${blockedBaseUrl}/llhls-unquoted.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/lowercase-master.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#ext-x-stream-inf:BANDWIDTH=100000,RESOLUTION=640x360\n${baseUrl}/evil-child.m3u8\n`,
        );
        return;
      }

      if (pathname === "/lowercase-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#ext-x-key:METHOD=AES-128,uri=${blockedBaseUrl}/lower-key\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/space-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="identity" URI="${blockedBaseUrl}/space-key"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/tab-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="identity"\tURI="${blockedBaseUrl}/tab-key"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/space-map.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:BYTERANGE="100@0" URI="${blockedBaseUrl}/space-map"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/tab-map.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:BYTERANGE="100@0"\tURI="${blockedBaseUrl}/tab-map"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/space-media.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud" URI="${blockedBaseUrl}/space-media.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/tab-media.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud"\tURI="${blockedBaseUrl}/tab-media.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/space-iframe.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1000,CODECS="avc1.42e01e" URI="${blockedBaseUrl}/space-iframe.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/tab-iframe.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1000,CODECS="avc1.42e01e"\tURI="${blockedBaseUrl}/tab-iframe.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/space-part.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART:DURATION=0.5,BYTERANGE="100@0" URI="${blockedBaseUrl}/space-part.ts"\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/tab-part.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART:DURATION=0.5,BYTERANGE="100@0"\tURI="${blockedBaseUrl}/tab-part.ts"\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/space-token-uri.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,FOO URI = "${blockedBaseUrl}/space-token-key"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/no-delim-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="identity"URI="${blockedBaseUrl}/no-delim-key"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/no-delim-key-unquoted.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="identity"URI=${blockedBaseUrl}/no-delim-key-unquoted\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/no-delim-key-single.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT='identity'URI='${blockedBaseUrl}/no-delim-key-single'\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/no-delim-key-escaped.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="id\\"x=y"URI="${blockedBaseUrl}/no-delim-key-escaped"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/no-delim-key-esc-end.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT="id\\""URI="${blockedBaseUrl}/no-delim-key-esc-end"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/uri-escaped-userinfo.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI="http://example.com\\"@127.0.0.1:${blockedPort}/uri-escaped-userinfo"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/no-delim-map.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:BYTERANGE="100@0"URI="${blockedBaseUrl}/no-delim-map"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/no-delim-media.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud"URI="${blockedBaseUrl}/no-delim-media.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/no-delim-iframe.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1000,CODECS="avc1.42e01e"URI="${blockedBaseUrl}/no-delim-iframe.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/no-delim-part.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART:DURATION=0.5,BYTERANGE="100@0"URI="${blockedBaseUrl}/no-delim-part.ts"\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/sq-comma.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT='a,URI="${blockedBaseUrl}/sq-comma"',X='\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/sq-unclosed.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT='a,URI="${blockedBaseUrl}/sq-unclosed"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/sq-space-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT='identity' URI="${blockedBaseUrl}/sq-space-key"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/sq-map.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:BYTERANGE='100@0,URI="${blockedBaseUrl}/sq-map"'\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/sq-media.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID='a,URI="${blockedBaseUrl}/sq-media.m3u8"',NAME='x'\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="a"\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/sq-iframe.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1000,CODECS='a,URI="${blockedBaseUrl}/sq-iframe.m3u8"'\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/sq-part.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART:DURATION=0.5,BYTERANGE='100@0,URI="${blockedBaseUrl}/sq-part.ts"'\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/key-single-quote.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,URI='${blockedBaseUrl}/key-single-quote'\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/live-bs.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=AES-128,URI="key?a=\\\\",IV=0x00000000000000000000000000000001\n#EXTINF:1.0,\n/live-bs-seg.ts\n`,
        );
        return;
      }

      if (pathname === "/key") {
        liveKeyHits.push(req.url ?? "");
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(aesKeyBytes.length),
        });
        res.end(aesKeyBytes);
        return;
      }

      if (pathname === "/live-bs-seg.ts") {
        res.writeHead(200, {
          "content-type": "video/mp2t",
          "content-length": String(encryptedSeg0.length),
        });
        res.end(encryptedSeg0);
        return;
      }

      if (pathname === "/cr-seg2.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:0.5,\n${baseUrl}/hls/seg_000.ts\n#EXTINF:0.5,\r${blockedBaseUrl}/cr-seg2.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/cr-extinf-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:0.5,\r#EXT-X-KEY:METHOD=AES-128,URI="${blockedBaseUrl}/cr-extinf-key"\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/cr-extm3u-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\r#EXT-X-KEY:METHOD=AES-128,URI="${blockedBaseUrl}/cr-extm3u-key"\n#EXT-X-TARGETDURATION:4\n#EXTINF:0.5,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/cr-comment-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n# comment\r#EXT-X-KEY:METHOD=AES-128,URI="${blockedBaseUrl}/cr-comment-key"\n#EXT-X-TARGETDURATION:4\n#EXTINF:0.5,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/cr-master.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\r${blockedBaseUrl}/cr-child.m3u8\n`);
        return;
      }

      if (pathname === "/cr-live-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:0.5,\r#EXT-X-KEY:METHOD=AES-128,URI="${blockedBaseUrl}/live-cr-key"\n${baseUrl}/hls/seg_000.ts\n`,
        );
        return;
      }

      if (pathname === "/cr-live-valid.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\r#EXT-X-VERSION:3\r#EXT-X-TARGETDURATION:2\r#EXTINF:1.0,\r/hls/seg_000.ts\r`,
        );
        return;
      }

      if (pathname === "/indented-endlist-live.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n   #EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/vtab-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT=identity\vURI="${blockedBaseUrl}/vtab-kf"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/ff-key.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=AES-128,KEYFORMAT=identity\fURI="${blockedBaseUrl}/ff-kf"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/vtab-map.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:BYTERANGE=100@0\vURI="${blockedBaseUrl}/vtab-map"\n#EXTINF:1.0,\n${baseUrl}/hls/seg_000.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/vtab-media.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=aud\vURI="${blockedBaseUrl}/vtab-media.m3u8",NAME="x"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,AUDIO="aud"\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/vtab-iframe.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1000,CODECS=avc1\vURI="${blockedBaseUrl}/vtab-iframe.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n${baseUrl}/hls/720p.m3u8\n`,
        );
        return;
      }

      if (pathname === "/vtab-part.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART:DURATION=0.5,BYTERANGE=100@0\vURI="${blockedBaseUrl}/vtab-part.ts"\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/ff-part.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PART:DURATION=0.5,BYTERANGE=100@0\fURI="${blockedBaseUrl}/ff-part.ts"\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/evil-child.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(`#EXTM3U\n#EXTINF:1.0,\n${blockedBaseUrl}/seg.ts\n#EXT-X-ENDLIST\n`);
        return;
      }

      if (pathname === "/long33.m3u8") {
        const segLines: string[] = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:2"];
        for (let s = 1; s <= 32; s++) {
          segLines.push("#EXTINF:1.0,", `${baseUrl}/hls/seg_000.ts`);
        }
        segLines.push("#EXTINF:1.0,", `${baseUrl}/redir33.ts`, "#EXT-X-ENDLIST");
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(segLines.join("\n") + "\n");
        return;
      }

      if (pathname === "/redir33.ts") {
        res.writeHead(302, { location: `${blockedBaseUrl}/seg33.ts` });
        res.end();
        return;
      }

      if (pathname === "/seq-redir.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.0,\n${baseUrl}/seq-redir.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/seq-redir.ts") {
        seqRedirCount += 1;
        if (seqRedirCount === 1) {
          res.writeHead(200, { "content-type": "video/mp2t", "content-length": "4" });
          res.end(Buffer.from([0x47, 0x40, 0x00, 0x10]));
        } else {
          res.writeHead(302, { location: `${blockedBaseUrl}/seq33.ts` });
          res.end();
        }
        return;
      }

      if (pathname === "/head-redir-video") {
        if (req.method === "HEAD") {
          res.writeHead(302, { location: `${blockedBaseUrl}/secret` });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><title>Head Redir</title><body><video src="${baseUrl}/sample.mp4"></video></body></html>`,
        );
        return;
      }

      if (pathname === "/ytdlp-ua-redir") {
        const ua = req.headers["user-agent"] ?? "";
        if (!ua.includes("Cinepull/1.0")) {
          res.writeHead(302, { location: `${blockedBaseUrl}/ytdlp-secret` });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><title>UA Redir</title><body><video src="${baseUrl}/sample.mp4"></video></body></html>`,
        );
        return;
      }

      if (pathname === "/aria2-ua-redir.mp4") {
        const ua = req.headers["user-agent"] ?? "";
        if (ua.toLowerCase().includes("aria2")) {
          res.writeHead(302, { location: `${blockedBaseUrl}/aria2-secret.mp4` });
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(sampleMp4Size),
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(sampleMp4Path).pipe(res);
        return;
      }

      if (pathname.startsWith("/hls1080/")) {
        const rel = pathname.slice("/hls1080/".length);
        if (rel.includes("..") || rel.includes("/")) {
          res.writeHead(404).end();
          return;
        }
        const file = path.join(hls1080Dir, rel);
        try {
          const st = await stat(file);
          res.writeHead(200, {
            "content-type": rel.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t",
            "content-length": String(st.size),
          });
          createReadStream(file).pipe(res);
        } catch {
          res.writeHead(404).end();
        }
        return;
      }

      if (pathname === "/stream-webm") {
        res.writeHead(200, {
          "content-type": "video/webm",
          "content-length": String(sampleWebmSize),
          "accept-ranges": "bytes",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(sampleWebmPath).pipe(res);
        return;
      }

      if (pathname === "/slow-stream") {
        slowStreamClosed = false;
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.write("chunk-1\n");
        const timer = setInterval(() => {
          if (!res.destroyed) {
            res.write("keepalive\n");
          }
        }, 200);
        timer.unref?.();
        res.on("close", () => {
          clearInterval(timer);
          slowStreamClosed = true;
        });
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // Ephemeral self-signed TLS server for https:// HLS & ffprobe CONNECT tunnel verification
    const tlsKeyPath = path.join(fixtureDir, "tls-key.pem");
    const tlsCertPath = path.join(fixtureDir, "tls-cert.pem");
    await execFileAsync("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      tlsKeyPath,
      "-out",
      tlsCertPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ]);
    const [tlsKeyPem, loadedCertPem] = await Promise.all([
      readFile(tlsKeyPath, "utf8"),
      readFile(tlsCertPath, "utf8"),
    ]);
    tlsCertPem = loadedCertPem;

    httpsServer = https.createServer({ key: tlsKeyPem, cert: tlsCertPem }, async (req, res) => {
      const reqUrl = new URL(req.url ?? "/", "https://127.0.0.1");
      const pathname = reqUrl.pathname;

      if (pathname === "/sample.mp4") {
        const range = req.headers.range;
        if (range) {
          const match = /^bytes=(\d+)-(\d*)$/.exec(range);
          if (!match) {
            res.writeHead(416, { "content-range": `bytes */${sampleMp4Size}` });
            res.end();
            return;
          }
          const start = Number.parseInt(match[1], 10);
          const end = match[2]
            ? Math.min(sampleMp4Size - 1, Number.parseInt(match[2], 10))
            : sampleMp4Size - 1;
          res.writeHead(206, {
            "content-type": "video/mp4",
            "content-length": String(end - start + 1),
            "content-range": `bytes ${start}-${end}/${sampleMp4Size}`,
            "accept-ranges": "bytes",
          });
          if (req.method === "HEAD") {
            res.end();
            return;
          }
          createReadStream(sampleMp4Path, { start, end }).pipe(res);
          return;
        }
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

      if (pathname.startsWith("/hls/")) {
        const rel = pathname.slice("/hls/".length);
        if (rel.includes("..") || rel.includes("/")) {
          res.writeHead(404).end();
          return;
        }
        const file = path.join(hlsDir, rel);
        try {
          const st = await stat(file);
          res.writeHead(200, {
            "content-type": rel.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : "video/mp2t",
            "content-length": String(st.size),
          });
          createReadStream(file).pipe(res);
        } catch {
          res.writeHead(404).end();
        }
        return;
      }

      if (pathname === "/https-ssrf-m3u8.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXTINF:1.0,\nhttps://127.0.0.1:${blockedPort}/secret.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/https-seq-redir.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXTINF:1.0,\n${httpsBaseUrl}/https-seq-redir.ts\n#EXT-X-ENDLIST\n`,
        );
        return;
      }

      if (pathname === "/https-seq-redir.ts") {
        httpsSeqRedirCount += 1;
        if (httpsSeqRedirCount === 1) {
          res.writeHead(200, { "content-type": "video/mp2t", "content-length": "4" });
          res.end(Buffer.from([0x47, 0x40, 0x00, 0x10]));
        } else {
          res.writeHead(302, { location: `https://127.0.0.1:${blockedPort}/seq-tls-secret.ts` });
          res.end();
        }
        return;
      }

      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", () => resolve()));
    const httpsAddr = httpsServer.address() as AddressInfo;
    httpsBaseUrl = `https://127.0.0.1:${httpsAddr.port}`;

    vi.stubEnv("DATA_TMP_DIR", storageDir);
    vi.stubEnv("SSRF_TEST_ALLOW_ORIGINS", `${baseUrl},${httpsBaseUrl}`);
    vi.stubEnv("PUBLIC_MODE", "false");
    vi.stubEnv("DELIVERY_MODE", "local");
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (createdJobIds.length > 0) {
      const db = getDb();
      await db.delete(downloadLogs).where(inArray(downloadLogs.jobId, createdJobIds));
      await db.delete(jobs).where(inArray(jobs.id, createdJobIds));
    }
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (httpsServer) {
      httpsServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpsServer.close(() => resolve()));
    }
    if (serverB) {
      serverB.closeAllConnections?.();
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
    }
    await closeDb();
    if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
    if (storageDir) await rm(storageDir, { recursive: true, force: true });
  });

  it("reports healthy DB and all 4 media binaries via GET /api/health", async () => {
    const res = await getHealthRoute();
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      db: string;
      binaries: Record<string, { available: boolean }>;
    };
    expect(json.ok).toBe(true);
    expect(json.db).toBe("ok");
    expect(json.binaries.ytDlp.available).toBe(true);
    expect(json.binaries.deno.available).toBe(true);
    expect(json.binaries.ffmpeg.available).toBe(true);
    expect(json.binaries.aria2c.available).toBe(true);
  });

  it("probes direct MP4, HLS .m3u8, and local HTML via yt-dlp", async () => {
    const mp4Res = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/sample.mp4` }),
      }),
    );
    expect(mp4Res.status).toBe(200);
    const mp4Json = (await mp4Res.json()) as {
      engineHint: string;
      durationSec: number;
      options: { video: { id: string; cost: number }[] };
    };
    expect(mp4Json.engineHint).toBe("aria2");
    expect(mp4Json.durationSec).toBe(2);
    expect(mp4Json.options.video.some((o) => o.id === "720p_mp4" && o.cost === 1)).toBe(true);

    const hlsRes = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/hls/master.m3u8` }),
      }),
    );
    expect(hlsRes.status).toBe(200);
    const hlsJson = (await hlsRes.json()) as { engineHint: string; platform: string };
    expect(hlsJson.engineHint).toBe("ffmpeg");
    expect(hlsJson.platform).toBe("m3u8");

    const htmlRes = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/watch.html` }),
      }),
    );
    expect(htmlRes.status).toBe(200);
    const htmlJson = (await htmlRes.json()) as { engineHint: string; title: string };
    expect(htmlJson.engineHint).toBe("ytdlp");
    expect(htmlJson.title).toContain("Local Sample Video");
  }, 30_000);

  it("executes full direct MP4 flow (aria2c -> SSE -> Range & max_downloads=3 -> HMAC -> ffprobe -> delete)", async () => {
    const createRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: `${baseUrl}/sample.mp4`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(createRes.status).toBe(202);
    const created = (await createRes.json()) as { jobId: string; jobToken: string };
    createdJobIds.push(created.jobId);

    const sseRes = await sseJobRoute(
      new Request(`${baseUrl}/api/jobs/${created.jobId}/events?jobToken=${created.jobToken}`),
      { params: Promise.resolve({ id: created.jobId }) },
    );
    const events = await readSseToTerminal(sseRes);
    const completedEv = events.find((e) => e.event === "completed");
    expect(completedEv).toBeDefined();
    const downloadPath = completedEv?.data.downloadUrl as string;
    expect(downloadPath).toContain(`/api/jobs/${created.jobId}/download`);

    const fullDownloadUrl = `${baseUrl}${downloadPath}`;

    // Tampered HMAC -> 403 INVALID_SIGNATURE
    const tamperedUrl = fullDownloadUrl.replace(/token=([^&]+)/, (_m, tok: string) => {
      const flipped = (tok[0] === "A" ? "B" : "A") + tok.slice(1);
      return `token=${flipped}`;
    });
    const tamperedRes = await downloadJobRoute(new Request(tamperedUrl), {
      params: Promise.resolve({ id: created.jobId }),
    });
    expect(tamperedRes.status).toBe(403);

    // Expired HMAC -> 403 EXPIRED_LINK
    const expiredMs = Date.now() - 10_000;
    const [dbJob] = await getDb().select().from(jobs).where(eq(jobs.id, created.jobId));
    const expiredSig = signDownloadToken({
      jobId: dbJob.id,
      expiresAt: expiredMs,
      nonce: dbJob.hmacNonce,
    });
    const expiredRes = await downloadJobRoute(
      new Request(
        `${baseUrl}/api/jobs/${created.jobId}/download?token=${expiredSig}&exp=${expiredMs}`,
      ),
      { params: Promise.resolve({ id: created.jobId }) },
    );
    expect(expiredRes.status).toBe(403);

    // Exceeding job.expiresAt -> 403 INVALID_LINK
    const beyondTtlMs = dbJob.expiresAt.getTime() + 60_000;
    const beyondSig = signDownloadToken({
      jobId: dbJob.id,
      expiresAt: beyondTtlMs,
      nonce: dbJob.hmacNonce,
    });
    const beyondRes = await downloadJobRoute(
      new Request(
        `${baseUrl}/api/jobs/${created.jobId}/download?token=${beyondSig}&exp=${beyondTtlMs}`,
      ),
      { params: Promise.resolve({ id: created.jobId }) },
    );
    expect(beyondRes.status).toBe(403);

    // Download #1: Range bytes=0-1023 -> 206, sets ETag & cp_dl_<id> cookie (count=1)
    const range1 = await downloadJobRoute(
      new Request(fullDownloadUrl, { headers: { range: "bytes=0-1023" } }),
      { params: Promise.resolve({ id: created.jobId }) },
    );
    expect(range1.status).toBe(206);
    const etag = range1.headers.get("etag") ?? "";
    const setCookie = range1.headers.get("set-cookie") ?? "";
    const dlCookie = setCookie.split(";")[0];
    expect(etag).toBeTruthy();
    expect(dlCookie).toContain(`cp_dl_${created.jobId}=`);
    const buf1 = Buffer.from(await range1.arrayBuffer());
    expect(buf1.length).toBe(1024);

    // Continuation Range with If-Range -> 206 without incrementing count (count stays 1)
    const rangeCont1 = await downloadJobRoute(
      new Request(fullDownloadUrl, {
        headers: { range: "bytes=1024-2047", "if-range": etag },
      }),
      { params: Promise.resolve({ id: created.jobId }) },
    );
    expect(rangeCont1.status).toBe(206);
    await rangeCont1.arrayBuffer();

    // Continuation Range with cp_dl cookie -> 206 without incrementing count (count stays 1)
    const rangeCont2 = await downloadJobRoute(
      new Request(fullDownloadUrl, {
        headers: { range: "bytes=2048-4095", cookie: dlCookie },
      }),
      { params: Promise.resolve({ id: created.jobId }) },
    );
    expect(rangeCont2.status).toBe(206);
    await rangeCont2.arrayBuffer();

    const [afterRange] = await getDb().select().from(jobs).where(eq(jobs.id, created.jobId));
    expect(afterRange.downloadCount).toBe(1);

    // Download #2: Full download -> 200, validate bytes via ffprobe
    const dl2 = await downloadJobRoute(new Request(fullDownloadUrl), {
      params: Promise.resolve({ id: created.jobId }),
    });
    expect(dl2.status).toBe(200);
    const dlBytes = Buffer.from(await dl2.arrayBuffer());
    expect(dlBytes.length).toBe(sampleMp4Size);

    const verifyFile = path.join(fixtureDir, "downloaded-aria2.mp4");
    await writeFile(verifyFile, dlBytes);
    const ffRes = await runSafeBinary("ffprobe", [
      "-v",
      "error",
      "-show_streams",
      "-of",
      "json",
      "--",
      verifyFile,
    ]);
    const streams = (JSON.parse(ffRes.stdout) as { streams: { codec_type: string }[] }).streams;
    expect(streams.some((s) => s.codec_type === "video")).toBe(true);
    expect(streams.some((s) => s.codec_type === "audio")).toBe(true);

    // Download #3: Range bytes=1024-2047 WITHOUT proof -> increments count to 3
    const dl3 = await downloadJobRoute(
      new Request(fullDownloadUrl, { headers: { range: "bytes=1024-2047" } }),
      { params: Promise.resolve({ id: created.jobId }) },
    );
    expect(dl3.status).toBe(206);
    await dl3.arrayBuffer();

    // Download #4: exceeds max_downloads=3 -> 410 MAX_DOWNLOADS_REACHED
    const dl4 = await downloadJobRoute(new Request(fullDownloadUrl), {
      params: Promise.resolve({ id: created.jobId }),
    });
    expect(dl4.status).toBe(410);
    const err4 = (await dl4.json()) as { error: { code: string } };
    expect(err4.error.code).toBe("MAX_DOWNLOADS_REACHED");

    // Delete job & verify old HMAC link fails with 403
    const delRes = await deleteJobRoute(
      new Request(`${baseUrl}/api/jobs/${created.jobId}`, {
        method: "DELETE",
        headers: { "x-cinepull-job-token": created.jobToken },
      }),
      { params: Promise.resolve({ id: created.jobId }) },
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, deferred: false });

    const postDelDl = await downloadJobRoute(new Request(fullDownloadUrl), {
      params: Promise.resolve({ id: created.jobId }),
    });
    expect(postDelDl.status).toBe(403);
  }, 45_000);

  it("executes HLS .m3u8 flow via live ffmpeg and HTML5 video flow via live yt-dlp", async () => {
    // 1. HLS via ffmpeg
    const hlsCreate = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: `${baseUrl}/hls/master.m3u8`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(hlsCreate.status).toBe(202);
    const hlsJob = (await hlsCreate.json()) as { jobId: string; jobToken: string };
    createdJobIds.push(hlsJob.jobId);

    const hlsEvents = await readSseToTerminal(
      await sseJobRoute(
        new Request(`${baseUrl}/api/jobs/${hlsJob.jobId}/events?jobToken=${hlsJob.jobToken}`),
        { params: Promise.resolve({ id: hlsJob.jobId }) },
      ),
    );
    const hlsDone = hlsEvents.find((e) => e.event === "completed");
    expect(hlsDone).toBeDefined();

    const hlsDl = await downloadJobRoute(
      new Request(`${baseUrl}${hlsDone?.data.downloadUrl as string}`),
      { params: Promise.resolve({ id: hlsJob.jobId }) },
    );
    expect(hlsDl.status).toBe(200);
    const hlsOutPath = path.join(fixtureDir, "downloaded-hls.mp4");
    await writeFile(hlsOutPath, Buffer.from(await hlsDl.arrayBuffer()));
    const hlsProbe = await runSafeBinary("ffprobe", [
      "-v",
      "error",
      "-show_streams",
      "-of",
      "json",
      "--",
      hlsOutPath,
    ]);
    expect(
      (JSON.parse(hlsProbe.stdout) as { streams: unknown[] }).streams.length,
    ).toBeGreaterThanOrEqual(1);

    // 2. HTML5 video via yt-dlp
    const ytCreate = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/watch.html`, mode: "video", quality: "720p_mp4" }),
      }),
    );
    expect(ytCreate.status).toBe(202);
    const ytJob = (await ytCreate.json()) as { jobId: string; jobToken: string };
    createdJobIds.push(ytJob.jobId);

    const ytEvents = await readSseToTerminal(
      await sseJobRoute(
        new Request(`${baseUrl}/api/jobs/${ytJob.jobId}/events?jobToken=${ytJob.jobToken}`),
        { params: Promise.resolve({ id: ytJob.jobId }) },
      ),
    );
    const ytDone = ytEvents.find((e) => e.event === "completed");
    expect(ytDone).toBeDefined();
  }, 60_000);

  it("defers physical deletion while active_streams > 0 and cleans up when stream finishes", async () => {
    const createRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/sample.mp4`, mode: "video", quality: "720p_mp4" }),
      }),
    );
    const created = (await createRes.json()) as {
      jobId: string;
      jobToken: string;
      downloadUrl?: string;
    };
    createdJobIds.push(created.jobId);

    // Wait if not cacheHit
    let downloadUrl = created.downloadUrl;
    if (!downloadUrl) {
      const evs = await readSseToTerminal(
        await sseJobRoute(
          new Request(`${baseUrl}/api/jobs/${created.jobId}/events?jobToken=${created.jobToken}`),
          { params: Promise.resolve({ id: created.jobId }) },
        ),
      );
      downloadUrl = evs.find((e) => e.event === "completed")?.data.downloadUrl as string;
    }

    const streamRes = await downloadJobRoute(new Request(`${baseUrl}${downloadUrl}`), {
      params: Promise.resolve({ id: created.jobId }),
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    await reader.read(); // Open stream, keep paused

    const [activeRow] = await getDb().select().from(jobs).where(eq(jobs.id, created.jobId));
    expect(activeRow.activeStreams).toBe(1);

    const delRes = await deleteJobRoute(
      new Request(`${baseUrl}/api/jobs/${created.jobId}`, {
        method: "DELETE",
        headers: { "x-cinepull-job-token": created.jobToken },
      }),
      { params: Promise.resolve({ id: created.jobId }) },
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, deferred: true });

    // File must still exist on disk while active_streams > 0
    const jobDir = path.join(storageDir, created.jobId);
    const dirStat = await stat(jobDir);
    expect(dirStat.isDirectory()).toBe(true);

    // Close stream -> deferred cleanup deletes directory
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 150));

    const [finalRow] = await getDb().select().from(jobs).where(eq(jobs.id, created.jobId));
    expect(finalRow.activeStreams).toBe(0);
    expect(finalRow.filePath).toBeNull();
    await expect(stat(jobDir)).rejects.toThrow();
  }, 30_000);

  it("isolates dedup cache hits so deleting original job preserves cached job", async () => {
    const resA = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/sample.mp4`, mode: "video", quality: "720p_mp4" }),
      }),
    );
    const jobA = (await resA.json()) as { jobId: string; jobToken: string; downloadUrl?: string };
    createdJobIds.push(jobA.jobId);
    if (!jobA.downloadUrl) {
      await readSseToTerminal(
        await sseJobRoute(
          new Request(`${baseUrl}/api/jobs/${jobA.jobId}/events?jobToken=${jobA.jobToken}`),
          { params: Promise.resolve({ id: jobA.jobId }) },
        ),
      );
    }

    const resB = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/sample.mp4`, mode: "video", quality: "720p_mp4" }),
      }),
    );
    expect(resB.status).toBe(200);
    const jobB = (await resB.json()) as {
      jobId: string;
      cacheHit: boolean;
      downloadUrl: string;
    };
    createdJobIds.push(jobB.jobId);
    expect(jobB.cacheHit).toBe(true);

    // Delete job A
    await deleteJobRoute(
      new Request(`${baseUrl}/api/jobs/${jobA.jobId}`, {
        method: "DELETE",
        headers: { "x-cinepull-job-token": jobA.jobToken },
      }),
      { params: Promise.resolve({ id: jobA.jobId }) },
    );

    // Job B still downloads cleanly
    const dlB = await downloadJobRoute(new Request(`${baseUrl}${jobB.downloadUrl}`), {
      params: Promise.resolve({ id: jobB.jobId }),
    });
    expect(dlB.status).toBe(200);
    const bufB = Buffer.from(await dlB.arrayBuffer());
    expect(bufB.length).toBe(sampleMp4Size);
  }, 30_000);

  it("extracts Markdown transcripts at 0 credits and returns 404 NO_SUBTITLES when absent", async () => {
    const okRes = await transcriptRoute(
      new Request(`${baseUrl}/api/transcript`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/subs.vtt`, format: "srt" }),
      }),
    );
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as {
      creditCost: number;
      markdown: string;
      srt?: string;
    };
    expect(okJson.creditCost).toBe(0);
    expect(okJson.markdown).toContain("Hello Cinepull integration test.");
    expect(okJson.markdown).toContain("Real PostgreSQL and media binaries work.");
    expect(okJson.srt).toContain("00:00:00,000 --> 00:00:01,000");

    const noneRes = await transcriptRoute(
      new Request(`${baseUrl}/api/transcript`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/no-subs.mp4` }),
      }),
    );
    expect(noneRes.status).toBe(404);
    const noneJson = (await noneRes.json()) as { error: { code: string } };
    expect(noneJson.error.code).toBe("NO_SUBTITLES");
  });

  it("blocks SSRF redirects to 169.254.169.254 and M3U8 private segment URIs", async () => {
    const probeRedirect = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/ssrf-redirect` }),
      }),
    );
    expect(probeRedirect.status).toBe(403);
    expect(((await probeRedirect.json()) as { error: { code: string } }).error.code).toBe(
      "SSRF_BLOCKED",
    );

    const jobRedirect = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/ssrf-redirect`, mode: "video" }),
      }),
    );
    expect(jobRedirect.status).toBe(403);

    const txRedirect = await transcriptRoute(
      new Request(`${baseUrl}/api/transcript`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/ssrf-redirect` }),
      }),
    );
    expect(txRedirect.status).toBe(403);

    const m3u8Ssrf = await probeRoute(
      new Request(`${baseUrl}/api/probe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `${baseUrl}/ssrf-m3u8.m3u8` }),
      }),
    );
    expect(m3u8Ssrf.status).toBe(403);
    expect(((await m3u8Ssrf.json()) as { error: { code: string } }).error.code).toBe(
      "SSRF_BLOCKED",
    );
  });

  it("enforces cross-guest job ownership isolation in PUBLIC_MODE=true", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    try {
      const resA = await createJobRoute(
        new Request(`${baseUrl}/api/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: `${baseUrl}/sample.mp4`,
            mode: "video",
            quality: "720p_mp4",
          }),
        }),
      );
      const jobA = (await resA.json()) as { jobId: string; jobToken: string };
      createdJobIds.push(jobA.jobId);
      const guestCookieA = (resA.headers.get("set-cookie") ?? "").split(";")[0];
      expect(guestCookieA).toContain("cp_guest=");

      // Guest B on same 127.0.0.1 IP without Guest A cookie or jobToken -> 403 FORBIDDEN
      const guestBGet = await getJobRoute(
        new Request(`${baseUrl}/api/jobs/${jobA.jobId}`, {
          headers: { cookie: "cp_guest=guestB.invalid" },
        }),
        { params: Promise.resolve({ id: jobA.jobId }) },
      );
      expect(guestBGet.status).toBe(403);

      const guestBSse = await sseJobRoute(new Request(`${baseUrl}/api/jobs/${jobA.jobId}/events`), {
        params: Promise.resolve({ id: jobA.jobId }),
      });
      expect(guestBSse.status).toBe(403);

      const guestBDel = await deleteJobRoute(
        new Request(`${baseUrl}/api/jobs/${jobA.jobId}`, { method: "DELETE" }),
        { params: Promise.resolve({ id: jobA.jobId }) },
      );
      expect(guestBDel.status).toBe(403);

      // Guest A succeeds via cp_guest cookie OR X-Cinepull-Job-Token
      const guestAGetCookie = await getJobRoute(
        new Request(`${baseUrl}/api/jobs/${jobA.jobId}`, {
          headers: { cookie: guestCookieA },
        }),
        { params: Promise.resolve({ id: jobA.jobId }) },
      );
      expect(guestAGetCookie.status).toBe(200);

      const guestAGetToken = await getJobRoute(
        new Request(`${baseUrl}/api/jobs/${jobA.jobId}`, {
          headers: { "x-cinepull-job-token": jobA.jobToken },
        }),
        { params: Promise.resolve({ id: jobA.jobId }) },
      );
      expect(guestAGetToken.status).toBe(200);
    } finally {
      vi.stubEnv("PUBLIC_MODE", "false");
    }
  });

  it("sweeps expired jobs, orphans (sparing non-cpj dirs), and enforces LRU eviction while protecting active_streams", async () => {
    const db = getDb();
    const now = new Date();
    const expiredId = generateJobId();
    const activeExpiredId = generateJobId();
    const lruOldId = generateJobId();
    const lruNewId = generateJobId();
    createdJobIds.push(expiredId, activeExpiredId, lruOldId, lruNewId);

    for (const id of [expiredId, activeExpiredId, lruOldId, lruNewId]) {
      await mkdir(path.join(storageDir, id), { recursive: true });
      await writeFile(path.join(storageDir, id, "artifact.mp4"), Buffer.alloc(1024, 9));
    }

    // Old orphan cpj_ dir & non-cpj dir (must be spared)
    const oldOrphanDir = path.join(storageDir, "cpj_orphan_old_dir");
    const protectedCacheDir = path.join(storageDir, "e2e-media-cache");
    await mkdir(oldOrphanDir, { recursive: true });
    await writeFile(path.join(oldOrphanDir, "tmp.bin"), Buffer.alloc(512, 1));
    await utimes(
      oldOrphanDir,
      new Date(now.getTime() - 3600_000),
      new Date(now.getTime() - 3600_000),
    );
    await mkdir(protectedCacheDir, { recursive: true });
    await writeFile(path.join(protectedCacheDir, "keep.mp4"), Buffer.alloc(256, 2));

    const past = new Date(now.getTime() - 60_000);
    const future = new Date(now.getTime() + 3600_000);
    const olderAccess = new Date(now.getTime() - 120_000);

    await db.insert(jobs).values([
      {
        id: expiredId,
        clientIpHash: "test-ip",
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/1.mp4`,
        canonicalUrl: `${baseUrl}/1.mp4`,
        urlHash: hashUrl(`${baseUrl}/1.mp4`),
        mode: "video",
        quality: "720p_mp4",
        formatLabel: "720p MP4",
        status: "completed",
        storageMode: "local",
        filePath: `${expiredId}/artifact.mp4`,
        fileSizeBytes: 1024,
        activeStreams: 0,
        hmacNonce: generateNonce(),
        expiresAt: past,
        lastAccessedAt: now,
      },
      {
        id: activeExpiredId,
        clientIpHash: "test-ip",
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/2.mp4`,
        canonicalUrl: `${baseUrl}/2.mp4`,
        urlHash: hashUrl(`${baseUrl}/2.mp4`),
        mode: "video",
        quality: "720p_mp4",
        formatLabel: "720p MP4",
        status: "completed",
        storageMode: "local",
        filePath: `${activeExpiredId}/artifact.mp4`,
        fileSizeBytes: 1024,
        activeStreams: 1,
        hmacNonce: generateNonce(),
        expiresAt: past,
        lastAccessedAt: now,
      },
      {
        id: lruOldId,
        clientIpHash: "test-ip",
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/3.mp4`,
        canonicalUrl: `${baseUrl}/3.mp4`,
        urlHash: hashUrl(`${baseUrl}/3.mp4`),
        mode: "video",
        quality: "720p_mp4",
        formatLabel: "720p MP4",
        status: "completed",
        storageMode: "local",
        filePath: `${lruOldId}/artifact.mp4`,
        fileSizeBytes: 1024,
        activeStreams: 0,
        hmacNonce: generateNonce(),
        expiresAt: future,
        lastAccessedAt: olderAccess,
      },
      {
        id: lruNewId,
        clientIpHash: "test-ip",
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/4.mp4`,
        canonicalUrl: `${baseUrl}/4.mp4`,
        urlHash: hashUrl(`${baseUrl}/4.mp4`),
        mode: "video",
        quality: "720p_mp4",
        formatLabel: "720p MP4",
        status: "completed",
        storageMode: "local",
        filePath: `${lruNewId}/artifact.mp4`,
        fileSizeBytes: 1024,
        activeStreams: 0,
        hmacNonce: generateNonce(),
        expiresAt: future,
        lastAccessedAt: now,
      },
    ]);

    // Set maxStorageBytes = 2500 so activeExpiredId (1024) + protectedCacheDir (256) + lruNewId (1024) = 2304 fits after evicting lruOldId
    const sweepRes = await sweepExpiredAndEvict({
      dataTmpDir: storageDir,
      maxStorageBytes: 2500,
      orphanGraceMs: 60_000,
      now,
    });

    expect(sweepRes.expiredCleaned).toBeGreaterThanOrEqual(1);
    expect(sweepRes.orphansCleaned).toBeGreaterThanOrEqual(1);
    expect(sweepRes.lruEvicted).toBeGreaterThanOrEqual(1);

    await expect(stat(path.join(storageDir, expiredId))).rejects.toThrow();
    await expect(stat(oldOrphanDir)).rejects.toThrow();
    await expect(stat(path.join(storageDir, lruOldId))).rejects.toThrow();

    // Protected: activeStreams=1, newer LRU job, and non-cpj cache dir
    expect((await stat(path.join(storageDir, activeExpiredId))).isDirectory()).toBe(true);
    expect((await stat(path.join(storageDir, lruNewId))).isDirectory()).toBe(true);
    expect((await stat(path.join(protectedCacheDir, "keep.mp4"))).isFile()).toBe(true);
  });

  it("blocks HLS secondary variants, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, #EXT-X-SESSION-KEY, and >32-segment SSRF redirects with 0 hits to blocked origin", async () => {
    serverBHits.length = 0;

    for (const evilPlaylist of [
      "/master-variant-bypass.m3u8",
      "/master-ext-media-bypass.m3u8",
      "/master-iframe-bypass.m3u8",
      "/master-session-key.m3u8",
      "/long33.m3u8",
    ]) {
      await expect(probeMedia({ url: `${baseUrl}${evilPlaylist}` })).rejects.toMatchObject({
        code: "SSRF_BLOCKED",
        status: 403,
      });

      const outPath = path.join(fixtureDir, "should-not-exist.mp4");
      await expect(
        downloadWithFfmpeg({
          input: `${baseUrl}${evilPlaylist}`,
          platform: "m3u8",
          mode: "video",
          quality: "720p_mp4",
          outputPath: outPath,
          isHls: true,
          isRemote: true,
          bypassExtractorProxy: true,
        }),
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED", status: 403 });
    }

    expect(serverBHits).toEqual([]);
  }, 30_000);

  it("blocks headInspectUrl SSRF and native binary (yt-dlp, aria2c, ffmpeg) redirect TOCTOU via ssrf-proxy with 0 hits to blocked origin", async () => {
    serverBHits.length = 0;

    // 1. headInspectUrl 302 -> blocked origin must not be swallowed
    await expect(probeMedia({ url: `${baseUrl}/head-redir-video` })).rejects.toMatchObject({
      code: "SSRF_BLOCKED",
      status: 403,
    });

    // 2. yt-dlp UA-based 302 -> blocked origin caught by ssrf-proxy
    await expect(probeMedia({ url: `${baseUrl}/ytdlp-ua-redir` })).rejects.toMatchObject({
      code: "SSRF_BLOCKED",
      status: 403,
    });

    // 3. aria2c UA-based 302 -> blocked origin caught by ssrf-proxy (must NOT fall back to Node HTTP)
    const ariaJobDir = await mkdtemp(path.join(storageDir, "cpj_aria_redir_"));
    await expect(
      downloadWithAria2({
        canonicalUrl: `${baseUrl}/aria2-ua-redir.mp4`,
        platform: "direct",
        jobDir: ariaJobDir,
        outFileName: "artifact.mp4",
        bypassExtractorProxy: true,
      }),
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED", status: 403 });
    await rm(ariaJobDir, { recursive: true, force: true });

    // 4. ffmpeg HLS segment TOCTOU (200 on preflight, 302 -> portB when ffmpeg fetches) caught by ssrf-proxy
    seqRedirCount = 0;
    await expect(
      downloadWithFfmpeg({
        input: `${baseUrl}/seq-redir.m3u8`,
        platform: "m3u8",
        mode: "video",
        quality: "720p_mp4",
        outputPath: path.join(fixtureDir, "seq-redir-out.mp4"),
        isHls: true,
        isRemote: true,
        bypassExtractorProxy: true,
      }),
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED", status: 403 });

    expect(serverBHits).toEqual([]);
  }, 30_000);

  it("preserves cp_guest cookie ownership after DELETE and sweeper expiration in PUBLIC_MODE=true and issues unique ETags per guest job", async () => {
    vi.stubEnv("PUBLIC_MODE", "true");
    try {
      // Create job 1 as guest -> obtain cp_guest cookie
      const res1 = await createJobRoute(
        new Request(`${baseUrl}/api/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: `${baseUrl}/sample.mp4`,
            mode: "video",
            quality: "720p_mp4",
          }),
        }),
      );
      expect(res1.status).toBe(202);
      const job1 = (await res1.json()) as { jobId: string; jobToken: string };
      createdJobIds.push(job1.jobId);
      const guestCookie = (res1.headers.get("set-cookie") ?? "").split(";")[0];
      expect(guestCookie).toContain("cp_guest=");

      const evs1 = await readSseToTerminal(
        await sseJobRoute(
          new Request(`${baseUrl}/api/jobs/${job1.jobId}/events`, {
            headers: { cookie: guestCookie },
          }),
          { params: Promise.resolve({ id: job1.jobId }) },
        ),
      );
      const dlPath1 = evs1.find((e) => e.event === "completed")?.data.downloadUrl as string;
      const dlRes1 = await downloadJobRoute(new Request(`${baseUrl}${dlPath1}`), {
        params: Promise.resolve({ id: job1.jobId }),
      });
      expect(dlRes1.status).toBe(200);
      const etag1 = dlRes1.headers.get("etag") ?? "";
      await dlRes1.arrayBuffer();

      // Create job 2 with same cp_guest cookie (hits dedup cache)
      const res2 = await createJobRoute(
        new Request(`${baseUrl}/api/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie: guestCookie },
          body: JSON.stringify({
            url: `${baseUrl}/sample.mp4`,
            mode: "video",
            quality: "720p_mp4",
          }),
        }),
      );
      expect(res2.status).toBe(200);
      const job2 = (await res2.json()) as { jobId: string; downloadUrl: string };
      createdJobIds.push(job2.jobId);

      const dlRes2 = await downloadJobRoute(new Request(`${baseUrl}${job2.downloadUrl}`), {
        params: Promise.resolve({ id: job2.jobId }),
      });
      expect(dlRes2.status).toBe(200);
      const etag2 = dlRes2.headers.get("etag") ?? "";
      await dlRes2.arrayBuffer();

      // Distinct per-job ETag suffixes for the same guest
      const suffix1 = etag1.replace(/^"[^-]+-/, "").replace(/"$/, "");
      const suffix2 = etag2.replace(/^"[^-]+-/, "").replace(/"$/, "");
      expect(suffix1.length).toBeGreaterThanOrEqual(8);
      expect(suffix1).not.toBe(suffix2);

      // Delete job 1 using cp_guest cookie ONLY (no X-Cinepull-Job-Token)
      const del1 = await deleteJobRoute(
        new Request(`${baseUrl}/api/jobs/${job1.jobId}`, {
          method: "DELETE",
          headers: { cookie: guestCookie },
        }),
        { params: Promise.resolve({ id: job1.jobId }) },
      );
      expect(del1.status).toBe(200);
      expect(await del1.json()).toEqual({ deleted: true, deferred: false });

      // Post-delete GET succeeds with status='deleted' (200), while a second DELETE returns 404
      const postDelGet = await getJobRoute(
        new Request(`${baseUrl}/api/jobs/${job1.jobId}`, {
          headers: { cookie: guestCookie },
        }),
        { params: Promise.resolve({ id: job1.jobId }) },
      );
      expect(postDelGet.status).toBe(200);
      expect(((await postDelGet.json()) as { status: string }).status).toBe("deleted");

      const postDelIdempotent = await deleteJobRoute(
        new Request(`${baseUrl}/api/jobs/${job1.jobId}`, {
          method: "DELETE",
          headers: { cookie: guestCookie },
        }),
        { params: Promise.resolve({ id: job1.jobId }) },
      );
      expect(postDelIdempotent.status).toBe(404);

      // Old download link for job1 must return 403
      const oldDl1 = await downloadJobRoute(new Request(`${baseUrl}${dlPath1}`), {
        params: Promise.resolve({ id: job1.jobId }),
      });
      expect(oldDl1.status).toBe(403);

      // Expire job 2 and run sweeper -> cp_guest cookie still authorizes GET, old download link returns 403
      await getDb()
        .update(jobs)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(jobs.id, job2.jobId));
      await sweepExpiredAndEvict({ dataTmpDir: storageDir });

      const postSweepGet = await getJobRoute(
        new Request(`${baseUrl}/api/jobs/${job2.jobId}`, {
          headers: { cookie: guestCookie },
        }),
        { params: Promise.resolve({ id: job2.jobId }) },
      );
      expect(postSweepGet.status).toBe(200);
      expect(((await postSweepGet.json()) as { status: string }).status).toBe("expired");

      const oldDl2 = await downloadJobRoute(new Request(`${baseUrl}${job2.downloadUrl}`), {
        params: Promise.resolve({ id: job2.jobId }),
      });
      expect(oldDl2.status).toBe(403);
    } finally {
      vi.stubEnv("PUBLIC_MODE", "false");
    }
  }, 30_000);

  it("downscales 1080p HLS to 720p_mp4 and infers webm extension for extensionless video/webm URLs", async () => {
    // 1. 1080p HLS -> 720p_mp4 downscale
    const hlsRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: `${baseUrl}/hls1080/master1080.m3u8`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(hlsRes.status).toBe(202);
    const hlsJob = (await hlsRes.json()) as { jobId: string; jobToken: string };
    createdJobIds.push(hlsJob.jobId);

    const hlsEvents = await readSseToTerminal(
      await sseJobRoute(
        new Request(`${baseUrl}/api/jobs/${hlsJob.jobId}/events?jobToken=${hlsJob.jobToken}`),
        { params: Promise.resolve({ id: hlsJob.jobId }) },
      ),
    );
    const hlsDone = hlsEvents.find((e) => e.event === "completed");
    expect(hlsDone).toBeDefined();

    const dlHls = await downloadJobRoute(
      new Request(`${baseUrl}${hlsDone?.data.downloadUrl as string}`),
      { params: Promise.resolve({ id: hlsJob.jobId }) },
    );
    expect(dlHls.status).toBe(200);
    const scaledPath = path.join(fixtureDir, "scaled720.mp4");
    await writeFile(scaledPath, Buffer.from(await dlHls.arrayBuffer()));
    const scaledProbe = await runSafeBinary("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_streams",
      "-of",
      "json",
      "--",
      scaledPath,
    ]);
    const scaledStreams = (JSON.parse(scaledProbe.stdout) as { streams: { height?: number }[] })
      .streams;
    expect(scaledStreams[0]?.height).toBe(720);

    // 2. Extensionless /stream-webm (video/webm) -> stored with .webm extension
    const webmRes = await createJobRoute(
      new Request(`${baseUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: `${baseUrl}/stream-webm`,
          mode: "video",
          quality: "720p_mp4",
        }),
      }),
    );
    expect(webmRes.status).toBe(202);
    const webmJob = (await webmRes.json()) as { jobId: string; jobToken: string };
    createdJobIds.push(webmJob.jobId);

    const webmEvents = await readSseToTerminal(
      await sseJobRoute(
        new Request(`${baseUrl}/api/jobs/${webmJob.jobId}/events?jobToken=${webmJob.jobToken}`),
        { params: Promise.resolve({ id: webmJob.jobId }) },
      ),
    );
    const webmDone = webmEvents.find((e) => e.event === "completed");
    expect(webmDone).toBeDefined();
    expect(webmDone?.data.fileName).toMatch(/\.webm$/);
  }, 45_000);

  it("supports https:// HLS downloadWithFfmpeg and probeWithFfprobe via withSsrfProxy CONNECT while blocking https:// SSRF", async () => {
    serverBHits.length = 0;
    httpsSeqRedirCount = 0;

    const originalFetch = globalThis.fetch.bind(globalThis);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(urlStr);
      if (parsed.origin !== httpsBaseUrl) {
        return originalFetch(input, init);
      }

      return await new Promise<Response>((resolve, reject) => {
        const headers: Record<string, string> = {};
        if (init?.headers) {
          new Headers(init.headers).forEach((v, k) => {
            headers[k] = v;
          });
        }
        const method = (init?.method ?? "GET").toUpperCase();
        const req = https.request(
          parsed,
          {
            method,
            headers,
            ca: tlsCertPem,
            rejectUnauthorized: true,
            signal: init?.signal ?? undefined,
          },
          (res) => {
            const respHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (v === undefined) continue;
              if (Array.isArray(v)) {
                for (const item of v) respHeaders.append(k, item);
              } else {
                respHeaders.set(k, v);
              }
            }
            const status = res.statusCode ?? 500;
            const body =
              method === "HEAD" || status === 204 || status === 205 || status === 304
                ? null
                : new ReadableStream<Uint8Array>({
                    start(controller) {
                      res.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
                      res.on("end", () => controller.close());
                      res.on("error", (err) => controller.error(err));
                    },
                    cancel() {
                      res.destroy();
                    },
                  });
            resolve(new Response(body, { status, headers: respHeaders }));
          },
        );
        req.on("error", reject);
        req.end();
      });
    });

    try {
      // 1. probeWithFfprobe works over https:// via withSsrfProxy CONNECT
      const ffHlsProbe = await probeWithFfprobe(`${httpsBaseUrl}/hls/master.m3u8`);
      expect((ffHlsProbe.streams ?? []).length).toBeGreaterThanOrEqual(2);

      const ffMp4Probe = await probeWithFfprobe(`${httpsBaseUrl}/sample.mp4`);
      expect((ffMp4Probe.streams ?? []).length).toBeGreaterThanOrEqual(2);

      // 2. downloadWithFfmpeg succeeds on https:// HLS .m3u8 via withSsrfProxy CONNECT + httpproxy whitelist
      const httpsOutPath = path.join(fixtureDir, "downloaded-https-hls.mp4");
      const dlResult = await downloadWithFfmpeg({
        input: `${httpsBaseUrl}/hls/master.m3u8`,
        platform: "m3u8",
        mode: "video",
        quality: "720p_mp4",
        outputPath: httpsOutPath,
        isHls: true,
        isRemote: true,
        bypassExtractorProxy: true,
      });
      expect(dlResult.sizeBytes).toBeGreaterThan(0);

      const verified = await runSafeBinary("ffprobe", [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        "--",
        httpsOutPath,
      ]);
      const streams = (JSON.parse(verified.stdout) as { streams: { codec_type: string }[] })
        .streams;
      expect(streams.some((s) => s.codec_type === "video")).toBe(true);
      expect(streams.some((s) => s.codec_type === "audio")).toBe(true);

      // 3. https:// HLS pointing to blocked origin fails with 403 SSRF_BLOCKED
      await expect(
        downloadWithFfmpeg({
          input: `${httpsBaseUrl}/https-ssrf-m3u8.m3u8`,
          platform: "m3u8",
          mode: "video",
          quality: "720p_mp4",
          outputPath: path.join(fixtureDir, "https-ssrf-blocked.mp4"),
          isHls: true,
          isRemote: true,
          bypassExtractorProxy: true,
        }),
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED", status: 403 });

      // 4. https:// HLS TOCTOU (200 preflight, 302 -> non-allowlisted https://127.0.0.1:<blockedPort>) fails with 403 SSRF_BLOCKED
      await expect(
        downloadWithFfmpeg({
          input: `${httpsBaseUrl}/https-seq-redir.m3u8`,
          platform: "m3u8",
          mode: "video",
          quality: "720p_mp4",
          outputPath: path.join(fixtureDir, "https-seq-blocked.mp4"),
          isHls: true,
          isRemote: true,
          bypassExtractorProxy: true,
        }),
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED", status: 403 });

      // 5. Direct CONNECT tunnel through ssrf-proxy to non-allowlisted / metadata IPs is rejected with 403
      for (const targetAuthority of [`127.0.0.1:${blockedPort}`, "169.254.169.254:443"]) {
        await withSsrfProxy(async (proxy) => {
          const proxyUrl = new URL(proxy.url);
          const rawResp = await new Promise<string>((resolve, reject) => {
            const sock = net.connect(
              { host: proxyUrl.hostname, port: Number.parseInt(proxyUrl.port, 10) },
              () => {
                sock.write(
                  `CONNECT ${targetAuthority} HTTP/1.1\r\nHost: ${targetAuthority}\r\n\r\n`,
                );
              },
            );
            let data = "";
            sock.on("data", (chunk) => {
              data += chunk.toString("utf8");
            });
            sock.on("end", () => resolve(data));
            sock.on("close", () => resolve(data));
            sock.on("error", reject);
          });
          expect(rawResp).toContain("HTTP/1.1 403 Forbidden");
          expect(proxy.blockedError).toMatchObject({ code: "SSRF_BLOCKED", status: 403 });
        });
      }

      expect(serverBHits).toEqual([]);

      // 6. Mid-stream client abort tears down upstream request promptly via res.on("close")
      await withSsrfProxy(async (proxy) => {
        const proxyUrl = new URL(proxy.url);
        await new Promise<void>((resolve, reject) => {
          const clientReq = http.request(
            {
              host: proxyUrl.hostname,
              port: Number.parseInt(proxyUrl.port, 10),
              method: "GET",
              path: `${baseUrl}/slow-stream`,
            },
            (clientRes) => {
              clientRes.once("data", () => {
                clientReq.destroy();
                resolve();
              });
            },
          );
          clientReq.on("error", (err) => {
            if ((err as NodeJS.ErrnoException).code === "ECONNRESET") {
              resolve();
            } else {
              reject(err);
            }
          });
          clientReq.end();
        });

        for (let i = 0; i < 20 && !slowStreamClosed; i++) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(slowStreamClosed).toBe(true);
      });
    } finally {
      fetchSpy.mockRestore();
    }
  }, 45_000);

  it("still marks job failed and emits SSE failed event even when refundOnFailure and recordDownloadLog throw", async () => {
    const policy = getQuotaPolicy();
    const refundSpy = vi
      .spyOn(policy, "refundOnFailure")
      .mockRejectedValueOnce(new Error("transient refund db outage"));
    const logSpy = vi
      .spyOn(policy, "recordDownloadLog")
      .mockRejectedValueOnce(new Error("transient log db outage"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const createRes = await createJobRoute(
        new Request(`${baseUrl}/api/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: `${baseUrl}/non-existent-404.mp4?catch_resilience=${Date.now()}`,
            mode: "video",
            quality: "720p_mp4",
          }),
        }),
      );
      expect(createRes.status).toBe(202);
      const { jobId, jobToken } = (await createRes.json()) as { jobId: string; jobToken: string };
      createdJobIds.push(jobId);

      const events = await readSseToTerminal(
        await sseJobRoute(
          new Request(
            `${baseUrl}/api/jobs/${jobId}/events?jobToken=${encodeURIComponent(jobToken)}`,
          ),
          { params: Promise.resolve({ id: jobId }) },
        ),
      );
      const failedEv = events.find((e) => e.event === "failed");
      expect(failedEv).toBeDefined();
      expect(failedEv?.data?.status).toBe("failed");

      const [row] = await getDb().select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
      expect(row?.status).toBe("failed");
      expect(row?.errorCode).toBeTruthy();
      expect(refundSpy).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledTimes(1);
    } finally {
      refundSpy.mockRestore();
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  }, 30_000);

  it("streams non-ASCII Unicode/CJK/emoji filenames cleanly without ByteString crash or active_streams leak", async () => {
    const db = getDb();
    const jobId = generateJobId();
    createdJobIds.push(jobId);
    const jobDir = await ensureJobDir(jobId, storageDir);
    await writeFile(path.join(jobDir, "artifact.mp4"), await readFile(sampleMp4Path));
    const nonce = generateNonce();
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + 3600_000);
    const fileName = sanitizeDisplayFilename("【测试】中文视频 🎬", "mp4");

    await db.insert(jobs).values({
      id: jobId,
      clientIpHash: "test_ip_unicode",
      source: "web",
      platform: "bilibili",
      originalUrl: `${baseUrl}/sample.mp4?unicode=1`,
      canonicalUrl: `${baseUrl}/sample.mp4?unicode=1`,
      urlHash: hashUrl(`${baseUrl}/sample.mp4?unicode=1`),
      title: "【测试】中文视频 🎬",
      mode: "video",
      quality: "720p_mp4",
      formatLabel: "720p MP4",
      status: "completed",
      progressPct: 100,
      storageMode: "local",
      filePath: `${jobId}/artifact.mp4`,
      fileName,
      mimeType: "video/mp4",
      fileSizeBytes: sampleMp4Size,
      hmacNonce: nonce,
      expiresAt,
      createdAt,
    });

    const dlUrl = buildJobDownloadUrl({ id: jobId, expiresAt, hmacNonce: nonce });
    const res = await downloadJobRoute(new Request(`${baseUrl}${dlUrl}`), {
      params: Promise.resolve({ id: jobId }),
    });
    expect(res.status).toBe(200);
    const cd = res.headers.get("content-disposition") ?? "";
    expect(cd).toContain('filename="cinepull_media.mp4"');
    expect(cd).toContain("filename*=UTF-8''");
    expect(cd).not.toMatch(/[^\x20-\x7e]/);
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.length).toBe(sampleMp4Size);

    const [row] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
    expect(row?.activeStreams).toBe(0);
    expect(row?.downloadCount).toBe(1);

    const jobToken = signJobAccessToken(jobId, createdAt.getTime());
    const delRes = await deleteJobRoute(
      new Request(`${baseUrl}/api/jobs/${jobId}`, {
        method: "DELETE",
        headers: { "x-cinepull-job-token": jobToken },
      }),
      { params: Promise.resolve({ id: jobId }) },
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, deferred: false });
  });

  it("blocks SSRF URIs inside LL-HLS #EXT-X-PART, #EXT-X-PRELOAD-HINT, and #EXT-X-RENDITION-REPORT tags", async () => {
    serverBHits.length = 0;

    for (const playlistPath of [
      "/llhls-part-ssrf.m3u8",
      "/llhls-hint-ssrf.m3u8",
      "/llhls-rendition-ssrf.m3u8",
    ]) {
      await expect(inspectM3u8AndValidateUrls(`${baseUrl}${playlistPath}`)).rejects.toMatchObject({
        code: "SSRF_BLOCKED",
        status: 403,
      });

      const probeRes = await probeRoute(
        new Request(`${baseUrl}/api/probe`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: `${baseUrl}${playlistPath}` }),
        }),
      );
      expect(probeRes.status).toBe(403);
      const errBody = (await probeRes.json()) as { error?: { code?: string } };
      expect(errBody.error?.code).toBe("SSRF_BLOCKED");
    }

    expect(serverBHits).toEqual([]);
  }, 30_000);

  it("propagates custom formatId to yt-dlp --format and isolates dedup cache from standard quality jobs", async () => {
    const db = getDb();
    const targetUrl = `${baseUrl}/watch.html?fmt_isolation=${Date.now()}`;
    const urlHash = hashUrl(targetUrl);

    // Pre-insert a completed standard 720p_mp4 job for the same URL
    const stdJobId = generateJobId();
    createdJobIds.push(stdJobId);
    const stdDir = await ensureJobDir(stdJobId, storageDir);
    await writeFile(path.join(stdDir, "artifact.mp4"), await readFile(sampleMp4Path));
    await db.insert(jobs).values({
      id: stdJobId,
      clientIpHash: "test_ip_fmt",
      source: "web",
      platform: "direct",
      originalUrl: targetUrl,
      canonicalUrl: targetUrl,
      urlHash,
      title: "Std Quality Job",
      mode: "video",
      quality: "720p_mp4",
      formatLabel: "720p MP4",
      status: "completed",
      progressPct: 100,
      storageMode: "local",
      filePath: `${stdJobId}/artifact.mp4`,
      fileName: "std.mp4",
      mimeType: "video/mp4",
      fileSizeBytes: sampleMp4Size,
      hmacNonce: generateNonce(),
      expiresAt: new Date(Date.now() + 3600_000),
    });

    const capturedYtdlpArgs: string[][] = [];
    const origRun = execModule.runSafeBinary;
    const origSpawn = execModule.spawnSafeBinary;

    const runSpy = vi
      .spyOn(execModule, "runSafeBinary")
      .mockImplementation(async (bin, args, opts) => {
        if (bin === "yt-dlp") {
          return {
            stdout: JSON.stringify({
              extractor: "youtube",
              title: "Custom Format Test",
              uploader: "Tester",
              duration: 2,
              formats: [
                {
                  format_id: "137",
                  ext: "mp4",
                  vcodec: "avc1",
                  acodec: "none",
                  height: 1080,
                },
                {
                  format_id: "140",
                  ext: "m4a",
                  vcodec: "none",
                  acodec: "mp4a",
                },
              ],
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return origRun(bin, args, opts);
      });

    const spawnSpy = vi
      .spyOn(execModule, "spawnSafeBinary")
      .mockImplementation(async (bin, args, opts) => {
        if (bin === "yt-dlp") {
          capturedYtdlpArgs.push([...args]);
          const pathsIdx = args.indexOf("--paths");
          const outDir = pathsIdx >= 0 ? args[pathsIdx + 1] : storageDir;
          await writeFile(path.join(outDir, "artifact.mp4"), await readFile(sampleMp4Path));
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return origSpawn(bin, args, opts);
      });

    try {
      const customRes = await createJobRoute(
        new Request(`${baseUrl}/api/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: targetUrl,
            mode: "video",
            quality: "720p_mp4",
            formatId: "137+140",
          }),
        }),
      );
      expect(customRes.status).toBe(202);
      const customBody = (await customRes.json()) as {
        jobId: string;
        jobToken: string;
        cacheHit: boolean;
        formatLabel: string;
      };
      createdJobIds.push(customBody.jobId);
      expect(customBody.cacheHit).toBe(false);
      expect(customBody.formatLabel).toBe("720p MP4 [137+140]");

      const events = await readSseToTerminal(
        await sseJobRoute(
          new Request(
            `${baseUrl}/api/jobs/${customBody.jobId}/events?jobToken=${encodeURIComponent(customBody.jobToken)}`,
          ),
          { params: Promise.resolve({ id: customBody.jobId }) },
        ),
      );
      expect(events.find((e) => e.event === "completed")).toBeDefined();

      expect(capturedYtdlpArgs.length).toBe(1);
      const fmtFlagIdx = capturedYtdlpArgs[0].indexOf("--format");
      expect(fmtFlagIdx).toBeGreaterThanOrEqual(0);
      expect(capturedYtdlpArgs[0][fmtFlagIdx + 1]).toBe("137+140");
    } finally {
      runSpy.mockRestore();
      spawnSpy.mockRestore();
    }
  }, 30_000);

  it("blocks unquoted URI=, XURI-spoofed URI=, and lowercase #ext-x-stream-inf/#ext-x-key tags with 0 hits to blocked server", async () => {
    serverBHits.length = 0;

    for (const playlistPath of [
      "/unquoted-uri.m3u8",
      "/xuri-spoof.m3u8",
      "/unquoted-part.m3u8",
      "/lowercase-master.m3u8",
      "/lowercase-key.m3u8",
    ]) {
      await expect(inspectM3u8AndValidateUrls(`${baseUrl}${playlistPath}`)).rejects.toMatchObject({
        code: "SSRF_BLOCKED",
        status: 403,
      });

      const probeRes = await probeRoute(
        new Request(`${baseUrl}/api/probe`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: `${baseUrl}${playlistPath}` }),
        }),
      );
      expect(probeRes.status).toBe(403);
      const errBody = (await probeRes.json()) as { error?: { code?: string } };
      expect(errBody.error?.code).toBe("SSRF_BLOCKED");
    }

    expect(serverBHits).toEqual([]);
  }, 30_000);

  it("blocks URI= preceded by a quoted attribute and space/tab delimiter across #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, and #EXT-X-PART", async () => {
    serverBHits.length = 0;

    for (const playlistPath of [
      "/space-key.m3u8",
      "/tab-key.m3u8",
      "/space-map.m3u8",
      "/tab-map.m3u8",
      "/space-media.m3u8",
      "/tab-media.m3u8",
      "/space-iframe.m3u8",
      "/tab-iframe.m3u8",
      "/space-part.m3u8",
      "/tab-part.m3u8",
      "/space-token-uri.m3u8",
    ]) {
      await expect(inspectM3u8AndValidateUrls(`${baseUrl}${playlistPath}`)).rejects.toMatchObject({
        code: "SSRF_BLOCKED",
        status: 403,
      });

      const probeRes = await probeRoute(
        new Request(`${baseUrl}/api/probe`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: `${baseUrl}${playlistPath}` }),
        }),
      );
      expect(probeRes.status).toBe(403);
      const errBody = (await probeRes.json()) as { error?: { code?: string } };
      expect(errBody.error?.code).toBe("SSRF_BLOCKED");
    }

    expect(serverBHits).toEqual([]);
  }, 30_000);

  it("blocks URI= immediately following a quoted attribute with no delimiter across #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, and #EXT-X-PART", async () => {
    serverBHits.length = 0;

    for (const playlistPath of [
      "/no-delim-key.m3u8",
      "/no-delim-key-unquoted.m3u8",
      "/no-delim-key-escaped.m3u8",
      "/no-delim-key-esc-end.m3u8",
      "/uri-escaped-userinfo.m3u8",
      "/no-delim-map.m3u8",
      "/no-delim-media.m3u8",
      "/no-delim-iframe.m3u8",
      "/no-delim-part.m3u8",
    ]) {
      await expect(inspectM3u8AndValidateUrls(`${baseUrl}${playlistPath}`)).rejects.toMatchObject({
        code: "SSRF_BLOCKED",
        status: 403,
      });

      const probeRes = await probeRoute(
        new Request(`${baseUrl}/api/probe`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: `${baseUrl}${playlistPath}` }),
        }),
      );
      expect(probeRes.status).toBe(403);
      const errBody = (await probeRes.json()) as { error?: { code?: string } };
      expect(errBody.error?.code).toBe("SSRF_BLOCKED");
    }

    expect(serverBHits).toEqual([]);
  }, 30_000);

  it("blocks single-quoted non-URI attribute SSRF vectors across #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, and #EXT-X-PART while matching ffmpeg single-quote semantics", async () => {
    serverBHits.length = 0;

    for (const playlistPath of [
      "/sq-comma.m3u8",
      "/sq-unclosed.m3u8",
      "/sq-space-key.m3u8",
      "/sq-map.m3u8",
      "/sq-media.m3u8",
      "/sq-iframe.m3u8",
      "/sq-part.m3u8",
    ]) {
      await expect(inspectM3u8AndValidateUrls(`${baseUrl}${playlistPath}`)).rejects.toMatchObject({
        code: "SSRF_BLOCKED",
        status: 403,
      });

      const probeRes = await probeRoute(
        new Request(`${baseUrl}/api/probe`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: `${baseUrl}${playlistPath}` }),
        }),
      );
      expect(probeRes.status).toBe(403);
      const errBody = (await probeRes.json()) as { error?: { code?: string } };
      expect(errBody.error?.code).toBe("SSRF_BLOCKED");
    }

    // Real ffmpeg treats `'` as an ordinary unquoted character (not a quote delimiter), so neither
    // `KEYFORMAT='identity'URI='...'` nor `URI='http://...'` triggers a fetch to the blocked origin.
    for (const ignoredSingleQuotePath of ["/no-delim-key-single.m3u8", "/key-single-quote.m3u8"]) {
      await downloadWithFfmpeg({
        input: `${baseUrl}${ignoredSingleQuotePath}`,
        platform: "m3u8",
        mode: "video",
        quality: "720p_mp4",
        outputPath: path.join(fixtureDir, `ignored-${path.basename(ignoredSingleQuotePath)}.mp4`),
        isHls: true,
        isRemote: true,
        bypassExtractorProxy: true,
      }).catch(() => {});
    }

    expect(serverBHits).toEqual([]);
  }, 30_000);

  it("preserves trailing backslash escaping in live snapshot.m3u8 URI attributes so ffmpeg fetches /key?a=\\ without corrupting ,IV=", async () => {
    liveKeyHits.length = 0;

    const inspection = await inspectM3u8AndValidateUrls(`${baseUrl}/live-bs.m3u8`);
    expect(inspection.hasEndList).toBe(false);
    expect(inspection.sanitizedSnapshot).toContain(
      `#EXT-X-KEY:METHOD=AES-128,URI="${baseUrl}/key?a=\\\\",IV=0x00000000000000000000000000000001`,
    );

    const outPath = path.join(fixtureDir, "live-bs-out.mp4");
    const dlResult = await downloadWithFfmpeg({
      input: `${baseUrl}/live-bs.m3u8`,
      platform: "m3u8",
      mode: "video",
      quality: "720p_mp4",
      outputPath: outPath,
      isHls: true,
      isRemote: true,
      bypassExtractorProxy: true,
    });
    expect(dlResult.sizeBytes).toBeGreaterThan(0);

    expect(liveKeyHits.length).toBeGreaterThanOrEqual(1);
    for (const hit of liveKeyHits) {
      const parsedHit = new URL(hit, baseUrl);
      expect(parsedHit.pathname).toBe("/key");
      expect(parsedHit.searchParams.get("a")).toBe("\\");
      expect(hit).not.toContain("IV=");
    }

    const ffProbe = await runSafeBinary("ffprobe", [
      "-v",
      "error",
      "-show_streams",
      "-of",
      "json",
      "--",
      outPath,
    ]);
    const streams = (JSON.parse(ffProbe.stdout) as { streams: { codec_type: string }[] }).streams;
    expect(streams.some((s) => s.codec_type === "video")).toBe(true);
    expect(streams.some((s) => s.codec_type === "audio")).toBe(true);
  }, 30_000);

  it("blocks bare-CR (\\r) HLS line breaks hiding segment, key, and master variant SSRF URLs and does not leak raw \\r tags into live snapshot.m3u8", async () => {
    serverBHits.length = 0;

    for (const playlistPath of [
      "/cr-seg2.m3u8",
      "/cr-extinf-key.m3u8",
      "/cr-extm3u-key.m3u8",
      "/cr-comment-key.m3u8",
      "/cr-master.m3u8",
      "/cr-live-key.m3u8",
    ]) {
      await expect(inspectM3u8AndValidateUrls(`${baseUrl}${playlistPath}`)).rejects.toMatchObject({
        code: "SSRF_BLOCKED",
        status: 403,
      });

      const probeRes = await probeRoute(
        new Request(`${baseUrl}/api/probe`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: `${baseUrl}${playlistPath}` }),
        }),
      );
      expect(probeRes.status).toBe(403);
      const errBody = (await probeRes.json()) as { error?: { code?: string } };
      expect(errBody.error?.code).toBe("SSRF_BLOCKED");

      await expect(
        downloadWithFfmpeg({
          input: `${baseUrl}${playlistPath}`,
          platform: "m3u8",
          mode: "video",
          quality: "720p_mp4",
          outputPath: path.join(fixtureDir, `blocked-${path.basename(playlistPath)}.mp4`),
          isHls: true,
          isRemote: true,
          bypassExtractorProxy: true,
        }),
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED", status: 403 });
    }

    // Valid live playlist with bare-CR line breaks must normalize cleanly without raw \r in snapshot.m3u8
    const validLiveCr = await inspectM3u8AndValidateUrls(`${baseUrl}/cr-live-valid.m3u8`);
    expect(validLiveCr.hasEndList).toBe(false);
    expect(validLiveCr.sanitizedSnapshot).toBeDefined();
    expect(validLiveCr.sanitizedSnapshot).not.toContain("\r");
    expect(validLiveCr.sanitizedSnapshot).toContain(`${baseUrl}/hls/seg_000.ts`);

    // Indented #EXT-X-ENDLIST (ignored by ffmpeg's av_strstart) must keep hasEndList=false and emit snapshot.m3u8
    const indentedEndlist = await inspectM3u8AndValidateUrls(
      `${baseUrl}/indented-endlist-live.m3u8`,
    );
    expect(indentedEndlist.hasEndList).toBe(false);
    expect(indentedEndlist.sanitizedSnapshot).toBeDefined();

    expect(serverBHits).toEqual([]);
  }, 30_000);

  it("blocks \\v and \\f whitespace-delimited URI= after unquoted attributes across #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, and #EXT-X-PART", async () => {
    serverBHits.length = 0;

    for (const playlistPath of [
      "/vtab-key.m3u8",
      "/ff-key.m3u8",
      "/vtab-map.m3u8",
      "/vtab-media.m3u8",
      "/vtab-iframe.m3u8",
      "/vtab-part.m3u8",
      "/ff-part.m3u8",
    ]) {
      await expect(inspectM3u8AndValidateUrls(`${baseUrl}${playlistPath}`)).rejects.toMatchObject({
        code: "SSRF_BLOCKED",
        status: 403,
      });

      const probeRes = await probeRoute(
        new Request(`${baseUrl}/api/probe`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: `${baseUrl}${playlistPath}` }),
        }),
      );
      expect(probeRes.status).toBe(403);
      const errBody = (await probeRes.json()) as { error?: { code?: string } };
      expect(errBody.error?.code).toBe("SSRF_BLOCKED");

      await expect(
        downloadWithFfmpeg({
          input: `${baseUrl}${playlistPath}`,
          platform: "m3u8",
          mode: "video",
          quality: "720p_mp4",
          outputPath: path.join(fixtureDir, `blocked-${path.basename(playlistPath)}.mp4`),
          isHls: true,
          isRemote: true,
          bypassExtractorProxy: true,
        }),
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED", status: 403 });
    }

    expect(serverBHits).toEqual([]);
  }, 30_000);

  it("prevents slow/delayed reportProgress PostgreSQL updates from overwriting completed or failed status and preserves download eligibility", async () => {
    const db = dbModule.getDb();
    const origUpdate = db.update.bind(db);

    const wrapDelayedProgressUpdate = () =>
      vi.spyOn(db, "update").mockImplementation(((table: unknown) => {
        const builder = origUpdate(table as typeof jobs);
        if (table !== jobs) return builder;
        const origSet = builder.set.bind(builder);
        builder.set = ((values: Record<string, unknown>) => {
          const whereBuilder = origSet(values as never);
          const isProgressWrite =
            values.status === "downloading" &&
            typeof values.progressPct === "number" &&
            values.progressPct > 5;
          if (!isProgressWrite) {
            return whereBuilder;
          }
          const origWhere = whereBuilder.where.bind(whereBuilder);
          whereBuilder.where = ((condition: unknown) => {
            const query = origWhere(condition as never);
            return new Promise((resolve) => setTimeout(resolve, 150)).then(
              () => query,
            ) as unknown as typeof query;
          }) as typeof whereBuilder.where;
          return whereBuilder;
        }) as typeof builder.set;
        return builder;
      }) as typeof db.update);

    // 1) Slow reportProgress overlapping with job completion (completed)
    try {
      wrapDelayedProgressUpdate();
      const mediaUrl = `${baseUrl}/race-complete-${Date.now()}.mp4`;
      vi.spyOn(probeModule, "probeMedia").mockResolvedValueOnce({
        originalUrl: mediaUrl,
        cleanUrl: mediaUrl,
        canonicalUrl: mediaUrl,
        platform: "direct",
        glyph: "link",
        title: "Race Complete Regression",
        author: "Tester",
        durationSec: 2,
        durationLabel: "0:02",
        thumbnailUrl: null,
        options: {
          video: [
            {
              id: "720p_mp4",
              name: "720p MP4",
              ext: "mp4",
              cost: 1,
              sizeBytes: sampleMp4Size,
              size: "300 KB",
            },
          ],
          audio: [],
          text: [],
        },
        engineHint: "aria2",
        bypassExtractorProxy: true,
        detectedExt: "mp4",
      });
      vi.spyOn(aria2Module, "downloadWithAria2").mockImplementationOnce(async (params) => {
        const destPath = path.join(params.jobDir, params.outFileName);
        await copyFile(sampleMp4Path, destPath);
        params.onProgress?.({ stage: "downloading", pct: 88, speedText: "10 MB/s" });
        return {
          absPath: destPath,
          fileName: params.outFileName,
          ext: "mp4",
          sizeBytes: sampleMp4Size,
        };
      });

      const createRes = await createJobRoute(
        new Request(`${baseUrl}/api/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: mediaUrl,
            mode: "video",
            quality: "720p_mp4",
          }),
        }),
      );
      expect(createRes.status).toBe(202);
      const createdBody = (await createRes.json()) as { jobId: string; jobToken: string };
      createdJobIds.push(createdBody.jobId);

      const sseRes = await sseJobRoute(
        new Request(
          `${baseUrl}/api/jobs/${createdBody.jobId}/events?jobToken=${encodeURIComponent(createdBody.jobToken)}`,
        ),
        { params: Promise.resolve({ id: createdBody.jobId }) },
      );
      const sseEvents = await readSseToTerminal(sseRes);
      const completedEvt = sseEvents.find((e) => e.event === "completed");
      expect(completedEvt).toBeDefined();
      const downloadUrl = completedEvt?.data.downloadUrl as string;
      expect(downloadUrl).toBeTruthy();

      // Wait longer than the 150ms delayed progress query to ensure no stale write lands afterwards
      await new Promise((r) => setTimeout(r, 200));

      const [dbRow] = await db.select().from(jobs).where(eq(jobs.id, createdBody.jobId)).limit(1);
      expect(dbRow?.status).toBe("completed");
      expect(dbRow?.progressPct).toBe(100);
      expect(dbRow?.speedText).toBeNull();
      expect(dbRow?.filePath).toBe(`${createdBody.jobId}/artifact.mp4`);

      const statusRes = await getJobRoute(
        new Request(`${baseUrl}/api/jobs/${createdBody.jobId}`, {
          headers: { "x-cinepull-job-token": createdBody.jobToken },
        }),
        { params: Promise.resolve({ id: createdBody.jobId }) },
      );
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as { status: string; downloadUrl: string | null };
      expect(statusJson.status).toBe("completed");
      expect(statusJson.downloadUrl).toBeTruthy();

      const dlRes = await downloadJobRoute(new Request(`${baseUrl}${downloadUrl}`), {
        params: Promise.resolve({ id: createdBody.jobId }),
      });
      expect(dlRes.status).toBe(200);
      const downloadedBuf = Buffer.from(await dlRes.arrayBuffer());
      expect(downloadedBuf.equals(await readFile(sampleMp4Path))).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }

    // 2) Slow reportProgress overlapping with job failure (failed)
    try {
      wrapDelayedProgressUpdate();
      const failUrl = `${baseUrl}/race-fail-${Date.now()}.mp4`;
      vi.spyOn(probeModule, "probeMedia").mockResolvedValueOnce({
        originalUrl: failUrl,
        cleanUrl: failUrl,
        canonicalUrl: failUrl,
        platform: "direct",
        glyph: "link",
        title: "Race Fail Regression",
        author: "Tester",
        durationSec: 2,
        durationLabel: "0:02",
        thumbnailUrl: null,
        options: {
          video: [{ id: "720p_mp4", name: "720p MP4", ext: "mp4", cost: 1, size: "300 KB" }],
          audio: [],
          text: [],
        },
        engineHint: "aria2",
        bypassExtractorProxy: true,
        detectedExt: "mp4",
      });
      vi.spyOn(aria2Module, "downloadWithAria2").mockImplementationOnce(async (params) => {
        params.onProgress?.({ stage: "downloading", pct: 75, speedText: "8 MB/s" });
        throw new MediaEngineError("DOWNLOAD_FAILED", 502, "Simulated race failure");
      });

      const createRes = await createJobRoute(
        new Request(`${baseUrl}/api/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: failUrl,
            mode: "video",
            quality: "720p_mp4",
          }),
        }),
      );
      expect(createRes.status).toBe(202);
      const createdBody = (await createRes.json()) as { jobId: string; jobToken: string };
      createdJobIds.push(createdBody.jobId);

      const sseRes = await sseJobRoute(
        new Request(
          `${baseUrl}/api/jobs/${createdBody.jobId}/events?jobToken=${encodeURIComponent(createdBody.jobToken)}`,
        ),
        { params: Promise.resolve({ id: createdBody.jobId }) },
      );
      const sseEvents = await readSseToTerminal(sseRes);
      const failedEvt = sseEvents.find((e) => e.event === "failed");
      expect(failedEvt).toBeDefined();

      await new Promise((r) => setTimeout(r, 200));

      const [failedDbRow] = await db
        .select()
        .from(jobs)
        .where(eq(jobs.id, createdBody.jobId))
        .limit(1);
      expect(failedDbRow?.status).toBe("failed");
      expect(failedDbRow?.errorCode).toBe("DOWNLOAD_FAILED");
      expect(failedDbRow?.speedText).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }

    // 3) Defense-in-depth SQL WHERE clause check against non-active statuses in real PostgreSQL
    for (const terminalStatus of [
      "uploading",
      "completed",
      "failed",
      "deleted",
      "expired",
    ] as const) {
      const guardJobId = generateJobId();
      createdJobIds.push(guardJobId);
      await db.insert(jobs).values({
        id: guardJobId,
        clientIpHash: "race_guard_ip",
        source: "web",
        platform: "direct",
        originalUrl: `${baseUrl}/guard-${terminalStatus}.mp4`,
        canonicalUrl: `${baseUrl}/guard-${terminalStatus}.mp4`,
        urlHash: hashUrl(`${baseUrl}/guard-${terminalStatus}.mp4`),
        mode: "video",
        quality: "720p_mp4",
        formatLabel: "720p MP4",
        status: terminalStatus,
        progressPct: terminalStatus === "completed" ? 100 : 50,
        hmacNonce: generateNonce(),
        expiresAt: new Date(Date.now() + 60_000),
      });

      const lateUpdated = await db
        .update(jobs)
        .set({ status: "downloading", progressPct: 60, updatedAt: new Date() })
        .where(
          and(
            eq(jobs.id, guardJobId),
            isNull(jobs.deletedAt),
            inArray(jobs.status, ["queued", "probing", "downloading", "merging"]),
          ),
        )
        .returning({ id: jobs.id });

      expect(lateUpdated).toHaveLength(0);
      const [after] = await db.select().from(jobs).where(eq(jobs.id, guardJobId)).limit(1);
      expect(after?.status).toBe(terminalStatus);
    }
  }, 30_000);
});
