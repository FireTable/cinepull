import { createWriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import path from "node:path";

import { parseContentRangeHeader } from "@/lib/engine/bilibili";
import { probeWithFfprobe } from "@/lib/engine/ffmpeg";
import { fetchSsrfSafe, readResponseTextBounded } from "@/lib/engine/http";
import {
  cleanTitleFromHashtags,
  computeCreditCost,
  type EngineDownloadResult,
  extractHashtags,
  formatPublishedDate,
  type FormatOption,
  MediaEngineError,
  type MediaProgressEvent,
  type ProbeResult,
  type QualityTier,
} from "@/lib/engine/types";
import { runSafeBinary } from "@/lib/security/exec";
import { SsrfBlockedError } from "@/lib/security/ssrf";

const DOUYIN_MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const DOUYIN_REFERER = "https://www.douyin.com/";
const IES_REFERER = "https://www.iesdouyin.com/";
const TTWID_REGISTER_URL = "https://ttwid.bytedance.com/ttwid/union/register/";
const TTWID_CACHE_TTL_MS = 30 * 60 * 1000;

const TTWID_REGISTER_BODY = JSON.stringify({
  region: "cn",
  aid: 6383,
  needFid: false,
  service: "www.ixigua.com",
  migrate_info: { ticket: "", source: "node" },
  cbUrlProtocol: "https",
  union: true,
});

interface CachedTtwid {
  ttwid: string;
  expiresAt: number;
}

let cachedTtwid: CachedTtwid | null = null;

export interface DouyinParsedVideo {
  awemeId: string;
  title: string;
  author: string;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  shortEdge: number | null;
  playShortEdge: number | null;
  thumbnailUrl: string | null;
  playUrls: string[];
  description: string | null;
  tags: string[];
  publishedAt: string | null;
}

interface RouterItemShape {
  aweme_id?: string;
  desc?: string;
  create_time?: number;
  author?: {
    nickname?: string;
  };
  video?: {
    duration?: number;
    width?: number;
    height?: number;
    cover?: { url_list?: string[] };
    origin_cover?: { url_list?: string[] };
    play_addr?: {
      uri?: string;
      url_list?: string[];
      width?: number;
      height?: number;
    };
  };
}

function formatBytes(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDurationLabel(sec?: number | null): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return "0:00";
  const rounded = Math.round(sec);
  const h = Math.floor(rounded / 3600);
  const m = Math.floor((rounded % 3600) / 60);
  const s = rounded % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

function normalizeHttpUrl(raw: string | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  if (trimmed.startsWith("http://")) {
    return `https://${trimmed.slice("http://".length)}`;
  }
  return trimmed;
}

function extractTtwidFromHeaders(headers: Headers): string | null {
  const setCookieValues =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : [headers.get("set-cookie") ?? ""];
  for (const header of setCookieValues) {
    const match = header.match(/(?:^|[,\s])ttwid=([^;\s]+)/i);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

/** Extract numeric Douyin aweme ID from standard web or mobile share URLs. */
export function parseDouyinAwemeId(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const isDouyinHost =
    host === "douyin.com" ||
    host.endsWith(".douyin.com") ||
    host === "iesdouyin.com" ||
    host.endsWith(".iesdouyin.com");
  if (!isDouyinHost) return null;

  const modalId = parsed.searchParams.get("modal_id")?.trim();
  if (modalId && /^\d+$/.test(modalId)) {
    return modalId;
  }

  const pathMatch = parsed.pathname.match(/\/(?:share\/)?(?:video|note|slides)\/(\d+)/i);
  if (pathMatch?.[1]) {
    return pathMatch[1];
  }

  return null;
}

/** Convert watermarked Douyin play URLs into ordered, deduplicated no-watermark candidates. */
export function buildNoWatermarkPlayUrls(
  urlList?: readonly string[] | null,
  uri?: string | null,
): string[] {
  const deduped = new Set<string>();
  for (const raw of urlList ?? []) {
    const normalized = normalizeHttpUrl(raw);
    if (!normalized) continue;
    deduped.add(normalized.replace("/playwm/", "/play/"));
  }
  if (typeof uri === "string" && uri.trim().length > 0) {
    deduped.add(
      `https://www.iesdouyin.com/aweme/v1/play/?video_id=${encodeURIComponent(uri.trim())}&ratio=1080p&line=0`,
    );
  }
  return [...deduped];
}

function extractJsonObjectAfter(html: string, markerRegex: RegExp): unknown {
  const match = markerRegex.exec(html);
  if (!match) return null;

  let start = match.index + match[0].length;
  while (start < html.length && /\s/.test(html[start] ?? "")) {
    start += 1;
  }
  if (html[start] !== "{") return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1)) as unknown;
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

function findVideoInfoItem(root: unknown): RouterItemShape | null {
  const visited = new Set<unknown>();
  const stack: unknown[] = [root];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) {
        stack.push(current[i]);
      }
      continue;
    }

    const record = current as Record<string, unknown>;
    const videoInfoRes = record.videoInfoRes;
    if (videoInfoRes && typeof videoInfoRes === "object") {
      const itemList = (videoInfoRes as Record<string, unknown>).item_list;
      if (Array.isArray(itemList) && itemList[0] && typeof itemList[0] === "object") {
        return itemList[0] as RouterItemShape;
      }
    }

    for (const value of Object.values(record)) {
      if (value && typeof value === "object") {
        stack.push(value);
      }
    }
  }

  return null;
}

