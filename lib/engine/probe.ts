import path from "node:path";

import {
  detectPlatform,
  distillShareText,
  extractXiaohongshuShareMeta,
  normalizeXiaohongshuUrl,
} from "@/lib/distill";
import { getExtractorProxyForPlatform, getServerConfig } from "@/lib/env";
import { probeBilibiliApi } from "@/lib/engine/bilibili";
import { probeDouyinMobile } from "@/lib/engine/douyin";
import { inspectM3u8AndValidateUrls, probeWithFfprobe } from "@/lib/engine/ffmpeg";
import { fetchSsrfSafe } from "@/lib/engine/http";
import { withSsrfProxy } from "@/lib/engine/ssrf-proxy";
import {
  buildAudioOptions,
  computeCreditCost,
  extractHashtags,
  formatBytes,
  formatCodecLabel,
  formatDurationLabel,
  formatPublishedDate,
  MediaEngineError,
  type FormatOption,
  type ProbeResult,
} from "@/lib/engine/types";
import { runSafeBinary } from "@/lib/security/exec";
import { assertSafeUrl, SsrfBlockedError } from "@/lib/security/ssrf";

const DIRECT_VIDEO_EXTS = new Set([".mp4", ".webm", ".mkv", ".mov", ".m4v"]);
const DIRECT_AUDIO_EXTS = new Set([".m4a", ".mp3", ".aac", ".ogg", ".opus", ".flac", ".wav"]);
const SUBTITLE_EXTS = new Set([".vtt", ".srt"]);
const NON_AV_FORMAT_EXTS = new Set([
  "unknown_video",
  "unknown_audio",
  "mhtml",
  "jpg",
  "jpeg",
  "png",
  "webp",
  "gif",
  "vtt",
  "srt",
  "ass",
  "ttml",
  "html",
  "json",
  "xml",
]);

export interface YtdlpFormatEntry {
  format_id?: string;
  ext?: string;
  width?: number;
  height?: number;
  fps?: number;
  vcodec?: string;
  acodec?: string;
  filesize?: number;
  filesize_approx?: number;
  tbr?: number;
}

export function isPlayableYtdlpFormat(fmt: YtdlpFormatEntry): boolean {
  const ext = fmt.ext?.trim().toLowerCase();
  if (ext && (ext === "none" || NON_AV_FORMAT_EXTS.has(ext))) {
    return false;
  }
  const vcodec = fmt.vcodec?.trim().toLowerCase();
  const acodec = fmt.acodec?.trim().toLowerCase();
  if (vcodec === "none" && acodec === "none") {
    return false;
  }
  if (vcodec === "images" && (!acodec || acodec === "none")) {
    return false;
  }
  return Boolean(
    (vcodec && vcodec !== "none" && vcodec !== "images") ||
    (acodec && acodec !== "none") ||
    typeof fmt.height === "number" ||
    ext,
  );
}

export interface YtdlpJsonPayload {
  extractor?: string;
  ext?: string;
  video_ext?: string;
  audio_ext?: string;
  title?: string;
  description?: string;
  tags?: unknown[];
  upload_date?: string;
  timestamp?: number;
  width?: number;
  height?: number;
  uploader?: string;
  channel?: string;
  creator?: string;
  duration?: number;
  thumbnail?: string;
  formats?: YtdlpFormatEntry[];
  subtitles?: Record<string, unknown[]>;
  automatic_captions?: Record<string, unknown[]>;
}

export function hasPlayableYtdlpPayload(payload: YtdlpJsonPayload): boolean {
  const formats = Array.isArray(payload.formats) ? payload.formats : [];
  if (formats.some(isPlayableYtdlpFormat)) {
    return true;
  }
  if (formats.length > 0 && payload.extractor !== "generic") {
    return false;
  }
  const topExt = payload.ext?.trim().toLowerCase();
  const topVideoExt = payload.video_ext?.trim().toLowerCase();
  if (
    !topExt ||
    topExt === "none" ||
    NON_AV_FORMAT_EXTS.has(topExt) ||
    (topVideoExt && NON_AV_FORMAT_EXTS.has(topVideoExt))
  ) {
    return false;
  }
  return true;
}

