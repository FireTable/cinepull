import assert from "node:assert/strict";

import { getErrorCode } from "./_helpers.mjs";

export const feature = "F6";

export const tests = [
  {
    id: "T2-F06-01",
    feature,
    title: "/watch/no-subs 404 NO_SUBTITLES charges 0 credits and consumes 0 daily quota",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 5 });
      const beforeBal = await ctx.db.getUserCreditBalance(user.userId);
      const beforeSummary = await user.client.get("/api/account/summary");
      assert.equal(
        beforeSummary.status,
        200,
        `Expected 200 on summary, got ${beforeSummary.status}: ${beforeSummary.text}`,
      );
      const beforeDailyRemaining = beforeSummary.data?.dailyRemaining;

      const res = await user.client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/watch/no-subs`,
      });
      assert.equal(
        res.status,
        404,
        `Expected 404 NO_SUBTITLES for /watch/no-subs, got ${res.status}: ${res.text}`,
      );
      assert.equal(getErrorCode(res), "NO_SUBTITLES");

      const afterBal = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(afterBal.entryCount, beforeBal.entryCount, "No ledger rows may be written");
      assert.equal(afterBal.balance, beforeBal.balance, "Credit balance must remain unchanged");

      const afterSummary = await user.client.get("/api/account/summary");
      assert.equal(afterSummary.status, 200);
      assert.equal(afterSummary.data?.bonusCredits, 5, "bonusCredits must remain 5");
      assert.equal(
        afterSummary.data?.dailyRemaining,
        beforeDailyRemaining,
        "dailyRemaining must remain unchanged",
      );
    },
  },
  {
    id: "T2-F06-02",
    feature,
    title: "SSRF, INVALID_URL, and invalid format rejected on POST /api/transcript with 0 charge",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 3 });
      const beforeBal = await ctx.db.getUserCreditBalance(user.userId);

      const ssrfTargets = [
        "http://169.254.169.254/latest/meta-data/",
        "http://100.64.0.1/",
        `${ctx.fixture.baseUrl}/ssrf/redirect-chain-6`,
      ];
      for (const target of ssrfTargets) {
        const res = await user.client.post("/api/transcript", { url: target });
        assert.equal(
          res.status,
          403,
          `Expected 403 SSRF_BLOCKED for ${target}, got ${res.status}: ${res.text}`,
        );
        assert.equal(getErrorCode(res), "SSRF_BLOCKED");
      }

      for (const badUrl of ["", "just text", "file:///etc/passwd"]) {
        const res = await user.client.post("/api/transcript", { url: badUrl });
        assert.ok(
          res.status === 400 || res.status === 403,
          `Expected 400/403 for ${JSON.stringify(badUrl)}, got ${res.status}: ${res.text}`,
        );
      }

      const badFormatRes = await user.client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/watch/with-subs`,
        format: "pdf",
      });
      assert.equal(
        badFormatRes.status,
        400,
        `Expected 400 for format="pdf", got ${badFormatRes.status}: ${badFormatRes.text}`,
      );

      const afterBal = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(afterBal.entryCount, beforeBal.entryCount, "Rejections must charge 0 credits");
      assert.equal(afterBal.balance, beforeBal.balance);
    },
  },
  {
    id: "T2-F06-03",
    feature,
    title: "Unavailable lang (fr-FR) falls back gracefully to available track at 0 credits",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 2 });
      const preBal = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(
        preBal.balance,
        10,
        `Expected initial balance 10 (dailyLimit 8 + bonusCredits 2), got ${preBal.balance}`,
      );

      const res = await user.client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/watch/with-subs`,
        lang: "fr-FR",
      });
      assert.equal(
        res.status,
        200,
        `Expected 200 fallback on unavailable lang=fr-FR, got ${res.status}: ${res.text}`,
      );
      assert.ok(
        typeof res.data?.language === "string" && res.data.language.length > 0,
        `Expected resolved language string, got ${res.data?.language}`,
      );
      assert.ok(
        typeof res.data?.markdown === "string" && res.data.markdown.trim().length > 0,
        "Expected non-empty fallback markdown",
      );
      assert.ok(
        res.data.markdown.includes("Cinepull") || res.data.markdown.includes("离线确定性测试样例"),
        `Expected fallback cue text from available track, got: ${res.data.markdown}`,
      );

      const ledger = await ctx.db.getCreditLedger({ userId: user.userId });
      assert.equal(
        ledger.filter((r) => Number(r.delta) < 0).length,
        0,
        "Transcript fallback must create 0 negative credit_ledger rows",
      );
      const bal = await ctx.db.getUserCreditBalance(user.userId);
      assert.equal(
        bal.balance,
        10,
        `Expected balance 10 (dailyLimit 8 + bonusCredits 2), got ${bal.balance}`,
      );
      assert.equal(bal.balance, preBal.balance, "Transcript fallback must deduct 0 credits");
    },
  },
  {
    id: "T2-F06-04",
    feature,
    title: "Markdown vs SRT format differentiation and zero credit/quota delta",
    async run(ctx) {
      const user = await ctx.helpers.provisionVerifiedUser({ bonusCredits: 4 });
      const preSummary = await user.client.get("/api/account/summary");
      assert.equal(preSummary.status, 200);
      const preRemaining = preSummary.data?.dailyRemaining;

      const mdRes = await user.client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/watch/with-subs`,
        format: "md",
      });
      assert.equal(mdRes.status, 200, `md request failed: ${mdRes.status} ${mdRes.text}`);
      assert.ok(
        typeof mdRes.data?.markdown === "string" && mdRes.data.markdown.length > 0,
        "Expected non-empty markdown",
      );
      assert.ok(!mdRes.data.markdown.includes("WEBVTT"), "md must strip WEBVTT");
      assert.ok(!mdRes.data.markdown.includes("-->"), "md must strip cue arrows");

      const srtRes = await user.client.post("/api/transcript", {
        url: `${ctx.fixture.baseUrl}/watch/with-subs`,
        format: "srt",
      });
      assert.equal(srtRes.status, 200, `srt request failed: ${srtRes.status} ${srtRes.text}`);
      assert.ok(typeof srtRes.data?.srt === "string" && srtRes.data.srt.length > 0, "Expected srt");
      assert.match(
        srtRes.data.srt,
        /\d+\r?\n\d{2}:\d{2}:\d{2},\d{3}\s+-->\s+\d{2}:\d{2}:\d{2},\d{3}/,
        `Invalid SRT formatting: ${srtRes.data.srt}`,
      );

      const ledger = await ctx.db.getCreditLedger({ userId: user.userId });
      assert.equal(ledger.length, 0, "Transcript calls must create 0 credit_ledger rows");

      const postSummary = await user.client.get("/api/account/summary");
      assert.equal(postSummary.status, 200);
      assert.equal(
        postSummary.data?.dailyRemaining,
        preRemaining,
        "Transcript must not decrement dailyRemaining",
      );
    },
  },
  {
    id: "T2-F06-05",
    feature,
    title: "Messy share-text distillation + safe 302 redirect (/watch/redirect-safe) on transcript",
    async run(ctx) {
      const client = ctx.http.createClient();
      const raw = `【字幕提取】 ${ctx.fixture.baseUrl}/watch/redirect-safe），谢谢！`;
      const res = await client.post("/api/transcript", {
        url: raw,
        ...(ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {}),
      });
      assert.equal(
        res.status,
        200,
        `Expected 200 distilling+following safe redirect on /api/transcript, got ${res.status}: ${res.text}`,
      );
      assert.ok(
        typeof res.data?.markdown === "string" &&
          (res.data.markdown.includes("Cinepull deterministic test fixture") ||
            res.data.markdown.includes("欢迎使用 Cinepull")),
        `Expected cue text from /watch/with-subs, got: ${res.data?.markdown}`,
      );
    },
  },
  {
    id: "T2-F06-06",
    feature,
    title: "Chinese UTF-8 preservation on /subs/zh.vtt in both md and srt formats",
    async run(ctx) {
      const client = ctx.http.createClient();
      const turnstile = ctx.publicMode ? { turnstileToken: ctx.env.turnstileDummyToken } : {};
      const zhUrl = `${ctx.fixture.baseUrl}/subs/zh.vtt`;
      const expectedLine1 = "欢迎使用 Cinepull 离线确定性测试样例";
      const expectedLine2 = "本测试流用于验证视频拉取与字幕提取流程";

      const mdRes = await client.post("/api/transcript", {
        url: zhUrl,
        format: "md",
        ...turnstile,
      });
      assert.equal(mdRes.status, 200, `md zh.vtt failed: ${mdRes.status} ${mdRes.text}`);
      assert.ok(
        mdRes.data?.markdown?.includes(expectedLine1) &&
          mdRes.data?.markdown?.includes(expectedLine2),
        `Expected UTF-8 CJK lines in md output, got: ${mdRes.data?.markdown}`,
      );

      const srtRes = await client.post("/api/transcript", {
        url: zhUrl,
        format: "srt",
        ...turnstile,
      });
      assert.equal(srtRes.status, 200, `srt zh.vtt failed: ${srtRes.status} ${srtRes.text}`);
      assert.ok(
        srtRes.data?.srt?.includes(expectedLine1) && srtRes.data?.srt?.includes(expectedLine2),
        `Expected UTF-8 CJK lines in srt output, got: ${srtRes.data?.srt}`,
      );
    },
  },
];