/** Parse mobile share page `window._ROUTER_DATA` into normalized video metadata + streams. */
export function extractDouyinRouterVideo(
  html: string,
  fallbackAwemeId?: string,
): DouyinParsedVideo | null {
  const routerData = extractJsonObjectAfter(html, /window\._ROUTER_DATA\s*=\s*/);
  if (!routerData) return null;

  const item = findVideoInfoItem(routerData);
  if (!item?.video) return null;

  const playUrls = buildNoWatermarkPlayUrls(
    item.video.play_addr?.url_list,
    item.video.play_addr?.uri,
  );
  if (playUrls.length === 0) return null;

  const awemeId =
    typeof item.aweme_id === "string" && item.aweme_id.trim()
      ? item.aweme_id.trim()
      : (fallbackAwemeId ?? "");

  const width =
    typeof item.video.width === "number" && item.video.width > 0 ? item.video.width : null;
  const height =
    typeof item.video.height === "number" && item.video.height > 0 ? item.video.height : null;
  const shortEdge = width && height ? Math.min(width, height) : null;

  const playW =
    typeof item.video.play_addr?.width === "number" && item.video.play_addr.width > 0
      ? item.video.play_addr.width
      : null;
  const playH =
    typeof item.video.play_addr?.height === "number" && item.video.play_addr.height > 0
      ? item.video.play_addr.height
      : null;
  const playShortEdge = playW && playH ? Math.min(playW, playH) : shortEdge;

  const rawDuration = item.video.duration;
  const durationSec =
    typeof rawDuration === "number" && Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.max(1, Math.round(rawDuration / 1000))
      : null;

  const thumbnailUrl =
    normalizeHttpUrl(item.video.cover?.url_list?.[0]) ??
    normalizeHttpUrl(item.video.origin_cover?.url_list?.[0]);

  const fullDesc = typeof item.desc === "string" ? item.desc.trim() : "";
  const tags = extractHashtags(fullDesc);
  const cleanedHeadline = fullDesc ? cleanTitleFromHashtags(fullDesc) : "";
  const title = cleanedHeadline || fullDesc || (awemeId ? `Douyin ${awemeId}` : "Douyin Video");
  const description =
    fullDesc && (fullDesc !== title || fullDesc.length > 48) ? fullDesc.slice(0, 2000) : null;
  const publishedAt = formatPublishedDate(null, item.create_time);

  return {
    awemeId,
    title,
    author:
      typeof item.author?.nickname === "string" && item.author.nickname.trim()
        ? item.author.nickname.trim()
        : "Douyin",
    durationSec,
    width,
    height,
    shortEdge,
    playShortEdge,
    thumbnailUrl,
    playUrls,
    description,
    tags,
    publishedAt,
  };
}

