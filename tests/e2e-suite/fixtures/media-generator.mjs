import { execFile as execFileCb, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..");
const DEFAULT_CACHE_DIR = path.join(PROJECT_ROOT, ".data-tmp", "e2e-media-cache");
const MANIFEST_VERSION = 1;

const inFlightByDir = new Map();

function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveBinary(name) {
  if (!name || typeof name !== "string" || !/^[a-zA-Z0-9._-]+$/.test(name)) {
    throw new Error(`Invalid binary name: ${String(name)}`);
  }

  const envKey = `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_PATH`;
  const envVal = process.env[envKey]?.trim();
  if (envVal && isExecutable(envVal)) {
    return envVal;
  }

  try {
    const resolved = execFileSync("which", [name], { encoding: "utf8" }).trim();
    if (resolved) {
      const firstLine = resolved.split(/\r?\n/)[0].trim();
      if (firstLine && isExecutable(firstLine)) {
        return firstLine;
      }
    }
  } catch {
    // Fallback to standard locations below.
  }

  const candidates = [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, `/usr/bin/${name}`];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Required binary "${name}" not found in ${envKey}, PATH, or standard bin directories.`,
  );
}

async function runFfmpeg(ffmpegPath, args) {
  await execFile(ffmpegPath, args, {
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

export async function probeMediaFile(filePath, opts = {}) {
  const ffprobePath = opts.ffprobePath || resolveBinary("ffprobe");
  const isRemote = /^https?:\/\//i.test(filePath);
  const args = ["-v", "error"];
  if (isRemote || opts.rwTimeoutUs) {
    args.push("-rw_timeout", String(opts.rwTimeoutUs ?? 2_000_000));
  }
  args.push(
    "-show_entries",
    "format=format_name,duration,size",
    "-show_entries",
    "stream=codec_type,codec_name,width,height",
    "-of",
    "json",
    "--",
    filePath,
  );

  const { stdout } = await execFile(ffprobePath, args, {
    timeout: opts.timeoutMs ?? 15_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

function buildFilesShape(cacheDir) {
  const hlsDir = path.join(cacheDir, "hls");
  const subsDir = path.join(cacheDir, "subs");
  const files = {
    mp4_720p: path.join(cacheDir, "sample-720p.mp4"),
    mp4_1080p: path.join(cacheDir, "sample-1080p.mp4"),
    mp4_4k: path.join(cacheDir, "sample-4k.mp4"),
    m4a: path.join(cacheDir, "audio-only.m4a"),
    thumb: path.join(cacheDir, "thumb.jpg"),
    hlsDir,
    hlsMaster: path.join(hlsDir, "master.m3u8"),
    hls720p: path.join(hlsDir, "720p.m3u8"),
    hls1080p: path.join(hlsDir, "1080p.m3u8"),
    hlsLiveLike: path.join(hlsDir, "live-like.m3u8"),
    subsDir,
    vttEn: path.join(subsDir, "en.vtt"),
    vttZh: path.join(subsDir, "zh.vtt"),
    srt: path.join(subsDir, "sample.srt"),
  };
  return files;
}

function listAllExpectedFiles(files) {
  return [
    files.mp4_720p,
    files.mp4_1080p,
    files.mp4_4k,
    files.m4a,
    files.thumb,
    files.hlsMaster,
    files.hls720p,
    files.hls1080p,
    files.hlsLiveLike,
    files.vttEn,
    files.vttZh,
    files.srt,
  ];
}

function isCacheValid(cacheDir, files) {
  const manifestPath = path.join(cacheDir, ".manifest.json");
  if (!fs.existsSync(manifestPath)) return false;
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return false;
  }
  if (!manifest || manifest.version !== MANIFEST_VERSION || !Array.isArray(manifest.files)) {
    return false;
  }

  for (const relPath of manifest.files) {
    const absPath = path.join(cacheDir, relPath);
    try {
      const st = fs.statSync(absPath);
      if (!st.isFile() || st.size <= 0) return false;
    } catch {
      return false;
    }
  }

  for (const absPath of listAllExpectedFiles(files)) {
    try {
      const st = fs.statSync(absPath);
      if (!st.isFile() || st.size <= 0) return false;
    } catch {
      return false;
    }
  }

  return true;
}

async function acquireLock(lockDir, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      fs.mkdirSync(lockDir);
      return;
    } catch (err) {
      if (err && err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > 60_000) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for media fixture lock: ${lockDir}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

async function generateAllMedia(cacheDir, ffmpegPath, ffprobePath) {
  const files = buildFilesShape(cacheDir);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(files.hlsDir, { recursive: true });
  fs.mkdirSync(files.subsDir, { recursive: true });

  // Clean old HLS segments before regenerating so manifest matches exact output.
  for (const entry of fs.readdirSync(files.hlsDir)) {
    if (entry.endsWith(".ts") || entry.endsWith(".m3u8")) {
      fs.rmSync(path.join(files.hlsDir, entry), { force: true });
    }
  }

  await Promise.all([
    // 1. 720p MP4 (3s, 3 keyframes)
    runFfmpeg(ffmpegPath, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=1280x720:rate=24:duration=3",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100:duration=3",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "28",
      "-g",
      "24",
      "-keyint_min",
      "24",
      "-sc_threshold",
      "0",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      "-movflags",
      "+faststart",
      files.mp4_720p,
    ]),
    // 2. 1080p MP4 (3s, 3 keyframes)
    runFfmpeg(ffmpegPath, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=1920x1080:rate=24:duration=3",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=523:sample_rate=44100:duration=3",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "30",
      "-g",
      "24",
      "-keyint_min",
      "24",
      "-sc_threshold",
      "0",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      "-movflags",
      "+faststart",
      files.mp4_1080p,
    ]),
    // 3. 4K MP4 (2s, solid color for fast deterministic synthesis)
    runFfmpeg(ffmpegPath, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x14151c:size=3840x2160:rate=24:duration=2",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=660:sample_rate=44100:duration=2",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "35",
      "-g",
      "24",
      "-keyint_min",
      "24",
      "-sc_threshold",
      "0",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      "-movflags",
      "+faststart",
      files.mp4_4k,
    ]),
    // 4. Audio-only M4A (3s AAC)
    runFfmpeg(ffmpegPath, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=44100:duration=3",
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-movflags",
      "+faststart",
      files.m4a,
    ]),
    // 5. Thumbnail JPEG (1280x720)
    runFfmpeg(ffmpegPath, [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=1280x720:rate=24:duration=1",
      "-frames:v",
      "1",
      "-q:v",
      "4",
      files.thumb,
    ]),
  ]);

  // 6. Multi-variant HLS (720p + 1080p segments)
  await Promise.all([
    runFfmpeg(ffmpegPath, [
      "-y",
      "-loglevel",
      "error",
      "-i",
      files.mp4_720p,
      "-c",
      "copy",
      "-hls_time",
      "1",
      "-hls_list_size",
      "0",
      "-hls_segment_filename",
      path.join(files.hlsDir, "720p_%03d.ts"),
      files.hls720p,
    ]),
    runFfmpeg(ffmpegPath, [
      "-y",
      "-loglevel",
      "error",
      "-i",
      files.mp4_1080p,
      "-c",
      "copy",
      "-hls_time",
      "1",
      "-hls_list_size",
      "0",
      "-hls_segment_filename",
      path.join(files.hlsDir, "1080p_%03d.ts"),
      files.hls1080p,
    ]),
  ]);

  const masterPlaylist = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,CODECS="avc1.42e01e,mp4a.40.2"',
    "720p.m3u8",
    '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1920x1080,CODECS="avc1.42e01e,mp4a.40.2"',
    "1080p.m3u8",
    "",
  ].join("\n");
  fs.writeFileSync(files.hlsMaster, masterPlaylist, "utf8");

  const hls720Content = fs.readFileSync(files.hls720p, "utf8");
  const liveLikeContent = hls720Content
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "#EXT-X-ENDLIST")
    .join("\n");
  fs.writeFileSync(
    files.hlsLiveLike,
    liveLikeContent.endsWith("\n") ? liveLikeContent : `${liveLikeContent}\n`,
    "utf8",
  );

  // 7. Subtitles (en.vtt, zh.vtt, sample.srt)
  const enVtt = [
    "WEBVTT",
    "",
    "00:00:00.000 --> 00:00:01.000",
    "Welcome to the Cinepull deterministic test fixture.",
    "",
    "00:00:01.000 --> 00:00:02.000",
    "This stream verifies video, audio, and caption extraction.",
    "",
    "00:00:02.000 --> 00:00:03.000",
    "All checks execute completely offline.",
    "",
  ].join("\n");
  fs.writeFileSync(files.vttEn, enVtt, "utf8");

  const zhVtt = [
    "WEBVTT",
    "",
    "00:00:00.000 --> 00:00:01.000",
    "欢迎使用 Cinepull 离线确定性测试样例。",
    "",
    "00:00:01.000 --> 00:00:02.000",
    "本测试流用于验证视频拉取与字幕提取流程。",
    "",
    "00:00:02.000 --> 00:00:03.000",
    "所有验证均可在无外网环境下完成。",
    "",
  ].join("\n");
  fs.writeFileSync(files.vttZh, zhVtt, "utf8");

  const sampleSrt = [
    "1",
    "00:00:00,000 --> 00:00:01,000",
    "Welcome to the Cinepull deterministic test fixture.",
    "",
    "2",
    "00:00:01,000 --> 00:00:02,000",
    "This SubRip file verifies SRT-to-Markdown conversion.",
    "",
    "3",
    "00:00:02,000 --> 00:00:03,000",
    "Zero credits required for transcript extraction.",
    "",
  ].join("\n");
  fs.writeFileSync(files.srt, sampleSrt, "utf8");

  const hlsTsFiles = fs
    .readdirSync(files.hlsDir)
    .filter((entry) => entry.endsWith(".ts"))
    .sort()
    .map((entry) => path.join("hls", entry));

  const relativeFiles = [
    ...listAllExpectedFiles(files).map((abs) => path.relative(cacheDir, abs)),
    ...hlsTsFiles,
  ];

  const manifestTmp = path.join(cacheDir, ".manifest.json.tmp");
  const manifestPath = path.join(cacheDir, ".manifest.json");
  fs.writeFileSync(
    manifestTmp,
    JSON.stringify(
      {
        version: MANIFEST_VERSION,
        generatedAt: new Date().toISOString(),
        files: relativeFiles,
      },
      null,
      2,
    ),
    "utf8",
  );
  fs.renameSync(manifestTmp, manifestPath);

  return {
    cacheDir,
    ffmpegPath,
    ffprobePath,
    files: {
      ...files,
      hlsSegments: hlsTsFiles.map((rel) => path.join(cacheDir, rel)),
    },
  };
}

export async function ensureMediaFixtures(opts = {}) {
  const cacheDir = path.resolve(
    opts.cacheDir || process.env.CINEPULL_E2E_MEDIA_CACHE || DEFAULT_CACHE_DIR,
  );
  const ffmpegPath = resolveBinary("ffmpeg");
  const ffprobePath = resolveBinary("ffprobe");
  const files = buildFilesShape(cacheDir);

  if (!opts.force && isCacheValid(cacheDir, files)) {
    const hlsSegments = fs
      .readdirSync(files.hlsDir)
      .filter((entry) => entry.endsWith(".ts"))
      .sort()
      .map((entry) => path.join(files.hlsDir, entry));
    return {
      cacheDir,
      ffmpegPath,
      ffprobePath,
      files: {
        ...files,
        hlsSegments,
      },
    };
  }

  if (inFlightByDir.has(cacheDir)) {
    return inFlightByDir.get(cacheDir);
  }

  const work = (async () => {
    fs.mkdirSync(cacheDir, { recursive: true });
    const lockDir = path.join(cacheDir, ".gen.lock");
    await acquireLock(lockDir);
    try {
      if (!opts.force && isCacheValid(cacheDir, files)) {
        const hlsSegments = fs
          .readdirSync(files.hlsDir)
          .filter((entry) => entry.endsWith(".ts"))
          .sort()
          .map((entry) => path.join(files.hlsDir, entry));
        return {
          cacheDir,
          ffmpegPath,
          ffprobePath,
          files: {
            ...files,
            hlsSegments,
          },
        };
      }
      return await generateAllMedia(cacheDir, ffmpegPath, ffprobePath);
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  })();

  inFlightByDir.set(cacheDir, work);
  try {
    return await work;
  } finally {
    inFlightByDir.delete(cacheDir);
  }
}