const PROBE_CACHE_TTL_MS = 10 * 60 * 1000;
const PROBE_CACHE_MAX_ENTRIES = 500;

declare global {
  var __cinepullProbeCache: Map<string, { result: ProbeResult; expiresAt: number }> | undefined;
}

function getProbeCacheMap(): Map<string, { result: ProbeResult; expiresAt: number }> {
  if (!globalThis.__cinepullProbeCache) {
    globalThis.__cinepullProbeCache = new Map();
  }
  return globalThis.__cinepullProbeCache;
}

export function getCachedProbeResult(canonicalUrl: string): ProbeResult | null {
  const map = getProbeCacheMap();
  const entry = map.get(canonicalUrl);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    map.delete(canonicalUrl);
    return null;
  }
  return entry.result;
}

function setCachedProbeResult(key: string, result: ProbeResult): void {
  const map = getProbeCacheMap();
  const now = Date.now();
  if (map.size >= PROBE_CACHE_MAX_ENTRIES) {
    for (const [k, v] of map) {
      if (v.expiresAt <= now) map.delete(k);
    }
    if (map.size >= PROBE_CACHE_MAX_ENTRIES) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
  }
  map.set(key, { result, expiresAt: now + PROBE_CACHE_TTL_MS });
}

interface VideoTierMeta {
  sizeBytes?: number;
  codecLabel?: string;
}

function buildVideoOptionsFromMaxHeight(
  maxHeight: number | null,
  metaResolver?: number | null | ((capHeight: number) => VideoTierMeta | number | undefined),
  defaultCodecLabel?: string | null,
): FormatOption[] {
  const options: FormatOption[] = [];
  const effectiveMax = maxHeight ?? 720;
  const resolveMeta = (cap: number): VideoTierMeta => {
    const raw = typeof metaResolver === "function" ? metaResolver(cap) : metaResolver;
    if (typeof raw === "number") {
      return {
        sizeBytes: Number.isFinite(raw) && raw > 0 ? Math.round(raw) : undefined,
        codecLabel: defaultCodecLabel ?? undefined,
      };
    }
    if (raw && typeof raw === "object") {
      return {
        sizeBytes:
          typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes) && raw.sizeBytes > 0
            ? Math.round(raw.sizeBytes)
            : undefined,
        codecLabel: raw.codecLabel ?? defaultCodecLabel ?? undefined,
      };
    }
    return { codecLabel: defaultCodecLabel ?? undefined };
  };

  if (effectiveMax >= 2160) {
    const { sizeBytes, codecLabel } = resolveMeta(2160);
    options.push({
      id: "4k_mp4",
      name: "4K MP4",
      ext: "mp4",
      cost: computeCreditCost("video", "4k_mp4", sizeBytes),
      sizeBytes,
      size: formatBytes(sizeBytes),
      height: 2160,
      ...(codecLabel ? { codecLabel } : {}),
    });
  }
  if (effectiveMax >= 1080) {
    const { sizeBytes, codecLabel } = resolveMeta(1080);
    options.push({
      id: "1080p_mp4",
      name: "1080p MP4",
      ext: "mp4",
      cost: computeCreditCost("video", "1080p_mp4", sizeBytes),
      sizeBytes,
      size: formatBytes(sizeBytes),
      height: 1080,
      ...(codecLabel ? { codecLabel } : {}),
    });
  }
  const meta720 = resolveMeta(720);
  options.push({
    id: "720p_mp4",
    name: "720p MP4",
    ext: "mp4",
    cost: computeCreditCost("video", "720p_mp4", meta720.sizeBytes),
    sizeBytes: meta720.sizeBytes,
    size: formatBytes(meta720.sizeBytes),
    height: Math.min(effectiveMax, 720),
    ...(meta720.codecLabel ? { codecLabel: meta720.codecLabel } : {}),
  });

  return options;
}

