import { createWriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import path from "node:path";

import { probeWithFfprobe } from "@/lib/engine/ffmpeg";
import { fetchSsrfSafe, readResponseTextBounded } from "@/lib/engine/http";
import {
  buildAudioOptions,
  computeCreditCost,
  extractHashtags,
  formatBytes,
  formatCodecLabel,
  formatDurationLabel,
  formatPublishedDate,
  MediaEngineError,
  type EngineDownloadResult,
  type FormatOption,
  type MediaProgressEvent,
  type ProbeResult,
  type QualityTier,
} from "@/lib/engine/types";
import { runSafeBinary } from "@/lib/security/exec";
import { assertSafeUrl, SsrfBlockedError } from "@/lib/security/ssrf";

const BILI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BILI_REFERER = "https://www.bilibili.com/";
const SPI_CACHE_TTL_MS = 30 * 60 * 1000;

export interface BilibiliVideoRef {
  bvid?: string;
  aid?: string;
  page: number;
}

export interface BilibiliDashStream {
  id: number;
  baseUrl?: string;
  base_url?: string;
  backupUrl?: string[];
  backup_url?: string[];
  bandwidth?: number;
  width?: number;
  height?: number;
  codecs?: string;
  frameRate?: string;
  frame_rate?: string;
}

interface BilibiliViewResponse {
  code: number;
  message?: string;
  data?: {
    bvid?: string;
    aid?: number;
    cid?: number;
    title?: string;
    desc?: string;
    pubdate?: number;
    tname?: string;
    pic?: string;
    duration?: number;
    dimension?: { width?: number; height?: number };
    owner?: { name?: string };
    pages?: Array<{
      page?: number;
      cid?: number;
      duration?: number;
      part?: string;
    }>;
  };
}

interface BilibiliPlayurlResponse {
  code: number;
  message?: string;
  data?: {
    accept_quality?: number[];
    dash?: {
      duration?: number;
      video?: BilibiliDashStream[];
      audio?: BilibiliDashStream[];
    };
    durl?: Array<{
      url?: string;
      backup_url?: string[];
      size?: number;
    }>;
  };
}

let cachedSpi: { buvid3: string; buvid4: string; expiresAt: number } | null = null;

export function parseBilibiliVideoRef(urlStr: string): BilibiliVideoRef | null {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== "www.bilibili.com" && host !== "bilibili.com" && host !== "m.bilibili.com") {
    return null;
  }

  const pageRaw = parsed.searchParams.get("p");
  const parsedPage = pageRaw && /^\d+$/.test(pageRaw) ? Number.parseInt(pageRaw, 10) : 1;
  const page = Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;

  const bvMatch = parsed.pathname.match(/\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/);
  if (bvMatch) {
    return { bvid: bvMatch[1], page };
  }

  const avMatch = parsed.pathname.match(/\/video\/av(\d+)(?:\/|$)/i);
  if (avMatch) {
    return { aid: avMatch[1], page };
  }

  return null;
}

async function getAnonymousBuvidCookies(): Promise<{ buvid3: string; buvid4: string }> {
  const now = Date.now();
  if (cachedSpi && cachedSpi.expiresAt > now) {
    return { buvid3: cachedSpi.buvid3, buvid4: cachedSpi.buvid4 };
  }

  const { response } = await fetchSsrfSafe("https://api.bilibili.com/x/frontend/finger/spi", {
    headers: { "user-agent": BILI_UA, referer: BILI_REFERER },
    timeoutMs: 10_000,
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `Bilibili SPI returned HTTP ${response.status}`,
    );
  }

  const raw = await readResponseTextBounded(response, 64 * 1024);
  const parsed = JSON.parse(raw) as {
    code?: number;
    data?: { b_3?: string; b_4?: string };
  };

  if (parsed.code !== 0 || !parsed.data?.b_3) {
    throw new MediaEngineError("PROBE_FAILED", 422, "Bilibili SPI did not return buvid3");
  }

  cachedSpi = {
    buvid3: parsed.data.b_3,
    buvid4: parsed.data.b_4 ?? "",
    expiresAt: now + SPI_CACHE_TTL_MS,
  };
  return { buvid3: cachedSpi.buvid3, buvid4: cachedSpi.buvid4 };
}

