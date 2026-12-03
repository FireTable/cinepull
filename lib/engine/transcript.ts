import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { detectPlatform, distillShareText } from "@/lib/distill";
import { getExtractorProxyForPlatform, getServerConfig } from "@/lib/env";
import { fetchSsrfSafe, readResponseTextBounded } from "@/lib/engine/http";
import { withSsrfProxy } from "@/lib/engine/ssrf-proxy";
import { MediaEngineError, type TranscriptResult } from "@/lib/engine/types";
import { runSafeBinary, type AllowedBinary, type ExecResult } from "@/lib/security/exec";
import { assertSafeUrl, SsrfBlockedError, type AssertSafeUrlOptions } from "@/lib/security/ssrf";
import { ensureStorageBaseDir } from "@/lib/storage/manager";

export class NoSubtitlesError extends MediaEngineError {
  constructor(message = "No subtitles or captions are available for this URL") {
    super("NO_SUBTITLES", 404, message);
    this.name = "NoSubtitlesError";
  }
}

export interface ExtractTranscriptOptions {
  dataTmpDir?: string;
  ssrfOpts?: AssertSafeUrlOptions;
  runBinary?: (
    bin: AllowedBinary,
    args: string[],
    opts?: { timeoutMs?: number },
  ) => Promise<ExecResult>;
}

const VTT_TIMESTAMP_LINE_RE =
  /^(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s+-->\s+(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}/;
const SRT_INDEX_LINE_RE = /^\d+$/;
const LANG_REGEX = /^[a-zA-Z0-9_-]{1,16}$/;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#x([0-9a-fA-F]+);/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function cleanCueLine(raw: string): string {
  const withoutTags = raw
    .replace(/<(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}>/g, "")
    .replace(/<\/?[a-zA-Z][^>]*>/g, "")
    .replace(/\{\\[^}]*\}/g, "");
  return decodeHtmlEntities(withoutTags).replace(/\s+/g, " ").trim();
}

function deduplicateRollingLines(lines: string[]): string[] {
  const result: string[] = [];

  for (const line of lines) {
    if (!line) continue;
    const prev = result[result.length - 1];
    if (!prev) {
      result.push(line);
      continue;
    }

    if (prev === line) {
      continue;
    }

    // YouTube auto-captions often repeat the previous line as a prefix of the next
    if (line.startsWith(prev)) {
      const suffix = line.slice(prev.length).trim();
      if (suffix.length === 0) continue;
      result[result.length - 1] = line;
      continue;
    }
    if (prev.startsWith(line)) {
      continue;
    }

    result.push(line);
  }

  return result;
}

export function extractSubtitleCues(rawText: string): {
  headerLang?: string;
  cues: { start: string; end: string; lines: string[] }[];
} {
  const normalized = rawText
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
  const rawLines = normalized.split("\n");
  const cues: { start: string; end: string; lines: string[] }[] = [];
  let headerLang: string | undefined;

  let i = 0;
  // Skip WEBVTT header and metadata block
  if (rawLines[0]?.trim().startsWith("WEBVTT")) {
    i = 1;
    while (i < rawLines.length && rawLines[i].trim() !== "") {
      const metaLine = rawLines[i].trim();
      const langMatch = /^Language:\s*([^\s]+)/i.exec(metaLine);
      if (langMatch) {
        headerLang = langMatch[1];
      }
      i += 1;
    }
  }

  while (i < rawLines.length) {
    const line = rawLines[i].trim();

    if (!line) {
      i += 1;
      continue;
    }

    if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(line)) {
      i += 1;
      while (i < rawLines.length && rawLines[i].trim() !== "") {
        i += 1;
      }
      continue;
    }

    let timeLine = line;
    if (!VTT_TIMESTAMP_LINE_RE.test(timeLine)) {
      // Maybe cue identifier / SRT numeric index followed by timestamp line
      const nextLine = rawLines[i + 1]?.trim() ?? "";
      if (VTT_TIMESTAMP_LINE_RE.test(nextLine)) {
        timeLine = nextLine;
        i += 1;
      } else if (SRT_INDEX_LINE_RE.test(line)) {
        i += 1;
        continue;
      } else {
        i += 1;
        continue;
      }
    }

    const timeMatch =
      /^((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})/.exec(
        timeLine,
      );
    i += 1;

    const cueLines: string[] = [];
    while (i < rawLines.length && rawLines[i].trim() !== "") {
      const cleaned = cleanCueLine(rawLines[i]);
      if (cleaned) {
        cueLines.push(cleaned);
      }
      i += 1;
    }

    if (timeMatch && cueLines.length > 0) {
      cues.push({
        start: timeMatch[1],
        end: timeMatch[2],
        lines: cueLines,
      });
    }
  }

  return { headerLang, cues };
}

