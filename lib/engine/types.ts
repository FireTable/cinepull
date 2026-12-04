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
  codecLabel?: string;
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
  codecSummary?: string | null;
  partLabel?: string | null;
  streamCapped?: boolean;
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

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

/** Compute additive size surcharge from estimated byte size (0 when unknown). */
export function sizeSurchargeForBytes(mode: JobMode, sizeBytes?: number | null): number {
  if (typeof sizeBytes !== "number" || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return 0;
  }
  if (mode === "audio") {
    return sizeBytes > 100 * MIB ? 1 : 0;
  }
  if (mode === "video") {
    if (sizeBytes > 1.5 * GIB) return 4;
    if (sizeBytes > 500 * MIB) return 2;
    if (sizeBytes > 100 * MIB) return 1;
  }
  return 0;
}

export function computeCreditCost(
  mode: JobMode,
  quality: string,
  sizeBytes?: number | null,
): number {
  if (mode === "text" || quality === "markdown" || quality === "srt") {
    return 0;
  }
  if (mode === "audio" || quality === "m4a" || quality === "mp3_320k") {
    return 1 + sizeSurchargeForBytes("audio", sizeBytes);
  }
  const surcharge = sizeSurchargeForBytes("video", sizeBytes);
  switch (quality) {
    case "4k_mp4":
    case "4k":
    case "2160p":
      return 4 + surcharge;
    case "1080p_mp4":
    case "1080p":
      return 2 + surcharge;
    case "720p_mp4":
    case "720p":
    default:
      return 1 + surcharge;
  }
}

const CODEC_PREFIX_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["avc1", "H.264"],
  ["h264", "H.264"],
  ["h.264", "H.264"],
  ["x264", "H.264"],
  ["hev1", "HEVC"],
  ["hvc1", "HEVC"],
  ["hevc", "HEVC"],
  ["h265", "HEVC"],
  ["h.265", "HEVC"],
  ["x265", "HEVC"],
  ["av01", "AV1"],
  ["av1", "AV1"],
  ["vp09", "VP9"],
  ["vp9", "VP9"],
  ["vp08", "VP8"],
  ["vp8", "VP8"],
  ["mp4v", "MPEG-4"],
  ["mp4a", "AAC"],
  ["aac", "AAC"],
  ["opus", "Opus"],
  ["mp3", "MP3"],
  ["flac", "FLAC"],
  ["vorbis", "Vorbis"],
  ["ec-3", "E-AC-3"],
  ["eac3", "E-AC-3"],
  ["ac-3", "AC-3"],
  ["ac3", "AC-3"],
  ["alac", "ALAC"],
];

/** Parse a numeric FPS value or rational ffprobe frame rate (`"60000/1001"` -> `59.94`). */
export function parseFrameRateValue(raw?: string | number | null): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes("/")) {
    const [numStr, denStr] = trimmed.split("/", 2);
    const num = Number.parseFloat(numStr ?? "");
    const den = Number.parseFloat(denStr ?? "");
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return num / den;
    }
    return null;
  }
  const val = Number.parseFloat(trimmed);
  return Number.isFinite(val) && val > 0 ? val : null;
}

/** Format raw stream codec (and optional high FPS) into a concise human label. */
export function formatCodecLabel(
  rawCodec?: string | null,
  fps?: number | string | null,
): string | undefined {
  if (typeof rawCodec !== "string") return undefined;
  const normalized = rawCodec.trim().toLowerCase();
  if (!normalized || normalized === "none" || normalized === "images") {
    return undefined;
  }

  let label: string | undefined;
  for (const [prefix, display] of CODEC_PREFIX_LABELS) {
    if (
      normalized === prefix ||
      normalized.startsWith(`${prefix}.`) ||
      normalized.startsWith(`${prefix}-`) ||
      normalized.startsWith(`${prefix}_`)
    ) {
      label = display;
      break;
    }
  }
  if (!label) {
    const base = normalized.split(".")[0]?.trim() ?? "";
    if (!base || base.length > 10 || !/^[a-z0-9_-]+$/.test(base)) {
      return undefined;
    }
    label = base.toUpperCase();
  }

  const parsedFps = parseFrameRateValue(fps);
  const roundedFps = parsedFps ? Math.round(parsedFps) : null;
  if (roundedFps && roundedFps > 30) {
    return `${label} · ${roundedFps}fps`;
  }
  return label;
}

/** Build standard audio FormatOptions with bitrate-based size estimates when duration is known. */
export function buildAudioOptions(
  durationSec?: number | null,
  m4aBytesOverride?: number | null,
  m4aCodecLabel?: string | null,
): FormatOption[] {
  const validDuration =
    typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 0
      ? durationSec
      : null;
  const m4aBytes =
    typeof m4aBytesOverride === "number" &&
    Number.isFinite(m4aBytesOverride) &&
    m4aBytesOverride > 0
      ? Math.round(m4aBytesOverride)
      : validDuration
        ? Math.round((128_000 * validDuration) / 8)
        : undefined;
  const mp3Bytes = validDuration
    ? Math.round((320_000 * validDuration) / 8)
    : typeof m4aBytesOverride === "number" &&
        Number.isFinite(m4aBytesOverride) &&
        m4aBytesOverride > 0
      ? Math.round(m4aBytesOverride)
      : undefined;

  return [
    {
      id: "m4a",
      name: "M4A",
      ext: "m4a",
      cost: computeCreditCost("audio", "m4a", m4aBytes),
      ...(m4aBytes ? { sizeBytes: m4aBytes } : {}),
      size: formatBytes(m4aBytes),
      codecLabel: m4aCodecLabel?.trim() || "AAC",
    },
    {
      id: "mp3_320k",
      name: "MP3 320k",
      ext: "mp3",
      cost: computeCreditCost("audio", "mp3_320k", mp3Bytes),
      ...(mp3Bytes ? { sizeBytes: mp3Bytes } : {}),
      size: formatBytes(mp3Bytes),
      codecLabel: "MP3",
    },
  ];
}

/** Look up estimated byte size for a normalized mode + quality tier from a ProbeResult. */
export function resolveOptionSizeBytes(
  probed: ProbeResult,
  mode: JobMode,
  quality: QualityTier,
): number | undefined {
  const opts = probed.options[mode];
  if (!Array.isArray(opts) || opts.length === 0) return undefined;
  const exact = opts.find((o) => o.id === quality);
  if (typeof exact?.sizeBytes === "number" && exact.sizeBytes > 0) {
    return exact.sizeBytes;
  }
  return undefined;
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
