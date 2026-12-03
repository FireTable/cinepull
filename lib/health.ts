import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import { sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { getServerConfig, type DeliveryMode } from "@/lib/env";
import { runSafeBinary, type AllowedBinary, type ExecResult } from "@/lib/security/exec";

export interface BinaryStatus {
  available: boolean;
  version?: string;
}

export interface HealthReport {
  ok: boolean;
  mode: "public" | "self-host";
  deliveryMode: DeliveryMode;
  db: "ok" | "error";
  binaries: {
    ytDlp: BinaryStatus;
    deno: BinaryStatus;
    ffmpeg: BinaryStatus;
    aria2c: BinaryStatus;
  };
  storageBytes: number;
}

export interface HealthCheckDeps {
  checkDb?: () => Promise<boolean>;
  runBinary?: (
    bin: AllowedBinary,
    args: string[],
    opts?: { timeoutMs?: number },
  ) => Promise<ExecResult>;
  measureStorageBytes?: (dir: string) => Promise<number>;
  getConfig?: () => {
    publicMode: boolean;
    deliveryMode: DeliveryMode;
    dataTmpDir: string;
  };
}

function firstLine(text: string): string | undefined {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line;
}

async function defaultCheckDb(): Promise<boolean> {
  try {
    await getDb().execute(sql`SELECT 1`);
    return true;
  } catch {
    return false;
  }
}

export async function measureDirectoryBytes(rootDir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return 0;
    return 0;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      total += await measureDirectoryBytes(fullPath);
    } else if (entry.isFile()) {
      try {
        const stats = await lstat(fullPath);
        if (stats.isFile()) {
          total += stats.size;
        }
      } catch {
        // Ignore ENOENT from concurrent cleanup
      }
    }
  }

  return total;
}

async function probeBinary(
  runBinaryFn: NonNullable<HealthCheckDeps["runBinary"]>,
  bin: AllowedBinary,
  args: string[],
): Promise<BinaryStatus> {
  try {
    const res = await runBinaryFn(bin, args, { timeoutMs: 3000 });
    const version = firstLine(res.stdout) ?? firstLine(res.stderr);
    return version ? { available: true, version } : { available: true };
  } catch {
    return { available: false };
  }
}

export async function buildHealthReport(deps: HealthCheckDeps = {}): Promise<HealthReport> {
  const config = (deps.getConfig ?? getServerConfig)();
  const checkDbFn = deps.checkDb ?? defaultCheckDb;
  const runBinaryFn = deps.runBinary ?? runSafeBinary;
  const measureStorageFn = deps.measureStorageBytes ?? measureDirectoryBytes;

  const [dbResult, ytDlpResult, denoResult, ffmpegResult, aria2cResult, storageResult] =
    await Promise.allSettled([
      checkDbFn(),
      probeBinary(runBinaryFn, "yt-dlp", ["--version"]),
      probeBinary(runBinaryFn, "deno", ["--version"]),
      probeBinary(runBinaryFn, "ffmpeg", ["-version"]),
      probeBinary(runBinaryFn, "aria2c", ["--version"]),
      measureStorageFn(config.dataTmpDir),
    ]);

  const dbOk = dbResult.status === "fulfilled" && dbResult.value === true;
  const ytDlp: BinaryStatus =
    ytDlpResult.status === "fulfilled" ? ytDlpResult.value : { available: false };
  const deno: BinaryStatus =
    denoResult.status === "fulfilled" ? denoResult.value : { available: false };
  const ffmpeg: BinaryStatus =
    ffmpegResult.status === "fulfilled" ? ffmpegResult.value : { available: false };
  const aria2c: BinaryStatus =
    aria2cResult.status === "fulfilled" ? aria2cResult.value : { available: false };
  const storageBytes = storageResult.status === "fulfilled" ? storageResult.value : 0;

  const ok = dbOk && ytDlp.available && deno.available && ffmpeg.available && aria2c.available;

  return {
    ok,
    mode: config.publicMode ? "public" : "self-host",
    deliveryMode: config.deliveryMode,
    db: dbOk ? "ok" : "error",
    binaries: {
      ytDlp,
      deno,
      ffmpeg,
      aria2c,
    },
    storageBytes,
  };
}
