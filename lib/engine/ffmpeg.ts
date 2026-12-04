import { rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { getExtractorProxyForPlatform } from "@/lib/env";
import { fetchSsrfSafe, readResponseTextBounded } from "@/lib/engine/http";
import { withSsrfProxy } from "@/lib/engine/ssrf-proxy";
import {
  formatBytes,
  MediaEngineError,
  type EngineDownloadResult,
  type MediaProgressEvent,
  type QualityTier,
} from "@/lib/engine/types";
import { runSafeBinary, spawnSafeBinary } from "@/lib/security/exec";
import { assertSafeUrl } from "@/lib/security/ssrf";

export interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  bit_rate?: string;
  r_frame_rate?: string;
  avg_frame_rate?: string;
}

export interface FfprobeFormat {
  filename?: string;
  format_name?: string;
  duration?: string;
  size?: string;
  bit_rate?: string;
  tags?: Record<string, string>;
}

export interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: FfprobeFormat;
}

export async function probeWithFfprobe(
  target: string,
  opts?: { bypassExtractorProxy?: boolean; platform?: string },
): Promise<FfprobeOutput> {
  const isRemote = /^https?:\/\//i.test(target);
  const externalProxyUrl =
    isRemote && !opts?.bypassExtractorProxy && opts?.platform
      ? getExtractorProxyForPlatform(opts.platform)
      : undefined;

  let resStdout: string;
  if (isRemote && !externalProxyUrl) {
    resStdout = await withSsrfProxy(async (proxy) => {
      try {
        const res = await runSafeBinary(
          "ffprobe",
          [
            "-v",
            "error",
            "-http_proxy",
            proxy.url,
            "-show_format",
            "-show_streams",
            "-of",
            "json",
            "--",
            target,
          ],
          {
            timeoutMs: 25_000,
            env: { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, NO_PROXY: undefined },
          },
        );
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
    const args = ["-v", "error"];
    if (externalProxyUrl) {
      args.push("-http_proxy", externalProxyUrl);
    }
    args.push("-show_format", "-show_streams", "-of", "json", "--", target);
    const res = await runSafeBinary("ffprobe", args, { timeoutMs: 25_000 });
    resStdout = res.stdout;
  }

  try {
    return JSON.parse(resStdout) as FfprobeOutput;
  } catch {
    throw new MediaEngineError("PROBE_FAILED", 422, "ffprobe returned invalid JSON");
  }
}

export interface M3u8Inspection {
  isMaster: boolean;
  hasEndList: boolean;
  maxHeight: number | null;
  variants: { url: string; bandwidth?: number; width?: number; height?: number }[];
  durationSec: number | null;
  sanitizedSnapshot?: string;
}

const MAX_HLS_PLAYLISTS = 32;
const MAX_HLS_DEPTH = 4;
const MAX_HLS_URIS = 2000;
const HLS_VALIDATE_CONCURRENCY = 8;

interface M3u8WalkState {
  visitedPlaylists: Set<string>;
  checkedUris: Set<string>;
}

interface TagUriMatch {
  value: string;
  valueStart: number;
  valueEnd: number;
}

function isHlsWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\v" || ch === "\f" || ch === "\r";
}

function extractTagUris(line: string): TagUriMatch[] {
  const colonIdx = line.indexOf(":");
  if (colonIdx === -1) return [];

  const matches: TagUriMatch[] = [];
  let pos = colonIdx + 1;
  const len = line.length;

  while (pos < len) {
    while (pos < len && (line[pos] === "," || isHlsWhitespace(line[pos]))) {
      pos += 1;
    }
    if (pos >= len) break;

    const nameStart = pos;
    while (pos < len && line[pos] !== "=" && line[pos] !== "," && !isHlsWhitespace(line[pos])) {
      pos += 1;
    }
    const attrName = line.slice(nameStart, pos).trim();
    while (pos < len && isHlsWhitespace(line[pos])) {
      pos += 1;
    }
    if (pos >= len) break;
    if (line[pos] === ",") {
      pos += 1;
      continue;
    }
    if (line[pos] !== "=") {
      continue;
    }

    pos += 1; // skip '='
    while (pos < len && isHlsWhitespace(line[pos])) {
      pos += 1;
    }
    if (pos >= len) break;

    const valueStart = pos;
    let rawValue: string;
    let valueEnd: number;
    const firstChar = line[pos];

    if (firstChar === '"') {
      pos += 1;
      let unescaped = "";
      while (pos < len && line[pos] !== '"') {
        if (line[pos] === "\\" && pos + 1 < len) {
          unescaped += line[pos + 1];
          pos += 2;
        } else {
          unescaped += line[pos];
          pos += 1;
        }
      }
      rawValue = unescaped;
      if (pos < len && line[pos] === '"') {
        pos += 1;
      }
      valueEnd = pos;
    } else {
      while (pos < len && line[pos] !== "," && !isHlsWhitespace(line[pos])) {
        pos += 1;
      }
      rawValue = line.slice(valueStart, pos);
      valueEnd = pos;
    }

    if (attrName.toUpperCase() === "URI" && rawValue.length > 0) {
      matches.push({ value: rawValue, valueStart, valueEnd });
    }
  }

  return matches;
}

function rewriteLineTagUris(
  line: string,
  matches: TagUriMatch[],
  resolvedValues: string[],
): string {
  if (matches.length === 0) return line;
  let out = "";
  let cursor = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    out += line.slice(cursor, m.valueStart);
    const escaped = resolvedValues[i].replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    out += `"${escaped}"`;
    cursor = m.valueEnd;
  }
  out += line.slice(cursor);
  return out;
}

function resolvePlaylistUri(raw: string, baseUrl: string): string {
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `Invalid URI in HLS playlist: ${raw.slice(0, 120)}`,
    );
  }
}

