import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { POST as createJobPost } from "@/app/api/jobs/route";
import { POST as probePost } from "@/app/api/probe/route";
import { POST as transcriptPost } from "@/app/api/transcript/route";
import { hasPlayableYtdlpPayload, isPlayableYtdlpFormat, probeMedia } from "@/lib/engine/probe";
import { MediaEngineError, normalizeQualityForMode } from "@/lib/engine/types";
import { buildJobSnapshotEvent } from "@/lib/jobs/events";
import { assertValidFormatId, SafeExecError } from "@/lib/security/exec";
import type { JobRow } from "@/lib/storage/manager";

describe("job quality & formatId validation", () => {
  it("normalizes valid quality aliases per mode and resolves defaults when omitted", () => {
    expect(normalizeQualityForMode("video")).toBe("720p_mp4");
    expect(normalizeQualityForMode("video", undefined)).toBe("720p_mp4");
    expect(normalizeQualityForMode("video", null)).toBe("720p_mp4");
    expect(normalizeQualityForMode("video", "720p")).toBe("720p_mp4");
    expect(normalizeQualityForMode("video", "720p_mp4")).toBe("720p_mp4");
    expect(normalizeQualityForMode("video", "1080p")).toBe("1080p_mp4");
    expect(normalizeQualityForMode("video", "1080p_mp4")).toBe("1080p_mp4");
    expect(normalizeQualityForMode("video", "4k")).toBe("4k_mp4");
    expect(normalizeQualityForMode("video", "2160p")).toBe("4k_mp4");
    expect(normalizeQualityForMode("video", "4k_mp4")).toBe("4k_mp4");

    expect(normalizeQualityForMode("audio")).toBe("m4a");
    expect(normalizeQualityForMode("audio", null)).toBe("m4a");
    expect(normalizeQualityForMode("audio", "audio")).toBe("m4a");
    expect(normalizeQualityForMode("audio", "m4a")).toBe("m4a");
    expect(normalizeQualityForMode("audio", "mp3")).toBe("mp3_320k");
    expect(normalizeQualityForMode("audio", "mp3_320k")).toBe("mp3_320k");

    expect(normalizeQualityForMode("text")).toBe("markdown");
    expect(normalizeQualityForMode("text", "md")).toBe("markdown");
    expect(normalizeQualityForMode("text", "markdown")).toBe("markdown");
    expect(normalizeQualityForMode("text", "srt")).toBe("srt");
  });

  it("rejects empty, unknown, and cross-mode qualities with 400 INVALID_QUALITY", () => {
    const invalidCases: Array<[Parameters<typeof normalizeQualityForMode>[0], string]> = [
      ["video", ""],
      ["video", "   "],
      ["video", "8k"],
      ["video", "m4a"],
      ["video", "audio"],
      ["audio", ""],
      ["audio", "720p"],
      ["audio", "4k_mp4"],
      ["text", ""],
      ["text", "mp3"],
      ["text", "720p_mp4"],
    ];

    for (const [mode, quality] of invalidCases) {
      expect(() => normalizeQualityForMode(mode, quality)).toThrow(MediaEngineError);
      try {
        normalizeQualityForMode(mode, quality);
      } catch (err) {
        expect(err).toMatchObject({ code: "INVALID_QUALITY", status: 400 });
      }
    }
  });

  it("validates formatId boundaries via assertValidFormatId", () => {
    expect(assertValidFormatId("best")).toBe("best");
    expect(assertValidFormatId("137+140")).toBe("137+140");
    expect(assertValidFormatId("a".repeat(64))).toBe("a".repeat(64));

    for (const bad of [
      "",
      "-f",
      ".hidden",
      "best.",
      "a..b",
      "a".repeat(65),
      "137\n--exec=id",
      "137; rm -rf /",
      "../../etc/passwd",
      "best$(id)",
      "a|cat",
      " best",
    ]) {
      expect(() => assertValidFormatId(bad)).toThrow(SafeExecError);
    }
  });

  it("rejects invalid formatId and invalid quality with 400 on POST /api/jobs without touching DB", async () => {
    for (const badFormatId of [
      "137; rm -rf /",
      "../../etc/passwd",
      "best$(id)",
      "a|cat",
      "",
      "-f",
      "137\n--exec=id",
    ]) {
      const res = await createJobPost(
        new Request("http://127.0.0.1:3000/api/jobs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: "https://example.com/watch?v=1",
            mode: "video",
            quality: "720p",
            formatId: badFormatId,
          }),
        }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("INVALID_FORMAT_ID");
    }

    for (const badPayload of [
      { url: "https://example.com/watch?v=1", mode: "video", quality: "8k", formatId: "best" },
      { url: "https://example.com/watch?v=1", mode: "video", quality: "", formatId: "best" },
      { url: "https://example.com/watch?v=1", mode: "audio", quality: "720p", formatId: "best" },
    ]) {
      const res = await createJobPost(
        new Request("http://127.0.0.1:3000/api/jobs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(badPayload),
        }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: { code?: string } };
      expect(body.error?.code).toBe("INVALID_QUALITY");
    }
  });

  it("includes refunded: true on buildJobSnapshotEvent for failed jobs only when refunded", () => {
    const now = new Date();
    const failedJob: JobRow = {
      id: "cpj_testrefund0001",
      userId: "user_1",
      apiKeyId: null,
      clientIpHash: "iphash",
      source: "web",
      platform: "direct",
      originalUrl: "https://example.com/video.mp4",
      canonicalUrl: "https://example.com/video.mp4",
      urlHash: "urlhash",
      title: "Test",
      author: "Tester",
      durationSec: 10,
      mode: "video",
      quality: "1080p_mp4",
      formatLabel: "1080p MP4",
      status: "failed",
      progressPct: 0,
      speedText: null,
      creditCost: 2,
      storageMode: "local",
      filePath: null,
      fileName: null,
      mimeType: null,
      fileSizeBytes: null,
      cacheHit: false,
      downloadCount: 0,
      maxDownloads: 3,
      activeStreams: 0,
      hmacNonce: "nonce",
      errorCode: "EXEC_FAILED",
      errorMessage: "Upstream failed",
      expiresAt: new Date(now.getTime() + 60_000),
      lastAccessedAt: now,
      deletedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const withRefund = buildJobSnapshotEvent(failedJob, { refunded: true });
    expect(withRefund).toMatchObject({
      type: "failed",
      jobId: failedJob.id,
      status: "failed",
      errorCode: "EXEC_FAILED",
      refunded: true,
    });

    const withoutRefund = buildJobSnapshotEvent(failedJob, { refunded: false });
    expect(withoutRefund.refunded).toBeUndefined();

    const defaultSnapshot = buildJobSnapshotEvent(failedJob);
    expect(defaultSnapshot.refunded).toBeUndefined();
  });

  it("rejects NUL/newline CLI flag injection and >16KB payloads on probe/jobs/transcript routes", async () => {
    for (const badUrl of [
      "https://example.com/sample.mp4\n--exec=id",
      "https://example.com/sample.mp4\0",
      "-o /tmp/x",
      "--exec=id",
    ]) {
      const probeRes = await probePost(
        new Request("http://127.0.0.1:3000/api/probe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: badUrl }),
        }),
      );
      expect(probeRes.status).toBe(400);

      const jobRes = await createJobPost(
        new Request("http://127.0.0.1:3000/api/jobs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: badUrl,
            mode: "video",
            quality: "720p",
            formatId: "best",
          }),
        }),
      );
      expect(jobRes.status).toBe(400);

      const txRes = await transcriptPost(
        new Request("http://127.0.0.1:3000/api/transcript", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: badUrl }),
        }),
      );
      expect(txRes.status).toBe(400);
    }

    const oversizedRes = await probePost(
      new Request("http://127.0.0.1:3000/api/probe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: `https://example.com/${"a".repeat(16500)}` }),
      }),
    );
    expect(oversizedRes.status).toBe(400);
    const oversizedBody = (await oversizedRes.json()) as { error?: { code?: string } };
    expect(oversizedBody.error?.code).toBe("INVALID_REQUEST");
  });

  it("rejects non-AV/storyboard formats while allowing generic HTML5 video formats in isPlayableYtdlpFormat", () => {
    expect(isPlayableYtdlpFormat({ ext: "mp4", vcodec: undefined, acodec: undefined })).toBe(true);
    expect(isPlayableYtdlpFormat({ ext: "m4a", acodec: "aac", vcodec: "none" })).toBe(true);
    expect(
      isPlayableYtdlpFormat({ ext: "webm", vcodec: "vp9", acodec: "none", height: 1080 }),
    ).toBe(true);

    expect(isPlayableYtdlpFormat({ ext: "mhtml", vcodec: "none", acodec: "none" })).toBe(false);
    expect(isPlayableYtdlpFormat({ ext: "jpg" })).toBe(false);
    expect(isPlayableYtdlpFormat({ ext: "vtt" })).toBe(false);
    expect(isPlayableYtdlpFormat({ ext: "mp4", vcodec: "none", acodec: "none" })).toBe(false);
    expect(isPlayableYtdlpFormat({ ext: "unknown_video", height: 720 })).toBe(false);
    expect(isPlayableYtdlpFormat({ vcodec: "images", acodec: "none" })).toBe(false);
    expect(isPlayableYtdlpFormat({ vcodec: "images" })).toBe(false);
  });

  it("rejects non-AV top-level metadata and storyboard-only payloads in hasPlayableYtdlpPayload", () => {
    expect(
      hasPlayableYtdlpPayload({
        extractor: "youtube",
        ext: "mhtml",
        formats: [{ vcodec: "images", acodec: "none" }],
      }),
    ).toBe(false);
    expect(
      hasPlayableYtdlpPayload({
        extractor: "youtube",
        ext: "mhtml",
        formats: [],
      }),
    ).toBe(false);
    expect(
      hasPlayableYtdlpPayload({
        extractor: "generic",
        ext: "webp",
        formats: [],
      }),
    ).toBe(false);
    expect(
      hasPlayableYtdlpPayload({
        extractor: "generic",
        ext: "mp4",
        video_ext: "unknown_video",
        formats: [],
      }),
    ).toBe(false);
    expect(
      hasPlayableYtdlpPayload({
        extractor: "youtube",
        formats: [{ vcodec: "images", acodec: "none" }],
      }),
    ).toBe(false);
    expect(
      hasPlayableYtdlpPayload({
        extractor: "generic",
        ext: "mp4",
        video_ext: "mp4",
        formats: [],
      }),
    ).toBe(true);
    expect(
      hasPlayableYtdlpPayload({
        extractor: "youtube",
        ext: "m4a",
        video_ext: "none",
        formats: [],
      }),
    ).toBe(true);
  });

  it("rejects non-generic storyboard+mp4-ext and ext=none/unknown_audio payloads, and excludes vcodec=images from maxHeight/size estimation", async () => {
    expect(
      hasPlayableYtdlpPayload({
        extractor: "youtube",
        ext: "mp4",
        formats: [{ vcodec: "images", acodec: "none" }],
      }),
    ).toBe(false);
    expect(
      hasPlayableYtdlpPayload({
        extractor: "youtube",
        ext: "none",
        formats: [],
      }),
    ).toBe(false);
    expect(
      hasPlayableYtdlpPayload({
        extractor: "youtube",
        ext: "unknown_audio",
        formats: [],
      }),
    ).toBe(false);
    expect(isPlayableYtdlpFormat({ ext: "none", height: 720 })).toBe(false);
    expect(isPlayableYtdlpFormat({ ext: "unknown_audio" })).toBe(false);

    // Mock yt-dlp binary on PATH and a local allowlisted HTML page
    const root = path.join(process.cwd(), ".data-tmp");
    await mkdir(root, { recursive: true });
    const shimDir = await mkdtemp(path.join(root, "ytdlp-shim-"));
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>ok</body></html>");
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as AddressInfo).port;

    try {
      const payload = JSON.stringify({
        extractor: "youtube",
        title: "Storyboard Filter Test",
        uploader: "Tester",
        duration: 30,
        formats: [
          {
            format_id: "22",
            ext: "mp4",
            vcodec: "avc1",
            acodec: "mp4a",
            height: 720,
            filesize: 5_000_000,
          },
          {
            format_id: "sb0",
            ext: "mhtml",
            vcodec: "images",
            acodec: "none",
            height: 2160,
            filesize: 99_000_000,
          },
        ],
      });
      const shimPath = path.join(shimDir, "yt-dlp");
      await writeFile(
        shimPath,
        `#!/bin/sh\nprintf '%s\\n' '${payload.replace(/'/g, "'\\''")}'\n`,
        "utf8",
      );
      await chmod(shimPath, 0o755);

      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("SSRF_TEST_ALLOW_ORIGINS", `http://127.0.0.1:${port}`);
      vi.stubEnv("PATH", `${shimDir}:${process.env.PATH ?? ""}`);

      const probed = await probeMedia({ url: `http://127.0.0.1:${port}/watch?v=sb` });
      expect(probed.options.video.map((o) => o.id)).toEqual(["720p_mp4"]);
      expect(probed.options.video[0]?.sizeBytes).toBe(5_000_000);
      expect(probed.options.video[0]?.codecLabel).toBe("H.264");
      expect(probed.codecSummary).toBe("H.264");
      expect(probed.options.audio[0]?.codecLabel).toBe("AAC");
    } finally {
      vi.unstubAllEnvs();
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await rm(shimDir, { recursive: true, force: true });
    }
  });

  it("estimates HLS variant sizes from bandwidth and duration and applies size-based credit pricing", async () => {
    const srv = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/master.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(
          [
            "#EXTM3U",
            "#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1920x1080",
            "1080p.m3u8",
            "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720",
            "720p.m3u8",
          ].join("\n"),
        );
        return;
      }
      if (reqUrl.pathname === "/1080p.m3u8" || reqUrl.pathname === "/720p.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end(["#EXTM3U", "#EXTINF:600.0,", "seg0.ts", "#EXT-X-ENDLIST"].join("\n"));
        return;
      }
      if (reqUrl.pathname === "/seg0.ts") {
        res.writeHead(200, { "content-type": "video/mp2t" });
        res.end(Buffer.alloc(16));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as AddressInfo).port;

    try {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("SSRF_TEST_ALLOW_ORIGINS", `http://127.0.0.1:${port}`);

      const probed = await probeMedia({ url: `http://127.0.0.1:${port}/master.m3u8` });
      // 1080p: 2,400,000 bps * 600s / 8 = 180,000,000 bytes (~171.7 MiB -> +1 surcharge -> 3 credits)
      const opt1080 = probed.options.video.find((o) => o.id === "1080p_mp4");
      const opt720 = probed.options.video.find((o) => o.id === "720p_mp4");
      // 720p: 800,000 bps * 600s / 8 = 60,000,000 bytes (~57.2 MiB -> +0 surcharge -> 1 credit)
      expect(opt1080?.sizeBytes).toBe(180_000_000);
      expect(opt1080?.cost).toBe(3);
      expect(opt720?.sizeBytes).toBe(60_000_000);
      expect(opt720?.cost).toBe(1);
      // Audio 600s: mp3 320k = 24 MB -> 1 credit
      expect(probed.options.audio.find((o) => o.id === "mp3_320k")?.sizeBytes).toBe(24_000_000);
      expect(probed.options.audio.find((o) => o.id === "mp3_320k")?.cost).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
