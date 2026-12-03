import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { getErrorCode, isJobCreatedStatus } from "./_helpers.mjs";

export const feature = "F5";

async function runJobToDownload(ctx, client, { url, mode, quality, formatId, isGuest = true }) {
  const turnstile =
    isGuest && ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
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
    downloadUrl = sse.events.find((e) => e.event === "completed")?.data?.downloadUrl;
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
    id: "T2-F05-01",
    feature,
    title: "Malformed JSON, wrong types, empty body & >16KB URL on POST /api/probe",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      const malformedRes = await client.request("/api/probe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad-json",
      });
      assert.equal(
        malformedRes.status,
        400,
        `Expected 400 for malformed JSON, got ${malformedRes.status}: ${malformedRes.text}`,
      );
      assert.ok(!malformedRes.text.includes("at "), "Malformed JSON error leaked stack trace");

      const invalidBodies = [
        {},
        { url: 12345 },
        { url: "no url here" },
        { url: `https://example.com/${"a".repeat(16500)}` },
      ];

      for (const body of invalidBodies) {
        const res = await client.post("/api/probe", { ...body, ...turnstile });
        assert.equal(
          res.status,
          400,
          `Expected 400 for body=${JSON.stringify(body).slice(0, 80)}, got ${res.status}: ${res.text}`,
        );
        assert.ok(getErrorCode(res), `Expected structured JSON error, got ${res.text}`);
        assert.ok(!res.text.includes("at "), "Error response must not include stack traces");
      }
    },
  },
  {
    id: "T2-F05-02",
    feature,
    title: "Non-media endpoints and /watch/no-subs empty subtitle options",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      for (const p of ["/health", "/non-existent-404"]) {
        const res = await client.post("/api/probe", {
          url: `${ctx.fixture.baseUrl}${p}`,
          ...turnstile,
        });
        assert.ok(
          res.status === 422 || res.status === 502 || res.status === 404,
          `Expected 422/502/404 probing ${p}, got ${res.status}: ${res.text}`,
        );
        assert.ok(getErrorCode(res), `Expected structured JSON error, got ${res.text}`);
      }

      const noSubsRes = await client.post("/api/probe", {
        url: `${ctx.fixture.baseUrl}/watch/no-subs`,
        ...turnstile,
      });
      assert.equal(
        noSubsRes.status,
        200,
        `Expected 200 probing /watch/no-subs, got ${noSubsRes.status}: ${noSubsRes.text}`,
      );
      assert.ok(
        Array.isArray(noSubsRes.data?.options?.video) && noSubsRes.data.options.video.length > 0,
        "Expected non-empty options.video",
      );
      assert.ok(
        Array.isArray(noSubsRes.data?.options?.text) && noSubsRes.data.options.text.length === 0,
        `Expected options.text.length === 0 for /watch/no-subs, got ${JSON.stringify(noSubsRes.data?.options?.text)}`,
      );
    },
  },
  {
    id: "T2-F05-03",
    feature,
    title: "Safe redirect /watch/redirect-safe end-to-end probe -> download -> ffprobe",
    async run(ctx) {
      let client;
      let isGuest = true;
      if (ctx.publicMode) {
        const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
        client = user.client;
        isGuest = false;
      } else {
        client = ctx.http.createClient();
      }
      const turnstile =
        isGuest && ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const redirectUrl = `${ctx.fixture.baseUrl}/watch/redirect-safe?t2_redir=${Date.now()}`;

      const probeRes = await client.post("/api/probe", { url: redirectUrl, ...turnstile });
      assert.equal(
        probeRes.status,
        200,
        `Expected 200 probing /watch/redirect-safe, got ${probeRes.status}: ${probeRes.text}`,
      );
      assert.ok(
        String(probeRes.data?.cleanUrl || "").startsWith(`${ctx.fixture.baseUrl}/watch/with-subs`),
        `Expected cleanUrl to resolve to /watch/with-subs, got ${probeRes.data?.cleanUrl}`,
      );

      const firstOpt = probeRes.data?.options?.video?.[0];
      const formatId = firstOpt?.id || firstOpt?.formatId || "720p_mp4";
      const result = await runJobToDownload(ctx, client, {
        url: redirectUrl,
        mode: "video",
        quality: "720p",
        formatId,
        isGuest,
      });

      const scratchDir = path.join(ctx.env.dataTmpDir, "t2-f05-scratch");
      fs.mkdirSync(scratchDir, { recursive: true });
      const tmpFile = path.join(scratchDir, `t2-f05-03-${Date.now()}.mp4`);
      try {
        fs.writeFileSync(tmpFile, result.buffer);
        const ff = await ctx.helpers.probeMediaFile(tmpFile);
        const vStream = ff.streams.find((s) => s.codec_type === "video");
        const aStream = ff.streams.find((s) => s.codec_type === "audio");
        assert.ok(vStream, "Missing video stream");
        assert.equal(vStream.width, 1280);
        assert.equal(vStream.height, 720);
        assert.equal(vStream.codec_name, "h264");
        assert.ok(aStream, "Missing audio stream");
        assert.equal(aStream.codec_name, "aac");
      } finally {
        fs.rmSync(tmpFile, { force: true });
        await client
          .del(`/api/jobs/${result.jobId}`, { jobToken: result.jobToken })
          .catch(() => {});
      }
    },
  },
  {
    id: "T2-F05-04",
    feature,
    title: "Invalid mode, quality, and formatId combinations rejected with 400",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const url = `${ctx.fixture.baseUrl}/media/sample-720p.mp4`;

      const beforeJobs = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      const countBefore = Number(beforeJobs[0]?.cnt ?? 0);

      const badBodies = [
        { url, mode: "invalid", quality: "720p", formatId: "best" },
        { url, mode: "video", quality: "8k", formatId: "best" },
        { url, mode: "video", quality: "", formatId: "best" },
        { url, mode: "video", quality: "720p", formatId: "" },
      ];

      for (const body of badBodies) {
        const res = await client.post("/api/jobs", { ...body, ...turnstile });
        assert.equal(
          res.status,
          400,
          `Expected 400 for ${JSON.stringify(body)}, got ${res.status}: ${res.text}`,
        );
      }

      const afterJobs = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      assert.equal(Number(afterJobs[0]?.cnt ?? 0), countBefore, "Invalid jobs must insert 0 rows");
    },
  },
  {
    id: "T2-F05-05",
    feature,
    title: "Multi-variant HLS 1080p resolution fidelity (1920x1080)",
    async run(ctx) {
      let client;
      if (ctx.publicMode) {
        const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
        client = user.client;
      } else {
        client = ctx.http.createClient();
      }

      const hlsUrl = `${ctx.fixture.baseUrl}/hls/master.m3u8?t2_1080=${Date.now()}`;
      const probeRes = await client.post("/api/probe", { url: hlsUrl });
      assert.equal(probeRes.status, 200, `Probe failed: ${probeRes.status} ${probeRes.text}`);

      const opt1080 = (probeRes.data?.options?.video || []).find((o) =>
        String(o.id || o.quality || o.name)
          .toLowerCase()
          .includes("1080"),
      );
      assert.ok(
        opt1080,
        `Expected 1080p option in master.m3u8 probe, got ${JSON.stringify(probeRes.data?.options?.video)}`,
      );

      const result = await runJobToDownload(ctx, client, {
        url: hlsUrl,
        mode: "video",
        quality: "1080p",
        formatId: opt1080.id || opt1080.formatId || "1080p_mp4",
        isGuest: !ctx.publicMode,
      });

      const scratchDir = path.join(ctx.env.dataTmpDir, "t2-f05-scratch");
      fs.mkdirSync(scratchDir, { recursive: true });
      const tmpFile = path.join(scratchDir, `t2-f05-05-${Date.now()}.mp4`);
      try {
        fs.writeFileSync(tmpFile, result.buffer);
        const ff = await ctx.helpers.probeMediaFile(tmpFile);
        const vStream = ff.streams.find((s) => s.codec_type === "video");
        const aStream = ff.streams.find((s) => s.codec_type === "audio");
        assert.ok(vStream, "Missing video stream");
        assert.equal(vStream.width, 1920, `Expected width 1920, got ${vStream.width}`);
        assert.equal(vStream.height, 1080, `Expected height 1080, got ${vStream.height}`);
        assert.ok(aStream, "Missing audio stream");
      } finally {
        fs.rmSync(tmpFile, { force: true });
        await client
          .del(`/api/jobs/${result.jobId}`, { jobToken: result.jobToken })
          .catch(() => {});
      }
    },
  },
  {
    id: "T2-F05-06",
    feature,
    title: "Live-like HLS without #EXT-X-ENDLIST (/hls/live-like.m3u8) download and ffprobe",
    async run(ctx) {
      let client;
      let isGuest = true;
      if (ctx.publicMode) {
        const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
        client = user.client;
        isGuest = false;
      } else {
        client = ctx.http.createClient();
      }
      const turnstile =
        isGuest && ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const liveUrl = `${ctx.fixture.baseUrl}/hls/live-like.m3u8?t2_live=${Date.now()}`;

      const probeRes = await client.post("/api/probe", { url: liveUrl, ...turnstile });
      assert.equal(
        probeRes.status,
        200,
        `Probe failed on live-like.m3u8: ${probeRes.status} ${probeRes.text}`,
      );
      const opt720 =
        probeRes.data?.options?.video?.find((o) =>
          String(o.id || o.quality || o.name)
            .toLowerCase()
            .includes("720"),
        ) || probeRes.data?.options?.video?.[0];
      const formatId = opt720?.id || opt720?.formatId || "720p_mp4";

      const result = await runJobToDownload(ctx, client, {
        url: liveUrl,
        mode: "video",
        quality: "720p",
        formatId,
        isGuest,
      });

      const scratchDir = path.join(ctx.env.dataTmpDir, "t2-f05-scratch");
      fs.mkdirSync(scratchDir, { recursive: true });
      const tmpFile = path.join(scratchDir, `t2-f05-06-${Date.now()}.mp4`);
      try {
        fs.writeFileSync(tmpFile, result.buffer);
        const ff = await ctx.helpers.probeMediaFile(tmpFile);
        const vStream = ff.streams.find((s) => s.codec_type === "video");
        const aStream = ff.streams.find((s) => s.codec_type === "audio");
        assert.ok(vStream && vStream.codec_name === "h264", "Expected h264 video stream");
        assert.ok(aStream && aStream.codec_name === "aac", "Expected aac audio stream");
        assert.ok(Number(ff.format?.duration || 0) > 0, "Expected duration > 0");
      } finally {
        fs.rmSync(tmpFile, { force: true });
        await client
          .del(`/api/jobs/${result.jobId}`, { jobToken: result.jobToken })
          .catch(() => {});
      }
    },
  },
];
