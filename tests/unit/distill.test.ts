import { afterEach, describe, expect, it, vi } from "vitest";

import {
  distillShareText,
  extractXiaohongshuShareMeta,
  normalizeXiaohongshuUrl,
} from "@/lib/distill";
import { getPublicClientConfig, getServerConfig } from "@/lib/env";

describe("distillShareText", () => {
  it("distills a clean YouTube watch URL with hadNoise=false", () => {
    const res = distillShareText("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(res).toEqual({
      cleanUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      platform: "youtube",
      glyph: "youtube",
      hadNoise: false,
      originalText: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    });
  });

  it("distills youtu.be shortlink wrapped in noise", () => {
    const res = distillShareText("Check this video: https://youtu.be/dQw4w9WgXcQ?t=42!");
    expect(res?.cleanUrl).toBe("https://youtu.be/dQw4w9WgXcQ?t=42");
    expect(res?.platform).toBe("youtube");
    expect(res?.glyph).toBe("youtube");
    expect(res?.hadNoise).toBe(true);
  });

  it("distills YouTube Shorts and mobile m.youtube.com URLs", () => {
    const shorts = distillShareText("https://youtube.com/shorts/abcDEF123");
    const mobile = distillShareText("https://m.youtube.com/watch?v=xyz123");
    expect(shorts?.platform).toBe("youtube");
    expect(mobile?.platform).toBe("youtube");
  });

  it("distills messy Douyin share text with space before CJK", () => {
    const raw =
      "8.74 复制打开抖音，看看【某创作者的作品】好好看 https://v.douyin.com/iRNB8x9k/ 复制此链接，打开Dou音搜索";
    const res = distillShareText(raw);
    expect(res?.cleanUrl).toBe("https://v.douyin.com/iRNB8x9k/");
    expect(res?.platform).toBe("douyin");
    expect(res?.glyph).toBe("douyin");
    expect(res?.hadNoise).toBe(true);
  });

  it("distills Douyin share text with NO space before CJK suffix", () => {
    const raw = "4.12 p@D.aN https://v.douyin.com/iRNB8x9k/复制打开抖音，直接观看视频";
    const res = distillShareText(raw);
    expect(res?.cleanUrl).toBe("https://v.douyin.com/iRNB8x9k/");
    expect(res?.platform).toBe("douyin");
    expect(res?.hadNoise).toBe(true);
  });

  it("distills iesdouyin.com share URL", () => {
    const res = distillShareText("https://www.iesdouyin.com/share/video/7345678901234567890/");
    expect(res?.platform).toBe("douyin");
    expect(res?.hadNoise).toBe(false);
  });

  it("distills Bilibili b23.tv shortlink from mobile share text", () => {
    const raw = "【一个超酷的技术视频-哔哩哔哩】 https://b23.tv/AbCdEfG";
    const res = distillShareText(raw);
    expect(res?.cleanUrl).toBe("https://b23.tv/AbCdEfG");
    expect(res?.platform).toBe("bilibili");
    expect(res?.glyph).toBe("bilibili");
    expect(res?.hadNoise).toBe(true);
  });

  it("distills Bilibili BV video URL with query params", () => {
    const res = distillShareText("https://www.bilibili.com/video/BV1xx411c7mD/?p=2&t=15");
    expect(res?.cleanUrl).toBe("https://www.bilibili.com/video/BV1xx411c7mD/?p=2&t=15");
    expect(res?.platform).toBe("bilibili");
    expect(res?.hadNoise).toBe(false);
  });

  it("distills Xiaohongshu xhslink.com immediately followed by Chinese comma", () => {
    const raw =
      "32 某博主发布了一篇小红书笔记，快来看吧！ https://xhslink.com/a/AbCdEf123，复制本条信息打开小红书";
    const res = distillShareText(raw);
    expect(res?.cleanUrl).toBe("https://xhslink.com/a/AbCdEf123");
    expect(res?.platform).toBe("xiaohongshu");
    expect(res?.glyph).toBe("link");
    expect(res?.hadNoise).toBe(true);
  });

  it("preserves xsec_token query params on xiaohongshu.com URLs", () => {
    const url =
      "https://www.xiaohongshu.com/explore/6611223344?xsec_token=ABcd123_-=&xsec_source=pc";
    const res = distillShareText(url);
    expect(res?.cleanUrl).toBe(url);
    expect(res?.platform).toBe("xiaohongshu");
    expect(res?.hadNoise).toBe(false);
  });

  it("distills TikTok vt.tiktok.com and www.tiktok.com URLs", () => {
    const shortRes = distillShareText("Watch on TikTok: https://vt.tiktok.com/ZSYabcdef/");
    const fullRes = distillShareText("https://www.tiktok.com/@creator/video/73123456789");
    expect(shortRes?.platform).toBe("tiktok");
    expect(shortRes?.glyph).toBe("douyin");
    expect(fullRes?.platform).toBe("tiktok");
  });

  it("distills X / Twitter / fxtwitter URLs", () => {
    const xRes = distillShareText("Look at https://x.com/user/status/1234567890.");
    const twRes = distillShareText("https://twitter.com/user/status/1234567890");
    const fxRes = distillShareText("https://fxtwitter.com/user/status/1234567890");
    expect(xRes?.cleanUrl).toBe("https://x.com/user/status/1234567890");
    expect(xRes?.platform).toBe("x");
    expect(xRes?.glyph).toBe("x");
    expect(xRes?.hadNoise).toBe(true);
    expect(twRes?.platform).toBe("x");
    expect(fxRes?.platform).toBe("x");
  });

  it("distills Instagram reel and post URLs", () => {
    const reel = distillShareText("https://www.instagram.com/reel/Cx1234567/");
    const post = distillShareText("(https://instagram.com/p/Abc123/)");
    expect(reel?.platform).toBe("instagram");
    expect(reel?.glyph).toBe("instagram");
    expect(post?.cleanUrl).toBe("https://instagram.com/p/Abc123/");
    expect(post?.platform).toBe("instagram");
    expect(post?.hadNoise).toBe(true);
  });

  it("distills M3U8 playlist URLs with signed query strings", () => {
    const url = "Stream here: https://cdn.example.net/live/stream.m3u8?token=sig123,";
    const res = distillShareText(url);
    expect(res?.cleanUrl).toBe("https://cdn.example.net/live/stream.m3u8?token=sig123");
    expect(res?.platform).toBe("m3u8");
    expect(res?.glyph).toBe("link");
    expect(res?.hadNoise).toBe(true);
  });

  it("preserves balanced parentheses in direct MP4 filenames while stripping outer brackets", () => {
    const res = distillShareText("[https://cdn.example.com/clips/sample_(720p).mp4].");
    expect(res?.cleanUrl).toBe("https://cdn.example.com/clips/sample_(720p).mp4");
    expect(res?.platform).toBe("direct");
    expect(res?.hadNoise).toBe(true);
  });

  it("does NOT misclassify spoofed lookalike domains as YouTube or Bilibili", () => {
    const ytSpoof = distillShareText("https://evil-youtube.com/watch?v=123");
    const biliSpoof = distillShareText("https://notbilibili.com/video/1");
    expect(ytSpoof?.platform).toBe("direct");
    expect(biliSpoof?.platform).toBe("direct");
  });

  it("treats origin-only clean URL without trailing slash as hadNoise=false", () => {
    const res = distillShareText("https://example.com");
    expect(res?.cleanUrl).toBe("https://example.com/");
    expect(res?.hadNoise).toBe(false);
  });

  it("strips CJK brackets and fullwidth punctuation around URLs", () => {
    const res = distillShareText("链接：【https://youtu.be/abc123】！");
    expect(res?.cleanUrl).toBe("https://youtu.be/abc123");
    expect(res?.hadNoise).toBe(true);
  });

  it("stops before Japanese Hiragana/Katakana suffixes", () => {
    const res = distillShareText("https://www.youtube.com/watch?v=dQw4w9WgXcQの動画");
    expect(res?.cleanUrl).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(res?.platform).toBe("youtube");
    expect(res?.hadNoise).toBe(true);
  });

  it("stops before Korean Hangul, en-dash, and zero-width invisible characters", () => {
    const krRes = distillShareText("https://youtu.be/abc의영상");
    expect(krRes?.cleanUrl).toBe("https://youtu.be/abc");
    expect(krRes?.platform).toBe("youtube");
    expect(krRes?.hadNoise).toBe(true);

    const enDashRes = distillShareText("https://v.douyin.com/abc/–快看");
    expect(enDashRes?.cleanUrl).toBe("https://v.douyin.com/abc/");
    expect(enDashRes?.platform).toBe("douyin");
    expect(enDashRes?.hadNoise).toBe(true);

    const zwspRes = distillShareText("https://youtu.be/abc\u200B");
    expect(zwspRes?.cleanUrl).toBe("https://youtu.be/abc");
    expect(zwspRes?.platform).toBe("youtube");
    expect(zwspRes?.hadNoise).toBe(true);

    const bidiIsolateRes = distillShareText("\u2066https://youtu.be/abc\u2069");
    expect(bidiIsolateRes?.cleanUrl).toBe("https://youtu.be/abc");
    expect(bidiIsolateRes?.platform).toBe("youtube");
    expect(bidiIsolateRes?.hadNoise).toBe(true);

    const fsiPdiRes = distillShareText("\u2068https://x.com/user/status/42\u2069");
    expect(fsiPdiRes?.cleanUrl).toBe("https://x.com/user/status/42");
    expect(fsiPdiRes?.platform).toBe("x");
    expect(fsiPdiRes?.hadNoise).toBe(true);
  });

  it("strips Unicode curly quotes, middle dot, and bullet separators", () => {
    const doubleQuoted = distillShareText("“https://youtu.be/abc”");
    expect(doubleQuoted?.cleanUrl).toBe("https://youtu.be/abc");
    expect(doubleQuoted?.platform).toBe("youtube");
    expect(doubleQuoted?.hadNoise).toBe(true);

    const singleQuoted = distillShareText("‘https://youtu.be/abc’");
    expect(singleQuoted?.cleanUrl).toBe("https://youtu.be/abc");
    expect(singleQuoted?.platform).toBe("youtube");
    expect(singleQuoted?.hadNoise).toBe(true);

    const middleDot = distillShareText("https://v.douyin.com/abc/·快看");
    expect(middleDot?.cleanUrl).toBe("https://v.douyin.com/abc/");
    expect(middleDot?.platform).toBe("douyin");
    expect(middleDot?.hadNoise).toBe(true);

    const bullet = distillShareText("https://v.douyin.com/abc/•快看");
    expect(bullet?.cleanUrl).toBe("https://v.douyin.com/abc/");
    expect(bullet?.platform).toBe("douyin");
    expect(bullet?.hadNoise).toBe(true);

    const guillemets = distillShareText("«https://youtu.be/abc»");
    expect(guillemets?.cleanUrl).toBe("https://youtu.be/abc");
    expect(guillemets?.platform).toBe("youtube");
    expect(guillemets?.hadNoise).toBe(true);
  });

  it("preserves balanced curly braces in query params while stripping unbalanced wrapper braces", () => {
    const balancedRes = distillShareText("https://example.com/a?q={test}");
    expect(balancedRes?.cleanUrl).toBe("https://example.com/a?q={test}");
    expect(balancedRes?.platform).toBe("direct");
    expect(balancedRes?.hadNoise).toBe(false);

    const wrappedWithSuffixRes = distillShareText("{https://example.com/video.mp4}快看");
    expect(wrappedWithSuffixRes?.cleanUrl).toBe("https://example.com/video.mp4");
    expect(wrappedWithSuffixRes?.platform).toBe("direct");
    expect(wrappedWithSuffixRes?.hadNoise).toBe(true);
  });

  it("strips em-dash, horizontal bar, Unicode ellipsis, and surrounding curly braces", () => {
    const dashRes = distillShareText("视频来了—https://v.douyin.com/abc/…快看");
    expect(dashRes?.cleanUrl).toBe("https://v.douyin.com/abc/");
    expect(dashRes?.platform).toBe("douyin");
    expect(dashRes?.hadNoise).toBe(true);

    const hbarRes = distillShareText("推荐―https://v.douyin.com/xyz/―点击");
    expect(hbarRes?.cleanUrl).toBe("https://v.douyin.com/xyz/");
    expect(hbarRes?.platform).toBe("douyin");
    expect(hbarRes?.hadNoise).toBe(true);

    const braceRes = distillShareText("{https://example.com/video.mp4}");
    expect(braceRes?.cleanUrl).toBe("https://example.com/video.mp4");
    expect(braceRes?.platform).toBe("direct");
    expect(braceRes?.hadNoise).toBe(true);
  });

  it("skips an early malformed URL token to extract a subsequent valid URL", () => {
    const res = distillShareText("参考 https://. 实际视频 https://v.douyin.com/abc/");
    expect(res?.cleanUrl).toBe("https://v.douyin.com/abc/");
    expect(res?.platform).toBe("douyin");
    expect(res?.hadNoise).toBe(true);
  });

  it("classifies trailing-dot hostnames accurately", () => {
    const res = distillShareText("https://youtube.com./watch?v=1");
    expect(res?.platform).toBe("youtube");
    expect(res?.glyph).toBe("youtube");
  });

  it("rejects NUL bytes and newline-injected CLI flags while preserving multi-line share text", () => {
    expect(distillShareText("https://example.com/sample.mp4\0")).toBeNull();
    expect(distillShareText("https://example.com/sample.mp4\n--exec=id")).toBeNull();
    expect(distillShareText("https://example.com/sample.mp4\r\n-o /tmp/out")).toBeNull();
    expect(distillShareText("--exec=id\nhttps://example.com/sample.mp4")).toBeNull();

    const multiline = distillShareText(
      "Cinepull Demo\nLine two notes\nhttps://www.youtube.com/watch?v=jNQXAC9IVRw\nEnd of message",
    );
    expect(multiline?.cleanUrl).toBe("https://www.youtube.com/watch?v=jNQXAC9IVRw");
    expect(multiline?.platform).toBe("youtube");
    expect(multiline?.hadNoise).toBe(true);
  });

  it("distills 4.5KB noisy share text and rejects extracted URLs longer than 4096 chars", () => {
    const noise = "测试分享文案".repeat(400);
    const wrapped = `${noise} https://example.com/clip.mp4 ${noise}`;
    expect(wrapped.length).toBeGreaterThan(4500);
    const ok = distillShareText(wrapped);
    expect(ok?.cleanUrl).toBe("https://example.com/clip.mp4");
    expect(ok?.hadNoise).toBe(true);

    const oversizedUrl = `https://example.com/${"a".repeat(4200)}`;
    expect(distillShareText(oversizedUrl)).toBeNull();
  });

  it("returns null for empty, non-URL, non-HTTP schemes, and malformed URLs", () => {
    expect(distillShareText("")).toBeNull();
    expect(distillShareText("   \n\t  ")).toBeNull();
    expect(distillShareText("just some text without any link")).toBeNull();
    expect(distillShareText("file:///etc/passwd")).toBeNull();
    expect(distillShareText("ftp://example.com/video.mp4")).toBeNull();
    expect(distillShareText("javascript:alert(1)")).toBeNull();
    expect(distillShareText("http://")).toBeNull();
    expect(distillShareText("https://...")).toBeNull();
  });
});

