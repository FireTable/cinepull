import { execFile, spawn } from "node:child_process";

export type AllowedBinary = "yt-dlp" | "ffmpeg" | "ffprobe" | "aria2c" | "deno";

const ALLOWED_BINARIES: ReadonlySet<string> = new Set<AllowedBinary>([
  "yt-dlp",
  "ffmpeg",
  "ffprobe",
  "aria2c",
  "deno",
]);

export type ExecCallbackError = Error & {
  code?: string | number | null;
  killed?: boolean;
};

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: {
    shell: false;
    timeout: number;
    maxBuffer: number;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
  },
  callback: (error: ExecCallbackError | null, stdout: string, stderr: string) => void,
) => unknown;

export interface SafeExecOptions {
  timeoutMs?: number;
  maxBufferBytes?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
  targets?: string[];
  execFileImpl?: ExecFileLike;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: 0;
}

export type SafeExecErrorCode =
  | "EXEC_INVALID_ARGS"
  | "BINARY_NOT_FOUND"
  | "EXEC_TIMEOUT"
  | "EXEC_OUTPUT_TOO_LARGE"
  | "EXEC_ABORTED"
  | "EXEC_FAILED";

export class SafeExecError extends Error {
  readonly code: SafeExecErrorCode;
  readonly status: number;
  readonly exitCode?: number;
  readonly stderr?: string;

  constructor(
    code: SafeExecErrorCode,
    status: number,
    message: string,
    extra?: { exitCode?: number; stderr?: string },
  ) {
    super(message);
    this.name = "SafeExecError";
    this.code = code;
    this.status = status;
    this.exitCode = extra?.exitCode;
    this.stderr = extra?.stderr;
  }
}

export const FORMAT_ID_REGEX = /^[a-zA-Z0-9._+-]{1,64}$/;
export const JOB_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;

const LIBAV_PROTOCOL_RE = /^[a-zA-Z0-9_+.-]+(,[^:]*)?:/;
const ALLOWED_PROXY_PROTOCOLS: ReadonlySet<string> = new Set([
  "http:",
  "https:",
  "socks4:",
  "socks4a:",
  "socks5:",
  "socks5h:",
]);

function hasControlCharsOrNul(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function assertValidFormatId(formatId: string): string {
  if (
    typeof formatId !== "string" ||
    formatId === "." ||
    formatId === ".." ||
    formatId.includes("..") ||
    formatId.startsWith(".") ||
    formatId.endsWith(".") ||
    formatId.startsWith("-") ||
    !FORMAT_ID_REGEX.test(formatId)
  ) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Invalid formatId");
  }
  return formatId;
}

export function assertValidJobId(jobId: string): string {
  if (typeof jobId !== "string" || jobId.startsWith("-") || !JOB_ID_REGEX.test(jobId)) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Invalid jobId");
  }
  return jobId;
}

export function assertSafeCliUrl(rawUrl: string): string {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    rawUrl.startsWith("-") ||
    hasControlCharsOrNul(rawUrl) ||
    /\s/.test(rawUrl)
  ) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Invalid CLI URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Malformed CLI URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "CLI URL must use http or https");
  }

  if (!parsed.hostname) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "CLI URL missing hostname");
  }

  return parsed.toString();
}

export function assertSafeProxyUrl(rawUrl: string): string {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    rawUrl.startsWith("-") ||
    hasControlCharsOrNul(rawUrl) ||
    /\s/.test(rawUrl)
  ) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Invalid proxy URL");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Malformed proxy URL");
  }

  if (!ALLOWED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      "Proxy URL must use http, https, or socks protocol",
    );
  }

  if (!parsed.hostname) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Proxy URL missing hostname");
  }

  return parsed.toString();
}

function validateMediaInputOrUrl(value: string): string {
  if (typeof value !== "string" || value.length === 0 || hasControlCharsOrNul(value)) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Invalid media input argument");
  }
  if (/\\[/:]/.test(value)) {
    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      "Disallowed backslash-escaped protocol delimiter in media input",
    );
  }
  const unescaped = value.replace(/\\/g, "");
  const unquoted = unescaped.replace(/['"]/g, "");
  if (
    FFMPEG_MOVIE_FILTER_RE.test(value) ||
    FFMPEG_MOVIE_FILTER_RE.test(unescaped) ||
    FFMPEG_MOVIE_FILTER_RE.test(unquoted)
  ) {
    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      "Disallowed filter expression in media input",
    );
  }
  if (
    LIBAV_PROTOCOL_RE.test(value) ||
    LIBAV_PROTOCOL_RE.test(unescaped) ||
    value.includes("://") ||
    unescaped.includes("://")
  ) {
    if (!/^https?:\/\//i.test(value)) {
      throw new SafeExecError(
        "EXEC_INVALID_ARGS",
        400,
        "Disallowed media protocol; only http:// and https:// URLs or bare local paths are permitted",
      );
    }
    return assertSafeCliUrl(value);
  }
  return value;
}

function validateSafeTarget(target: string): string {
  if (typeof target !== "string" || target.length === 0 || hasControlCharsOrNul(target)) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Invalid target argument");
  }
  if (target.startsWith("-")) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Target argument must not start with '-'");
  }
  return validateMediaInputOrUrl(target);
}

