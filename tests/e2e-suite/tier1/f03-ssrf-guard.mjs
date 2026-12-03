import assert from "node:assert/strict";

import { getErrorCode } from "./_helpers.mjs";

export const feature = "F3";

export const tests = [
  {
    id: "T1-F03-01",
    feature,
    title: "Non-HTTP(S) schemes rejected before fetch or binary spawn",
    async run(ctx) {
      const client = ctx.http.createClient();
      const badUrls = [
        "file:///etc/passwd",
        "ftp://example.com/v.mp4",
        "gopher://127.0.0.1:6379/",
        "javascript:alert(1)",
      ];
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      for (const badUrl of badUrls) {
        const probeRes = await client.post("/api/probe", { url: badUrl, ...turnstile });
        assert.ok(
          probeRes.status === 400 || probeRes.status === 403,
          `Expected 400/403 for ${badUrl} on /api/probe, got ${probeRes.status}: ${probeRes.text}`,
        );
        assert.ok(
          ["SSRF_BLOCKED", "INVALID_URL"].includes(getErrorCode(probeRes)),
          `Expected SSRF_BLOCKED or INVALID_URL for ${badUrl}, got ${probeRes.text}`,
        );

        const txRes = await client.post("/api/transcript", { url: badUrl, ...turnstile });
        assert.ok(
          txRes.status === 400 || txRes.status === 403,
          `Expected 400/403 for ${badUrl} on /api/transcript, got ${txRes.status}: ${txRes.text}`,
        );

        const jobRes = await client.post("/api/jobs", {
          url: badUrl,
          mode: "video",
          quality: "720p",
          formatId: "best",
          ...turnstile,
        });
        assert.ok(
          jobRes.status === 400 || jobRes.status === 403,
          `Expected 400/403 for ${badUrl} on /api/jobs, got ${jobRes.status}: ${jobRes.text}`,
        );
      }
    },
  },
  {
    id: "T1-F03-02",
    feature,
    title: "Loopback/localhost/IPv6-mapped loopback blocked despite fixture allowlist",
    async run(ctx) {
      const client = ctx.http.createClient();
      const targets = [
        "http://127.0.0.1:9/",
        "http://localhost:3000/",
        "http://[::1]:3000/",
        "http://[::ffff:127.0.0.1]/",
      ];
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      for (const target of targets) {
        const res = await client.post("/api/probe", { url: target, ...turnstile });
        assert.equal(
          res.status,
          403,
          `Expected 403 SSRF_BLOCKED for ${target}, got ${res.status}: ${res.text}`,
        );
        assert.equal(
          getErrorCode(res),
          "SSRF_BLOCKED",
          `Expected code SSRF_BLOCKED for ${target}, got ${res.text}`,
        );
      }
    },
  },
  {
    id: "T1-F03-03",
    feature,
    title: "Cloud metadata (169.254.169.254) & Tailscale CGNAT (100.64.0.0/10) blocked",
    async run(ctx) {
      const client = ctx.http.createClient();
      const targets = ["http://169.254.169.254/latest/meta-data/", "http://100.64.0.1/"];
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      for (const target of targets) {
        const probeRes = await client.post("/api/probe", { url: target, ...turnstile });
        assert.equal(
          probeRes.status,
          403,
          `Expected 403 on /api/probe for ${target}, got ${probeRes.status}`,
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
          `Expected 403 on /api/jobs for ${target}, got ${jobRes.status}`,
        );
        assert.equal(getErrorCode(jobRes), "SSRF_BLOCKED");
      }
    },
  },
  {
    id: "T1-F03-04",
    feature,
    title: "RFC1918 IPv4 & IPv6 ULA/link-local private CIDRs blocked",
    async run(ctx) {
      const client = ctx.http.createClient();
      const targets = [
        "http://10.0.0.1/",
        "http://172.16.0.1/",
        "http://192.168.1.1/",
        "http://[fc00::1]/",
        "http://[fe80::1]/",
      ];
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      for (const target of targets) {
        const res = await client.post("/api/probe", { url: target, ...turnstile });
        assert.equal(res.status, 403, `Expected 403 for ${target}, got ${res.status}: ${res.text}`);
        assert.equal(getErrorCode(res), "SSRF_BLOCKED", `Expected SSRF_BLOCKED for ${target}`);
      }
    },
  },
  {
    id: "T1-F03-05",
    feature,
    title: "3xx redirect from allowlisted fixture origin to blocked IP is caught per-hop",
    async run(ctx) {
      const client = ctx.http.createClient();
      const trapPaths = [
        "/ssrf/redirect-loopback",
        "/ssrf/redirect-metadata",
        "/ssrf/redirect-tailscale",
      ];
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      for (const p of trapPaths) {
        const trapUrl = `${ctx.fixture.baseUrl}${p}`;
        const probeRes = await client.post("/api/probe", { url: trapUrl, ...turnstile });
        assert.equal(
          probeRes.status,
          403,
          `Expected 403 on /api/probe for trap ${p}, got ${probeRes.status}: ${probeRes.text}`,
        );
        assert.equal(getErrorCode(probeRes), "SSRF_BLOCKED");

        const txRes = await client.post("/api/transcript", { url: trapUrl, ...turnstile });
        assert.equal(
          txRes.status,
          403,
          `Expected 403 on /api/transcript for trap ${p}, got ${txRes.status}: ${txRes.text}`,
        );
        assert.equal(getErrorCode(txRes), "SSRF_BLOCKED");
      }
    },
  },
  {
    id: "T1-F03-06",
    feature,
    title: "Safe redirect (<= 5 hops) allowed vs 6-hop redirect chain blocked",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      const safeRes = await client.post("/api/probe", {
        url: `${ctx.fixture.baseUrl}/watch/redirect-safe`,
        ...turnstile,
      });
      assert.equal(
        safeRes.status,
        200,
        `Expected 200 for safe redirect, got ${safeRes.status}: ${safeRes.text}`,
      );
      assert.equal(
        safeRes.data?.canonicalUrl || safeRes.data?.cleanUrl,
        `${ctx.fixture.baseUrl}/watch/with-subs`,
        `Expected canonicalUrl to resolve to /watch/with-subs, got ${safeRes.data?.canonicalUrl || safeRes.data?.cleanUrl}`,
      );

      const chain6Res = await client.post("/api/probe", {
        url: `${ctx.fixture.baseUrl}/ssrf/redirect-chain-6`,
        ...turnstile,
      });
      assert.equal(
        chain6Res.status,
        403,
        `Expected 403 for 6-hop redirect chain, got ${chain6Res.status}: ${chain6Res.text}`,
      );
      assert.equal(getErrorCode(chain6Res), "SSRF_BLOCKED");
    },
  },
];
