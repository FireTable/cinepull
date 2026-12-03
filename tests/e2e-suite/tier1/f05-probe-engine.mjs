import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { getErrorCode, isJobCreatedStatus, resetGuestQuotaForTest } from "./_helpers.mjs";

export const feature = "F5";

async function runJobToDownload(ctx, client, { url, mode, quality, formatId }) {
  const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
  const jobRes = await client.post("/api/jobs", {
    url,
    mode,
    quality,
    formatId,
    ...turnstile,
  });
  assert.ok(
    isJobCreatedStatus(jobRes.status),
    `Expected 200/201/202 creating ${mode}/${quality} job, got ${jobRes.status}: ${jobRes.text}`,
  );
  const { jobId, jobToken, eventsUrl, downloadUrl: initialDownloadUrl } = jobRes.data;

  let downloadUrl = initialDownloadUrl;
  if (!downloadUrl) {
    const ssePath =
      eventsUrl ||
      `/api/jobs/${jobId}/events${jobToken ? `?jobToken=${encodeURIComponent(jobToken)}` : ""}`;
    const sse = await client.streamSse(ssePath, {
      jobToken,
      timeoutMs: 30_000,
      stopOnEventTypes: ["completed", "failed"],
    });
    const failed = sse.events.find((e) => e.event === "failed");
    assert.equal(failed, undefined, `Job ${jobId} failed via SSE: ${JSON.stringify(failed?.data)}`);
    const completed = sse.events.find((e) => e.event === "completed");
    downloadUrl = completed?.data?.downloadUrl;
  }

  if (!downloadUrl) {
    const statusRes = await client.get(`/api/jobs/${jobId}`, { jobToken });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.data?.status, "completed");
    downloadUrl = statusRes.data?.downloadUrl;
  }
  assert.ok(downloadUrl, `Missing downloadUrl for job ${jobId}`);

  const dl = await client.downloadRange(downloadUrl);
  assert.equal(dl.status, 200, `Expected 200 downloading ${downloadUrl}, got ${dl.status}`);
  assert.ok(dl.buffer.length > 0, "Downloaded artifact must be non-empty");
  return { jobId, jobToken, buffer: dl.buffer };
}