const FFMPEG_ZERO_ARG_FLAGS: ReadonlySet<string> = new Set([
  "-y",
  "-n",
  "-nostdin",
  "-vn",
  "-an",
  "-sn",
  "-dn",
  "-shortest",
  "-re",
  "-copyts",
  "-start_at_zero",
  "-ignore_unknown",
  "-hide_banner",
  "-stats",
  "-nostats",
  "-version",
  "-filters",
  "-formats",
  "-codecs",
]);

const FFMPEG_TIME_FLAGS: ReadonlySet<string> = new Set([
  "-ss",
  "-to",
  "-t",
  "-itsoffset",
  "-sseof",
]);

const FFMPEG_LOCAL_PATH_ONLY_FLAGS: ReadonlySet<string> = new Set([
  "-hls_segment_filename",
  "-hls_key_info_file",
  "-segment_list",
  "-sdp_file",
  "-vstats_file",
  "-print_graphs_file",
  "-attach",
]);

const FFMPEG_NUMERIC_CODEC_MUXER_EXACT_FLAGS: ReadonlySet<string> = new Set([
  "-v",
  "-loglevel",
  "-vframes",
  "-aframes",
  "-dframes",
  "-map_metadata",
  "-ar",
  "-ac",
  "-ab",
  "-r",
  "-s",
  "-g",
  "-keyint_min",
  "-sc_threshold",
  "-crf",
  "-maxrate",
  "-bufsize",
  "-minrate",
  "-threads",
  "-filter_threads",
  "-filter_complex_threads",
  "-movflags",
  "-flags",
  "-fflags",
  "-strict",
  "-max_muxing_queue_size",
  "-hls_time",
  "-hls_list_size",
  "-hls_flags",
  "-hls_playlist_type",
  "-segment_time",
  "-segment_format",
  "-acodec",
  "-vcodec",
  "-scodec",
  "-vsync",
  "-async",
  "-fps_mode",
  "-avoid_negative_ts",
  "-reset_timestamps",
  "-use_wallclock_as_timestamps",
  "-probesize",
  "-analyzeduration",
  "-reconnect",
  "-reconnect_streamed",
  "-reconnect_delay_max",
  "-rw_timeout",
  "-timeout",
]);

const FFMPEG_STREAM_VALUE_FLAG_RE =
  /^-(?:c|codec|b|q|qscale|bsf|frames|disposition|tag|profile|level|preset|tune|pix_fmt|sample_fmt|ch_layout|channel_layout)(?::[a-zA-Z0-9_]+(?::[a-zA-Z0-9_]+)*)?$/;
const FFMPEG_METADATA_FLAG_RE = /^-metadata(?::[a-zA-Z0-9_]+(?::[a-zA-Z0-9_]+)*)?$/;
const FFMPEG_FILTER_GRAPH_FLAG_RE =
  /^(?:-(?:vf|af|lavfi|filter)(?::[a-zA-Z0-9_]+(?::[a-zA-Z0-9_]+)*)?|-filter_complex)$/;
const FFMPEG_FORMAT_FLAG_RE = /^-f(?::[a-zA-Z0-9_]+(?::[a-zA-Z0-9_]+)*)?$/;
const FFMPEG_DUMP_ATTACHMENT_FLAG_RE = /^-dump_attachment(?::[a-zA-Z0-9_]+(?::[a-zA-Z0-9_]+)*)?$/;
const FFMPEG_ASPECT_FLAG_RE = /^-aspect(?::[a-zA-Z0-9_]+(?::[a-zA-Z0-9_]+)*)?$/;
const FFMPEG_PASSLOGFILE_FLAG_RE = /^-passlogfile(?::[a-zA-Z0-9_]+(?::[a-zA-Z0-9_]+)*)?$/;

const FFMPEG_TIMESTAMP_VALUE_RE = /^(?:\d+(?:\.\d+)?|\d{1,3}:[0-5]?\d(?::[0-5]?\d(?:\.\d+)?)?)$/;
const FFMPEG_ASPECT_VALUE_RE = /^(?:\d+(?:\.\d+)?|\d+:\d+)$/;
const FFMPEG_MAP_VALUE_RE = /^\d+(?::[vasdt])?(?::\d+)?\??$/;
const ALLOWED_FFMPEG_WHITELIST_PROTOCOLS: ReadonlySet<string> = new Set([
  "file",
  "http",
  "https",
  "tcp",
  "tls",
  "crypto",
  "httpproxy",
]);
const FFMPEG_ALLOWED_EXTENSIONS_RE =
  /^(?:mp4|m4s|m4a|m4v|ts|mts|m3u8|aac|mp3|ogg|opus|webm|vtt|srt|key|bin)(?:,(?:mp4|m4s|m4a|m4v|ts|mts|m3u8|aac|mp3|ogg|opus|webm|vtt|srt|key|bin))*$/i;
const FFMPEG_DANGEROUS_SCHEMES =
  "file|subfile|pipe|fd|cache|concat|concatf|crypto|async|tee|http|https|httpproxy|ftp|gopher|gophers|tcp|tls|dtls|udp|rtp|rtmp|rtmpe|rtmps|rtmpt|rtmpte|rtmpts|ffrtmpcrypt|ffrtmphttp|rtsp|mmsh|mmst|hls|data|md5|unix|icecast|srt|srtp|rist|smb|ipfs|ipns|bluray|dvd|prompeg|zmq";