describe("env public/server config boundary", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("parses SSRF_TEST_ALLOW_ORIGINS in non-production and forces [] in production", () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv(
      "SSRF_TEST_ALLOW_ORIGINS",
      "http://127.0.0.1:4100, https://127.0.0.1:4200, invalid, http://127.0.0.1:4100/path",
    );
    expect(getServerConfig().ssrfTestAllowOrigins).toEqual([
      "http://127.0.0.1:4100",
      "https://127.0.0.1:4200",
    ]);

    vi.stubEnv("NODE_ENV", "production");
    expect(getServerConfig().ssrfTestAllowOrigins).toEqual([]);
  });

  it("getPublicClientConfig never leaks secrets or ssrfTestAllowOrigins", () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DATABASE_URL", "postgresql://secret:pass@db.internal/app");
    vi.stubEnv("BETTER_AUTH_SECRET", "super_secret_auth_key");
    vi.stubEnv("DOWNLOAD_HMAC_SECRET", "super_secret_hmac_key");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "secret_turnstile");
    vi.stubEnv("SSRF_TEST_ALLOW_ORIGINS", "http://127.0.0.1:4100");

    const pub = getPublicClientConfig();
    const serialized = JSON.stringify(pub);
    expect(serialized).not.toContain("super_secret");
    expect(serialized).not.toContain("db.internal");
    expect(serialized).not.toContain("secret_turnstile");
    expect(serialized).not.toContain("ssrfTestAllowOrigins");
    expect(serialized).not.toContain("4100");
  });

  it("parsePositiveInt rejects trailing non-digits like '100abc' and falls back", () => {
    vi.stubEnv("JOB_TTL_SECONDS", "100abc");
    expect(getServerConfig().jobTtlSeconds).toBe(1_800);

    vi.stubEnv("JOB_TTL_SECONDS", " 120 ");
    expect(getServerConfig().jobTtlSeconds).toBe(120);
  });
});