function normalizeSrtTimestamp(ts: string): string {
  const comma = ts.replace(".", ",");
  const parts = comma.split(":");
  if (parts.length === 2) {
    return `00:${parts[0]}:${parts[1]}`;
  }
  if (parts.length === 3 && parts[0].length === 1) {
    return `0${parts[0]}:${parts[1]}:${parts[2]}`;
  }
  return comma;
}

export function convertVttToSrt(rawText: string): string {
  const { cues } = extractSubtitleCues(rawText);
  return cues
    .map((cue, idx) => {
      const start = normalizeSrtTimestamp(cue.start);
      const end = normalizeSrtTimestamp(cue.end);
      return `${idx + 1}\n${start} --> ${end}\n${cue.lines.join("\n")}`;
    })
    .join("\n\n");
}

export function parseSubtitlesToMarkdown(
  rawText: string,
  meta: { title?: string; author?: string; platform?: string; language?: string },
): string {
  const { headerLang, cues } = extractSubtitleCues(rawText);
  const rawCueLines = cues.flatMap((cue) => cue.lines);
  const deduped = deduplicateRollingLines(rawCueLines);

  if (deduped.length === 0) {
    throw new NoSubtitlesError();
  }

  const title = meta.title?.trim() || "Transcript";
  const author = meta.author?.trim() || "Unknown";
  const platform = meta.platform?.trim() || "direct";
  const language = meta.language?.trim() || headerLang || "unknown";

  // Group lines into readable paragraphs (every ~4 lines or sentence boundary)
  const paragraphs: string[] = [];
  let bucket: string[] = [];
  for (const line of deduped) {
    bucket.push(line);
    const endsSentence = /[.!?。！？]$/.test(line);
    if (bucket.length >= 4 || (bucket.length >= 2 && endsSentence)) {
      paragraphs.push(bucket.join(" "));
      bucket = [];
    }
  }
  if (bucket.length > 0) {
    paragraphs.push(bucket.join(" "));
  }

  return `# ${title}\n\n> ${author} · ${platform} · ${language}\n\n${paragraphs.join("\n\n")}\n`;
}

function detectLangFromSubFilename(filename: string): string {
  // e.g. subs.en.vtt or subs.zh-Hans.vtt
  const parts = filename.split(".");
  if (parts.length >= 3) {
    return parts[parts.length - 2];
  }
  return "auto";
}