async function getAnonymousDouyinTtwid(
  forceRefresh = false,
  signal?: AbortSignal,
): Promise<string> {
  const now = Date.now();
  if (!forceRefresh && cachedTtwid && cachedTtwid.expiresAt > now) {
    return cachedTtwid.ttwid;
  }

  const { response } = await fetchSsrfSafe(TTWID_REGISTER_URL, {
    method: "POST",
    headers: {
      "user-agent": DOUYIN_MOBILE_UA,
      referer: DOUYIN_REFERER,
      "content-type": "application/json",
    },
    body: TTWID_REGISTER_BODY,
    timeoutMs: 10_000,
    signal,
  });

  const ttwid = extractTtwidFromHeaders(response.headers);
  await response.body?.cancel().catch(() => {});

  if (!response.ok || !ttwid) {
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `Douyin anonymous ttwid registration failed (HTTP ${response.status})`,
    );
  }

  cachedTtwid = {
    ttwid,
    expiresAt: now + TTWID_CACHE_TTL_MS,
  };
  return ttwid;
}

async function fetchDouyinSharePage(
  awemeId: string,
  ttwid: string,
  signal?: AbortSignal,
): Promise<DouyinParsedVideo | null> {
  const shareUrl = `https://www.iesdouyin.com/share/video/${encodeURIComponent(awemeId)}/`;
  const { response } = await fetchSsrfSafe(shareUrl, {
    headers: {
      "user-agent": DOUYIN_MOBILE_UA,
      referer: DOUYIN_REFERER,
      cookie: `ttwid=${ttwid}`,
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    },
    timeoutMs: 12_000,
    maxHops: 5,
    signal,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `Douyin share page returned HTTP ${response.status}`,
    );
  }

  const html = await readResponseTextBounded(response, 4 * 1024 * 1024);
  return extractDouyinRouterVideo(html, awemeId);
}

async function loadDouyinVideoInfo(
  awemeId: string,
  signal?: AbortSignal,
): Promise<DouyinParsedVideo> {
  const initialTtwid = await getAnonymousDouyinTtwid(false, signal);
  const firstAttempt = await fetchDouyinSharePage(awemeId, initialTtwid, signal);
  if (firstAttempt) {
    return firstAttempt;
  }

  // Refresh anonymous ttwid once if cached cookie stopped hydrating _ROUTER_DATA.
  const freshTtwid = await getAnonymousDouyinTtwid(true, signal);
  const retryAttempt = await fetchDouyinSharePage(awemeId, freshTtwid, signal);
  if (retryAttempt) {
    return retryAttempt;
  }

  throw new MediaEngineError(
    "PROBE_FAILED",
    422,
    "Douyin share page returned no playable video metadata",
  );
}

async function probeStreamSizeBytes(
  urls: readonly string[],
  signal?: AbortSignal,
): Promise<number | undefined> {
  for (const url of urls) {
    try {
      const { response } = await fetchSsrfSafe(url, {
        headers: {
          "user-agent": DOUYIN_MOBILE_UA,
          referer: IES_REFERER,
          range: "bytes=0-0",
        },
        timeoutMs: 8_000,
        maxHops: 5,
        signal,
      });

      const contentRange = parseContentRangeHeader(response.headers.get("content-range"));
      const contentLenHeader = response.headers.get("content-length");
      await response.body?.cancel().catch(() => {});

      if (response.status === 206 && contentRange?.total) {
        return contentRange.total;
      }
      if (response.status === 200 && contentLenHeader && /^\d+$/.test(contentLenHeader)) {
        const len = Number.parseInt(contentLenHeader, 10);
        if (len > 0) return len;
      }
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        throw err;
      }
    }
  }
  return undefined;
}