function estimateHlsSizeForTier(
  variants: ReadonlyArray<{ bandwidth?: number; height?: number }>,
  maxHeight: number,
  durationSec: number | null,
  fallbackBitrateBps?: number | null,
): number | undefined {
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0) {
    return undefined;
  }
  const withBw = variants.filter(
    (v) => typeof v.bandwidth === "number" && Number.isFinite(v.bandwidth) && v.bandwidth > 0,
  );
  const underCap = withBw.filter((v) => typeof v.height !== "number" || v.height <= maxHeight);
  const pool = underCap.length > 0 ? underCap : withBw;
  const sorted = [...pool].sort((a, b) => {
    const hDiff = (b.height ?? 0) - (a.height ?? 0);
    if (hDiff !== 0) return hDiff;
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
  });
  const bandwidth =
    sorted[0]?.bandwidth ??
    (typeof fallbackBitrateBps === "number" &&
    Number.isFinite(fallbackBitrateBps) &&
    fallbackBitrateBps > 0
      ? fallbackBitrateBps
      : undefined);
  return bandwidth ? Math.round((bandwidth * durationSec) / 8) : undefined;
}

function pickBestYtdlpAudio(
  formats: YtdlpFormatEntry[],
  durationSec: number | null,
): { sizeBytes?: number; codecLabel?: string } {
  let bestAudio: YtdlpFormatEntry | undefined;
  for (const fmt of formats) {
    if (!isPlayableYtdlpFormat(fmt)) continue;
    const vcodec = fmt.vcodec?.trim().toLowerCase();
    const acodec = fmt.acodec?.trim().toLowerCase();
    if (acodec && acodec !== "none" && (!vcodec || vcodec === "none")) {
      if (!bestAudio || (fmt.tbr ?? 0) > (bestAudio.tbr ?? 0)) {
        bestAudio = fmt;
      }
    }
  }
  const codecLabel = formatCodecLabel(bestAudio?.acodec);
  const aSize = bestAudio?.filesize ?? bestAudio?.filesize_approx;
  if (typeof aSize === "number" && aSize > 0) {
    return { sizeBytes: aSize, codecLabel };
  }
  if (durationSec && durationSec > 0 && bestAudio?.tbr) {
    return { sizeBytes: Math.round((bestAudio.tbr * 1000 * durationSec) / 8), codecLabel };
  }
  return { codecLabel };
}

function defaultTextOptions(): FormatOption[] {
  return [
    {
      id: "markdown",
      name: "Markdown",
      ext: "md",
      cost: 0,
      size: "—",
    },
    {
      id: "srt",
      name: "SRT",
      ext: "srt",
      cost: 0,
      size: "—",
    },
  ];
}

function deriveTitleFromUrl(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    const base = path.basename(parsed.pathname);
    if (base && base !== "/") {
      return decodeURIComponent(base).replace(/\.[a-z0-9]{1,8}$/i, "") || parsed.hostname;
    }
    return parsed.hostname;
  } catch {
    return "Untitled Media";
  }
}

async function headInspectUrl(
  url: string,
): Promise<{ status: number | null; contentType: string; contentLength: number | null }> {
  try {
    const { response } = await fetchSsrfSafe(url, { method: "HEAD", timeoutMs: 8000 });
    await response.body?.cancel().catch(() => {});
    if (response.ok) {
      const ct = (response.headers.get("content-type") ?? "").toLowerCase();
      const clRaw = response.headers.get("content-length");
      const cl = clRaw && /^\d+$/.test(clRaw) ? Number.parseInt(clRaw, 10) : null;
      return { status: response.status, contentType: ct, contentLength: cl };
    }
    if (response.status === 405 || response.status === 501) {
      const { response: getRes } = await fetchSsrfSafe(url, {
        method: "GET",
        headers: { range: "bytes=0-0" },
        timeoutMs: 8000,
      });
      await getRes.body?.cancel().catch(() => {});
      const ct = (getRes.headers.get("content-type") ?? "").toLowerCase();
      const clRaw = getRes.headers.get("content-length");
      const cl = clRaw && /^\d+$/.test(clRaw) ? Number.parseInt(clRaw, 10) : null;
      return { status: getRes.status, contentType: ct, contentLength: cl };
    }
    return {
      status: response.status,
      contentType: (response.headers.get("content-type") ?? "").toLowerCase(),
      contentLength: null,
    };
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      throw err;
    }
    // Ignore HEAD probe failure and fall through to yt-dlp
  }
  return { status: null, contentType: "", contentLength: null };
}