function buildBiliHeaders(cookies: { buvid3: string; buvid4: string }): Record<string, string> {
  const cookieHeader = cookies.buvid4
    ? `buvid3=${cookies.buvid3}; buvid4=${cookies.buvid4}`
    : `buvid3=${cookies.buvid3}`;
  return {
    "user-agent": BILI_UA,
    referer: BILI_REFERER,
    cookie: cookieHeader,
  };
}

async function fetchBilibiliJson<T>(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<T> {
  const { response } = await fetchSsrfSafe(url, {
    headers,
    timeoutMs: 12_000,
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `Bilibili API returned HTTP ${response.status}`,
    );
  }
  const text = await readResponseTextBounded(response, 2 * 1024 * 1024);
  return JSON.parse(text) as T;
}

function streamUrlsOf(stream: BilibiliDashStream | undefined): string[] {
  if (!stream) return [];
  const candidates = [
    stream.baseUrl,
    stream.base_url,
    ...(stream.backupUrl ?? []),
    ...(stream.backup_url ?? []),
  ];
  const deduped = new Set<string>();
  for (const item of candidates) {
    if (typeof item === "string" && /^https?:\/\//i.test(item)) {
      deduped.add(item);
    }
  }
  return [...deduped];
}

export function pickBestDashTracks(
  videos: readonly BilibiliDashStream[],
  audios: readonly BilibiliDashStream[],
  capHeight: number,
): { video: BilibiliDashStream | null; audio: BilibiliDashStream | null } {
  const validVideos = videos.filter((s) => streamUrlsOf(s).length > 0);
  const underCap = validVideos.filter((s) => typeof s.height !== "number" || s.height <= capHeight);
  const pool = underCap.length > 0 ? underCap : validVideos;

  const sortedVideos = [...pool].sort((a, b) => {
    const hDiff = (b.height ?? 0) - (a.height ?? 0);
    if (hDiff !== 0) return hDiff;
    const aAvc = a.codecs?.toLowerCase().startsWith("avc1") ? 1 : 0;
    const bAvc = b.codecs?.toLowerCase().startsWith("avc1") ? 1 : 0;
    if (bAvc !== aAvc) return bAvc - aAvc;
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0);
  });

  const validAudios = audios.filter((s) => streamUrlsOf(s).length > 0);
  const sortedAudios = [...validAudios].sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0));

  return {
    video: sortedVideos[0] ?? null,
    audio: sortedAudios[0] ?? null,
  };
}

function capHeightForQuality(quality: QualityTier): number {
  switch (quality) {
    case "4k_mp4":
      return 2160;
    case "1080p_mp4":
      return 1080;
    case "720p_mp4":
    default:
      return 720;
  }
}

function normalizeThumbnailUrl(pic: string | undefined): string | null {
  if (!pic) return null;
  if (pic.startsWith("http://")) {
    return `https://${pic.slice("http://".length)}`;
  }
  return pic;
}

