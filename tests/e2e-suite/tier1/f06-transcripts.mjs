import assert from "node:assert/strict";

import { getErrorCode } from "./_helpers.mjs";

export const feature = "F6";

export const tests = [
  {
    id: "T1-F06-01",
    feature,
    title: "POST /api/transcript extracts Markdown from HTML5 /watch/with-subs",
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/watch/with-subs`,
        ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
      });
      assert.equal(
        res.status,
        200,
        `Expected 200 from /api/transcript, got ${res.status}: ${res.text}`,
      );
      assert.ok(typeof res.data?.title === "string" && res.data.title.length > 0, "Expected title");
      assert.ok(
        typeof res.data?.author === "string" && res.data.author.length > 0,
        "Expected author",
      );
      assert.ok(
        typeof res.data?.platform === "string" && res.data.platform.length > 0,
        "Expected platform",
      );
      assert.ok(
        typeof res.data?.language === "string" && res.data.language.length > 0,
        "Expected language",
      );
      assert.ok(
        res.data?.durationSec === null || typeof res.data?.durationSec === "number",
        `Expected numeric or null durationSec, got ${String(res.data?.durationSec)}`,
      );
      assert.ok(
        typeof res.data?.markdown === "string" && res.data.markdown.length > 0,
        "Expected non-empty markdown",
      );
      assert.ok(!res.data.markdown.includes("WEBVTT"), "Markdown output must strip WEBVTT header");
      assert.ok(
        res.data.markdown.includes("Cinepull deterministic test fixture") ||
          res.data.markdown.includes("离线确定性测试样例"),
        `Expected caption cue text in markdown, got: ${res.data.markdown}`,
      );
    },
  },
  {
    id: "T1-F06-02",
    feature,
    title: "POST /api/transcript parses direct .vtt (/subs/en.vtt) and .srt (/subs/sample.srt)",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};

      const vttRes = await client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/subs/en.vtt`,
        ...turnstile,
      });
      assert.equal(
        vttRes.status,
        200,
        `Expected 200 for en.vtt, got ${vttRes.status}: ${vttRes.text}`,
      );
      assert.ok(
        vttRes.data?.markdown?.includes("Welcome to the Cinepull deterministic test fixture."),
        "Expected English VTT cue text in markdown",
      );
      assert.ok(
        !vttRes.data.markdown.includes("-->"),
        "Markdown must not contain raw WebVTT timing arrows",
      );

      const srtRes = await client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/subs/sample.srt`,
        ...turnstile,
      });
      assert.equal(
        srtRes.status,
        200,
        `Expected 200 for sample.srt, got ${srtRes.status}: ${srtRes.text}`,
      );
      assert.ok(
        srtRes.data?.markdown?.includes("SRT-to-Markdown conversion"),
        "Expected SRT cue text in markdown",
      );
      assert.ok(
        !srtRes.data.markdown.includes("-->"),
        "Markdown must not contain raw SRT timing arrows",
      );
    },
  },
  {
    id: "T1-F06-03",
    feature,
    title: 'Language parameter lang: "zh-CN" selects Chinese subtitle track',
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/watch/with-subs`,
        lang: "zh-CN",
        ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
      });
      assert.equal(res.status, 200, `Expected 200 for lang=zh-CN, got ${res.status}: ${res.text}`);
      assert.ok(
        String(res.data?.language || "")
          .toLowerCase()
          .startsWith("zh"),
        `Expected Chinese language code, got ${res.data?.language}`,
      );
      assert.ok(
        res.data?.markdown?.includes("欢迎使用 Cinepull"),
        `Expected Chinese subtitle text in markdown, got: ${res.data?.markdown}`,
      );
    },
  },
  {
    id: "T1-F06-04",
    feature,
    title: 'format: "srt" returns valid SRT output',
    async run(ctx) {
      const client = ctx.http.createClient();
      const res = await client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/watch/with-subs`,
        format: "srt",
        ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
      });
      assert.equal(res.status, 200, `Expected 200 for format=srt, got ${res.status}: ${res.text}`);
      assert.ok(
        typeof res.data?.srt === "string" && res.data.srt.length > 0,
        "Expected non-empty srt field",
      );
      assert.match(
        res.data.srt,
        /\d+\r?\n\d{2}:\d{2}:\d{2},\d{3}\s+-->\s+\d{2}:\d{2}:\d{2},\d{3}/,
        `Invalid SRT timestamp formatting: ${res.data.srt}`,
      );
    },
  },
  {
    id: "T1-F06-05",
    feature,
    title: "POST /api/transcript is 0 credits and returns 404 NO_SUBTITLES when absent",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 10 });
      const beforeBal = await ctx.db.getUserCreditBalance(user.userId);

      const okRes = await user.client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/watch/with-subs`,
      });
      assert.equal(
        okRes.status,
        200,
        `Expected 200 for signed-in transcript, got ${okRes.status}: ${okRes.text}`,
      );

      const afterBal = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(afterBal.balance, beforeBal.balance, "Transcript must not debit any credits");
      const ledgerRows = await ctx.db.getCreditLedger({ userId: user.userId });
      assert.equal(
        ledgerRows.filter((r) => Number(r.delta) < 0).length,
        0,
        "Transcript must create 0 negative credit_ledger rows",
      );

      const noSubsRes = await user.client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/watch/no-subs`,
      });
      assert.equal(
        noSubsRes.status,
        404,
        `Expected 404 for /watch/no-subs, got ${noSubsRes.status}: ${noSubsRes.text}`,
      );
      assert.equal(
        getErrorCode(noSubsRes),
        "NO_SUBTITLES",
        `Expected NO_SUBTITLES error code, got ${noSubsRes.text}`,
      );
    },
  },
];
