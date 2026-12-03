export type DistillPlatform =
  | "youtube"
  | "bilibili"
  | "douyin"
  | "xiaohongshu"
  | "tiktok"
  | "x"
  | "instagram"
  | "m3u8"
  | "direct";

export type PlatformGlyph = "youtube" | "bilibili" | "douyin" | "x" | "instagram" | "link";

export interface DistillResult {
  cleanUrl: string;
  platform: DistillPlatform;
  glyph: PlatformGlyph;
  hadNoise: boolean;
  originalText: string;
}

const URL_CANDIDATE_RE =
  /https?:\/\/[^\s"'<>`\u00ab\u00b7\u00bb\u200b-\u200f\u2013\u2014\u2015\u2018\u2019\u201c\u201d\u2022\u2026\u202a-\u202e\u2060\u2066-\u2069\ufeff\u1100-\u11ff\u3130-\u318f\uac00-\ud7af\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\u3040-\u30ff\uff00-\uffef【】《》「」『』（）]+/gi;

const TRAILING_PUNCT_RE =
  /[.,;!?:'"~*\u00ab\u00b7\u00bb\u200b-\u200f\u2013\u2014\u2015\u2018\u2019\u201c\u201d\u2022\u2026\u202a-\u202e\u2060\u2066-\u2069\ufeff，。！？、；：】》」』）》>]+$/;

function countChar(str: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === ch) count++;
  }
  return count;
}

function stripTrailingNoise(candidate: string): string {
  let cleaned = candidate;
  let changed = true;

  while (changed) {
    changed = false;
    const withoutPunct = cleaned.replace(TRAILING_PUNCT_RE, "");
    if (withoutPunct !== cleaned) {
      cleaned = withoutPunct;
      changed = true;
    }

    while (cleaned.endsWith(")") && countChar(cleaned, ")") > countChar(cleaned, "(")) {
      cleaned = cleaned.slice(0, -1);
      changed = true;
    }

    while (cleaned.endsWith("]") && countChar(cleaned, "]") > countChar(cleaned, "[")) {
      cleaned = cleaned.slice(0, -1);
      changed = true;
    }

    while (cleaned.endsWith("}") && countChar(cleaned, "}") > countChar(cleaned, "{")) {
      cleaned = cleaned.slice(0, -1);
      changed = true;
    }
  }

  return cleaned;
}

function matchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function detectPlatform(url: URL): { platform: DistillPlatform; glyph: PlatformGlyph } {
  const host = url.hostname
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/\.+$/, "");

  if (
    matchesDomain(host, "youtube.com") ||
    matchesDomain(host, "youtu.be") ||
    matchesDomain(host, "youtube-nocookie.com")
  ) {
    return { platform: "youtube", glyph: "youtube" };
  }

  if (
    matchesDomain(host, "bilibili.com") ||
    matchesDomain(host, "b23.tv") ||
    matchesDomain(host, "bili2233.cn")
  ) {
    return { platform: "bilibili", glyph: "bilibili" };
  }

  if (matchesDomain(host, "douyin.com") || matchesDomain(host, "iesdouyin.com")) {
    return { platform: "douyin", glyph: "douyin" };
  }

  if (
    matchesDomain(host, "xiaohongshu.com") ||
    matchesDomain(host, "xhslink.com") ||
    matchesDomain(host, "rednote.com")
  ) {
    return { platform: "xiaohongshu", glyph: "link" };
  }

  if (matchesDomain(host, "tiktok.com")) {
    return { platform: "tiktok", glyph: "douyin" };
  }

  if (
    matchesDomain(host, "x.com") ||
    matchesDomain(host, "twitter.com") ||
    matchesDomain(host, "t.co") ||
    matchesDomain(host, "fxtwitter.com") ||
    matchesDomain(host, "vxtwitter.com")
  ) {
    return { platform: "x", glyph: "x" };
  }

  if (matchesDomain(host, "instagram.com") || matchesDomain(host, "instagr.am")) {
    return { platform: "instagram", glyph: "instagram" };
  }

  if (url.pathname.toLowerCase().endsWith(".m3u8")) {
    return { platform: "m3u8", glyph: "link" };
  }

  return { platform: "direct", glyph: "link" };
}

export const MAX_DISTILLED_URL_LENGTH = 4096;