describe("Xiaohongshu / rednote.com normalization and share metadata", () => {
  it("recognizes rednote.com URLs and exact Xiaohongshu share text", () => {
    const rednoteRes = distillShareText(
      "https://www.rednote.com/discovery/item/6b10d00f000000000b0058a7?xsec_token=abc",
    );
    expect(rednoteRes?.platform).toBe("xiaohongshu");

    const rawShare =
      "38 【文的三万居然根本就不是写序的钱后会友期王子璇文吉儿白小纯许飞 - 星芒碎碎念 | 小红书 - 你的生活兴趣社区】 😆 iFOIpU6Ms3J6781 😆 https://www.xiaohongshu.com/discovery/item/6b10d00f000000000b0058a7?source=webshare&xhsshare=pc_web&xsec_token=AB-ES0If0tK-JKFhTaKXlArq7IpS_o2GuLHbfdjsoCE3g=&xsec_source=pc_share";
    const shareRes = distillShareText(rawShare);
    expect(shareRes?.platform).toBe("xiaohongshu");
    expect(shareRes?.cleanUrl).toBe(
      "https://www.xiaohongshu.com/discovery/item/6b10d00f000000000b0058a7?source=webshare&xhsshare=pc_web&xsec_token=AB-ES0If0tK-JKFhTaKXlArq7IpS_o2GuLHbfdjsoCE3g=&xsec_source=pc_share",
    );
  });

  it("unwraps rednote.com/login redirects and normalizes rednote.com explore URLs", () => {
    expect(
      normalizeXiaohongshuUrl(
        "https://www.rednote.com/login?redirectPath=http%3A%2F%2Fwww.rednote.com%2Fdiscovery%2Fitem%2F6b10d00f000000000b0058a7%3Fxsec_token%3Dabc%26exSource%3Dnull",
      ),
    ).toBe("https://www.xiaohongshu.com/discovery/item/6b10d00f000000000b0058a7?xsec_token=abc");

    expect(
      normalizeXiaohongshuUrl(
        "https://www.rednote.com/explore/6b10d00f000000000b0058a7?xsec_token=abc",
      ),
    ).toBe("https://www.xiaohongshu.com/explore/6b10d00f000000000b0058a7?xsec_token=abc");
  });

  it("rejects untrusted redirectPath hosts and falls back safely", () => {
    expect(
      normalizeXiaohongshuUrl(
        "https://www.rednote.com/login?redirectPath=http%3A%2F%2F127.0.0.1%2Fsecret",
        "https://www.xiaohongshu.com/discovery/item/6b10d00f000000000b0058a7?xsec_token=fallback",
      ),
    ).toBe(
      "https://www.xiaohongshu.com/discovery/item/6b10d00f000000000b0058a7?xsec_token=fallback",
    );

    expect(
      normalizeXiaohongshuUrl(
        "https://www.rednote.com/login?redirectPath=https%3A%2F%2Fevil.example%2Fexplore%2F123",
      ),
    ).toBe(
      "https://www.xiaohongshu.com/login?redirectPath=https%3A%2F%2Fevil.example%2Fexplore%2F123",
    );
  });

  it("extracts title and author from pasted Xiaohongshu share text", () => {
    const rawShare =
      "38 【文的三万居然根本就不是写序的钱后会友期王子璇文吉儿白小纯许飞 - 星芒碎碎念 | 小红书 - 你的生活兴趣社区】 😆 iFOIpU6Ms3J6781 😆 https://www.xiaohongshu.com/discovery/item/6b10d00f000000000b0058a7?source=webshare&xhsshare=pc_web&xsec_token=AB-ES0If0tK-JKFhTaKXlArq7IpS_o2GuLHbfdjsoCE3g=&xsec_source=pc_share";
    expect(extractXiaohongshuShareMeta(rawShare)).toEqual({
      title: "文的三万居然根本就不是写序的钱后会友期王子璇文吉儿白小纯许飞",
      author: "星芒碎碎念",
    });
  });
});