async function validateUrisWithConcurrency(
  uris: string[],
  checkedUris: Set<string>,
): Promise<void> {
  const pending = uris.filter((uri) => !checkedUris.has(uri));
  if (pending.length === 0) return;
  if (checkedUris.size + pending.length > MAX_HLS_URIS) {
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `HLS playlist exceeds maximum validated URI limit (${MAX_HLS_URIS})`,
    );
  }

  let idx = 0;
  const worker = async () => {
    while (true) {
      const currentIdx = idx;
      idx += 1;
      if (currentIdx >= pending.length) break;
      const uri = pending[currentIdx];
      if (checkedUris.has(uri)) continue;
      await assertSafeUrl(uri, { maxHops: 3, timeoutMs: 8000 });
      checkedUris.add(uri);
    }
  };

  const workerCount = Math.min(HLS_VALIDATE_CONCURRENCY, pending.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
}

export async function inspectM3u8AndValidateUrls(
  m3u8Url: string,
  depth = 0,
  state: M3u8WalkState = {
    visitedPlaylists: new Set<string>(),
    checkedUris: new Set<string>(),
  },
): Promise<M3u8Inspection> {
  if (depth > MAX_HLS_DEPTH) {
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `HLS playlist nesting exceeded maximum depth (${MAX_HLS_DEPTH})`,
    );
  }

  const { response, safeUrl } = await fetchSsrfSafe(m3u8Url, { timeoutMs: 12_000 });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `Failed to fetch HLS playlist (HTTP ${response.status})`,
    );
  }

  const baseUrl = safeUrl.canonicalUrl;
  if (state.visitedPlaylists.has(baseUrl)) {
    return {
      isMaster: false,
      hasEndList: true,
      maxHeight: null,
      variants: [],
      durationSec: null,
    };
  }
  if (state.visitedPlaylists.size >= MAX_HLS_PLAYLISTS) {
    await response.body?.cancel().catch(() => {});
    throw new MediaEngineError(
      "PROBE_FAILED",
      422,
      `HLS playlist count exceeded maximum (${MAX_HLS_PLAYLISTS})`,
    );
  }
  state.visitedPlaylists.add(baseUrl);

  const text = await readResponseTextBounded(response, 2 * 1024 * 1024);
  const rawLines = text.split(/\r\n|\r|\n/);

  const urisToCheck = new Set<string>();
  const childPlaylistUrls = new Set<string>();
  const variants: { url: string; bandwidth?: number; width?: number; height?: number }[] = [];
  const sanitizedLines: string[] = [];
  let isMaster = false;
  let hasEndList = false;
  let pendingStreamInf: { bandwidth?: number; width?: number; height?: number } | null = null;
  let totalDuration = 0;

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^#EXT-X-ENDLIST$/i.test(line)) {
      if (/^#EXT-X-ENDLIST[ \t\v\f]*$/.test(rawLine)) {
        hasEndList = true;
        sanitizedLines.push(line);
      }
      continue;
    }

    if (/^#EXT-X-STREAM-INF:/i.test(line)) {
      isMaster = true;
      const bwMatch = /BANDWIDTH=(\d+)/i.exec(line);
      const resMatch = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
      pendingStreamInf = {
        bandwidth: bwMatch ? Number.parseInt(bwMatch[1], 10) : undefined,
        width: resMatch ? Number.parseInt(resMatch[1], 10) : undefined,
        height: resMatch ? Number.parseInt(resMatch[2], 10) : undefined,
      };
      continue;
    }

    if (/^#EXT-X-I-FRAME-STREAM-INF:/i.test(line)) {
      isMaster = true;
      for (const m of extractTagUris(line)) {
        const resolved = resolvePlaylistUri(m.value, baseUrl);
        if (!/^https?:\/\//i.test(resolved)) {
          throw new MediaEngineError("PROBE_FAILED", 422, "Disallowed HLS I-frame URI scheme");
        }
        childPlaylistUrls.add(resolved);
      }
      continue;
    }

    if (/^#EXT-X-MEDIA:/i.test(line)) {
      isMaster = true;
      for (const m of extractTagUris(line)) {
        const resolved = resolvePlaylistUri(m.value, baseUrl);
        if (!/^https?:\/\//i.test(resolved)) {
          throw new MediaEngineError("PROBE_FAILED", 422, "Disallowed HLS media URI scheme");
        }
        childPlaylistUrls.add(resolved);
      }
      continue;
    }

    if (/^#EXT-X-SESSION-KEY:/i.test(line)) {
      isMaster = true;
      for (const m of extractTagUris(line)) {
        const resolved = resolvePlaylistUri(m.value, baseUrl);
        if (!/^https?:\/\//i.test(resolved)) {
          throw new MediaEngineError("PROBE_FAILED", 422, "Disallowed HLS session key URI scheme");
        }
        urisToCheck.add(resolved);
      }
      continue;
    }

    if (/^#EXTINF:/i.test(line)) {
      const durMatch = /^#EXTINF:([\d.]+)/i.exec(line);
      if (durMatch) {
        const d = Number.parseFloat(durMatch[1]);
        if (Number.isFinite(d) && d > 0) totalDuration += d;
      }
      sanitizedLines.push(line);
      continue;
    }

    if (/^#EXT-X-(?:KEY|MAP):/i.test(line)) {
      const uriMatches = extractTagUris(line);
      if (uriMatches.length > 0) {
        const resolvedValues: string[] = [];
        for (const m of uriMatches) {
          const resolved = resolvePlaylistUri(m.value, baseUrl);
          if (!/^https?:\/\//i.test(resolved)) {
            throw new MediaEngineError("PROBE_FAILED", 422, "Disallowed HLS key/map URI scheme");
          }
          urisToCheck.add(resolved);
          resolvedValues.push(resolved);
        }
        sanitizedLines.push(rewriteLineTagUris(line, uriMatches, resolvedValues));
      } else {
        sanitizedLines.push(line);
      }
      continue;
    }

    if (/^#EXT-X-/i.test(line)) {
      const uriMatches = extractTagUris(line);
      if (uriMatches.length > 0) {
        const resolvedValues: string[] = [];
        for (const m of uriMatches) {
          const resolved = resolvePlaylistUri(m.value, baseUrl);
          if (!/^https?:\/\//i.test(resolved)) {
            throw new MediaEngineError("PROBE_FAILED", 422, "Disallowed HLS tag URI scheme");
          }
          urisToCheck.add(resolved);
          resolvedValues.push(resolved);
        }
        sanitizedLines.push(rewriteLineTagUris(line, uriMatches, resolvedValues));
        continue;
      }
    }

    if (line.startsWith("#")) {
      sanitizedLines.push(line);
      continue;
    }

    const resolved = resolvePlaylistUri(line, baseUrl);
    if (pendingStreamInf) {
      variants.push({ url: resolved, ...pendingStreamInf });
      childPlaylistUrls.add(resolved);
      pendingStreamInf = null;
    } else {
      if (!/^https?:\/\//i.test(resolved)) {
        throw new MediaEngineError("PROBE_FAILED", 422, "Disallowed HLS segment URI scheme");
      }
      urisToCheck.add(resolved);
      sanitizedLines.push(resolved);
    }
  }

  // Validate EVERY unique segment/key/init/session-key URI in this playlist (no 32-segment cap!)
  await validateUrisWithConcurrency(Array.from(urisToCheck), state.checkedUris);

  let durationSec = totalDuration > 0 ? Math.round(totalDuration) : null;
  let maxHeight: number | null = null;
  for (const v of variants) {
    if (typeof v.height === "number" && (maxHeight === null || v.height > maxHeight)) {
      maxHeight = v.height;
    }
  }

  // Recursively inspect ALL unique child playlists (all variants, I-frame playlists, and #EXT-X-MEDIA renditions)
  const variantChildUrls = new Set(variants.map((v) => v.url));
  const sortedVariantUrls = [...variants]
    .sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))
    .map((v) => v.url);
  const otherChildUrls = Array.from(childPlaylistUrls).filter((u) => !variantChildUrls.has(u));
  const orderedChildren = Array.from(new Set([...sortedVariantUrls, ...otherChildUrls]));

  for (const childUrl of orderedChildren) {
    if (state.visitedPlaylists.has(childUrl)) continue;
    const child = await inspectM3u8AndValidateUrls(childUrl, depth + 1, state);
    if (durationSec === null && child.durationSec !== null) {
      durationSec = child.durationSec;
    }
    if (child.maxHeight !== null && (maxHeight === null || child.maxHeight > maxHeight)) {
      maxHeight = child.maxHeight;
    }
  }

  let sanitizedSnapshot: string | undefined;
  if (depth === 0 && !isMaster && !hasEndList && urisToCheck.size > 0) {
    sanitizedLines.push("#EXT-X-ENDLIST");
    sanitizedSnapshot = `${sanitizedLines.join("\n")}\n`;
  }

  return { isMaster, hasEndList, maxHeight, variants, durationSec, sanitizedSnapshot };
}