const FFMPEG_DANGEROUS_SCHEME_PREFIX_RE = new RegExp(`^(?:${FFMPEG_DANGEROUS_SCHEMES}):`, "i");
const FFMPEG_DANGEROUS_FILTER_PROTO_RE = new RegExp(
  `(?:^|[,;\\s=[\\]'"])(?:subfile(?:,[^:]*)?|(?:${FFMPEG_DANGEROUS_SCHEMES})):|:\\/\\/`,
  "i",
);
const FFMPEG_MOVIE_FILTER_RE = /(?:^|[,;\s[\]])a?movie(?:@[^\s=:;,[\]]+)?\s*=/i;

function hasControlCharsExceptCrLf(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x0a && code !== 0x0d) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function validateFfmpegOutputTarget(value: string, allowStdout = true): string {
  if (typeof value !== "string" || value.length === 0 || hasControlCharsOrNul(value)) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Invalid ffmpeg output target");
  }
  if (value === "-") {
    if (!allowStdout) {
      throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Invalid ffmpeg path argument '-'");
    }
    return value;
  }
  if (value.startsWith("-")) {
    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      `ffmpeg output target cannot start with '-': ${value}`,
    );
  }
  if (/\\[/:]/.test(value)) {
    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      "Disallowed backslash-escaped protocol delimiter in ffmpeg output target",
    );
  }
  const unescaped = value.replace(/\\/g, "");
  if (
    LIBAV_PROTOCOL_RE.test(value) ||
    LIBAV_PROTOCOL_RE.test(unescaped) ||
    value.includes(":") ||
    unescaped.includes(":")
  ) {
    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      "Disallowed ffmpeg output protocol; only bare local paths or '-' are permitted",
    );
  }
  return value;
}