const NEWLINE_CLI_FLAG_RE = /(?:^|[\r\n])\s*--?[a-zA-Z0-9]/;

export function hasUnsafeUrlInput(raw: string): boolean {
  if (typeof raw !== "string") return true;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    // Reject NUL and non-whitespace ASCII control chars (allow \t, \n, \r)
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return true;
    }
  }
  if (NEWLINE_CLI_FLAG_RE.test(raw)) {
    return true;
  }
  return false;
}

export function distillShareText(raw: string): DistillResult | null {
  if (typeof raw !== "string") return null;
  if (hasUnsafeUrlInput(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  for (const match of trimmed.matchAll(URL_CANDIDATE_RE)) {
    const cleaned = stripTrailingNoise(match[0]);
    if (!cleaned) continue;

    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      continue;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      continue;
    }

    if (!parsed.hostname || parsed.hostname === "." || parsed.hostname === "..") {
      continue;
    }

    const cleanUrl = parsed.toString();
    if (cleanUrl.length > MAX_DISTILLED_URL_LENGTH) {
      continue;
    }

    const { platform, glyph } = detectPlatform(parsed);
    return {
      cleanUrl,
      platform,
      glyph,
      hadNoise: trimmed !== cleaned,
      originalText: raw,
    };
  }

  return null;
}

function isXhsNoteHost(host: string): boolean {
  const bare = host.toLowerCase().replace(/\.+$/, "");
  return matchesDomain(bare, "xiaohongshu.com") || matchesDomain(bare, "rednote.com");
}

function isXhsNotePath(pathname: string): boolean {
  return /^\/(?:discovery\/item|explore)\/[0-9a-zA-Z]+/i.test(pathname);
}

function tryParseSafeXhsNoteUrl(raw: string | null | undefined): URL | null {
  if (!raw || typeof raw !== "string") return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!isXhsNoteHost(u.hostname) || !isXhsNotePath(u.pathname)) return null;
    return u;
  } catch {
    return null;
  }
}

/**
 * Unwrap overseas rednote.com `/login?redirectPath=...` redirects and normalize
 * rednote.com note URLs back to HTTPS `www.xiaohongshu.com` so yt-dlp's XiaoHongShuIE matches.
 */
export function normalizeXiaohongshuUrl(canonicalUrl: string, fallbackCleanUrl?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(canonicalUrl);
  } catch {
    return canonicalUrl;
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !isXhsNoteHost(parsed.hostname)
  ) {
    return canonicalUrl;
  }

  let target = parsed;
  if (parsed.pathname.startsWith("/login") || parsed.pathname.startsWith("/website-login")) {
    const fromRedirect = tryParseSafeXhsNoteUrl(parsed.searchParams.get("redirectPath"));
    const fromFallback = tryParseSafeXhsNoteUrl(fallbackCleanUrl);
    if (fromRedirect) {
      target = fromRedirect;
    } else if (fromFallback) {
      target = fromFallback;
    }
  }

  const targetHost = target.hostname.toLowerCase().replace(/\.+$/, "");
  if (matchesDomain(targetHost, "rednote.com")) {
    target.hostname = "www.xiaohongshu.com";
    target.protocol = "https:";
  } else if (target.protocol === "http:" && matchesDomain(targetHost, "xiaohongshu.com")) {
    target.protocol = "https:";
  }

  if (target.searchParams.get("exSource") === "null") {
    target.searchParams.delete("exSource");
  }

  return target.toString();
}

/** Extract clean note title and author from a pasted Xiaohongshu share text block. */
export function extractXiaohongshuShareMeta(
  rawText: string,
): { title?: string; author?: string } | null {
  if (typeof rawText !== "string") return null;
  const match = rawText.match(/【([^】]{1,300})】/);
  if (!match?.[1]) return null;

  const cleaned = match[1].replace(/\s*\|\s*小红书.*$/, "").trim();
  if (!cleaned) return null;

  const sepIdx = cleaned.lastIndexOf(" - ");
  if (sepIdx > 0) {
    const title = cleaned.slice(0, sepIdx).trim();
    const author = cleaned.slice(sepIdx + 3).trim();
    if (!title && !author) return null;
    return {
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
    };
  }

  return { title: cleaned };
}