function parseFfmpegTimeUs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const us = Number.parseInt(trimmed, 10);
  return Number.isFinite(us) && us >= 0 ? us / 1_000_000 : null;
}

export async function downloadWithFfmpeg(params: {
  input: string;
  platform: string;
  mode: "video" | "audio";
  quality: QualityTier;
  outputPath: string;
  isHls?: boolean;
  isRemote?: boolean;
  durationSec?: number | null;
  sourceHeight?: number | null;
  hasAacAudio?: boolean;
  bypassExtractorProxy: boolean;
  signal?: AbortSignal;
  onProgress?: (ev: MediaProgressEvent) => void;
}): Promise<EngineDownloadResult> {
  const isRemote = params.isRemote ?? /^https?:\/\//i.test(params.input);
  const isHls =
    params.isHls ?? (params.platform === "m3u8" || params.input.toLowerCase().includes(".m3u8"));

  let ffmpegInput = params.input;
  let snapshotPath: string | null = null;
  if (isRemote && isHls) {
    const inspection = await inspectM3u8AndValidateUrls(params.input);
    if (inspection.sanitizedSnapshot) {
      snapshotPath = path.join(path.dirname(params.outputPath), "snapshot.m3u8");
      await writeFile(snapshotPath, inspection.sanitizedSnapshot, "utf8");
      ffmpegInput = snapshotPath;
    }
  }

  const externalProxyUrl =
    isRemote && !params.bypassExtractorProxy
      ? getExtractorProxyForPlatform(params.platform)
      : undefined;

  const buildFfmpegArgs = (proxyOverride?: string): string[] => {
    const args: string[] = [
      "-nostdin",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-progress",
      "-",
      "-nostats",
    ];

    if (isRemote) {
      const proxyToUse = externalProxyUrl ?? proxyOverride;
      const isLocalSnapshot = snapshotPath !== null;
      const baseProtocols = isLocalSnapshot
        ? "file,http,https,tcp,tls,crypto"
        : "http,https,tcp,tls,crypto";
      const protocolWhitelist = proxyToUse ? `${baseProtocols},httpproxy` : baseProtocols;
      args.push("-protocol_whitelist", protocolWhitelist);
      if (!isLocalSnapshot) {
        args.push(
          "-reconnect",
          "1",
          "-reconnect_streamed",
          "1",
          "-reconnect_delay_max",
          "5",
          "-rw_timeout",
          "15000000",
          "-user_agent",
          "Cinepull/1.0",
        );
      }
      if (isHls) {
        args.push(
          "-allowed_extensions",
          "mp4,m4s,m4a,ts,m3u8,aac,vtt,key,bin",
          "-allowed_segment_extensions",
          "mp4,m4s,m4a,ts,m3u8,aac,vtt,key,bin",
        );
      }
      if (proxyToUse && !isLocalSnapshot) {
        args.push("-http_proxy", proxyToUse);
      }
    }

    args.push("-i", ffmpegInput);

    if (params.mode === "audio") {
      if (params.quality === "mp3_320k") {
        args.push("-vn", "-c:a", "libmp3lame", "-b:a", "320k", params.outputPath);
      } else {
        args.push(
          "-vn",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-movflags",
          "+faststart",
          params.outputPath,
        );
      }
    } else {
      const targetMaxHeight =
        params.quality === "720p_mp4" ? 720 : params.quality === "1080p_mp4" ? 1080 : 2160;
      const needsScale =
        typeof params.sourceHeight === "number" && params.sourceHeight > targetMaxHeight;

      if (needsScale) {
        args.push(
          "-vf",
          `scale=w=-2:h=${targetMaxHeight}:force_original_aspect_ratio=decrease`,
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-crf",
          "22",
          "-c:a",
          "aac",
          "-movflags",
          "+faststart",
          params.outputPath,
        );
      } else {
        args.push("-c", "copy");
        if (isHls && params.hasAacAudio !== false) {
          args.push("-bsf:a", "aac_adtstoasc");
        }
        args.push("-movflags", "+faststart", params.outputPath);
      }
    }

    return args;
  };

  const startedAt = Date.now();
  let lastTotalSize = 0;

  const onStdoutLine = (line: string) => {
    const eq = line.indexOf("=");
    if (eq === -1) return;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();

    if (key === "total_size" && /^\d+$/.test(val)) {
      lastTotalSize = Number.parseInt(val, 10);
    } else if (key === "out_time_us" && params.onProgress) {
      const outSec = parseFfmpegTimeUs(val);
      if (outSec !== null) {
        const pct =
          params.durationSec && params.durationSec > 0
            ? Math.min(99, Math.max(1, Math.round((outSec / params.durationSec) * 100)))
            : 50;
        const elapsedSec = Math.max(0.2, (Date.now() - startedAt) / 1000);
        const speedBps = lastTotalSize > 0 ? Math.round(lastTotalSize / elapsedSec) : 0;
        params.onProgress({
          stage: "downloading",
          pct,
          speedText: speedBps > 0 ? `${formatBytes(speedBps)}/s` : undefined,
          downloadedBytes: lastTotalSize > 0 ? lastTotalSize : undefined,
        });
      }
    } else if (key === "progress" && val === "end" && params.onProgress) {
      params.onProgress({
        stage: "merging",
        pct: 98,
        downloadedBytes: lastTotalSize > 0 ? lastTotalSize : undefined,
      });
    }
  };

  const isLocalSnapshot = snapshotPath !== null;
  try {
    if (isRemote && !externalProxyUrl) {
      await withSsrfProxy(async (proxy) => {
        try {
          await spawnSafeBinary("ffmpeg", buildFfmpegArgs(proxy.url), {
            signal: params.signal,
            timeoutMs: 900_000,
            env: isLocalSnapshot
              ? {
                  HTTP_PROXY: proxy.url,
                  HTTPS_PROXY: proxy.url,
                  http_proxy: proxy.url,
                  https_proxy: proxy.url,
                  NO_PROXY: undefined,
                }
              : { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, NO_PROXY: undefined },
            onStdoutLine,
          });
          if (proxy.blockedError) {
            throw proxy.blockedError;
          }
        } catch (err) {
          if (proxy.blockedError) {
            throw proxy.blockedError;
          }
          throw err;
        }
      });
    } else {
      await spawnSafeBinary("ffmpeg", buildFfmpegArgs(), {
        signal: params.signal,
        timeoutMs: 900_000,
        ...(isLocalSnapshot && externalProxyUrl
          ? {
              env: {
                HTTP_PROXY: externalProxyUrl,
                HTTPS_PROXY: externalProxyUrl,
                http_proxy: externalProxyUrl,
                https_proxy: externalProxyUrl,
                NO_PROXY: undefined,
              },
            }
          : {}),
        onStdoutLine,
      });
    }
  } finally {
    if (snapshotPath) {
      await rm(snapshotPath, { force: true }).catch(() => {});
    }
  }

  const fileStat = await stat(params.outputPath);
  if (!fileStat.isFile() || fileStat.size <= 0) {
    throw new MediaEngineError("EXEC_FAILED", 502, "ffmpeg produced an empty output file");
  }

  const verified = await probeWithFfprobe(params.outputPath);
  if (!verified.streams || verified.streams.length === 0) {
    throw new MediaEngineError("EXEC_FAILED", 502, "Output file has no valid media streams");
  }

  const rawDur = verified.format?.duration ? Number.parseFloat(verified.format.duration) : null;
  const ext = path.extname(params.outputPath).slice(1).toLowerCase() || "mp4";

  return {
    absPath: params.outputPath,
    fileName: path.basename(params.outputPath),
    ext,
    sizeBytes: fileStat.size,
    durationSec:
      rawDur !== null && Number.isFinite(rawDur) ? Math.round(rawDur) : params.durationSec,
  };
}