/** Probe Douyin share metadata + no-watermark stream size without login cookies or paid proxies. */
export async function probeDouyinMobile(input: {
  originalUrl: string;
  canonicalUrl: string;
}): Promise<ProbeResult | null> {
  const awemeId = parseDouyinAwemeId(input.canonicalUrl);
  if (!awemeId) return null;

  const info = await loadDouyinVideoInfo(awemeId);
  const sizeBytes = await probeStreamSizeBytes(info.playUrls);
  const formattedSize = formatBytes(sizeBytes);

  const effectiveShortEdge = info.shortEdge ?? 720;
  const playShortEdge = info.playShortEdge ?? effectiveShortEdge;
  const videoOptions: FormatOption[] = [];

  if (playShortEdge >= 2160) {
    videoOptions.push({
      id: "4k_mp4",
      name: "4K MP4",
      ext: "mp4",
      cost: computeCreditCost("video", "4k_mp4"),
      sizeBytes,
      size: formattedSize,
      height: 2160,
    });
  }
  if (effectiveShortEdge >= 1080) {
    videoOptions.push({
      id: "1080p_mp4",
      name: "1080p MP4",
      ext: "mp4",
      cost: computeCreditCost("video", "1080p_mp4"),
      sizeBytes,
      size: formattedSize,
      height: 1080,
    });
  }
  videoOptions.push({
    id: "720p_mp4",
    name: "720p MP4",
    ext: "mp4",
    cost: computeCreditCost("video", "720p_mp4"),
    sizeBytes,
    size: formattedSize,
    height: Math.min(effectiveShortEdge, 720),
  });

  return {
    originalUrl: input.originalUrl,
    cleanUrl: input.canonicalUrl,
    canonicalUrl: input.canonicalUrl,
    platform: "douyin",
    glyph: "douyin",
    title: info.title,
    author: info.author,
    durationSec: info.durationSec,
    durationLabel: formatDurationLabel(info.durationSec),
    thumbnailUrl: info.thumbnailUrl,
    description: info.description,
    tags: info.tags,
    publishedAt: info.publishedAt,
    resolutionLabel: info.width && info.height ? `${info.width}×${info.height}` : null,
    options: {
      video: videoOptions,
      audio: [
        {
          id: "m4a",
          name: "M4A",
          ext: "m4a",
          cost: computeCreditCost("audio", "m4a"),
          size: "—",
        },
        {
          id: "mp3_320k",
          name: "MP3 320k",
          ext: "mp3",
          cost: computeCreditCost("audio", "mp3_320k"),
          size: "—",
        },
      ],
      text: [],
    },
    engineHint: "douyin",
    bypassExtractorProxy: false,
    sourceHeight: effectiveShortEdge,
  };
}

async function downloadDouyinStreamWithFallback(
  urls: readonly string[],
  outPath: string,
  options: {
    signal?: AbortSignal;
    onBytes?: (downloaded: number, totalBytes: number | null) => void;
  },
): Promise<number> {
  if (urls.length === 0) {
    throw new MediaEngineError("EXEC_FAILED", 502, "No Douyin CDN stream URLs returned");
  }

  let lastError: unknown;
  for (const candidate of urls) {
    const ws = createWriteStream(outPath);
    try {
      const { response } = await fetchSsrfSafe(candidate, {
        headers: {
          "user-agent": DOUYIN_MOBILE_UA,
          referer: IES_REFERER,
        },
        timeoutMs: 60_000,
        maxHops: 5,
        signal: options.signal,
      });

      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel().catch(() => {});
        throw new MediaEngineError(
          "EXEC_FAILED",
          502,
          `Douyin CDN returned HTTP ${response.status}`,
        );
      }

      const contentLenHeader = response.headers.get("content-length");
      const contentRange = parseContentRangeHeader(response.headers.get("content-range"));
      const totalBytes =
        contentRange?.total ??
        (contentLenHeader && /^\d+$/.test(contentLenHeader)
          ? Number.parseInt(contentLenHeader, 10)
          : null);

      if (!response.body) {
        throw new MediaEngineError("EXEC_FAILED", 502, "Douyin CDN returned empty response body");
      }

      const reader = response.body.getReader();
      let downloaded = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          downloaded += value.byteLength;
          if (!ws.write(value)) {
            await new Promise<void>((resolve, reject) => {
              ws.once("drain", resolve);
              ws.once("error", reject);
            });
          }
          options.onBytes?.(downloaded, totalBytes);
        }
      } finally {
        reader.releaseLock();
      }

      await new Promise<void>((resolve, reject) => {
        ws.end(() => resolve());
        ws.on("error", reject);
      });

      if (downloaded <= 0) {
        throw new MediaEngineError("EXEC_FAILED", 502, "Douyin CDN downloaded 0 bytes");
      }
      return downloaded;
    } catch (err) {
      ws.destroy();
      await rm(outPath, { force: true }).catch(() => {});
      if (err instanceof SsrfBlockedError) {
        throw err;
      }
      lastError = err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new MediaEngineError("EXEC_FAILED", 502, "Douyin CDN download failed");
}

