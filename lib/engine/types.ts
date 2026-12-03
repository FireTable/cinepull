import type { DistillPlatform, PlatformGlyph } from "@/lib/distill";

export type JobSource = "web" | "mcp" | "api";
export type JobMode = "video" | "audio" | "text";
export type QualityTier =
  | "4k_mp4"
  | "1080p_mp4"
  | "720p_mp4"
  | "m4a"
  | "mp3_320k"
  | "markdown"
  | "srt";

export type EngineHint = "ytdlp" | "ffmpeg" | "aria2" | "bilibili" | "douyin";

export interface FormatOption {
  id: QualityTier;
  name: string;
  ext: string;
  cost: number;
  sizeBytes?: number;
  size: string;
  height?: number;
  formatId?: string;
}

export interface ProbeResult {
  originalUrl: string;
  cleanUrl: string;
  canonicalUrl: string;
  platform: DistillPlatform;
  glyph: PlatformGlyph;
  title: string;
  author: string;
  durationSec: number | null;
  durationLabel: string;
  thumbnailUrl: string | null;
  description?: string | null;
  tags?: string[];
  publishedAt?: string | null;
  resolutionLabel?: string | null;
  options: {
    video: FormatOption[];
    audio: FormatOption[];
    text: FormatOption[];
  };
  engineHint: EngineHint;
  bypassExtractorProxy: boolean;
  sourceHeight?: number | null;
  detectedExt?: string | null;
}

/** Extract up to 8 unique clean hashtag names (without leading `#`). */
export function extractHashtags(text: string): string[] {
  if (typeof text !== "string" || !text.trim()) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const re = /#([^\s#@【】[\]()（）,，。!！?？:：;；/\\|"'`<>]+)/g;
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? "").replace(/#+$/, "").trim();
    if (!raw || raw.length > 32 || /^\d+$/.test(raw)) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(raw);
    if (out.length >= 8) break;
  }
  return out;
}

/** Strip trailing `#tag` clusters when meaningful headline text remains. */
export function cleanTitleFromHashtags(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  const stripped = trimmed
    .replace(/(?:\s*#[^\s#@]+)+\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (stripped.length >= 2) {
    return stripped;
  }
  return trimmed;
}

/** Format `YYYYMMDD` or unix epoch seconds into `YYYY-MM-DD`. */
export function formatPublishedDate(
  uploadDate?: string | null,
  epochSeconds?: number | null,
): string | null {
  if (typeof uploadDate === "string" && /^\d{8}$/.test(uploadDate.trim())) {
    const s = uploadDate.trim();
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  if (typeof epochSeconds === "number" && Number.isFinite(epochSeconds) && epochSeconds > 0) {
    const ms = epochSeconds > 1e12 ? epochSeconds : epochSeconds * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString().slice(0, 10);
    }
  }
  return null;
}

export interface TranscriptResult {
  title: string;
  author: string;
  platform: DistillPlatform;
  language: string;
  durationSec: number | null;
  markdown: string;
  srt?: string;
}

export interface MediaProgressEvent {
  stage: "probing" | "downloading" | "merging" | "uploading";
  pct: number;
  speedText?: string;
  downloadedBytes?: number;
  totalBytes?: number;
}

export interface EngineDownloadResult {
  absPath: string;
  fileName: string;
  ext: string;
  sizeBytes: number;
  durationSec?: number | null;
}

export class MediaEngineError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "MediaEngineError";
    this.code = code;
    this.status = status;
  }
}

export function computeCreditCost(mode: JobMode, quality: string): number {
  if (mode === "text" || quality === "markdown" || quality === "srt") {
    return 0;
  }
  if (mode === "audio" || quality === "m4a" || quality === "mp3_320k") {
    return 1;
  }
  switch (quality) {
    case "4k_mp4":
    case "4k":
    case "2160p":
      return 4;
    case "1080p_mp4":
    case "1080p":
      return 2;
    case "720p_mp4":
    case "720p":
    default:
      return 1;
  }
}

export function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) {
    return "—";
  }
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value >= 10 || unitIdx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIdx]}`;
}

export function formatDurationLabel(durationSec?: number | null): string {
  if (typeof durationSec !== "number" || !Number.isFinite(durationSec) || durationSec <= 0) {
    return "0:00";
  }
  const total = Math.round(durationSec);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function normalizeQualityForMode(mode: JobMode, rawQuality?: string | null): QualityTier {
  if (mode === "text") {
    if (rawQuality === undefined || rawQuality === null) return "markdown";
    if (rawQuality === "markdown" || rawQuality === "md") return "markdown";
    if (rawQuality === "srt") return "srt";
    throw new MediaEngineError("INVALID_QUALITY", 400, "Invalid quality for text mode");
  }
  if (mode === "audio") {
    if (rawQuality === undefined || rawQuality === null) return "m4a";
    if (rawQuality === "m4a" || rawQuality === "audio") return "m4a";
    if (rawQuality === "mp3_320k" || rawQuality === "mp3") return "mp3_320k";
    throw new MediaEngineError("INVALID_QUALITY", 400, "Invalid quality for audio mode");
  }
  if (mode === "video") {
    if (rawQuality === undefined || rawQuality === null) return "720p_mp4";
    switch (rawQuality) {
      case "4k_mp4":
      case "4k":
      case "2160p":
        return "4k_mp4";
      case "1080p_mp4":
      case "1080p":
        return "1080p_mp4";
      case "720p_mp4":
      case "720p":
        return "720p_mp4";
      default:
        throw new MediaEngineError("INVALID_QUALITY", 400, "Invalid quality for video mode");
    }
  }
  throw new MediaEngineError("INVALID_MODE", 400, "Invalid mode");
}

export function formatLabelForQuality(quality: QualityTier): string {
  switch (quality) {
    case "4k_mp4":
      return "4K MP4";
    case "1080p_mp4":
      return "1080p MP4";
    case "720p_mp4":
      return "720p MP4";
    case "m4a":
      return "M4A";
    case "mp3_320k":
      return "MP3 320k";
    case "markdown":
      return "Markdown";
    case "srt":
      return "SRT";
  }
}