async function loadVideoMetadataAndPlayurl(
  ref: BilibiliVideoRef,
  signal?: AbortSignal,
): Promise<{
  bvid: string;
  cid: number;
  title: string;
  author: string;
  durationSec: number | null;
  thumbnailUrl: string | null;
  description: string | null;
  tags: string[];
  publishedAt: string | null;
  resolutionLabel: string | null;
  partLabel: string | null;
  dimensionHeight: number | null;
  playData: NonNullable<BilibiliPlayurlResponse["data"]>;
}> {
  const cookies = await getAnonymousBuvidCookies();
  const headers = buildBiliHeaders(cookies);
  const idQuery = ref.bvid
    ? `bvid=${encodeURIComponent(ref.bvid)}`
    : `aid=${encodeURIComponent(ref.aid ?? "")}`;

  const viewRes = await fetchBilibiliJson<BilibiliViewResponse>(
    `https://api.bilibili.com/x/web-interface/view?${idQuery}`,
    headers,
    signal,
  );
  if (viewRes.code !== 0 || !viewRes.data?.bvid) {
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `Bilibili view API error (${viewRes.code}): ${viewRes.message ?? "unknown"}`,
    );
  }

  const pages = Array.isArray(viewRes.data.pages) ? viewRes.data.pages : [];
  const targetPage = pages.find((p) => p.page === ref.page) ?? pages[0];
  const cid = targetPage?.cid ?? viewRes.data.cid;
  if (!cid) {
    throw new MediaEngineError("PROBE_FAILED", 422, "Bilibili video cid missing");
  }

  const durationRaw = targetPage?.duration ?? viewRes.data.duration;
  const durationSec =
    typeof durationRaw === "number" && Number.isFinite(durationRaw) && durationRaw > 0
      ? Math.round(durationRaw)
      : null;

  const playRes = await fetchBilibiliJson<BilibiliPlayurlResponse>(
    `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(viewRes.data.bvid)}&cid=${cid}&qn=80&fnval=16&fourk=1`,
    headers,
    signal,
  );

  if (playRes.code !== 0 || !playRes.data) {
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `Bilibili playurl API error (${playRes.code}): ${playRes.message ?? "unknown"}`,
    );
  }

  const hasDash = (playRes.data.dash?.video?.length ?? 0) > 0;
  const hasDurl = (playRes.data.durl?.length ?? 0) > 0;
  if (!hasDash && !hasDurl) {
    throw new MediaEngineError("PROBE_FAILED", 422, "Bilibili returned no playable video streams");
  }

  const rawDesc = typeof viewRes.data.desc === "string" ? viewRes.data.desc.trim() : "";
  const description = rawDesc && rawDesc !== "-" ? rawDesc.slice(0, 2000) : null;
  const tagCandidates: string[] = [];
  if (typeof viewRes.data.tname === "string" && viewRes.data.tname.trim()) {
    tagCandidates.push(viewRes.data.tname.trim());
  }
  if (description) {
    tagCandidates.push(...extractHashtags(description));
  }
  const seenBiliTags = new Set<string>();
  const tags: string[] = [];
  for (const tag of tagCandidates) {
    const k = tag.toLowerCase();
    if (seenBiliTags.has(k)) continue;
    seenBiliTags.add(k);
    tags.push(tag);
    if (tags.length >= 8) break;
  }
  const publishedAt = formatPublishedDate(null, viewRes.data.pubdate);
  const dimW = viewRes.data.dimension?.width;
  const dimH = viewRes.data.dimension?.height;
  const dimensionHeight =
    typeof dimH === "number" && Number.isFinite(dimH) && dimH > 0 ? dimH : null;
  const resolutionLabel =
    typeof dimW === "number" && dimW > 0 && dimensionHeight ? `${dimW}×${dimensionHeight}` : null;
  const partLabel = formatBilibiliPartLabel(pages, ref.page);

  return {
    bvid: viewRes.data.bvid,
    cid,
    title: viewRes.data.title?.trim() || viewRes.data.bvid,
    author: viewRes.data.owner?.name?.trim() || "Bilibili",
    durationSec,
    thumbnailUrl: normalizeThumbnailUrl(viewRes.data.pic),
    description,
    tags,
    publishedAt,
    resolutionLabel,
    partLabel,
    dimensionHeight,
    playData: playRes.data,
  };
}