/** Download watermark-free Douyin MP4 (or extract audio) through SSRF-safe HTTP + ffmpeg. */
export async function downloadWithDouyin(params: {
  canonicalUrl: string;
  mode: "video" | "audio";
  quality: QualityTier;
  jobDir: string;
  signal?: AbortSignal;
  onProgress?: (ev: MediaProgressEvent) => void;
}): Promise<EngineDownloadResult> {
  const awemeId = parseDouyinAwemeId(params.canonicalUrl);
  if (!awemeId) {
    throw new MediaEngineError("INVALID_URL", 400, "Unsupported Douyin URL for native downloader");
  }

  const info = await loadDouyinVideoInfo(awemeId, params.signal);
  const rawPath = path.join(params.jobDir, "douyin-raw.mp4");
  const startedAt = Date.now();

  params.onProgress?.({ stage: "downloading", pct: 5 });
  await downloadDouyinStreamWithFallback(info.playUrls, rawPath, {
    signal: params.signal,
    onBytes: (dl, total) => {
      const pct = total ? Math.min(86, 8 + Math.round((dl / total) * 78)) : 45;
      const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
      const speedText = `${(dl / 1024 / 1024 / elapsedSec).toFixed(1)} MB/s`;
      params.onProgress?.({
        stage: "downloading",
        pct,
        speedText,
        downloadedBytes: dl,
        totalBytes: total ?? undefined,
      });
    },
  });

  params.onProgress?.({ stage: "merging", pct: 90 });

  if (params.mode === "audio") {
    const ext = params.quality === "mp3_320k" ? "mp3" : "m4a";
    const outPath = path.join(params.jobDir, `artifact.${ext}`);
    const ffArgs =
      ext === "mp3"
        ? [
            "-nostdin",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            rawPath,
            "-vn",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "320k",
            "--",
            outPath,
          ]
        : [
            "-nostdin",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            rawPath,
            "-vn",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-movflags",
            "+faststart",
            "--",
            outPath,
          ];
    await runSafeBinary("ffmpeg", ffArgs, { timeoutMs: 180_000 });
    await rm(rawPath, { force: true }).catch(() => {});

    const verified = await probeWithFfprobe(outPath);
    if (!verified.streams || verified.streams.length === 0) {
      throw new MediaEngineError("EXEC_FAILED", 502, "Muxed Douyin audio has no valid streams");
    }
    const infoStat = await stat(outPath);
    return {
      absPath: outPath,
      fileName: `artifact.${ext}`,
      ext,
      sizeBytes: infoStat.size,
      durationSec: info.durationSec,
    };
  }

  const outPath = path.join(params.jobDir, "artifact.mp4");
  await runSafeBinary(
    "ffmpeg",
    [
      "-nostdin",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      rawPath,
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      "--",
      outPath,
    ],
    { timeoutMs: 240_000 },
  );
  await rm(rawPath, { force: true }).catch(() => {});

  const verified = await probeWithFfprobe(outPath);
  if (!verified.streams || verified.streams.length === 0) {
    throw new MediaEngineError("EXEC_FAILED", 502, "Muxed Douyin MP4 has no valid streams");
  }
  const infoStat = await stat(outPath);
  return {
    absPath: outPath,
    fileName: "artifact.mp4",
    ext: "mp4",
    sizeBytes: infoStat.size,
    durationSec: info.durationSec,
  };
}