function validateFfmpegFilterGraph(value: string): void {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.startsWith("-") ||
    hasControlCharsOrNul(value)
  ) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Invalid ffmpeg filter graph value");
  }
  if (/\\[/:]/.test(value)) {
    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      "Disallowed backslash-escaped protocol delimiter inside ffmpeg filter graph",
    );
  }
  const unescaped = value.replace(/\\/g, "");
  const unquoted = unescaped.replace(/['"]/g, "");
  for (const candidate of [value, unescaped, unquoted]) {
    if (
      candidate.includes("://") ||
      FFMPEG_DANGEROUS_FILTER_PROTO_RE.test(candidate) ||
      FFMPEG_MOVIE_FILTER_RE.test(candidate)
    ) {
      throw new SafeExecError(
        "EXEC_INVALID_ARGS",
        400,
        "Disallowed protocol or external media source inside ffmpeg filter graph",
      );
    }
  }
}

function validateFfmpegSafeStringVal(
  val: string,
  flag: string,
  options: { allowCrLf?: boolean } = {},
): void {
  const badControl = options.allowCrLf ? hasControlCharsExceptCrLf(val) : hasControlCharsOrNul(val);
  if (typeof val !== "string" || val.length === 0 || val.startsWith("-") || badControl) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid value for ffmpeg ${flag}`);
  }
  if (
    /\\[/:]/.test(val) ||
    val.includes("://") ||
    val.includes(":/") ||
    LIBAV_PROTOCOL_RE.test(val) ||
    FFMPEG_DANGEROUS_SCHEME_PREFIX_RE.test(val)
  ) {
    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      `Disallowed scheme or value on ffmpeg ${flag}`,
    );
  }
}

function requireNextArg(
  finalArgs: readonly string[],
  index: number,
  bin: AllowedBinary,
  flag: string,
): string {
  if (index + 1 >= finalArgs.length) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, `${bin} ${flag} missing value`);
  }
  return finalArgs[index + 1];
}

function validateFfmpegArgs(finalArgs: readonly string[]): void {
  let afterDoubleDash = false;

  for (let i = 0; i < finalArgs.length; i++) {
    const arg = finalArgs[i];

    if (afterDoubleDash) {
      validateFfmpegOutputTarget(arg, true);
      continue;
    }

    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (arg === "-") {
      validateFfmpegOutputTarget(arg, true);
      continue;
    }

    if (!arg.startsWith("-")) {
      validateFfmpegOutputTarget(arg, true);
      continue;
    }

    if (FFMPEG_ZERO_ARG_FLAGS.has(arg)) {
      continue;
    }

    if (arg === "-i") {
      const input = requireNextArg(finalArgs, i, "ffmpeg", arg);
      if (input.startsWith("-") && input !== "-") {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, "ffmpeg -i input cannot start with '-'");
      }
      if (input !== "-") {
        validateMediaInputOrUrl(input);
      }
      i++;
      continue;
    }

    if (FFMPEG_FORMAT_FLAG_RE.test(arg)) {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      if (val.startsWith("-") || hasControlCharsOrNul(val)) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid ffmpeg format: ${val}`);
      }
      const normalized = val.trim().toLowerCase();
      if (
        normalized === "tee" ||
        normalized === "lavfi" ||
        normalized.split(",").some((part) => part === "tee" || part === "lavfi") ||
        !/^[a-zA-Z0-9_,-]+$/.test(val)
      ) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Disallowed ffmpeg format: ${val}`);
      }
      i++;
      continue;
    }

    if (FFMPEG_FILTER_GRAPH_FLAG_RE.test(arg)) {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      validateFfmpegFilterGraph(val);
      i++;
      continue;
    }

    if (FFMPEG_TIME_FLAGS.has(arg)) {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      if (
        val.startsWith("-") ||
        hasControlCharsOrNul(val) ||
        !FFMPEG_TIMESTAMP_VALUE_RE.test(val)
      ) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid ffmpeg timestamp on ${arg}`);
      }
      i++;
      continue;
    }

    if (FFMPEG_ASPECT_FLAG_RE.test(arg)) {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      if (val.startsWith("-") || hasControlCharsOrNul(val) || !FFMPEG_ASPECT_VALUE_RE.test(val)) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid ffmpeg aspect ratio: ${val}`);
      }
      i++;
      continue;
    }

    if (arg === "-progress") {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      validateFfmpegOutputTarget(val, true);
      i++;
      continue;
    }

    if (
      FFMPEG_LOCAL_PATH_ONLY_FLAGS.has(arg) ||
      FFMPEG_DUMP_ATTACHMENT_FLAG_RE.test(arg) ||
      FFMPEG_PASSLOGFILE_FLAG_RE.test(arg)
    ) {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      validateFfmpegOutputTarget(val, false);
      i++;
      continue;
    }

    if (arg === "-http_proxy") {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      assertSafeProxyUrl(val);
      i++;
      continue;
    }

    if (arg === "-referer" || arg === "-hls_base_url") {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      assertSafeCliUrl(val);
      i++;
      continue;
    }

    if (FFMPEG_METADATA_FLAG_RE.test(arg)) {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      validateFfmpegSafeStringVal(val, arg, { allowCrLf: false });
      i++;
      continue;
    }

    if (arg === "-headers") {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      validateFfmpegSafeStringVal(val, arg, { allowCrLf: true });
      i++;
      continue;
    }

    if (arg === "-user_agent") {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      validateFfmpegSafeStringVal(val, arg, { allowCrLf: false });
      i++;
      continue;
    }

    if (arg === "-map") {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      if (val.startsWith("-") || hasControlCharsOrNul(val) || !FFMPEG_MAP_VALUE_RE.test(val)) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid ffmpeg -map value: ${val}`);
      }
      i++;
      continue;
    }

    if (arg === "-protocol_whitelist") {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      if (val.startsWith("-") || hasControlCharsOrNul(val) || val.length === 0) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid ffmpeg ${arg}: ${val}`);
      }
      const tokens = val.split(",");
      if (
        tokens.length === 0 ||
        tokens.some((token) => !ALLOWED_FFMPEG_WHITELIST_PROTOCOLS.has(token))
      ) {
        throw new SafeExecError(
          "EXEC_INVALID_ARGS",
          400,
          `Disallowed ffmpeg -protocol_whitelist protocol in: ${val}`,
        );
      }
      i++;
      continue;
    }

    if (arg === "-allowed_extensions" || arg === "-allowed_segment_extensions") {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      if (
        val.startsWith("-") ||
        hasControlCharsOrNul(val) ||
        !FFMPEG_ALLOWED_EXTENSIONS_RE.test(val)
      ) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid ffmpeg ${arg}: ${val}`);
      }
      i++;
      continue;
    }

    if (FFMPEG_NUMERIC_CODEC_MUXER_EXACT_FLAGS.has(arg) || FFMPEG_STREAM_VALUE_FLAG_RE.test(arg)) {
      const val = requireNextArg(finalArgs, i, "ffmpeg", arg);
      validateFfmpegSafeStringVal(val, arg, { allowCrLf: false });
      i++;
      continue;
    }

    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      `Disallowed or unrecognized ffmpeg flag: ${arg}`,
    );
  }
}

const FFPROBE_ZERO_ARG_FLAGS: ReadonlySet<string> = new Set([
  "-hide_banner",
  "-show_format",
  "-show_streams",
  "-show_chapters",
  "-show_programs",
  "-show_error",
  "-count_frames",
  "-count_packets",
  "-pretty",
  "-sexagesimal",
  "-unit",
  "-prefix",
  "-byte_binary_prefix",
  "-version",
]);

const FFPROBE_LOGLEVEL_RE = /^[a-zA-Z0-9_+-]+$/;
const FFPROBE_PRINT_FORMAT_RE =
  /^(?:json|compact|csv|flat|ini|xml|default)(?:=[a-zA-Z0-9_=,.-]+)?$/;
const FFPROBE_SHOW_ENTRIES_RE = /^[a-zA-Z0-9_=,:-]+$/;
const FFPROBE_SELECT_STREAMS_RE = /^[vasdt](?::\d+)?$/;
const FFPROBE_FORMAT_VALUE_RE = /^[a-zA-Z0-9_,-]+$/;

