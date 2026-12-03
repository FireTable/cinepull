import assert from "node:assert/strict";

import { getErrorCode } from "./_helpers.mjs";

export const feature = "F3";

export const tests = [
  {
    id: "T2-F03-01",
    feature,
    title: "127.0.0.1 non-allowlisted ports, wrong scheme on fixture port, and 0.0.0.0 blocked",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const targets = [
        `http://127.0.0.1:${ctx.fixture.port + 1}/`,
        "http://127.0.0.1:80/",
        `https://127.0.0.1:${ctx.fixture.port}/media/sample-720p.mp4`,
        `http://0.0.0.0:${ctx.fixture.port}/`,
        "http://0.0.0.0/",
      ];

      const beforeJobs = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      const countBefore = Number(beforeJobs[0]?.cnt ?? 0);

      for (const target of targets) {
        const probeRes = await client.post("/api/probe", { url: target, ...turnstile });
        assert.equal(
          probeRes.status,
          403,
          `Expected 403 on /api/probe for ${target}, got ${probeRes.status}: ${probeRes.text}`,
        );
        assert.equal(getErrorCode(probeRes), "SSRF_BLOCKED");

        const txRes = await client.post("/api/transcript", { url: target, ...turnstile });
        assert.equal(
          txRes.status,
          403,
          `Expected 403 on /api/transcript for ${target}, got ${txRes.status}: ${txRes.text}`,
        );
        assert.equal(getErrorCode(txRes), "SSRF_BLOCKED");

        const jobRes = await client.post("/api/jobs", {
          url: target,
          mode: "video",
          quality: "720p",
          formatId: "best",
          ...turnstile,
        });
        assert.equal(
          jobRes.status,
          403,
          `Expected 403 on /api/jobs for ${target}, got ${jobRes.status}: ${jobRes.text}`,
        );
        assert.equal(getErrorCode(jobRes), "SSRF_BLOCKED");
      }

      const afterJobs = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      assert.equal(Number(afterJobs[0]?.cnt ?? 0), countBefore, "Blocked URLs must create 0 jobs");
    },
  },
  {
    id: "T2-F03-02",
    feature,
    title: "Hex IPv4-mapped IPv6 (::ffff:...) and special IPv6 ranges blocked",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const targets = [
        "http://[::ffff:7f00:1]/",
        "http://[::ffff:a9fe:a9fe]/",
        "http://[::ffff:6440:1]/",
        "http://[::]/",
        "http://[fd12:3456::1]/",
        "http://[ff02::1]/",
        "http://[100::1]/",
      ];

      for (const target of targets) {
        const probeRes = await client.post("/api/probe", { url: target, ...turnstile });
        assert.equal(
          probeRes.status,
          403,
          `Expected 403 on /api/probe for ${target}, got ${probeRes.status}: ${probeRes.text}`,
        );
        assert.equal(getErrorCode(probeRes), "SSRF_BLOCKED");

        const jobRes = await client.post("/api/jobs", {
          url: target,
          mode: "video",
          quality: "720p",
          formatId: "best",
          ...turnstile,
        });
        assert.equal(
          jobRes.status,
          403,
          `Expected 403 on /api/jobs for ${target}, got ${jobRes.status}: ${jobRes.text}`,
        );
        assert.equal(getErrorCode(jobRes), "SSRF_BLOCKED");
      }
    },
  },
  {
    id: "T2-F03-03",
    feature,
    title: "Tailscale CGNAT (100.64.0.0/10) edges and reserved IPv4 CIDRs blocked",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const targets = [
        "http://100.64.0.0/",
        "http://100.127.255.255/",
        "http://172.31.255.254/",
        "http://169.254.0.1/",
        "http://192.0.2.1/",
        "http://198.18.0.1/",
        "http://224.0.0.1/",
        "http://240.0.0.1/",
      ];

      for (const target of targets) {
        const res = await client.post("/api/probe", { url: target, ...turnstile });
        assert.equal(
          res.status,
          403,
          `Expected 403 SSRF_BLOCKED for ${target}, got ${res.status}: ${res.text}`,
        );
        assert.equal(getErrorCode(res), "SSRF_BLOCKED");
      }
    },
  },
  {
    id: "T2-F03-04",
    feature,
    title: "Embedded user:pass@ credentials and .localhost/.local/.internal hostnames blocked",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const targets = [
        "https://user:pass@example.com/v.mp4",
        `http://user:pass@127.0.0.1:${ctx.fixture.port}/media/sample-720p.mp4`,
        "http://sub.localhost/",
        "http://metadata.google.internal/",
        "http://nas.local/",
        "http://localhost./",
      ];

      for (const target of targets) {
        const probeRes = await client.post("/api/probe", { url: target, ...turnstile });
        assert.equal(
          probeRes.status,
          403,
          `Expected 403 on /api/probe for ${target}, got ${probeRes.status}: ${probeRes.text}`,
        );
        assert.equal(getErrorCode(probeRes), "SSRF_BLOCKED");

        const txRes = await client.post("/api/transcript", { url: target, ...turnstile });
        assert.equal(
          txRes.status,
          403,
          `Expected 403 on /api/transcript for ${target}, got ${txRes.status}: ${txRes.text}`,
        );
        assert.equal(getErrorCode(txRes), "SSRF_BLOCKED");
      }
    },
  },
  {
    id: "T2-F03-05",
    feature,
    title: "Multi-hop SSRF traps and 6-hop chain enforced uniformly on /api/jobs & /api/transcript",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const trapUrls = [
        `${ctx.fixture.baseUrl}/ssrf/redirect-loopback`,
        `${ctx.fixture.baseUrl}/ssrf/redirect-metadata`,
        `${ctx.fixture.baseUrl}/ssrf/redirect-tailscale`,
        `${ctx.fixture.baseUrl}/ssrf/redirect-chain-6`,
      ];

      const beforeJobs = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      const countBefore = Number(beforeJobs[0]?.cnt ?? 0);

      for (const trapUrl of trapUrls) {
        const jobRes = await client.post("/api/jobs", {
          url: trapUrl,
          mode: "video",
          quality: "720p",
          formatId: "best",
          ...turnstile,
        });
        assert.equal(
          jobRes.status,
          403,
          `Expected 403 on /api/jobs for ${trapUrl}, got ${jobRes.status}: ${jobRes.text}`,
        );
        assert.equal(getErrorCode(jobRes), "SSRF_BLOCKED");
      }

      const txChain6 = await client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/ssrf/redirect-chain-6`,
        ...turnstile,
      });
      assert.equal(
        txChain6.status,
        403,
        `Expected 403 on /api/transcript for 6-hop redirect, got ${txChain6.status}: ${txChain6.text}`,
      );
      assert.equal(getErrorCode(txChain6), "SSRF_BLOCKED");

      const afterJobs = await ctx.db.queryJson('SELECT count(*)::int AS cnt FROM "jobs"');
      assert.equal(Number(afterJobs[0]?.cnt ?? 0), countBefore, "SSRF traps must insert 0 DB jobs");
    },
  },
  {
    id: "T2-F03-06",
    feature,
    title: "IPv4 integer/hex/octal/short loopback obfuscation blocked",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const targets = [
        "http://2130706433/",
        "http://0x7f000001/",
        "http://0177.0.0.1/",
        "http://127.1/",
      ];

      for (const target of targets) {
        const res = await client.post("/api/probe", { url: target, ...turnstile });
        assert.equal(
          res.status,
          403,
          `Expected 403 SSRF_BLOCKED for obfuscated loopback ${target}, got ${res.status}: ${res.text}`,
        );
        assert.equal(getErrorCode(res), "SSRF_BLOCKED");
      }
    },
  },
];