export async function extractTranscript(
  input: { url: string; lang?: string; format?: "md" | "srt" },
  opts: ExtractTranscriptOptions = {},
): Promise<TranscriptResult> {
  const distilled = distillShareText(input.url);
  if (!distilled) {
    throw new MediaEngineError("INVALID_URL", 400, "No valid HTTP or HTTPS URL found");
  }

  if (input.lang && !LANG_REGEX.test(input.lang)) {
    throw new MediaEngineError("INVALID_LANG", 400, "Invalid subtitle language code");
  }

  const safe = await assertSafeUrl(distilled.cleanUrl, opts.ssrfOpts);
  const canonicalUrl = safe.canonicalUrl;
  const parsed = new URL(canonicalUrl);
  const detected =
    distilled.platform === "direct"
      ? detectPlatform(parsed)
      : { platform: distilled.platform, glyph: distilled.glyph };
  const ext = path.extname(parsed.pathname).toLowerCase();

  // Direct .vtt / .srt URL path
  const isDirectSubtitleExt = ext === ".vtt" || ext === ".srt";
  if (isDirectSubtitleExt || detected.platform === "direct") {
    const { response } = await fetchSsrfSafe(canonicalUrl, {
      timeoutMs: 15_000,
      ssrfOpts: opts.ssrfOpts,
    });
    const ct = (response.headers.get("content-type") ?? "").toLowerCase();
    const looksLikeSubtitle =
      isDirectSubtitleExt || ct.includes("text/vtt") || ct.includes("subrip");

    if (looksLikeSubtitle) {
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new NoSubtitlesError(`Subtitle URL returned HTTP ${response.status}`);
      }
      const rawText = await readResponseTextBounded(response, 5 * 1024 * 1024);
      const { headerLang, cues } = extractSubtitleCues(rawText);
      if (cues.length === 0) {
        throw new NoSubtitlesError("Subtitle file contains no valid cues");
      }

      const title =
        decodeURIComponent(path.basename(parsed.pathname)).replace(/\.(vtt|srt)$/i, "") ||
        parsed.hostname;
      const language = input.lang ?? headerLang ?? "en";
      const markdown = parseSubtitlesToMarkdown(rawText, {
        title,
        author: parsed.hostname,
        platform: detected.platform,
        language,
      });

      return {
        title,
        author: parsed.hostname,
        platform: detected.platform,
        language,
        durationSec: null,
        markdown,
        ...(input.format === "srt" ? { srt: convertVttToSrt(rawText) } : {}),
      };
    }

    await response.body?.cancel().catch(() => {});
    if (ct.startsWith("video/") || ct.startsWith("audio/") || ct.includes("octet-stream")) {
      throw new NoSubtitlesError("Direct media files do not expose external subtitle tracks");
    }
  }

  // Platform video URL path via yt-dlp into ephemeral temp dir
  const baseDir = await ensureStorageBaseDir(opts.dataTmpDir);
  const txDir = path.join(baseDir, `tx_${randomBytes(8).toString("hex")}`);
  await mkdir(txDir, { recursive: true });

  const runBin = opts.runBinary ?? runSafeBinary;
  const config = getServerConfig();
  const subLangs = input.lang
    ? `${input.lang},en.*,zh-Hans,zh-CN,zh.*`
    : "en.*,zh-Hans,zh-CN,zh.*,en";

  try {
    const externalProxyUrl = !safe.bypassExtractorProxy
      ? getExtractorProxyForPlatform(detected.platform)
      : undefined;

    const buildYtdlpArgs = (proxyOverride?: string): string[] => {
      const ytdlpArgs: string[] = [
        "--write-subs",
        "--write-auto-subs",
        "--sub-langs",
        subLangs,
        "--sub-format",
        "vtt/srt/best",
        "--skip-download",
        "--no-playlist",
        "--no-warnings",
        "--js-runtimes",
        "deno",
        "--paths",
        txDir,
        "-o",
        "subs.%(ext)s",
      ];

      if (config.bgutilPotProviderUrl && detected.platform === "youtube") {
        ytdlpArgs.push(
          "--extractor-args",
          `youtubepot-bgutilhttp:base_url=${config.bgutilPotProviderUrl}`,
          "--extractor-args",
          "youtube:player_client=default,mweb,web_embedded",
        );
      }

      const proxyToUse = externalProxyUrl ?? proxyOverride;
      if (proxyToUse) {
        ytdlpArgs.push("--proxy", proxyToUse);
      }

      ytdlpArgs.push("--", canonicalUrl);
      return ytdlpArgs;
    };

    try {
      if (!opts.runBinary && !externalProxyUrl) {
        await withSsrfProxy(async (proxy) => {
          try {
            await runSafeBinary("yt-dlp", buildYtdlpArgs(proxy.url), {
              timeoutMs: 35_000,
              env: { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, NO_PROXY: undefined },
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
        }, opts.ssrfOpts);
      } else {
        await runBin("yt-dlp", buildYtdlpArgs(), { timeoutMs: 35_000 });
      }
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        throw err;
      }
      // yt-dlp may fail if URL has no extractor or no subtitles
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.toLowerCase().includes("unsupported url") || msg.toLowerCase().includes("subtitle")) {
        throw new NoSubtitlesError();
      }
      throw err;
    }

    const files = await readdir(txDir);
    const subFiles = files.filter((f) => f.endsWith(".vtt") || f.endsWith(".srt")).sort();
    if (subFiles.length === 0) {
      throw new NoSubtitlesError();
    }

    const preferred =
      (input.lang ? subFiles.find((f) => f.includes(`.${input.lang}.`)) : undefined) ??
      subFiles.find((f) => f.endsWith(".vtt")) ??
      subFiles[0];

    const rawText = await readFile(path.join(txDir, preferred), "utf8");
    const { headerLang, cues } = extractSubtitleCues(rawText);
    if (cues.length === 0) {
      throw new NoSubtitlesError();
    }

    const language = input.lang ?? headerLang ?? detectLangFromSubFilename(preferred);
    const title = parsed.hostname;
    const markdown = parseSubtitlesToMarkdown(rawText, {
      title,
      author: parsed.hostname,
      platform: detected.platform,
      language,
    });

    return {
      title,
      author: parsed.hostname,
      platform: detected.platform,
      language,
      durationSec: null,
      markdown,
      ...(input.format === "srt" ? { srt: convertVttToSrt(rawText) } : {}),
    };
  } finally {
    await rm(txDir, { recursive: true, force: true }).catch(() => {});
  }
}