function inferVideoExtFromProbe(
  urlExt: string,
  contentType: string | undefined,
  formatName: string | undefined,
): string | null {
  const cleanUrlExt = urlExt.replace(/^\./, "").toLowerCase();
  if (cleanUrlExt === "mp4" || cleanUrlExt === "webm" || cleanUrlExt === "mkv") {
    return cleanUrlExt;
  }
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("video/webm") || ct.includes("audio/webm")) return "webm";
  if (ct.includes("matroska")) return "mkv";
  if (ct.includes("video/mp4")) return "mp4";

  const fmt = (formatName ?? "").toLowerCase();
  if (fmt.includes("webm")) return "webm";
  if (fmt.includes("matroska")) return "mkv";
  if (fmt.includes("mp4")) return "mp4";
  return null;
}

function resolveYtdlpTierMeta(
  formats: YtdlpFormatEntry[],
  maxHeight: number,
  durationSec: number | null,
): VideoTierMeta {
  let bestVideo: YtdlpFormatEntry | undefined;
  let bestAudio: YtdlpFormatEntry | undefined;

  for (const fmt of formats) {
    if (!isPlayableYtdlpFormat(fmt)) continue;
    const vcodec = fmt.vcodec?.trim().toLowerCase();
    const acodec = fmt.acodec?.trim().toLowerCase();
    if (
      vcodec &&
      vcodec !== "none" &&
      vcodec !== "images" &&
      typeof fmt.height === "number" &&
      fmt.height <= maxHeight
    ) {
      if (
        !bestVideo ||
        (fmt.height ?? 0) > (bestVideo.height ?? 0) ||
        ((fmt.height ?? 0) === (bestVideo.height ?? 0) && (fmt.tbr ?? 0) > (bestVideo.tbr ?? 0))
      ) {
        bestVideo = fmt;
      }
    }
    if (acodec && acodec !== "none" && (!vcodec || vcodec === "none")) {
      if (!bestAudio || (fmt.tbr ?? 0) > (bestAudio.tbr ?? 0)) {
        bestAudio = fmt;
      }
    }
  }

  const codecLabel = formatCodecLabel(bestVideo?.vcodec, bestVideo?.fps);
  const vSize = bestVideo?.filesize ?? bestVideo?.filesize_approx;
  const aSize = bestAudio?.filesize ?? bestAudio?.filesize_approx;
  if (typeof vSize === "number" && vSize > 0) {
    return {
      sizeBytes: vSize + (typeof aSize === "number" && aSize > 0 ? aSize : 0),
      codecLabel,
    };
  }
  if (durationSec && durationSec > 0 && bestVideo?.tbr) {
    return {
      sizeBytes: Math.round(((bestVideo.tbr + (bestAudio?.tbr ?? 128)) * 1000 * durationSec) / 8),
      codecLabel,
    };
  }
  return { codecLabel };
}