function validateFfprobeArgs(finalArgs: readonly string[]): void {
  let afterDoubleDash = false;

  for (let i = 0; i < finalArgs.length; i++) {
    const arg = finalArgs[i];

    if (afterDoubleDash) {
      if (arg.startsWith("-")) {
        throw new SafeExecError(
          "EXEC_INVALID_ARGS",
          400,
          `Positional target after '--' must not start with '-': ${arg}`,
        );
      }
      validateMediaInputOrUrl(arg);
      continue;
    }

    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!arg.startsWith("-")) {
      throw new SafeExecError(
        "EXEC_INVALID_ARGS",
        400,
        "ffprobe requires '--' before positional input arguments",
      );
    }

    if (FFPROBE_ZERO_ARG_FLAGS.has(arg)) {
      continue;
    }

    if (arg === "-v" || arg === "-loglevel") {
      const val = requireNextArg(finalArgs, i, "ffprobe", arg);
      if (val.startsWith("-") || hasControlCharsOrNul(val) || !FFPROBE_LOGLEVEL_RE.test(val)) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid ffprobe ${arg}: ${val}`);
      }
      i++;
      continue;
    }

    if (arg === "-of" || arg === "-print_format") {
      const val = requireNextArg(finalArgs, i, "ffprobe", arg);
      if (val.startsWith("-") || hasControlCharsOrNul(val) || !FFPROBE_PRINT_FORMAT_RE.test(val)) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid ffprobe ${arg}: ${val}`);
      }
      i++;
      continue;
    }

    if (arg === "-show_entries") {
      const val = requireNextArg(finalArgs, i, "ffprobe", arg);
      if (
        val.startsWith("-") ||
        hasControlCharsOrNul(val) ||
        val.includes("://") ||
        val.includes(":/") ||
        LIBAV_PROTOCOL_RE.test(val) ||
        FFMPEG_DANGEROUS_SCHEME_PREFIX_RE.test(val) ||
        !FFPROBE_SHOW_ENTRIES_RE.test(val)
      ) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid ffprobe -show_entries: ${val}`);
      }
      i++;
      continue;
    }

    if (arg === "-select_streams") {
      const val = requireNextArg(finalArgs, i, "ffprobe", arg);
      if (
        val.startsWith("-") ||
        hasControlCharsOrNul(val) ||
        !FFPROBE_SELECT_STREAMS_RE.test(val)
      ) {
        throw new SafeExecError(
          "EXEC_INVALID_ARGS",
          400,
          `Invalid ffprobe -select_streams: ${val}`,
        );
      }
      i++;
      continue;
    }

    if (arg === "-f") {
      const val = requireNextArg(finalArgs, i, "ffprobe", arg);
      if (val.startsWith("-") || hasControlCharsOrNul(val)) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid ffprobe format: ${val}`);
      }
      const fmt = val.trim().toLowerCase();
      if (
        fmt === "lavfi" ||
        fmt === "tee" ||
        fmt.split(",").some((part) => part === "lavfi" || part === "tee") ||
        !FFPROBE_FORMAT_VALUE_RE.test(val)
      ) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Disallowed ffprobe format: ${val}`);
      }
      i++;
      continue;
    }

    if (arg === "-i") {
      const val = requireNextArg(finalArgs, i, "ffprobe", arg);
      if (val.startsWith("-")) {
        throw new SafeExecError("EXEC_INVALID_ARGS", 400, "ffprobe -i input cannot start with '-'");
      }
      validateMediaInputOrUrl(val);
      i++;
      continue;
    }

    if (arg === "-http_proxy") {
      const val = requireNextArg(finalArgs, i, "ffprobe", arg);
      assertSafeProxyUrl(val);
      i++;
      continue;
    }

    if (arg === "-probesize" || arg === "-analyzeduration" || arg === "-read_intervals") {
      const val = requireNextArg(finalArgs, i, "ffprobe", arg);
      validateFfmpegSafeStringVal(val, arg, { allowCrLf: false });
      i++;
      continue;
    }

    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      `Disallowed or unrecognized ffprobe flag: ${arg}`,
    );
  }
}

function validateSafeCliStringOption(
  val: string,
  bin: AllowedBinary,
  flag: string,
  options: { disallowTraversal?: boolean } = {},
): void {
  if (
    typeof val !== "string" ||
    val.length === 0 ||
    val.startsWith("-") ||
    hasControlCharsOrNul(val)
  ) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Invalid value for ${bin} ${flag}`);
  }
  if (val.includes("://")) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Disallowed URL scheme in ${bin} ${flag}`);
  }
  if (
    options.disallowTraversal &&
    (val === ".." || val.includes("..") || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(val))
  ) {
    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      `Disallowed path traversal in ${bin} ${flag}`,
    );
  }
}

const YTDLP_ZERO_ARG_FLAGS: ReadonlySet<string> = new Set([
  "-v",
  "--version",
  "--dump-json",
  "--dump-single-json",
  "-J",
  "-j",
  "--no-playlist",
  "--yes-playlist",
  "--no-warnings",
  "--quiet",
  "-q",
  "--no-progress",
  "--newline",
  "--progress",
  "--simulate",
  "-s",
  "--skip-download",
  "--write-subs",
  "--write-auto-subs",
  "--all-subs",
  "--list-subs",
  "--extract-audio",
  "-x",
  "--no-check-certificates",
  "--force-ipv4",
  "--force-ipv6",
  "--no-part",
  "--no-mtime",
  "--restrict-filenames",
  "--ignore-errors",
  "-i",
  "--print-traffic",
  "--no-exec",
]);

const YTDLP_ONE_ARG_VALIDATORS: ReadonlyMap<string, (val: string, flag: string) => void> = new Map([
  ["--proxy", (val) => assertSafeProxyUrl(val)],
  ["--referer", (val) => assertSafeCliUrl(val)],
  ["--format", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["-f", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  [
    "--output",
    (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag, { disallowTraversal: true }),
  ],
  [
    "-o",
    (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag, { disallowTraversal: true }),
  ],
  [
    "--paths",
    (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag, { disallowTraversal: true }),
  ],
  [
    "-P",
    (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag, { disallowTraversal: true }),
  ],
  [
    "--cookies",
    (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag, { disallowTraversal: true }),
  ],
  [
    "--ffmpeg-location",
    (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag, { disallowTraversal: true }),
  ],
  ["--user-agent", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  [
    "--extractor-args",
    (val, flag) => {
      const bgutilPrefix = "youtubepot-bgutilhttp:base_url=";
      if (val.startsWith(bgutilPrefix)) {
        const baseUrl = val.slice(bgutilPrefix.length);
        if (baseUrl.includes(";")) {
          throw new SafeExecError(
            "EXEC_INVALID_ARGS",
            400,
            "Disallowed ';' delimiter in yt-dlp --extractor-args base_url",
          );
        }
        assertSafeCliUrl(baseUrl);
        return;
      }
      validateSafeCliStringOption(val, "yt-dlp", flag);
    },
  ],
  ["--sub-langs", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--sub-format", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--convert-subs", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--merge-output-format", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--remux-video", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--audio-format", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--audio-quality", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--retries", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--fragment-retries", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--socket-timeout", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--concurrent-fragments", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["-N", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--max-filesize", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--js-runtimes", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--impersonate", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--geo-bypass-country", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
  ["--proto", (val, flag) => validateSafeCliStringOption(val, "yt-dlp", flag)],
]);

const ARIA2C_ZERO_ARG_FLAGS: ReadonlySet<string> = new Set([
  "--version",
  "-v",
  "--continue",
  "-c",
  "--allow-overwrite",
  "--auto-file-renaming",
  "--console-log-level=warn",
  "--summary-interval=0",
  "--continue=true",
  "--continue=false",
  "--allow-overwrite=true",
  "--allow-overwrite=false",
  "--auto-file-renaming=true",
  "--auto-file-renaming=false",
  "--check-certificate=true",
  "--check-certificate=false",
  "--show-console-readout=true",
  "--show-console-readout=false",
]);

const ARIA2C_ONE_ARG_VALIDATORS: ReadonlyMap<string, (val: string, flag: string) => void> = new Map(
  [
    ["--all-proxy", (val) => assertSafeProxyUrl(val)],
    ["--http-proxy", (val) => assertSafeProxyUrl(val)],
    ["--https-proxy", (val) => assertSafeProxyUrl(val)],
    ["--proxy", (val) => assertSafeProxyUrl(val)],
    ["--referer", (val) => assertSafeCliUrl(val)],
    [
      "--dir",
      (val, flag) => validateSafeCliStringOption(val, "aria2c", flag, { disallowTraversal: true }),
    ],
    [
      "-d",
      (val, flag) => validateSafeCliStringOption(val, "aria2c", flag, { disallowTraversal: true }),
    ],
    [
      "--out",
      (val, flag) => validateSafeCliStringOption(val, "aria2c", flag, { disallowTraversal: true }),
    ],
    [
      "-o",
      (val, flag) => validateSafeCliStringOption(val, "aria2c", flag, { disallowTraversal: true }),
    ],
    ["--user-agent", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["-U", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--header", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    [
      "--max-connection-per-server",
      (val, flag) => validateSafeCliStringOption(val, "aria2c", flag),
    ],
    ["-x", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--split", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["-s", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--min-split-size", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["-k", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--max-tries", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["-m", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--retry-wait", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--timeout", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--connect-timeout", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--lowest-speed-limit", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    [
      "--max-overall-download-limit",
      (val, flag) => validateSafeCliStringOption(val, "aria2c", flag),
    ],
    ["--max-download-limit", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--file-allocation", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--console-log-level", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
    ["--summary-interval", (val, flag) => validateSafeCliStringOption(val, "aria2c", flag)],
  ],
);

function validateUrlTargetedBinaryArgs(
  bin: "yt-dlp" | "aria2c",
  finalArgs: readonly string[],
  zeroArgFlags: ReadonlySet<string>,
  oneArgValidators: ReadonlyMap<string, (val: string, flag: string) => void>,
): void {
  let afterDoubleDash = false;

  for (let i = 0; i < finalArgs.length; i++) {
    const arg = finalArgs[i];

    if (afterDoubleDash) {
      assertSafeCliUrl(arg);
      continue;
    }

    if (arg === "--") {
      afterDoubleDash = true;
      continue;
    }

    if (!arg.startsWith("-")) {
      throw new SafeExecError(
        "EXEC_INVALID_ARGS",
        400,
        `${bin} requires '--' before URL arguments`,
      );
    }

    if (zeroArgFlags.has(arg)) {
      continue;
    }

    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const flagName = arg.slice(0, eqIdx);
      const flagVal = arg.slice(eqIdx + 1);
      const eqValidator = flagName.startsWith("--") ? oneArgValidators.get(flagName) : undefined;
      if (!eqValidator) {
        throw new SafeExecError(
          "EXEC_INVALID_ARGS",
          400,
          `Disallowed or unrecognized ${bin} flag: ${arg}`,
        );
      }
      eqValidator(flagVal, flagName);
      continue;
    }

    const validator = oneArgValidators.get(arg);
    if (validator) {
      const val = requireNextArg(finalArgs, i, bin, arg);
      validator(val, arg);
      i++;
      continue;
    }

    throw new SafeExecError(
      "EXEC_INVALID_ARGS",
      400,
      `Disallowed or unrecognized ${bin} flag: ${arg}`,
    );
  }
}

const DENO_ZERO_ARG_FLAGS: ReadonlySet<string> = new Set(["--version", "-V"]);

function validateDenoArgs(finalArgs: readonly string[]): void {
  for (const arg of finalArgs) {
    if (!DENO_ZERO_ARG_FLAGS.has(arg)) {
      throw new SafeExecError(
        "EXEC_INVALID_ARGS",
        400,
        `Disallowed or unrecognized deno flag: ${arg}`,
      );
    }
  }
}

function validateFinalArgs(bin: AllowedBinary, finalArgs: readonly string[]): void {
  for (const arg of finalArgs) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new SafeExecError("EXEC_INVALID_ARGS", 400, "Argument contains NUL byte");
    }
  }

  switch (bin) {
    case "ffmpeg":
      validateFfmpegArgs(finalArgs);
      return;
    case "ffprobe":
      validateFfprobeArgs(finalArgs);
      return;
    case "yt-dlp":
      validateUrlTargetedBinaryArgs(
        "yt-dlp",
        finalArgs,
        YTDLP_ZERO_ARG_FLAGS,
        YTDLP_ONE_ARG_VALIDATORS,
      );
      return;
    case "aria2c":
      validateUrlTargetedBinaryArgs(
        "aria2c",
        finalArgs,
        ARIA2C_ZERO_ARG_FLAGS,
        ARIA2C_ONE_ARG_VALIDATORS,
      );
      return;
    case "deno":
      validateDenoArgs(finalArgs);
      return;
  }
}

function buildSanitizedEnv(overrides?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV,
  };
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
  ]) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  if (overrides) {
    for (const [key, val] of Object.entries(overrides)) {
      if (val === undefined) {
        delete env[key];
      } else {
        env[key] = val;
      }
    }
  }
  return env;
}

function truncateStderr(stderr: string, maxLen = 1024): string {
  return stderr.length > maxLen ? stderr.slice(0, maxLen) : stderr;
}

function prepareFinalArgs(
  bin: AllowedBinary,
  args: string[],
  opts: { targets?: string[] },
): string[] {
  if (!ALLOWED_BINARIES.has(bin)) {
    throw new SafeExecError("EXEC_INVALID_ARGS", 400, `Disallowed binary: ${String(bin)}`);
  }

  let finalArgs = [...args];
  if (opts.targets && opts.targets.length > 0) {
    if (bin === "ffmpeg") {
      throw new SafeExecError(
        "EXEC_INVALID_ARGS",
        400,
        "ffmpeg does not support opts.targets with '--'; pass '-i <input>' directly in args",
      );
    }
    if (bin === "deno") {
      throw new SafeExecError("EXEC_INVALID_ARGS", 400, "deno does not support opts.targets");
    }
    if (finalArgs.includes("--")) {
      throw new SafeExecError(
        "EXEC_INVALID_ARGS",
        400,
        "Cannot pass both '--' in args and opts.targets",
      );
    }
    const validatedTargets = opts.targets.map(validateSafeTarget);
    finalArgs = [...finalArgs, "--", ...validatedTargets];
  }

  validateFinalArgs(bin, finalArgs);
  return finalArgs;
}

export async function runSafeBinary(
  bin: AllowedBinary,
  args: string[],
  opts: SafeExecOptions = {},
): Promise<ExecResult> {
  const finalArgs = prepareFinalArgs(bin, args, opts);

  const timeoutMs = opts.timeoutMs ?? 30_000;
  const maxBufferBytes = opts.maxBufferBytes ?? 10 * 1024 * 1024;
  const execImpl: ExecFileLike =
    opts.execFileImpl ?? ((file, execArgs, execOpts, cb) => execFile(file, execArgs, execOpts, cb));
  const env = buildSanitizedEnv(opts.env);

  return new Promise<ExecResult>((resolve, reject) => {
    execImpl(
      bin,
      finalArgs,
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: maxBufferBytes,
        cwd: opts.cwd,
        env,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            exitCode: 0,
          });
          return;
        }

        const errWithMeta = error as NodeJS.ErrnoException & {
          killed?: boolean;
          code?: string | number;
        };

        if (errWithMeta.code === "ENOENT") {
          reject(new SafeExecError("BINARY_NOT_FOUND", 503, `Binary not found: ${bin}`));
          return;
        }

        if (errWithMeta.killed || errWithMeta.code === "ETIMEDOUT") {
          reject(
            new SafeExecError("EXEC_TIMEOUT", 504, `${bin} timed out after ${timeoutMs}ms`, {
              stderr: truncateStderr(stderr ?? ""),
            }),
          );
          return;
        }

        if (errWithMeta.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          reject(
            new SafeExecError("EXEC_OUTPUT_TOO_LARGE", 502, `${bin} output exceeded maxBuffer`),
          );
          return;
        }

        const numericCode = typeof errWithMeta.code === "number" ? errWithMeta.code : undefined;
        reject(
          new SafeExecError("EXEC_FAILED", 502, `${bin} failed: ${error.message}`, {
            exitCode: numericCode,
            stderr: truncateStderr(stderr ?? ""),
          }),
        );
      },
    );
  });
}

export interface SpawnChildLike {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  on(event: "error", listener: (err: Error) => void): this;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
}

export type SpawnLike = (
  file: string,
  args: readonly string[],
  options: {
    shell: false;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    stdio: ["ignore", "pipe", "pipe"];
  },
) => SpawnChildLike;

export interface SafeStreamExecOptions {
  timeoutMs?: number;
  maxTailBytes?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
  targets?: string[];
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  spawnImpl?: SpawnLike;
}

function appendBoundedTail(current: string, chunk: string, maxBytes: number): string {
  const combined = current + chunk;
  if (Buffer.byteLength(combined, "utf8") <= maxBytes) {
    return combined;
  }
  const buf = Buffer.from(combined, "utf8");
  return buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8");
}

function createLineDispatcher(onLine?: (line: string) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let remainder = "";
  return {
    push(chunk: string) {
      if (!onLine || chunk.length === 0) return;
      remainder += chunk;
      const parts = remainder.split(/\r\n|\r|\n/);
      remainder = parts.pop() ?? "";
      for (const part of parts) {
        if (part.length > 0) {
          onLine(part);
        }
      }
    },
    flush() {
      if (!onLine) return;
      if (remainder.length > 0) {
        const tail = remainder;
        remainder = "";
        onLine(tail);
      }
    },
  };
}

export async function spawnSafeBinary(
  bin: AllowedBinary,
  args: string[],
  opts: SafeStreamExecOptions = {},
): Promise<ExecResult> {
  const finalArgs = prepareFinalArgs(bin, args, opts);

  if (opts.signal?.aborted) {
    throw new SafeExecError("EXEC_ABORTED", 499, `${bin} aborted before start`);
  }

  const timeoutMs = opts.timeoutMs ?? 900_000;
  const maxTailBytes = opts.maxTailBytes ?? 64 * 1024;
  const spawnImpl: SpawnLike =
    opts.spawnImpl ?? ((file, spawnArgs, spawnOpts) => spawn(file, spawnArgs, spawnOpts));
  const env = buildSanitizedEnv(opts.env);

  return new Promise<ExecResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let stdoutTail = "";
    let stderrTail = "";
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;

    const stdoutLines = createLineDispatcher(opts.onStdoutLine);
    const stderrLines = createLineDispatcher(opts.onStderrLine);

    let child: SpawnChildLike;
    try {
      child = spawnImpl(bin, finalArgs, {
        shell: false,
        cwd: opts.cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const errno = err as NodeJS.ErrnoException;
      if (errno?.code === "ENOENT") {
        reject(new SafeExecError("BINARY_NOT_FOUND", 503, `Binary not found: ${bin}`));
        return;
      }
      reject(
        new SafeExecError(
          "EXEC_FAILED",
          502,
          `${bin} spawn failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }

    const terminateChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore if already exited
      }
      if (!killEscalationTimer) {
        killEscalationTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }, 2000);
        killEscalationTimer.unref?.();
      }
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateChild();
    }, timeoutMs);
    timeoutTimer.unref?.();

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      terminateChild();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stdoutTail = appendBoundedTail(stdoutTail, text, maxTailBytes);
      stdoutLines.push(text);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      stderrTail = appendBoundedTail(stderrTail, text, maxTailBytes);
      stderrLines.push(text);
    });

    child.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      const errno = err as NodeJS.ErrnoException;
      if (errno.code === "ENOENT") {
        reject(new SafeExecError("BINARY_NOT_FOUND", 503, `Binary not found: ${bin}`));
        return;
      }
      reject(
        new SafeExecError("EXEC_FAILED", 502, `${bin} error: ${err.message}`, {
          stderr: truncateStderr(stderrTail),
        }),
      );
    });

    child.on("close", (code: number | null) => {
      stdoutLines.flush();
      stderrLines.flush();
      if (settled) return;
      settled = true;
      cleanup();

      if (aborted) {
        reject(
          new SafeExecError("EXEC_ABORTED", 499, `${bin} aborted`, {
            stderr: truncateStderr(stderrTail),
          }),
        );
        return;
      }

      if (timedOut) {
        reject(
          new SafeExecError("EXEC_TIMEOUT", 504, `${bin} timed out after ${timeoutMs}ms`, {
            stderr: truncateStderr(stderrTail),
          }),
        );
        return;
      }

      if (code === 0) {
        resolve({
          stdout: stdoutTail,
          stderr: stderrTail,
          exitCode: 0,
        });
        return;
      }

      reject(
        new SafeExecError("EXEC_FAILED", 502, `${bin} exited with code ${String(code)}`, {
          exitCode: code ?? undefined,
          stderr: truncateStderr(stderrTail),
        }),
      );
    });
  });
}
