import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { ensureMediaFixtures } from "./media-generator.mjs";

function computeEtag(filePath) {
  const buf = fs.readFileSync(filePath);
  const sha12 = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
  return `"${buf.length}-${sha12}"`;
}

function parseSingleByteRange(rangeHeader, size) {
  if (!rangeHeader || typeof rangeHeader !== "string") return null;
  const trimmed = rangeHeader.trim();
  const match = /^bytes=([0-9]*)-([0-9]*)$/i.exec(trimmed);
  if (!match) return { invalid: true };

  const startStr = match[1];
  const endStr = match[2];
  if (startStr === "" && endStr === "") return { invalid: true };

  let start;
  let end;
  if (startStr === "") {
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    if (size === 0) return { invalid: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    if (!Number.isFinite(start) || start < 0 || start >= size) return { invalid: true };
    if (endStr === "") {
      end = size - 1;
    } else {
      end = Number.parseInt(endStr, 10);
      if (!Number.isFinite(end) || end < start) return { invalid: true };
      end = Math.min(end, size - 1);
    }
  }

  return { invalid: false, start, end };
}

async function readBodyBuffer(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function parseStubPayload(req, bodyBuf) {
  const raw = bodyBuf.toString("utf8");
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (contentType.includes("application/json")) {
    try {
      return JSON.parse(raw || "{}");
    } catch {
      return {};
    }
  }
  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
}

function extractVerificationUrl(payload) {
  if (payload.verificationUrl && typeof payload.verificationUrl === "string") {
    return payload.verificationUrl;
  }
  const haystack = `${payload.html || ""}\n${payload.text || ""}`;
  const urls = haystack.match(/https?:\/\/[^\s"'<>]+/gi) || [];
  if (urls.length === 0) return null;
  const preferred = urls.find((u) => /verify|token|callback/i.test(u));
  return preferred || urls[0];
}

function extractAuthToken(req) {
  const auth = String(req.headers.authorization || "").trim();
  if (!auth) return "";
  const m = /^(?:Bearer|token)\s+(.+)$/i.exec(auth);
  return m ? m[1].trim() : auth;
}

export async function startFixtureServer(opts = {}) {
  const host = opts.host || "127.0.0.1";
  const requestedPort = opts.port ?? 0;
  const media = opts.media || (await ensureMediaFixtures({ cacheDir: opts.cacheDir }));

  const etagCache = new Map();
  const getEtag = (filePath) => {
    if (!etagCache.has(filePath)) {
      etagCache.set(filePath, computeEtag(filePath));
    }
    return etagCache.get(filePath);
  };

  let emailSinks = [];
  let githubStars = new Map([["*", false]]);
  let turnstileMode = "standard";
  let routeBehaviors = new Map();
  let requestLog = [];
  const activeSlowTimers = new Set();

  function sendJson(res, status, body, extraHeaders = {}) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(payload),
      ...extraHeaders,
    });
    res.end(payload);
  }

  function sendText(res, status, text, contentType, isHead = false) {
    const buf = Buffer.from(text, "utf8");
    res.writeHead(status, {
      "Content-Type": contentType,
      "Content-Length": buf.length,
    });
    if (isHead) {
      res.end();
    } else {
      res.end(buf);
    }
  }

  function serveRangedFile(req, res, filePath, contentType, behavior = {}) {
    const stat = fs.statSync(filePath);
    const size = stat.size;
    const etag = getEtag(filePath);
    const isHead = req.method === "HEAD";

    if (behavior.statusCode && behavior.statusCode >= 400) {
      res.writeHead(behavior.statusCode, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(isHead ? undefined : `Forced status ${behavior.statusCode}`);
      return;
    }

    const rangeHeader = req.headers.range;
    const ifRangeHeader = req.headers["if-range"];

    const shouldHonorRange =
      Boolean(rangeHeader) && (!ifRangeHeader || String(ifRangeHeader).trim() === etag);

    if (shouldHonorRange) {
      const parsed = parseSingleByteRange(String(rangeHeader), size);
      if (!parsed || parsed.invalid) {
        res.writeHead(416, {
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes */${size}`,
          ETag: etag,
          "Content-Length": 0,
        });
        res.end();
        return;
      }

      const { start, end } = parsed;
      const chunkLen = end - start + 1;
      res.writeHead(206, {
        "Accept-Ranges": "bytes",
        "Content-Type": contentType,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": chunkLen,
        ETag: etag,
      });
      if (isHead) {
        res.end();
        return;
      }
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }

    res.writeHead(200, {
      "Accept-Ranges": "bytes",
      "Content-Type": contentType,
      "Content-Length": size,
      ETag: etag,
    });
    if (isHead) {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  }

  function serveSlowFile(req, res, filePath, contentType, delayMs) {
    const buf = fs.readFileSync(filePath);
    const etag = getEtag(filePath);
    const isHead = req.method === "HEAD";
    res.writeHead(200, {
      "Accept-Ranges": "bytes",
      "Content-Type": contentType,
      "Content-Length": buf.length,
      ETag: etag,
    });
    if (isHead) {
      res.end();
      return;
    }

    const chunkSize = 8192;
    let offset = 0;
    let closed = false;
    let timer = null;

    const cleanup = () => {
      closed = true;
      if (timer) {
        clearTimeout(timer);
        activeSlowTimers.delete(timer);
        timer = null;
      }
    };

    req.on("close", cleanup);
    res.on("close", cleanup);

    const pushNext = () => {
      if (closed || res.destroyed || res.writableEnded) {
        cleanup();
        return;
      }
      if (offset >= buf.length) {
        cleanup();
        res.end();
        return;
      }
      const nextOffset = Math.min(offset + chunkSize, buf.length);
      const slice = buf.subarray(offset, nextOffset);
      offset = nextOffset;
      res.write(slice);
      if (offset >= buf.length) {
        cleanup();
        res.end();
        return;
      }
      timer = setTimeout(pushNext, delayMs);
      activeSlowTimers.add(timer);
    };

    pushNext();
  }

  function serveFailMidStream(req, res, filePath, contentType, failAfterBytes = 16_384) {
    const buf = fs.readFileSync(filePath);
    const isHead = req.method === "HEAD";
    res.writeHead(200, {
      "Accept-Ranges": "bytes",
      "Content-Type": contentType,
      "Content-Length": buf.length,
    });
    if (isHead) {
      res.end();
      return;
    }
    const partial = buf.subarray(
      0,
      Math.min(failAfterBytes, Math.max(1024, Math.floor(buf.length / 2))),
    );
    res.write(partial, () => {
      setTimeout(() => {
        if (!res.destroyed) {
          res.destroy(new Error("Simulated mid-stream failure"));
        }
      }, 15);
    });
  }

  const staticMediaMap = new Map([
    ["/media/sample-720p.mp4", { filePath: media.files.mp4_720p, contentType: "video/mp4" }],
    ["/media/sample-1080p.mp4", { filePath: media.files.mp4_1080p, contentType: "video/mp4" }],
    ["/media/sample-4k.mp4", { filePath: media.files.mp4_4k, contentType: "video/mp4" }],
    ["/media/audio-only.m4a", { filePath: media.files.m4a, contentType: "audio/mp4" }],
    ["/media/thumb.jpg", { filePath: media.files.thumb, contentType: "image/jpeg" }],
  ]);

  const hlsPlaylistMap = new Map([
    ["/hls/master.m3u8", media.files.hlsMaster],
    ["/hls/720p.m3u8", media.files.hls720p],
    ["/hls/1080p.m3u8", media.files.hls1080p],
    ["/hls/live-like.m3u8", media.files.hlsLiveLike],
  ]);

  const subtitleMap = new Map([
    ["/subs/en.vtt", { filePath: media.files.vttEn, contentType: "text/vtt; charset=utf-8" }],
    ["/subs/zh.vtt", { filePath: media.files.vttZh, contentType: "text/vtt; charset=utf-8" }],
    [
      "/subs/sample.srt",
      { filePath: media.files.srt, contentType: "application/x-subrip; charset=utf-8" },
    ],
  ]);

  let serverBaseUrl = "";

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", serverBaseUrl || `http://${host}`);
      const pathname = url.pathname;
      const method = (req.method || "GET").toUpperCase();

      requestLog.push({
        method,
        path: pathname,
        query: url.search,
        headers: {
          range: req.headers.range,
          "if-range": req.headers["if-range"],
          authorization: req.headers.authorization ? "[redacted]" : undefined,
        },
        timestamp: new Date().toISOString(),
      });

      if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
        sendJson(res, 200, { ok: true });
        return;
      }

      // 1. Media routes
      if ((method === "GET" || method === "HEAD") && staticMediaMap.has(pathname)) {
        const entry = staticMediaMap.get(pathname);
        const behavior = routeBehaviors.get(pathname) || {};
        if (behavior.failAfterBytes) {
          serveFailMidStream(req, res, entry.filePath, entry.contentType, behavior.failAfterBytes);
          return;
        }
        if (behavior.delayMs && behavior.delayMs > 0) {
          serveSlowFile(req, res, entry.filePath, entry.contentType, behavior.delayMs);
          return;
        }
        serveRangedFile(req, res, entry.filePath, entry.contentType, behavior);
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/media/slow-720p.mp4") {
        const behavior = routeBehaviors.get(pathname) || {};
        const queryDelay = Number.parseInt(url.searchParams.get("delayMs") || "", 10);
        const delayMs =
          Number.isFinite(queryDelay) && queryDelay > 0 ? queryDelay : behavior.delayMs || 150;
        serveSlowFile(req, res, media.files.mp4_720p, "video/mp4", delayMs);
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/media/fail-mid-stream.mp4") {
        const behavior = routeBehaviors.get(pathname) || {};
        serveFailMidStream(
          req,
          res,
          media.files.mp4_720p,
          "video/mp4",
          behavior.failAfterBytes || 16_384,
        );
        return;
      }

      // 2. HLS routes
      if ((method === "GET" || method === "HEAD") && hlsPlaylistMap.has(pathname)) {
        const filePath = hlsPlaylistMap.get(pathname);
        const content = fs.readFileSync(filePath, "utf8");
        sendText(
          res,
          200,
          content,
          "application/vnd.apple.mpegurl; charset=utf-8",
          method === "HEAD",
        );
        return;
      }

      const tsMatch = /^\/hls\/([a-zA-Z0-9_.-]+\.ts)$/.exec(pathname);
      if ((method === "GET" || method === "HEAD") && tsMatch) {
        const segPath = path.join(media.files.hlsDir, tsMatch[1]);
        if (!fs.existsSync(segPath)) {
          sendJson(res, 404, { error: "Segment not found" });
          return;
        }
        serveRangedFile(req, res, segPath, "video/mp2t", routeBehaviors.get(pathname));
        return;
      }

      // 3. Subtitle routes
      if ((method === "GET" || method === "HEAD") && subtitleMap.has(pathname)) {
        const entry = subtitleMap.get(pathname);
        const content = fs.readFileSync(entry.filePath, "utf8");
        sendText(res, 200, content, entry.contentType, method === "HEAD");
        return;
      }

      // 4. HTML5 watch pages
      if ((method === "GET" || method === "HEAD") && pathname === "/watch/with-subs") {
        const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Cinepull Fixture Video With Subtitles</title>
  <meta property="og:title" content="Cinepull Fixture Video With Subtitles">
  <meta property="og:description" content="Deterministic offline HTML5 video fixture with WebVTT tracks">
  <meta property="og:image" content="${serverBaseUrl}/media/thumb.jpg">
  <meta name="author" content="Cinepull Fixture Creator">
</head>
<body>
  <main>
    <h1>Cinepull Fixture Video With Subtitles</h1>
    <video controls poster="${serverBaseUrl}/media/thumb.jpg">
      <source src="${serverBaseUrl}/media/sample-720p.mp4" type="video/mp4">
      <track kind="subtitles" label="English" srclang="en" src="${serverBaseUrl}/subs/en.vtt" default>
      <track kind="subtitles" label="中文" srclang="zh-CN" src="${serverBaseUrl}/subs/zh.vtt">
    </video>
  </main>
</body>
</html>
`;
        sendText(res, 200, html, "text/html; charset=utf-8", method === "HEAD");
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/watch/no-subs") {
        const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Cinepull Fixture Video Without Subtitles</title>
  <meta property="og:title" content="Cinepull Fixture Video Without Subtitles">
  <meta property="og:image" content="${serverBaseUrl}/media/thumb.jpg">
  <meta name="author" content="Cinepull Fixture Creator">
</head>
<body>
  <main>
    <h1>Cinepull Fixture Video Without Subtitles</h1>
    <video controls poster="${serverBaseUrl}/media/thumb.jpg">
      <source src="${serverBaseUrl}/media/sample-720p.mp4" type="video/mp4">
    </video>
  </main>
</body>
</html>
`;
        sendText(res, 200, html, "text/html; charset=utf-8", method === "HEAD");
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/watch/redirect-safe") {
        res.writeHead(302, { Location: `${serverBaseUrl}/watch/with-subs` });
        res.end();
        return;
      }

      // 5. SSRF 302 traps
      if ((method === "GET" || method === "HEAD") && pathname === "/ssrf/redirect-loopback") {
        res.writeHead(302, { Location: "http://127.0.0.1:9/" });
        res.end();
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/ssrf/redirect-metadata") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/ssrf/redirect-tailscale") {
        res.writeHead(302, { Location: "http://100.64.0.1/" });
        res.end();
        return;
      }

      if ((method === "GET" || method === "HEAD") && pathname === "/ssrf/redirect-chain-6") {
        res.writeHead(302, { Location: `${serverBaseUrl}/ssrf/redirect-chain-hop/1` });
        res.end();
        return;
      }

      const hopMatch = /^\/ssrf\/redirect-chain-hop\/([1-5])$/.exec(pathname);
      if ((method === "GET" || method === "HEAD") && hopMatch) {
        const hop = Number.parseInt(hopMatch[1], 10);
        const nextLocation =
          hop < 5
            ? `${serverBaseUrl}/ssrf/redirect-chain-hop/${hop + 1}`
            : `${serverBaseUrl}/watch/with-subs`;
        res.writeHead(302, { Location: nextLocation });
        res.end();
        return;
      }

      // 6. Offline verification stubs
      if (method === "POST" && pathname === "/turnstile/siteverify") {
        const bodyBuf = await readBodyBuffer(req);
        const payload = parseStubPayload(req, bodyBuf);
        const token = String(payload.response ?? payload.token ?? "").trim();

        if (turnstileMode === "error-500") {
          sendJson(res, 500, { success: false, "error-codes": ["internal-error"] });
          return;
        }
        if (turnstileMode === "always-pass") {
          sendJson(res, 200, {
            success: true,
            challenge_ts: new Date().toISOString(),
            hostname: "127.0.0.1",
            "error-codes": [],
          });
          return;
        }
        if (turnstileMode === "always-fail") {
          sendJson(res, 200, { success: false, "error-codes": ["invalid-input-response"] });
          return;
        }

        if (token === "XXXX.DUMMY.TOKEN.XXXX") {
          sendJson(res, 200, {
            success: true,
            challenge_ts: new Date().toISOString(),
            hostname: "127.0.0.1",
            "error-codes": [],
          });
        } else {
          sendJson(res, 200, {
            success: false,
            "error-codes": ["invalid-input-response"],
          });
        }
        return;
      }

      if (method === "GET" && pathname === "/stub/github/user") {
        sendJson(res, 200, {
          id: 1001,
          login: "cinepull-tester",
          name: "Cinepull Tester",
          email: "tester@cinepull.local",
        });
        return;
      }

      const ghStarMatch = /^\/stub\/github\/user\/starred\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (method === "GET" && ghStarMatch) {
        const owner = decodeURIComponent(ghStarMatch[1]);
        const repo = decodeURIComponent(ghStarMatch[2]);
        const token = extractAuthToken(req);
        const starred =
          (token && githubStars.has(token) ? githubStars.get(token) : undefined) ??
          githubStars.get(`${owner}/${repo}`) ??
          githubStars.get("*") ??
          false;

        if (starred) {
          res.writeHead(204);
          res.end();
        } else {
          sendJson(res, 404, { message: "Not Found" });
        }
        return;
      }

      if (
        method === "POST" &&
        (pathname === "/stub/resend/sink" || pathname === "/stub/resend/emails")
      ) {
        const bodyBuf = await readBodyBuffer(req);
        const payload = parseStubPayload(req, bodyBuf);
        const record = {
          id: `email_${crypto.randomUUID()}`,
          to: payload.to ?? null,
          from: payload.from ?? null,
          subject: payload.subject ?? null,
          verificationUrl: extractVerificationUrl(payload),
          html: payload.html ?? null,
          text: payload.text ?? null,
          receivedAt: new Date().toISOString(),
        };
        emailSinks.push(record);
        sendJson(res, 200, { id: record.id, ok: true });
        return;
      }

      if (method === "GET" && pathname === "/stub/resend/emails") {
        sendJson(res, 200, { emails: [...emailSinks] });
        return;
      }

      if (method === "DELETE" && pathname === "/stub/resend/emails") {
        emailSinks = [];
        sendJson(res, 200, { cleared: true });
        return;
      }

      sendJson(res, 404, { error: "Not Found", path: pathname });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      } else if (!res.destroyed) {
        res.destroy();
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  serverBaseUrl = `http://${host}:${actualPort}`;

  return {
    baseUrl: serverBaseUrl,
    host,
    port: actualPort,
    media,
    async close() {
      for (const timer of activeSlowTimers) {
        clearTimeout(timer);
      }
      activeSlowTimers.clear();
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
    resetStubs() {
      emailSinks = [];
      githubStars = new Map([["*", false]]);
      turnstileMode = "standard";
      routeBehaviors = new Map();
      requestLog = [];
    },
    getEmailSinks() {
      return [...emailSinks];
    },
    clearEmailSinks() {
      emailSinks = [];
    },
    setGithubStarState(keyOrStar, starredMaybe) {
      if (typeof keyOrStar === "boolean") {
        githubStars.set("*", keyOrStar);
        return;
      }
      githubStars.set(String(keyOrStar || "*"), Boolean(starredMaybe));
    },
    setTurnstileMode(mode) {
      const allowed = new Set(["standard", "always-pass", "always-fail", "error-500"]);
      if (!allowed.has(mode)) {
        throw new Error(`Unsupported turnstile mode: ${String(mode)}`);
      }
      turnstileMode = mode;
    },
    setMediaRouteBehavior(pathname, behavior) {
      if (!behavior) {
        routeBehaviors.delete(pathname);
      } else {
        routeBehaviors.set(pathname, { ...behavior });
      }
    },
    getRequestLog() {
      return [...requestLog];
    },
    clearRequestLog() {
      requestLog = [];
    },
  };
}