export const tests = [
  {
    id: "T1-F05-01",
    feature,
    title: "POST /api/probe on HTML5 watch page /watch/with-subs returns normalized schema",
    async run(ctx) {
      const client = ctx.http.createClient();
      const targetUrl = `${ctx.fixture.baseUrl}/watch/with-subs`;
      const res = await client.post("/api/probe", {
        url: targetUrl,
        ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
      });
      assert.equal(res.status, 200, `Expected 200, got ${res.status}: ${res.text}`);
      const d = res.data;
      assert.equal(d?.cleanUrl, targetUrl);
      assert.ok(
        typeof d?.platform === "string" && d.platform.length > 0,
        "platform must be non-empty",
      );
      assert.ok(typeof d?.title === "string" && d.title.length > 0, "title must be non-empty");
      assert.ok(typeof d?.author === "string" && d.author.length > 0, "author must be non-empty");
      assert.ok(
        d?.durationSec === null || (typeof d?.durationSec === "number" && d.durationSec >= 0),
        `Expected numeric or null durationSec, got ${d?.durationSec}`,
      );
      assert.ok(
        typeof d?.durationLabel === "string" && /^\d{1,2}:\d{2}/.test(d.durationLabel),
        `Unexpected durationLabel: ${d?.durationLabel}`,
      );
      assert.ok(
        d?.thumbnailUrl === null ||
          (typeof d?.thumbnailUrl === "string" && d.thumbnailUrl.length > 0),
        `Unexpected thumbnailUrl: ${String(d?.thumbnailUrl)}`,
      );
      assert.ok(
        Array.isArray(d?.options?.video) && d.options.video.length > 0,
        "options.video must be non-empty",
      );
      assert.ok(
        Array.isArray(d?.options?.audio) && d.options.audio.length > 0,
        "options.audio must be non-empty",
      );
      assert.ok(
        Array.isArray(d?.options?.text) && d.options.text.length > 0,
        "options.text must be non-empty",
      );

      for (const opt of [...d.options.video, ...d.options.audio, ...d.options.text]) {
        assert.ok(
          typeof (opt.id || opt.formatId) === "string" && (opt.id || opt.formatId).length > 0,
          "option.id/formatId required",
        );
        assert.ok(typeof opt.name === "string" && opt.name.length > 0, "option.name required");
        assert.ok(
          typeof (opt.quality || opt.id) === "string" && (opt.quality || opt.id).length > 0,
          "option.quality/id required",
        );
        assert.ok(typeof opt.size === "string" && opt.size.length > 0, "option.size required");
        assert.equal(typeof opt.cost, "number", "option.cost must be numeric");
      }
      assert.ok(d?.userLimits && typeof d.userLimits === "object", "userLimits object expected");
    },
  },
  {
    id: "T1-F05-02",
    feature,
    title: "POST /api/probe on multi-variant HLS /hls/master.m3u8 enumerates quality tiers",
    async run(ctx) {
      const client = ctx.http.createClient();
      const targetUrl = `${ctx.fixture.baseUrl}/hls/master.m3u8`;
      const res = await client.post("/api/probe", {
        url: targetUrl,
        ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
      });
      assert.equal(res.status, 200, `Expected 200 on HLS probe, got ${res.status}: ${res.text}`);
      const videoQualities = (res.data?.options?.video || []).map((o) =>
        String(o.id || o.quality || o.name).toLowerCase(),
      );
      assert.ok(
        videoQualities.some((q) => q.includes("1080")),
        `Expected 1080p option in HLS probe, got ${JSON.stringify(videoQualities)}`,
      );
      assert.ok(
        videoQualities.some((q) => q.includes("720")),
        `Expected 720p option in HLS probe, got ${JSON.stringify(videoQualities)}`,
      );
      assert.ok(
        Array.isArray(res.data?.options?.audio) && res.data.options.audio.length > 0,
        "Expected non-empty audio options for HLS stream",
      );
    },
  },
  {
    id: "T1-F05-03",
    feature,
    title: "Direct MP4 download job completes and passes ffprobe validation",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      const mediaUrl = `${ctx.fixture.baseUrl}/media/sample-720p.mp4?f05_mp4=${Date.now()}`;
      const scratchDir = path.join(ctx.env.projectRoot, ".data-tmp", "tier1-scratch");
      fs.mkdirSync(scratchDir, { recursive: true });
      const tmpFile = path.join(scratchDir, `cinepull-t1-f05-03-${Date.now()}.mp4`);
      let result = null;
      try {
        const probeRes = await client.post("/api/probe", {
          url: mediaUrl,
          ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
        });
        assert.equal(probeRes.status, 200);
        const firstOpt = probeRes.data?.options?.video?.[0];
        const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";

        result = await runJobToDownload(ctx, client, {
          url: mediaUrl,
          mode: "video",
          quality: "720p",
          formatId,
        });

        fs.writeFileSync(tmpFile, result.buffer);
        const ff = await ctx.helpers.probeMediaFile(tmpFile);
        const vStream = ff.streams.find((s) => s.codec_type === "video");
        const aStream = ff.streams.find((s) => s.codec_type === "audio");
        assert.ok(vStream, "Missing video stream in ffprobe output");
        assert.equal(vStream.height, 720, `Expected height 720, got ${vStream.height}`);
        assert.equal(vStream.codec_name, "h264", `Expected h264 codec, got ${vStream.codec_name}`);
        assert.ok(aStream, "Missing audio stream in ffprobe output");
      } finally {
        fs.rmSync(tmpFile, { force: true });
        if (result?.jobId) {
          await client
            .del(`/api/jobs/${result.jobId}`, { jobToken: result.jobToken })
            .catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F05-04",
    feature,
    title: "Multi-variant HLS (m3u8 + .ts) mux/merge completes and passes ffprobe",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      const hlsUrl = `${ctx.fixture.baseUrl}/hls/master.m3u8?f05_hls=${Date.now()}`;
      const scratchDir = path.join(ctx.env.projectRoot, ".data-tmp", "tier1-scratch");
      fs.mkdirSync(scratchDir, { recursive: true });
      const tmpFile = path.join(scratchDir, `cinepull-t1-f05-04-${Date.now()}.mp4`);
      let result = null;
      try {
        const probeRes = await client.post("/api/probe", {
          url: hlsUrl,
          ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
        });
        assert.equal(probeRes.status, 200);
        const opt720 =
          probeRes.data?.options?.video?.find((o) =>
            String(o.id || o.quality || o.name)
              .toLowerCase()
              .includes("720"),
          ) || probeRes.data?.options?.video?.[0];
        const formatId = opt720?.id || opt720?.formatId || "720p_mp4";

        result = await runJobToDownload(ctx, client, {
          url: hlsUrl,
          mode: "video",
          quality: "720p",
          formatId,
        });

        fs.writeFileSync(tmpFile, result.buffer);
        const ff = await ctx.helpers.probeMediaFile(tmpFile);
        const vStream = ff.streams.find((s) => s.codec_type === "video");
        const aStream = ff.streams.find((s) => s.codec_type === "audio");
        assert.ok(vStream && aStream, "Muxed HLS output must contain both video and audio streams");
        assert.ok(Number(ff.format?.duration || 0) > 0, "Muxed HLS container duration must be > 0");
      } finally {
        fs.rmSync(tmpFile, { force: true });
        if (result?.jobId) {
          await client
            .del(`/api/jobs/${result.jobId}`, { jobToken: result.jobToken })
            .catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F05-05",
    feature,
    title: "Audio-only job (mode: audio) produces valid audio file with 0 video streams",
    async run(ctx) {
      await resetGuestQuotaForTest(ctx);
      const client = ctx.http.createClient();
      const audioUrl = `${ctx.fixture.baseUrl}/media/audio-only.m4a?f05_audio=${Date.now()}`;
      const scratchDir = path.join(ctx.env.projectRoot, ".data-tmp", "tier1-scratch");
      fs.mkdirSync(scratchDir, { recursive: true });
      const tmpFile = path.join(scratchDir, `cinepull-t1-f05-05-${Date.now()}.m4a`);
      let result = null;
      try {
        const probeRes = await client.post("/api/probe", {
          url: audioUrl,
          ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
        });
        assert.equal(probeRes.status, 200);
        const firstAudio = probeRes.data?.options?.audio?.[0];
        const formatId = firstAudio?.id || firstAudio?.formatId || "m4a";

        result = await runJobToDownload(ctx, client, {
          url: audioUrl,
          mode: "audio",
          quality: "audio",
          formatId,
        });

        fs.writeFileSync(tmpFile, result.buffer);
        const ff = await ctx.helpers.probeMediaFile(tmpFile);
        assert.ok(
          ff.streams.some((s) => s.codec_type === "audio"),
          "Audio-only output missing audio stream",
        );
        assert.equal(
          ff.streams.some((s) => s.codec_type === "video"),
          false,
          "Audio-only output must have 0 video streams",
        );
      } finally {
        fs.rmSync(tmpFile, { force: true });
        if (result?.jobId) {
          await client
            .del(`/api/jobs/${result.jobId}`, { jobToken: result.jobToken })
            .catch(() => {});
        }
        await resetGuestQuotaForTest(ctx).catch(() => {});
      }
    },
  },
  {
    id: "T1-F05-06",
    feature,
    title: "Unreachable / non-media fixture URL returns structured 4xx/5xx error",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.post("/api/probe", {
        url: `${ctx.fixture.baseUrl}/non-existent-404-media`,
        ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
      });
      assert.ok(
        res.status === 422 || res.status === 502 || res.status === 404,
        `Expected structured 422/502/404 error, got ${res.status}: ${res.text}`,
      );
      assert.ok(getErrorCode(res), `Expected structured JSON error, got ${res.text}`);
      assert.ok(
        !res.text.includes("at processTicksAndRejections"),
        "Response must not expose stack traces",
      );
    },
  },
];