/** Format `"P2/12 · Part Title"` for multi-part Bilibili videos, or `null` for single-part videos. */
export function formatBilibiliPartLabel(
  pages: ReadonlyArray<{ page?: number; part?: string }>,
  requestedPage: number,
): string | null {
  if (!Array.isArray(pages) || pages.length <= 1) return null;
  const targetPage = pages.find((p) => p.page === requestedPage) ?? pages[0];
  const pageNum = targetPage?.page ?? requestedPage;
  const rawPart = typeof targetPage?.part === "string" ? targetPage.part.trim() : "";
  return rawPart ? `P${pageNum}/${pages.length} · ${rawPart}` : `P${pageNum}/${pages.length}`;
}

export interface BilibiliStreamSummary {
  maxHeight: number | null;
  effectiveMax: number;
  videoOptions: FormatOption[];
  audioOptions: FormatOption[];
  codecSummary: string | null;
  streamCapped: boolean;
}

/** Build Bilibili format options, codec labels, and anonymous stream-cap flag. */
export function summarizeBilibiliStreams(input: {
  videos: readonly BilibiliDashStream[];
  audios: readonly BilibiliDashStream[];
  durationSec: number | null;
  acceptQuality?: number[];
  dimensionHeight?: number | null;
  durlSize?: number | null;
}): BilibiliStreamSummary {
  let maxHeight: number | null = null;
  for (const v of input.videos) {
    if (typeof v.height === "number" && (maxHeight === null || v.height > maxHeight)) {
      maxHeight = v.height;
    }
  }
  if (maxHeight === null && input.acceptQuality?.length) {
    const maxQn = Math.max(...input.acceptQuality);
    if (maxQn >= 120) maxHeight = 2160;
    else if (maxQn >= 80) maxHeight = 1080;
    else maxHeight = 720;
  }

  const effectiveMax = maxHeight ?? 720;
  const resolveTierMeta = (
    cap: number,
  ): { sizeBytes: number | undefined; codecLabel: string | undefined } => {
    const picked = pickBestDashTracks(input.videos, input.audios, cap);
    let sizeBytes: number | undefined;
    if (picked.video?.bandwidth && input.durationSec) {
      const totalBps = picked.video.bandwidth + (picked.audio?.bandwidth ?? 128_000);
      sizeBytes = Math.round((totalBps * input.durationSec) / 8);
    } else if (typeof input.durlSize === "number" && input.durlSize > 0) {
      sizeBytes = input.durlSize;
    }
    const codecLabel = formatCodecLabel(
      picked.video?.codecs,
      picked.video?.frameRate ?? picked.video?.frame_rate,
    );
    return { sizeBytes, codecLabel };
  };

  const videoOptions: FormatOption[] = [];
  if (effectiveMax >= 2160) {
    const { sizeBytes, codecLabel } = resolveTierMeta(2160);
    videoOptions.push({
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
    const { sizeBytes, codecLabel } = resolveTierMeta(1080);
    videoOptions.push({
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
  {
    const { sizeBytes, codecLabel } = resolveTierMeta(720);
    videoOptions.push({
      id: "720p_mp4",
      name: "720p MP4",
      ext: "mp4",
      cost: computeCreditCost("video", "720p_mp4", sizeBytes),
      sizeBytes,
      size: formatBytes(sizeBytes),
      height: Math.min(effectiveMax, 720),
      ...(codecLabel ? { codecLabel } : {}),
    });
  }

  const pickedAudio = pickBestDashTracks(input.videos, input.audios, 720).audio;
  const m4aBytes =
    pickedAudio?.bandwidth && input.durationSec
      ? Math.round((pickedAudio.bandwidth * input.durationSec) / 8)
      : undefined;
  const m4aCodecLabel = formatCodecLabel(pickedAudio?.codecs);
  const audioOptions = buildAudioOptions(input.durationSec, m4aBytes, m4aCodecLabel);

  const codecSummary = videoOptions[0]?.codecLabel ?? m4aCodecLabel ?? null;
  const streamCapped = Boolean(
    typeof input.dimensionHeight === "number" &&
    input.dimensionHeight >= 1080 &&
    effectiveMax < 1080,
  );

  return {
    maxHeight,
    effectiveMax,
    videoOptions,
    audioOptions,
    codecSummary,
    streamCapped,
  };
}

export async function probeBilibiliApi(input: {
  originalUrl: string;
  canonicalUrl: string;
}): Promise<ProbeResult | null> {
  const ref = parseBilibiliVideoRef(input.canonicalUrl);
  if (!ref) return null;

  const info = await loadVideoMetadataAndPlayurl(ref);
  const summary = summarizeBilibiliStreams({
    videos: info.playData.dash?.video ?? [],
    audios: info.playData.dash?.audio ?? [],
    durationSec: info.durationSec,
    acceptQuality: info.playData.accept_quality,
    dimensionHeight: info.dimensionHeight,
    durlSize: info.playData.durl?.[0]?.size ?? null,
  });

  return {
    originalUrl: input.originalUrl,
    cleanUrl: input.canonicalUrl,
    canonicalUrl: input.canonicalUrl,
    platform: "bilibili",
    glyph: "bilibili",
    title: info.title,
    author: info.author,
    durationSec: info.durationSec,
    durationLabel: formatDurationLabel(info.durationSec),
    thumbnailUrl: info.thumbnailUrl,
    description: info.description,
    tags: info.tags,
    publishedAt: info.publishedAt,
    resolutionLabel: info.resolutionLabel,
    codecSummary: summary.codecSummary,
    partLabel: info.partLabel,
    streamCapped: summary.streamCapped,
    options: {
      video: summary.videoOptions,
      audio: summary.audioOptions,
      text: [],
    },
    engineHint: "bilibili",
    bypassExtractorProxy: false,
    sourceHeight: summary.maxHeight,
  };
}

const BILI_CHUNK_BYTES = 4 * 1024 * 1024;

export function parseContentRangeHeader(
  header: string | null,
): { start: number; end: number; total: number } | null {
  if (!header) return null;
  const match = header.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!match) return null;
  const start = Number.parseInt(match[1], 10);
  const end = Number.parseInt(match[2], 10);
  const total = Number.parseInt(match[3], 10);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    end < start ||
    total <= 0
  ) {
    return null;
  }
  return { start, end, total };
}

async function pipeResponseBodyToStream(
  response: Response,
  ws: ReturnType<typeof createWriteStream>,
  onChunk: (byteLen: number) => void,
): Promise<number> {
  if (!response.body) return 0;
  const reader = response.body.getReader();
  let written = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      written += value.byteLength;
      if (!ws.write(value)) {
        await new Promise<void>((resolve, reject) => {
          ws.once("drain", resolve);
          ws.once("error", reject);
        });
      }
      onChunk(value.byteLength);
    }
  } finally {
    reader.releaseLock();
  }
  return written;
}

async function downloadStreamWithFallback(
  urls: readonly string[],
  outPath: string,
  options: {
    signal?: AbortSignal;
    onBytes?: (downloaded: number, totalBytes: number | null) => void;
  },
): Promise<number> {
  if (urls.length === 0) {
    throw new MediaEngineError("EXEC_FAILED", 502, "No Bilibili CDN stream URLs returned");
  }

  let lastError: unknown;
  for (const candidate of urls) {
    const ws = createWriteStream(outPath);
    let downloaded = 0;
    let totalBytes: number | null = null;
    try {
      await assertSafeUrl(candidate, { maxHops: 4, timeoutMs: 10_000 });

      while (totalBytes === null || downloaded < totalBytes) {
        const rangeEnd =
          totalBytes !== null
            ? Math.min(downloaded + BILI_CHUNK_BYTES - 1, totalBytes - 1)
            : downloaded + BILI_CHUNK_BYTES - 1;

        const { response } = await fetchSsrfSafe(candidate, {
          headers: {
            "user-agent": BILI_UA,
            referer: BILI_REFERER,
            range: `bytes=${downloaded}-${rangeEnd}`,
          },
          timeoutMs: 120_000,
          signal: options.signal,
        });

        if (response.status === 200) {
          const contentLenHeader = response.headers.get("content-length");
          const fullLen =
            contentLenHeader && /^\d+$/.test(contentLenHeader)
              ? Number.parseInt(contentLenHeader, 10)
              : null;
          totalBytes = fullLen;
          await pipeResponseBodyToStream(response, ws, (n) => {
            downloaded += n;
            options.onBytes?.(downloaded, totalBytes);
          });
          break;
        }

        if (response.status === 206) {
          const cr = parseContentRangeHeader(response.headers.get("content-range"));
          if (!cr || cr.start !== downloaded) {
            await response.body?.cancel().catch(() => {});
            throw new MediaEngineError(
              "EXEC_FAILED",
              502,
              `Unexpected Bilibili Content-Range: ${response.headers.get("content-range") ?? "missing"}`,
            );
          }
          totalBytes = cr.total;
          const chunkBytes = await pipeResponseBodyToStream(response, ws, (n) => {
            downloaded += n;
            options.onBytes?.(downloaded, totalBytes);
          });
          if (chunkBytes === 0) {
            break;
          }
          continue;
        }

        await response.body?.cancel().catch(() => {});
        throw new MediaEngineError(
          "EXEC_FAILED",
          502,
          `Bilibili CDN returned HTTP ${response.status}`,
        );
      }

      await new Promise<void>((resolve, reject) => {
        ws.end(() => resolve());
        ws.on("error", reject);
      });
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
    : new MediaEngineError("EXEC_FAILED", 502, "Bilibili CDN download failed");
}

export async function downloadWithBilibili(params: {
  canonicalUrl: string;
  mode: "video" | "audio";
  quality: QualityTier;
  jobDir: string;
  signal?: AbortSignal;
  onProgress?: (ev: MediaProgressEvent) => void;
}): Promise<EngineDownloadResult> {
  const ref = parseBilibiliVideoRef(params.canonicalUrl);
  if (!ref) {
    throw new MediaEngineError(
      "INVALID_URL",
      400,
      "Unsupported Bilibili URL for native downloader",
    );
  }

  const info = await loadVideoMetadataAndPlayurl(ref, params.signal);
  const videos = info.playData.dash?.video ?? [];
  const audios = info.playData.dash?.audio ?? [];
  const capHeight = capHeightForQuality(params.quality);
  const picked = pickBestDashTracks(videos, audios, capHeight);

  if (params.mode === "audio") {
    const ext = params.quality === "mp3_320k" ? "mp3" : "m4a";
    const outPath = path.join(params.jobDir, `artifact.${ext}`);
    const audioUrls = streamUrlsOf(picked.audio ?? undefined);

    if (audioUrls.length === 0) {
      const durl = info.playData.durl?.[0];
      const fallbackUrls = [durl?.url, ...(durl?.backup_url ?? [])].filter(
        (u): u is string => typeof u === "string" && /^https?:\/\//i.test(u),
      );
      if (fallbackUrls.length === 0) {
        throw new MediaEngineError("EXEC_FAILED", 502, "No Bilibili audio stream found");
      }
      const rawPath = path.join(params.jobDir, "bili-durl.mp4");
      await downloadStreamWithFallback(fallbackUrls, rawPath, {
        signal: params.signal,
        onBytes: (dl, total) => {
          const pct = total ? Math.min(84, 8 + Math.round((dl / total) * 76)) : 45;
          params.onProgress?.({
            stage: "downloading",
            pct,
            downloadedBytes: dl,
            totalBytes: total ?? undefined,
          });
        },
      });
      params.onProgress?.({ stage: "merging", pct: 90 });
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
    } else {
      const audioPath = path.join(params.jobDir, "bili-audio.m4s");
      await downloadStreamWithFallback(audioUrls, audioPath, {
        signal: params.signal,
        onBytes: (dl, total) => {
          const pct = total ? Math.min(84, 8 + Math.round((dl / total) * 76)) : 45;
          params.onProgress?.({
            stage: "downloading",
            pct,
            downloadedBytes: dl,
            totalBytes: total ?? undefined,
          });
        },
      });
      params.onProgress?.({ stage: "merging", pct: 90 });
      const ffArgs =
        ext === "mp3"
          ? [
              "-nostdin",
              "-y",
              "-hide_banner",
              "-loglevel",
              "error",
              "-i",
              audioPath,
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
              audioPath,
              "-vn",
              "-c:a",
              "copy",
              "-movflags",
              "+faststart",
              "--",
              outPath,
            ];
      await runSafeBinary("ffmpeg", ffArgs, { timeoutMs: 180_000 });
      await rm(audioPath, { force: true }).catch(() => {});
    }

    const verified = await probeWithFfprobe(outPath);
    if (!verified.streams || verified.streams.length === 0) {
      throw new MediaEngineError("EXEC_FAILED", 502, "Muxed Bilibili audio has no valid streams");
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

  // Video mode
  const outPath = path.join(params.jobDir, "artifact.mp4");
  const videoUrls = streamUrlsOf(picked.video ?? undefined);
  const audioUrls = streamUrlsOf(picked.audio ?? undefined);

  if (videoUrls.length > 0 && audioUrls.length > 0) {
    const videoPath = path.join(params.jobDir, "bili-video.m4s");
    const audioPath = path.join(params.jobDir, "bili-audio.m4s");

    const startedAt = Date.now();
    await downloadStreamWithFallback(videoUrls, videoPath, {
      signal: params.signal,
      onBytes: (dl, total) => {
        const pct = total ? Math.min(68, 8 + Math.round((dl / total) * 60)) : 35;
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

    await downloadStreamWithFallback(audioUrls, audioPath, {
      signal: params.signal,
      onBytes: (dl, total) => {
        const pct = total ? Math.min(86, 68 + Math.round((dl / total) * 18)) : 78;
        params.onProgress?.({
          stage: "downloading",
          pct,
          downloadedBytes: dl,
          totalBytes: total ?? undefined,
        });
      },
    });

    params.onProgress?.({ stage: "merging", pct: 90 });
    await runSafeBinary(
      "ffmpeg",
      [
        "-nostdin",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        videoPath,
        "-i",
        audioPath,
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "--",
        outPath,
      ],
      { timeoutMs: 240_000 },
    );

    await rm(videoPath, { force: true }).catch(() => {});
    await rm(audioPath, { force: true }).catch(() => {});
  } else {
    const durl = info.playData.durl?.[0];
    const fallbackUrls = [durl?.url, ...(durl?.backup_url ?? [])].filter(
      (u): u is string => typeof u === "string" && /^https?:\/\//i.test(u),
    );
    if (fallbackUrls.length === 0) {
      throw new MediaEngineError("EXEC_FAILED", 502, "No Bilibili video streams found");
    }
    const rawPath = path.join(params.jobDir, "bili-durl.mp4");
    await downloadStreamWithFallback(fallbackUrls, rawPath, {
      signal: params.signal,
      onBytes: (dl, total) => {
        const pct = total ? Math.min(86, 8 + Math.round((dl / total) * 78)) : 45;
        params.onProgress?.({
          stage: "downloading",
          pct,
          downloadedBytes: dl,
          totalBytes: total ?? undefined,
        });
      },
    });
    params.onProgress?.({ stage: "merging", pct: 90 });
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
  }

  const verified = await probeWithFfprobe(outPath);
  if (!verified.streams || verified.streams.length === 0) {
    throw new MediaEngineError("EXEC_FAILED", 502, "Muxed Bilibili MP4 has no valid streams");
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