export async function probeMedia(input: { url: string }): Promise<ProbeResult> {
  const distilled = distillShareText(input.url);
  if (!distilled) {
    throw new MediaEngineError("INVALID_URL", 400, "No valid HTTP or HTTPS URL found");
  }

  const safe = await assertSafeUrl(distilled.cleanUrl);
  const initialCanonical = safe.canonicalUrl;
  const initialParsed = new URL(initialCanonical);
  const detected =
    distilled.platform === "direct"
      ? detectPlatform(initialParsed)
      : { platform: distilled.platform, glyph: distilled.glyph };
  const canonicalUrl =
    detected.platform === "xiaohongshu"
      ? normalizeXiaohongshuUrl(initialCanonical, distilled.cleanUrl)
      : initialCanonical;
  const parsedCanonical = canonicalUrl === initialCanonical ? initialParsed : new URL(canonicalUrl);

  const pathnameLower = parsedCanonical.pathname.toLowerCase();
  const ext = path.extname(pathnameLower);

  let headInfo: {
    status: number | null;
    contentType: string;
    contentLength: number | null;
  } | null = null;
  if (detected.platform === "direct" && !pathnameLower.endsWith(".m3u8")) {
    headInfo = await headInspectUrl(canonicalUrl);
    if (headInfo.status !== null && headInfo.status >= 400) {
      throw new MediaEngineError(
        "PROBE_FAILED",
        422,
        `Target URL returned HTTP ${headInfo.status}`,
      );
    }
  }

  const cacheAndReturn = (result: ProbeResult): ProbeResult => {
    setCachedProbeResult(result.canonicalUrl, result);
    if (initialCanonical !== result.canonicalUrl) {
      setCachedProbeResult(initialCanonical, result);
    }
    return result;
  };

  const isHls =
    detected.platform === "m3u8" ||
    pathnameLower.endsWith(".m3u8") ||
    (headInfo?.contentType.includes("mpegurl") ?? false);

  if (isHls) {
    const manifest = await inspectM3u8AndValidateUrls(canonicalUrl);
    let durationSec = manifest.durationSec;
    let maxHeight = manifest.maxHeight;
    let ffBitrateBps: number | null = null;
    let ffVideoCodecLabel: string | undefined;
    let ffAudioCodecLabel: string | undefined;

    try {
      const ff = await probeWithFfprobe(canonicalUrl, {
        bypassExtractorProxy: safe.bypassExtractorProxy,
        platform: "m3u8",
      });
      const rawDur = ff.format?.duration ? Number.parseFloat(ff.format.duration) : null;
      if (rawDur !== null && Number.isFinite(rawDur) && rawDur > 0) {
        durationSec = Math.round(rawDur);
      }
      const rawBitrate = ff.format?.bit_rate ? Number.parseInt(ff.format.bit_rate, 10) : null;
      if (rawBitrate !== null && Number.isFinite(rawBitrate) && rawBitrate > 0) {
        ffBitrateBps = rawBitrate;
      }
      for (const stream of ff.streams ?? []) {
        if (stream.codec_type === "video") {
          if (
            typeof stream.height === "number" &&
            (maxHeight === null || stream.height > maxHeight)
          ) {
            maxHeight = stream.height;
          }
          if (!ffVideoCodecLabel) {
            ffVideoCodecLabel = formatCodecLabel(
              stream.codec_name,
              stream.avg_frame_rate ?? stream.r_frame_rate,
            );
          }
        } else if (stream.codec_type === "audio" && !ffAudioCodecLabel) {
          ffAudioCodecLabel = formatCodecLabel(stream.codec_name);
        }
      }
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        throw err;
      }
      // Manifest inspection already validated streams if ffprobe could not infer duration
    }

    const hlsVideoOptions = buildVideoOptionsFromMaxHeight(
      maxHeight,
      (cap) => ({
        sizeBytes: estimateHlsSizeForTier(manifest.variants, cap, durationSec, ffBitrateBps),
        codecLabel: ffVideoCodecLabel,
      }),
      ffVideoCodecLabel,
    );

    return cacheAndReturn({
      originalUrl: input.url,
      cleanUrl: canonicalUrl,
      canonicalUrl,
      platform: "m3u8",
      glyph: "link",
      title: deriveTitleFromUrl(canonicalUrl),
      author: parsedCanonical.hostname,
      durationSec,
      durationLabel: formatDurationLabel(durationSec),
      thumbnailUrl: null,
      codecSummary: hlsVideoOptions[0]?.codecLabel ?? ffAudioCodecLabel ?? null,
      options: {
        video: hlsVideoOptions,
        audio: buildAudioOptions(durationSec, undefined, ffAudioCodecLabel),
        text: [],
      },
      engineHint: "ffmpeg",
      bypassExtractorProxy: safe.bypassExtractorProxy,
      sourceHeight: maxHeight,
    });
  }

  const isSubtitleFile =
    SUBTITLE_EXTS.has(ext) ||
    (headInfo?.contentType.includes("text/vtt") ?? false) ||
    (headInfo?.contentType.includes("subrip") ?? false);

  if (isSubtitleFile) {
    return cacheAndReturn({
      originalUrl: input.url,
      cleanUrl: canonicalUrl,
      canonicalUrl,
      platform: detected.platform,
      glyph: detected.glyph,
      title: deriveTitleFromUrl(canonicalUrl),
      author: parsedCanonical.hostname,
      durationSec: null,
      durationLabel: "0:00",
      thumbnailUrl: null,
      options: {
        video: [],
        audio: [],
        text: defaultTextOptions(),
      },
      engineHint: "aria2",
      bypassExtractorProxy: safe.bypassExtractorProxy,
    });
  }

  const isDirectMedia =
    DIRECT_VIDEO_EXTS.has(ext) ||
    DIRECT_AUDIO_EXTS.has(ext) ||
    (headInfo?.contentType.startsWith("video/") ?? false) ||
    (headInfo?.contentType.startsWith("audio/") ?? false) ||
    (headInfo?.contentType.includes("application/octet-stream") ?? false);

  if (isDirectMedia) {
    const ff = await probeWithFfprobe(canonicalUrl, {
      bypassExtractorProxy: safe.bypassExtractorProxy,
      platform: detected.platform,
    });
    const rawDur = ff.format?.duration ? Number.parseFloat(ff.format.duration) : null;
    const durationSec = rawDur !== null && Number.isFinite(rawDur) ? Math.round(rawDur) : null;

    const rawSize = ff.format?.size ? Number.parseInt(ff.format.size, 10) : null;
    const sizeBytes =
      rawSize && Number.isFinite(rawSize) && rawSize > 0
        ? rawSize
        : (headInfo?.contentLength ?? null);

    let maxHeight: number | null = null;
    let hasVideo = false;
    let hasSubtitles = false;
    let ffVideoCodecLabel: string | undefined;
    let ffAudioCodecLabel: string | undefined;
    for (const stream of ff.streams ?? []) {
      if (stream.codec_type === "video") {
        hasVideo = true;
        if (
          typeof stream.height === "number" &&
          (maxHeight === null || stream.height > maxHeight)
        ) {
          maxHeight = stream.height;
        }
        if (!ffVideoCodecLabel) {
          ffVideoCodecLabel = formatCodecLabel(
            stream.codec_name,
            stream.avg_frame_rate ?? stream.r_frame_rate,
          );
        }
      } else if (stream.codec_type === "audio" && !ffAudioCodecLabel) {
        ffAudioCodecLabel = formatCodecLabel(stream.codec_name);
      } else if (stream.codec_type === "subtitle") {
        hasSubtitles = true;
      }
    }

    const title = ff.format?.tags?.title?.trim() || deriveTitleFromUrl(canonicalUrl);
    const author = ff.format?.tags?.artist?.trim() || parsedCanonical.hostname;
    const detectedExt = inferVideoExtFromProbe(ext, headInfo?.contentType, ff.format?.format_name);

    return cacheAndReturn({
      originalUrl: input.url,
      cleanUrl: canonicalUrl,
      canonicalUrl,
      platform: detected.platform,
      glyph: detected.glyph,
      title,
      author,
      durationSec,
      durationLabel: formatDurationLabel(durationSec),
      thumbnailUrl: null,
      codecSummary: (hasVideo ? ffVideoCodecLabel : null) ?? ffAudioCodecLabel ?? null,
      options: {
        video: hasVideo
          ? buildVideoOptionsFromMaxHeight(maxHeight, sizeBytes, ffVideoCodecLabel)
          : [],
        audio: buildAudioOptions(durationSec, !hasVideo ? sizeBytes : undefined, ffAudioCodecLabel),
        text: hasSubtitles ? defaultTextOptions() : [],
      },
      engineHint: "aria2",
      bypassExtractorProxy: safe.bypassExtractorProxy,
      sourceHeight: maxHeight,
      detectedExt,
    });
  }

  // Reject clearly non-HTML, non-media direct responses (e.g. application/json, text/plain, application/xml)
  if (headInfo?.contentType) {
    const mime = headInfo.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (mime && mime !== "text/html" && mime !== "application/xhtml+xml") {
      throw new MediaEngineError("PROBE_FAILED", 422, `Unsupported content type: ${mime}`);
    }
  }

  // Native Bilibili API extractor avoids HTML 412 blocks on cloud IPs when direct Bilibili video URL is used
  if (detected.platform === "bilibili" && !safe.bypassExtractorProxy) {
    try {
      const nativeProbe = await probeBilibiliApi({
        originalUrl: input.url,
        canonicalUrl,
      });
      if (nativeProbe) {
        return cacheAndReturn(nativeProbe);
      }
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        throw err;
      }
      // Fall back to yt-dlp for unsupported subtypes (bangumi, live, etc.)
    }
  }

  // Native Douyin mobile extractor avoids cookie/login walls via anonymous ttwid + _ROUTER_DATA
  if (detected.platform === "douyin" && !safe.bypassExtractorProxy) {
    try {
      const nativeProbe = await probeDouyinMobile({
        originalUrl: input.url,
        canonicalUrl,
      });
      if (nativeProbe) {
        return cacheAndReturn(nativeProbe);
      }
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        throw err;
      }
      // Fall back to yt-dlp for unsupported subtypes
    }
  }

  // Platform URL (YouTube, Bilibili, Douyin, TikTok, X, Instagram, etc.) via yt-dlp
  const config = getServerConfig();
  const externalProxyUrl = !safe.bypassExtractorProxy
    ? getExtractorProxyForPlatform(detected.platform)
    : undefined;

  const buildYtdlpArgs = (proxyOverride?: string): string[] => {
    const args: string[] = [
      "--dump-single-json",
      "--no-playlist",
      "--no-warnings",
      "--js-runtimes",
      "deno",
    ];

    if (config.bgutilPotProviderUrl && detected.platform === "youtube") {
      args.push(
        "--extractor-args",
        `youtubepot-bgutilhttp:base_url=${config.bgutilPotProviderUrl}`,
        "--extractor-args",
        "youtube:player_client=default,mweb,web_embedded",
      );
    }

    const proxyToUse = externalProxyUrl ?? proxyOverride;
    if (proxyToUse) {
      args.push("--proxy", proxyToUse);
    }

    args.push("--", canonicalUrl);
    return args;
  };

  let resStdout: string;
  if (!externalProxyUrl) {
    resStdout = await withSsrfProxy(async (proxy) => {
      try {
        const res = await runSafeBinary("yt-dlp", buildYtdlpArgs(proxy.url), {
          timeoutMs: 35_000,
          env: { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, NO_PROXY: undefined },
        });
        if (proxy.blockedError) {
          throw proxy.blockedError;
        }
        return res.stdout;
      } catch (err) {
        if (proxy.blockedError) {
          throw proxy.blockedError;
        }
        throw err;
      }
    });
  } else {
    const res = await runSafeBinary("yt-dlp", buildYtdlpArgs(), { timeoutMs: 35_000 });
    resStdout = res.stdout;
  }

  let payload: YtdlpJsonPayload;
  try {
    payload = JSON.parse(resStdout) as YtdlpJsonPayload;
  } catch {
    throw new MediaEngineError("PROBE_FAILED", 422, "yt-dlp returned invalid metadata JSON");
  }

  const durationSec =
    typeof payload.duration === "number" && Number.isFinite(payload.duration)
      ? Math.round(payload.duration)
      : null;

  const formats = Array.isArray(payload.formats) ? payload.formats : [];
  if (!hasPlayableYtdlpPayload(payload)) {
    throw new MediaEngineError("PROBE_FAILED", 422, "No playable media formats found at URL");
  }

  let maxHeight: number | null = null;
  let bestVideoWidth: number | null =
    typeof payload.width === "number" && payload.width > 0 ? payload.width : null;
  let bestVideoHeight: number | null =
    typeof payload.height === "number" && payload.height > 0 ? payload.height : null;

  for (const fmt of formats) {
    if (!isPlayableYtdlpFormat(fmt)) continue;
    const vcodec = fmt.vcodec?.trim().toLowerCase();
    if (vcodec && vcodec !== "none" && vcodec !== "images" && typeof fmt.height === "number") {
      if (maxHeight === null || fmt.height > maxHeight) {
        maxHeight = fmt.height;
      }
      if (
        typeof fmt.width === "number" &&
        fmt.width > 0 &&
        (bestVideoHeight === null || fmt.height >= bestVideoHeight)
      ) {
        bestVideoHeight = fmt.height;
        bestVideoWidth = fmt.width;
      }
    }
  }

  const videoOptions = buildVideoOptionsFromMaxHeight(maxHeight, (cap) =>
    resolveYtdlpTierMeta(formats, cap, durationSec),
  );
  const bestAudioMeta = pickBestYtdlpAudio(formats, durationSec);
  const topVideoMeta = resolveYtdlpTierMeta(formats, maxHeight ?? 2160, durationSec);
  const codecSummary =
    videoOptions[0]?.codecLabel ?? topVideoMeta.codecLabel ?? bestAudioMeta.codecLabel ?? null;

  const hasSubtitles =
    Object.keys(payload.subtitles ?? {}).length > 0 ||
    Object.keys(payload.automatic_captions ?? {}).length > 0;

  const xhsShareMeta =
    detected.platform === "xiaohongshu" ? extractXiaohongshuShareMeta(input.url) : null;
  const rawTitle = payload.title?.trim() ?? "";
  const isPlaceholderXhsTitle =
    detected.platform === "xiaohongshu" &&
    (!rawTitle || /^XiaoHongShu video #[0-9a-zA-Z]+$/i.test(rawTitle));
  const title =
    (isPlaceholderXhsTitle ? xhsShareMeta?.title : undefined) ||
    rawTitle ||
    xhsShareMeta?.title ||
    deriveTitleFromUrl(canonicalUrl);

  let thumbnailUrl = payload.thumbnail ?? null;
  if (thumbnailUrl?.startsWith("http://")) {
    try {
      const thumbHost = new URL(thumbnailUrl).hostname.toLowerCase();
      if (
        thumbHost === "rednotecdn.com" ||
        thumbHost.endsWith(".rednotecdn.com") ||
        thumbHost === "xhscdn.com" ||
        thumbHost.endsWith(".xhscdn.com")
      ) {
        thumbnailUrl = `https://${thumbnailUrl.slice("http://".length)}`;
      }
    } catch {
      // Leave malformed thumbnail URL as-is
    }
  }

  const rawDesc = typeof payload.description === "string" ? payload.description.trim() : "";
  const description = rawDesc ? rawDesc.slice(0, 2000) : null;
  const tagCandidates: string[] = [];
  if (Array.isArray(payload.tags)) {
    for (const item of payload.tags) {
      if (typeof item === "string" && item.trim()) {
        tagCandidates.push(item.trim().slice(0, 32));
      }
    }
  }
  for (const tag of [...extractHashtags(rawTitle), ...extractHashtags(rawDesc)]) {
    tagCandidates.push(tag);
  }
  const seenTagKeys = new Set<string>();
  const tags: string[] = [];
  for (const t of tagCandidates) {
    const key = t.toLowerCase();
    if (seenTagKeys.has(key)) continue;
    seenTagKeys.add(key);
    tags.push(t);
    if (tags.length >= 8) break;
  }
  const publishedAt = formatPublishedDate(payload.upload_date, payload.timestamp);
  const resolutionLabel =
    bestVideoWidth && bestVideoHeight ? `${bestVideoWidth}×${bestVideoHeight}` : null;

  return cacheAndReturn({
    originalUrl: input.url,
    cleanUrl: canonicalUrl,
    canonicalUrl,
    platform: detected.platform,
    glyph: detected.glyph,
    title,
    author:
      payload.uploader?.trim() ||
      payload.channel?.trim() ||
      payload.creator?.trim() ||
      xhsShareMeta?.author ||
      parsedCanonical.hostname,
    durationSec,
    durationLabel: formatDurationLabel(durationSec),
    thumbnailUrl,
    description,
    tags,
    publishedAt,
    resolutionLabel,
    codecSummary,
    options: {
      video: videoOptions,
      audio: buildAudioOptions(durationSec, bestAudioMeta.sizeBytes, bestAudioMeta.codecLabel),
      text: hasSubtitles ? defaultTextOptions() : [],
    },
    engineHint: "ytdlp",
    bypassExtractorProxy: safe.bypassExtractorProxy,
  });
}
