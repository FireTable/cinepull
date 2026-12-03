import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";

import { getExtractorProxyForPlatform, getServerConfig } from "@/lib/env";
import { withSsrfProxy } from "@/lib/engine/ssrf-proxy";
import {
  MediaEngineError,
  type EngineDownloadResult,
  type MediaProgressEvent,
  type QualityTier,
} from "@/lib/engine/types";
import { assertValidFormatId, spawnSafeBinary } from "@/lib/security/exec";
import { ALLOWED_ARTIFACT_EXTENSIONS } from "@/lib/storage/manager";

const YTDLP_PROGRESS_RE =
  /\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?\s*([^\s]+))?(?:\s+at\s+([^\s]+))?/;

function getFormatSelectorForQuality(quality: QualityTier): string {
  switch (quality) {
    case "4k_mp4":
      return "bestvideo[height<=2160][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=2160]+bestaudio/best[height<=2160]/bestvideo[width<=2160][ext=mp4]+bestaudio[ext=m4a]/bestvideo[width<=2160]+bestaudio/best[width<=2160]/best";
    case "1080p_mp4":
      return "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/bestvideo[width<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[width<=1080]+bestaudio/best[width<=1080]/best";
    case "720p_mp4":
    default:
      return "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/bestvideo[width<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[width<=720]+bestaudio/best[width<=720]/best";
  }
}

export async function downloadWithYtdlp(params: {
  canonicalUrl: string;
  platform: string;
  mode: "video" | "audio";
  quality: QualityTier;
  formatId?: string;
  jobDir: string;
  bypassExtractorProxy: boolean;
  signal?: AbortSignal;
  onProgress?: (ev: MediaProgressEvent) => void;
}): Promise<EngineDownloadResult> {
  const safeFormatId =
    params.formatId !== undefined ? assertValidFormatId(params.formatId) : undefined;
  const config = getServerConfig();
  const externalProxyUrl = !params.bypassExtractorProxy
    ? getExtractorProxyForPlatform(params.platform)
    : undefined;

  const buildYtdlpArgs = (proxyOverride?: string): string[] => {
    const args: string[] = [
      "--newline",
      "--progress",
      "--no-playlist",
      "--no-warnings",
      "--no-part",
      "--no-mtime",
      "--js-runtimes",
      "deno",
    ];

    if (config.bgutilPotProviderUrl && params.platform === "youtube") {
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

    if (params.mode === "audio") {
      if (safeFormatId) {
        args.push("--format", safeFormatId);
      }
      args.push("-x", "--audio-format", params.quality === "mp3_320k" ? "mp3" : "m4a");
      args.push("--audio-quality", params.quality === "mp3_320k" ? "320K" : "0");
    } else {
      args.push(
        "--format",
        safeFormatId ?? getFormatSelectorForQuality(params.quality),
        "--merge-output-format",
        "mp4",
      );
    }

    args.push("--paths", params.jobDir, "-o", "artifact.%(ext)s", "--", params.canonicalUrl);
    return args;
  };

  const handleLine = (line: string) => {
    if (!params.onProgress) return;

    const dlMatch = YTDLP_PROGRESS_RE.exec(line);
    if (dlMatch) {
      const pct = Math.min(96, Math.max(0, Math.round(Number.parseFloat(dlMatch[1]))));
      const speedRaw = dlMatch[3];
      const speedText =
        speedRaw && speedRaw !== "Unknown" && speedRaw !== "N/A" ? speedRaw : undefined;
      params.onProgress({
        stage: "downloading",
        pct,
        speedText,
      });
      return;
    }

    if (line.includes("[Merger]") || line.includes("[ExtractAudio]") || line.includes("[Fixup")) {
      params.onProgress({
        stage: "merging",
        pct: 97,
      });
    }
  };

  if (!externalProxyUrl) {
    await withSsrfProxy(async (proxy) => {
      try {
        await spawnSafeBinary("yt-dlp", buildYtdlpArgs(proxy.url), {
          signal: params.signal,
          timeoutMs: 900_000,
          env: { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, NO_PROXY: undefined },
          onStdoutLine: handleLine,
          onStderrLine: handleLine,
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
    await spawnSafeBinary("yt-dlp", buildYtdlpArgs(), {
      signal: params.signal,
      timeoutMs: 900_000,
      onStdoutLine: handleLine,
      onStderrLine: handleLine,
    });
  }

  const entries = await readdir(params.jobDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!entry.name.startsWith("artifact.")) continue;
    const ext = path.extname(entry.name).slice(1).toLowerCase();
    if (!ALLOWED_ARTIFACT_EXTENSIONS.has(ext)) continue;

    const absPath = path.join(params.jobDir, entry.name);
    const lst = await lstat(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) continue;
    const st = await stat(absPath);
    if (st.size <= 0) continue;

    return {
      absPath,
      fileName: entry.name,
      ext,
      sizeBytes: st.size,
    };
  }

  throw new MediaEngineError(
    "DOWNLOAD_FAILED",
    502,
    "yt-dlp completed without producing a media file",
  );
}
