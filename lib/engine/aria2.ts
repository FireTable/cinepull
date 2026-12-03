import { createWriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import path from "node:path";

import { getExtractorProxyForPlatform } from "@/lib/env";
import { fetchSsrfSafe } from "@/lib/engine/http";
import { withSsrfProxy } from "@/lib/engine/ssrf-proxy";
import {
  formatBytes,
  MediaEngineError,
  type EngineDownloadResult,
  type MediaProgressEvent,
} from "@/lib/engine/types";
import { SafeExecError, spawnSafeBinary } from "@/lib/security/exec";
import { assertSafeUrl } from "@/lib/security/ssrf";

const ARIA2_PROGRESS_RE = /\((\d{1,3})%\).*?DL:([^\s\]]+)/;

async function downloadWithNodeHttp(params: {
  canonicalUrl: string;
  destPath: string;
  expectedSizeBytes?: number | null;
  signal?: AbortSignal;
  onProgress?: (ev: MediaProgressEvent) => void;
}): Promise<number> {
  const { response } = await fetchSsrfSafe(params.canonicalUrl, {
    timeoutMs: 300_000,
    signal: params.signal,
  });

  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new MediaEngineError(
      "DOWNLOAD_FAILED",
      502,
      `HTTP download failed with status ${response.status}`,
    );
  }

  const headerLen = response.headers.get("content-length");
  const totalBytes =
    headerLen && /^\d+$/.test(headerLen)
      ? Number.parseInt(headerLen, 10)
      : (params.expectedSizeBytes ?? 0);

  const ws = createWriteStream(params.destPath);
  const reader = response.body.getReader();
  let downloaded = 0;
  const startedAt = Date.now();
  let lastReportAt = 0;

  try {
    while (true) {
      if (params.signal?.aborted) {
        throw new SafeExecError("EXEC_ABORTED", 499, "HTTP download aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      downloaded += value.byteLength;
      await new Promise<void>((resolve, reject) => {
        if (!ws.write(value)) {
          ws.once("drain", resolve);
          ws.once("error", reject);
        } else {
          resolve();
        }
      });

      const now = Date.now();
      if (params.onProgress && now - lastReportAt >= 180) {
        lastReportAt = now;
        const elapsedSec = Math.max(0.2, (now - startedAt) / 1000);
        const speedBps = Math.round(downloaded / elapsedSec);
        const pct =
          totalBytes > 0
            ? Math.min(99, Math.max(1, Math.round((downloaded / totalBytes) * 100)))
            : 50;
        params.onProgress({
          stage: "downloading",
          pct,
          speedText: `${formatBytes(speedBps)}/s`,
          downloadedBytes: downloaded,
          totalBytes: totalBytes > 0 ? totalBytes : undefined,
        });
      }
    }

    await new Promise<void>((resolve, reject) => {
      ws.end(() => resolve());
      ws.once("error", reject);
    });
  } catch (err) {
    ws.destroy();
    await rm(params.destPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }

  return downloaded;
}

export async function downloadWithAria2(params: {
  canonicalUrl: string;
  platform: string;
  jobDir: string;
  outFileName: string;
  bypassExtractorProxy: boolean;
  expectedSizeBytes?: number | null;
  signal?: AbortSignal;
  onProgress?: (ev: MediaProgressEvent) => void;
}): Promise<EngineDownloadResult> {
  const safe = await assertSafeUrl(params.canonicalUrl);
  const destPath = path.join(params.jobDir, params.outFileName);

  const externalProxyUrl =
    !params.bypassExtractorProxy && !safe.bypassExtractorProxy
      ? getExtractorProxyForPlatform(params.platform)
      : undefined;

  const buildAriaArgs = (proxyOverride?: string): string[] => {
    const args: string[] = [
      "--continue=true",
      "--allow-overwrite=true",
      "--auto-file-renaming=false",
      "--max-connection-per-server=4",
      "--split=4",
      "--min-split-size=1M",
      "--max-tries=3",
      "--file-allocation=none",
      "--console-log-level=warn",
      "--summary-interval=1",
      "--show-console-readout=true",
      "--dir",
      params.jobDir,
      "--out",
      params.outFileName,
    ];

    const proxyToUse = externalProxyUrl ?? proxyOverride;
    if (proxyToUse) {
      args.push("--all-proxy", proxyToUse);
    }

    args.push("--", safe.canonicalUrl);
    return args;
  };

  const onStdoutLine = (line: string) => {
    const match = ARIA2_PROGRESS_RE.exec(line);
    if (match && params.onProgress) {
      const pct = Math.min(99, Math.max(0, Number.parseInt(match[1], 10)));
      const speed = `${match[2]}/s`;
      params.onProgress({
        stage: "downloading",
        pct,
        speedText: speed,
      });
    }
  };

  let usedFallback = false;
  try {
    if (!externalProxyUrl) {
      await withSsrfProxy(async (proxy) => {
        try {
          await spawnSafeBinary("aria2c", buildAriaArgs(proxy.url), {
            signal: params.signal,
            timeoutMs: 900_000,
            env: { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, NO_PROXY: undefined },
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
      await spawnSafeBinary("aria2c", buildAriaArgs(), {
        signal: params.signal,
        timeoutMs: 900_000,
        onStdoutLine,
      });
    }
  } catch (err) {
    if (
      err instanceof SafeExecError &&
      (err.code === "BINARY_NOT_FOUND" || err.code === "EXEC_FAILED") &&
      !params.signal?.aborted
    ) {
      usedFallback = true;
      await rm(destPath, { force: true }).catch(() => {});
      await rm(`${destPath}.aria2`, { force: true }).catch(() => {});
      await downloadWithNodeHttp({
        canonicalUrl: safe.canonicalUrl,
        destPath,
        expectedSizeBytes: params.expectedSizeBytes,
        signal: params.signal,
        onProgress: params.onProgress,
      });
    } else {
      throw err;
    }
  }

  const st = await stat(destPath);
  if (!st.isFile() || st.size <= 0) {
    throw new MediaEngineError(
      "DOWNLOAD_FAILED",
      502,
      usedFallback ? "HTTP download produced empty file" : "aria2c produced empty file",
    );
  }

  const ext = path.extname(params.outFileName).slice(1).toLowerCase() || "mp4";
  return {
    absPath: destPath,
    fileName: params.outFileName,
    ext,
    sizeBytes: st.size,
  };
}
