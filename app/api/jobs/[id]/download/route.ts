import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";

import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import { getDb } from "@/db/client";
import { getServerConfig } from "@/lib/env";
import { parseCookies } from "@/lib/jobs/ownership";
import { jobs } from "@/lib/jobs/schema";
import { assertValidJobId, SafeExecError } from "@/lib/security/exec";
import { matchesStrongIfRange, verifyDownloadTokenDetailed } from "@/lib/security/hmac";
import { acquireJobStream, releaseJobStream, resolveJobFilePath } from "@/lib/storage/manager";
import { buildAttachmentContentDisposition, getR2PresignedUrl } from "@/lib/storage/r2";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function computeDownloadCookieValue(jobId: string, nonce: string): string {
  const secret =
    getServerConfig().downloadHmacSecret ??
    getServerConfig().betterAuthSecret ??
    "cinepull-dev-fallback-secret";
  return createHmac("sha256", secret).update(`dl-range:v1:${jobId}:${nonce}`).digest("base64url");
}

function isValidDownloadCookie(cookieHeader: string | null, jobId: string, nonce: string): boolean {
  const cookies = parseCookies(cookieHeader);
  const actual = cookies.get(`cp_dl_${jobId}`);
  if (!actual) return false;
  const expected = computeDownloadCookieValue(jobId, nonce);
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

interface ParsedRange {
  kind: "valid";
  start: number;
  end: number;
}

function parseByteRange(
  rangeHeader: string | null,
  fileSize: number,
): ParsedRange | { kind: "none" } | { kind: "invalid" } {
  if (!rangeHeader) return { kind: "none" };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { kind: "invalid" };

  const startStr = match[1];
  const endStr = match[2];
  if (!startStr && !endStr) return { kind: "invalid" };

  if (!startStr && endStr) {
    // Suffix range bytes=-N
    const suffix = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { kind: "invalid" };
    const start = Math.max(0, fileSize - suffix);
    return { kind: "valid", start, end: fileSize - 1 };
  }

  const start = Number.parseInt(startStr, 10);
  const end = endStr ? Math.min(fileSize - 1, Number.parseInt(endStr, 10)) : fileSize - 1;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    start >= fileSize ||
    end < start
  ) {
    return { kind: "invalid" };
  }
  return { kind: "valid", start, end };
}

function parseRangeStartOnly(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d+)-/i.exec(rangeHeader.trim());
  if (!match) return null;
  const start = Number.parseInt(match[1], 10);
  return Number.isFinite(start) ? start : null;
}

function buildEtag(jobId: string, nonce: string): string {
  const digest = createHash("sha256").update(`${jobId}:${nonce}`).digest("base64url").slice(0, 12);
  return `"${jobId}-${digest}"`;
}

function matchesIfRange(ifRangeHeader: string | null, expectedEtag: string): boolean {
  return matchesStrongIfRange(ifRangeHeader, expectedEtag);
}

export async function GET(req: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  try {
    assertValidJobId(id);
  } catch (err) {
    if (err instanceof SafeExecError) {
      return NextResponse.json(
        { error: { code: err.code, message: err.message } },
        { status: 400 },
      );
    }
    throw err;
  }

  const url = new URL(req.url);
  const token = url.searchParams.get("token") ?? "";
  const expRaw = url.searchParams.get("exp") ?? "";
  const expMs = /^\d+$/.test(expRaw) ? Number.parseInt(expRaw, 10) : 0;

  if (!token || !Number.isSafeInteger(expMs) || expMs <= 0) {
    return NextResponse.json(
      { error: { code: "INVALID_LINK", message: "Missing or malformed download signature" } },
      { status: 403 },
    );
  }

  const [job] = await getDb().select().from(jobs).where(eq(jobs.id, id)).limit(1);
  if (!job) {
    return NextResponse.json(
      { error: { code: "JOB_NOT_FOUND", message: "Job not found" } },
      { status: 404 },
    );
  }

  const verify = verifyDownloadTokenDetailed(token, {
    jobId: job.id,
    expiresAt: expMs,
    nonce: job.hmacNonce,
  });

  if (!verify.valid) {
    const code =
      verify.reason === "EXPIRED"
        ? "EXPIRED_LINK"
        : verify.reason === "SIGNATURE_MISMATCH"
          ? "INVALID_SIGNATURE"
          : "INVALID_LINK";
    return NextResponse.json(
      { error: { code, message: "Download link is invalid or expired" } },
      { status: 403 },
    );
  }

  if (expMs > job.expiresAt.getTime()) {
    return NextResponse.json(
      { error: { code: "INVALID_LINK", message: "Download link expiration exceeds job TTL" } },
      { status: 403 },
    );
  }

  if (job.status === "deleted" || job.deletedAt !== null) {
    return NextResponse.json(
      { error: { code: "JOB_DELETED", message: "Job has been deleted" } },
      { status: 410 },
    );
  }

  if (job.status === "expired" || job.expiresAt.getTime() <= Date.now()) {
    return NextResponse.json(
      { error: { code: "JOB_EXPIRED", message: "Job has expired" } },
      { status: 410 },
    );
  }

  if (job.status !== "completed" || !job.filePath) {
    return NextResponse.json(
      { error: { code: "JOB_NOT_READY", message: "Job artifact is not ready for download" } },
      { status: 409 },
    );
  }

  const rangeHeader = req.headers.get("range");
  const expectedEtag = buildEtag(job.id, job.hmacNonce);
  const ifRangeHeader = req.headers.get("if-range");
  const ifRangeMatches = matchesIfRange(ifRangeHeader, expectedEtag);
  // RFC 9110 §13.1.5: if If-Range is present and does not match, ignore Range and serve 200 full body
  const effectiveRangeHeader = ifRangeHeader !== null && !ifRangeMatches ? null : rangeHeader;
  const rangeStart = parseRangeStartOnly(effectiveRangeHeader);
  const hasContinuationProof =
    ifRangeMatches || isValidDownloadCookie(req.headers.get("cookie"), job.id, job.hmacNonce);

  const isContinuationRange = rangeStart !== null && rangeStart > 0 && hasContinuationProof;

  // Pre-validate local artifact and Range before touching download_count or active_streams
  if (job.storageMode !== "r2" && effectiveRangeHeader !== null) {
    let precheckSize: number;
    try {
      const precheckAbsPath = await resolveJobFilePath(job.id, job.filePath);
      const st = await stat(precheckAbsPath);
      if (!st.isFile() || st.size <= 0) {
        throw new Error("Artifact file missing");
      }
      precheckSize = st.size;
    } catch {
      return NextResponse.json(
        { error: { code: "ARTIFACT_MISSING", message: "Artifact file is no longer available" } },
        { status: 410 },
      );
    }
    const precheckRange = parseByteRange(effectiveRangeHeader, precheckSize);
    if (precheckRange.kind === "invalid") {
      return new Response(null, {
        status: 416,
        headers: {
          "content-range": `bytes */${precheckSize}`,
          "cache-control": "private, no-store",
        },
      });
    }
  }

  const acquired = await acquireJobStream(job.id, { incrementDownload: !isContinuationRange });

  if (!acquired) {
    const [latest] = await getDb().select().from(jobs).where(eq(jobs.id, id)).limit(1);
    if (!latest || latest.status === "deleted" || latest.deletedAt !== null) {
      return NextResponse.json(
        { error: { code: "JOB_DELETED", message: "Job has been deleted" } },
        { status: 410 },
      );
    }
    if (latest.status === "expired" || latest.expiresAt.getTime() <= Date.now()) {
      return NextResponse.json(
        { error: { code: "JOB_EXPIRED", message: "Job has expired" } },
        { status: 410 },
      );
    }
    if (latest.downloadCount >= latest.maxDownloads) {
      return NextResponse.json(
        { error: { code: "MAX_DOWNLOADS_REACHED", message: "Maximum download limit reached" } },
        { status: 410 },
      );
    }
    return NextResponse.json(
      { error: { code: "DOWNLOAD_UNAVAILABLE", message: "Download unavailable" } },
      { status: 409 },
    );
  }

  const contentDisposition = buildAttachmentContentDisposition(acquired.fileName);
  const safeName = acquired.fileName ?? "cinepull_media";
  const dlCookieVal = computeDownloadCookieValue(acquired.id, acquired.hmacNonce);
  const setDlCookie = `cp_dl_${acquired.id}=${dlCookieVal}; HttpOnly; SameSite=Lax; Path=/`;

  // R2 Delivery Mode: issue 302 presigned URL and release active_streams immediately
  if (acquired.storageMode === "r2") {
    try {
      const remainingSec = Math.max(
        1,
        Math.floor((acquired.expiresAt.getTime() - Date.now()) / 1000),
      );
      const presignedUrl = await getR2PresignedUrl(
        acquired.filePath!,
        safeName,
        Math.min(remainingSec, 3600),
      );
      await releaseJobStream(acquired.id);
      return new Response(null, {
        status: 302,
        headers: {
          location: presignedUrl,
          "cache-control": "private, no-store",
          "set-cookie": setDlCookie,
        },
      });
    } catch (err) {
      await releaseJobStream(acquired.id);
      return NextResponse.json(
        {
          error: {
            code: "R2_PRESIGN_FAILED",
            message: err instanceof Error ? err.message : "Failed to sign R2 download URL",
          },
        },
        { status: 500 },
      );
    }
  }

  // Local Delivery Mode
  let absPath: string;
  let fileSize: number;
  try {
    absPath = await resolveJobFilePath(acquired.id, acquired.filePath!);
    const st = await stat(absPath);
    if (!st.isFile() || st.size <= 0) {
      throw new Error("Artifact file missing");
    }
    fileSize = st.size;
  } catch {
    await releaseJobStream(acquired.id);
    return NextResponse.json(
      { error: { code: "ARTIFACT_MISSING", message: "Artifact file is no longer available" } },
      { status: 410 },
    );
  }

  const parsedRange = parseByteRange(effectiveRangeHeader, fileSize);
  if (parsedRange.kind === "invalid") {
    await releaseJobStream(acquired.id);
    return new Response(null, {
      status: 416,
      headers: {
        "content-range": `bytes */${fileSize}`,
        "cache-control": "private, no-store",
      },
    });
  }

  const config = getServerConfig();
  if (config.accelRedirectPrefix) {
    await releaseJobStream(acquired.id);
    const prefix = config.accelRedirectPrefix.replace(/\/+$/, "");
    return new Response(null, {
      status: 200,
      headers: {
        "x-accel-redirect": `${prefix}/${acquired.filePath}`,
        "content-type": acquired.mimeType ?? "application/octet-stream",
        "content-disposition": contentDisposition,
        etag: expectedEtag,
        "set-cookie": setDlCookie,
        "cache-control": "private, no-store",
      },
    });
  }

  const start = parsedRange.kind === "valid" ? parsedRange.start : 0;
  const end = parsedRange.kind === "valid" ? parsedRange.end : fileSize - 1;
  const contentLength = end - start + 1;

  if (req.signal.aborted) {
    await releaseJobStream(acquired.id);
    return new Response(null, { status: 499 });
  }

  let nodeStream: ReturnType<typeof createReadStream> | null = null;
  let releasePromise: Promise<void> | null = null;
  let onReqAbort: (() => void) | null = null;
  const releaseOnce = (): Promise<void> => {
    if (!releasePromise) {
      if (onReqAbort) {
        req.signal.removeEventListener("abort", onReqAbort);
      }
      releasePromise = releaseJobStream(acquired.id)
        .then(() => undefined)
        .catch(() => undefined);
    }
    return releasePromise;
  };

  try {
    const stream = createReadStream(absPath, {
      start,
      end,
      highWaterMark: 16 * 1024,
    });
    nodeStream = stream;

    onReqAbort = () => {
      stream.destroy();
      void releaseOnce();
    };
    req.signal.addEventListener("abort", onReqAbort, { once: true });

    const webStream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          stream.on("data", (chunk: Buffer | string) => {
            try {
              const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
              controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
              if ((controller.desiredSize ?? 0) <= 0) {
                stream.pause();
              }
            } catch {
              stream.destroy();
              void releaseOnce();
            }
          });
          stream.on("end", () => {
            void releaseOnce().finally(() => {
              try {
                controller.close();
              } catch {
                // Ignore
              }
            });
          });
          stream.on("close", () => {
            void releaseOnce();
          });
          stream.on("error", (err) => {
            void releaseOnce().finally(() => {
              try {
                controller.error(err);
              } catch {
                // Ignore
              }
            });
          });
        },
        pull() {
          stream.resume();
        },
        async cancel() {
          stream.destroy();
          await releaseOnce();
        },
      },
      { highWaterMark: 1 },
    );

    const headers: Record<string, string> = {
      "content-type": acquired.mimeType ?? "application/octet-stream",
      "content-length": String(contentLength),
      "accept-ranges": "bytes",
      etag: expectedEtag,
      "content-disposition": contentDisposition,
      "cache-control": "private, no-store",
      "set-cookie": setDlCookie,
    };

    if (parsedRange.kind === "valid") {
      headers["content-range"] = `bytes ${start}-${end}/${fileSize}`;
    }

    return new Response(webStream, {
      status: parsedRange.kind === "valid" ? 206 : 200,
      headers,
    });
  } catch (err) {
    nodeStream?.destroy();
    await releaseOnce();
    throw err;
  }
}
