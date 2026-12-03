import { readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import nextEnv from "@next/env";
import { and, gte, inArray, or } from "drizzle-orm";
import postgres from "postgres";

type PlatformStatus = "PASS" | "EXTERNAL_BLOCK" | "FAIL";

interface PlatformTarget {
  platform: "youtube" | "bilibili" | "douyin";
  label: string;
  input: string;
  expectNoise: boolean;
}

interface ParsedSseEvent {
  event: string;
  data: Record<string, unknown>;
}

interface FfprobeOutput {
  streams?: Array<{
    codec_type?: string;
    codec_name?: string;
    width?: number;
    height?: number;
  }>;
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
  };
}

interface PlatformReport {
  platform: string;
  label: string;
  inputSummary: string;
  distilledUrl?: string;
  distillOk: boolean;
  probeSummary: string;
  jobSummary: string;
  downloadSummary: string;
  ffprobeSummary: string;
  deleteSummary: string;
  transcriptSummary: string;
  status: PlatformStatus;
  detail?: string;
}

const PG_SWALLOW_CODES = new Set(["42P07", "42710", "42P06", "42701"]);
const DEFAULT_PLATFORM_TIMEOUT_MS = 120_000;

const EXTERNAL_BLOCK_RE =
  /resolved to blocked ip:\s*198\.18\.|sign in to confirm|not a bot|fresh cookies|cookies.*needed|argussecurityplugin|uifid not found|http error (?:403|412|429)|status code (?:403|412|429)|captcha|waf|unable to extract|video unavailable|private video|login required|need_login|timed out|etimedout|econnreset|econnrefused|enotfound|eai_again|fetch failed|ssl|tls/i;

function classifyError(
  status: number | undefined,
  code: string | undefined,
  message: string | undefined,
): "EXTERNAL_BLOCK" | "FAIL" {
  const combined = `${code ?? ""} ${message ?? ""}`;
  if (
    code === "EXEC_INVALID_ARGS" ||
    code === "BINARY_NOT_FOUND" ||
    code === "STORAGE_PATH_INVALID" ||
    code === "INVALID_URL" ||
    code === "INVALID_FORMAT_ID"
  ) {
    return "FAIL";
  }
  if (code === "SSRF_BLOCKED") {
    return /resolved to blocked ip:\s*198\.18\./i.test(message ?? "") ? "EXTERNAL_BLOCK" : "FAIL";
  }
  if (EXTERNAL_BLOCK_RE.test(combined)) {
    return "EXTERNAL_BLOCK";
  }
  if (status === 403 || status === 429) {
    return "EXTERNAL_BLOCK";
  }
  return "FAIL";
}

function assertIsolatedTestDatabase(dbUrl: string): { host: string; port: string; dbName: string } {
  const parsed = new URL(dbUrl);
  const port = parsed.port || "5432";
  if (port === "5432") {
    throw new Error(
      `Refusing to run live smoke against PostgreSQL port 5432; configure isolated test PG on :5433`,
    );
  }
  return {
    host: parsed.hostname,
    port,
    dbName: parsed.pathname.replace(/^\//, ""),
  };
}

async function applyMigrationsIdempotently(dbUrl: string): Promise<void> {
  const sql = postgres(dbUrl, { max: 1, onnotice: () => {} });
  try {
    const dir = path.join(process.cwd(), "db", "migrations");
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      const content = readFileSync(path.join(dir, file), "utf-8");
      for (const chunk of content.split(/--> statement-breakpoint/g)) {
        const stmt = chunk.trim();
        if (!stmt) continue;
        try {
          await sql.unsafe(stmt);
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (!code || !PG_SWALLOW_CODES.has(code)) {
            throw err;
          }
        }
      }
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

async function readSseUntilTerminal(
  response: Response,
  timeoutMs: number,
  abortController: AbortController,
): Promise<ParsedSseEvent[]> {
  if (response.status !== 200) {
    throw new Error(`SSE endpoint returned HTTP ${response.status}`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    throw new Error(`Unexpected SSE content-type: ${contentType}`);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("SSE response missing readable body");
  }

  const decoder = new TextDecoder();
  const events: ParsedSseEvent[] = [];
  let buf = "";

  const readLoop = async (): Promise<ParsedSseEvent[]> => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      let sepIdx = buf.indexOf("\n\n");
      while (sepIdx !== -1) {
        const block = buf.slice(0, sepIdx);
        buf = buf.slice(sepIdx + 2);

        if (!block.startsWith(":")) {
          let eventName = "message";
          let dataRaw = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            if (line.startsWith("data:")) dataRaw += line.slice(5).trim();
          }
          if (dataRaw) {
            const parsed = JSON.parse(dataRaw) as Record<string, unknown>;
            events.push({ event: eventName, data: parsed });
            if (eventName === "completed" || eventName === "failed") {
              await reader.cancel().catch(() => {});
              return events;
            }
          }
        }

        sepIdx = buf.indexOf("\n\n");
      }
    }
    return events;
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abortController.abort();
      void reader.cancel().catch(() => {});
      reject(new Error(`SSE stream timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([readLoop(), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    reader.releaseLock();
  }
}

function summarizeProxyEnv(): Record<string, "set" | "unset"> {
  const keys = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "EXTRACTOR_PROXY_URL",
    "EXTRACTOR_PROXY_YOUTUBE",
    "EXTRACTOR_PROXY_BILIBILI",
    "EXTRACTOR_PROXY_DOUYIN",
    "BGUTIL_POT_PROVIDER_URL",
  ] as const;

  const summary: Record<string, "set" | "unset"> = {};
  for (const key of keys) {
    summary[key] = process.env[key]?.trim() ? "set" : "unset";
  }
  return summary;
}

function extractFilenameExt(contentDisposition: string | null, fallback = "mp4"): string {
  if (!contentDisposition) return fallback;
  const match = /filename\*?=(?:UTF-8'')?"?[^";\n]+\.([a-zA-Z0-9]{1,8})"?/i.exec(
    contentDisposition,
  );
  return match?.[1]?.toLowerCase() ?? fallback;
}

async function main(): Promise<void> {
  // 1. Bootstrap environment & isolation BEFORE loading config/DB/route handlers
  (process.env as Record<string, string | undefined>).NODE_ENV ??= "test";
  nextEnv.loadEnvConfig(process.cwd());

  const dbUrl = process.env.DATABASE_URL_TEST?.trim() || process.env.DATABASE_URL?.trim();
  if (!dbUrl) {
    throw new Error("DATABASE_URL_TEST or DATABASE_URL must be set (e.g. via .env.test)");
  }
  const dbInfo = assertIsolatedTestDatabase(dbUrl);

  process.env.DATABASE_URL = dbUrl;
  process.env.DATABASE_URL_TEST = dbUrl;
  process.env.PUBLIC_MODE = "false";
  process.env.DELIVERY_MODE = "local";

  const dataTmpRoot = path.join(process.cwd(), ".data-tmp");
  await mkdir(dataTmpRoot, { recursive: true });
  const runRoot = await mkdtemp(path.join(dataTmpRoot, "live-smoke-"));
  const storageDir = path.join(runRoot, "storage");
  const downloadDir = path.join(runRoot, "downloads");
  await mkdir(storageDir, { recursive: true });
  await mkdir(downloadDir, { recursive: true });
  process.env.DATA_TMP_DIR = storageDir;

  await applyMigrationsIdempotently(dbUrl);

  // Dynamically import Cinepull modules after env bootstrap
  const [
    { closeDb, getDb },
    { downloadLogs },
    { distillShareText },
    { buildHealthReport },
    { abortActiveJob },
    { jobs },
    { runSafeBinary },
    { hashUrl, markJobDeletedAndCleanup },
    { POST: probeRoute },
    { POST: createJobRoute },
    { GET: sseJobRoute },
    { GET: downloadJobRoute },
    { DELETE: deleteJobRoute },
    { POST: transcriptRoute },
  ] = await Promise.all([
    import("@/db/client"),
    import("@/lib/credits/schema"),
    import("@/lib/distill"),
    import("@/lib/health"),
    import("@/lib/jobs/runner"),
    import("@/lib/jobs/schema"),
    import("@/lib/security/exec"),
    import("@/lib/storage/manager"),
    import("@/app/api/probe/route"),
    import("@/app/api/jobs/route"),
    import("@/app/api/jobs/[id]/events/route"),
    import("@/app/api/jobs/[id]/download/route"),
    import("@/app/api/jobs/[id]/route"),
    import("@/app/api/transcript/route"),
  ]);

  const runStartedAt = new Date();
  const createdJobIds: string[] = [];
  const deletedJobIds = new Set<string>();
  const testUrlHashes = new Set<string>();
  let activeSseAbort: AbortController | null = null;
  let cleanedUp = false;

  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;

    activeSseAbort?.abort();

    for (const jobId of createdJobIds) {
      if (!deletedJobIds.has(jobId)) {
        await markJobDeletedAndCleanup(jobId, {
          dataTmpDir: storageDir,
          abortJob: (id) => abortActiveJob(id),
        }).catch(() => {});
      }
    }

    try {
      const db = getDb();
      const urlHashes = Array.from(testUrlHashes);
      if (createdJobIds.length > 0 && urlHashes.length > 0) {
        await db
          .delete(downloadLogs)
          .where(
            or(
              inArray(downloadLogs.jobId, createdJobIds),
              and(
                inArray(downloadLogs.urlHash, urlHashes),
                gte(downloadLogs.createdAt, runStartedAt),
              ),
            ),
          );
      } else if (createdJobIds.length > 0) {
        await db.delete(downloadLogs).where(inArray(downloadLogs.jobId, createdJobIds));
      } else if (urlHashes.length > 0) {
        await db
          .delete(downloadLogs)
          .where(
            and(
              inArray(downloadLogs.urlHash, urlHashes),
              gte(downloadLogs.createdAt, runStartedAt),
            ),
          );
      }

      if (createdJobIds.length > 0) {
        await db.delete(jobs).where(inArray(jobs.id, createdJobIds));
      }
    } catch (err) {
      console.error("[live-smoke] DB cleanup warning:", err);
    }

    await rm(runRoot, { recursive: true, force: true }).catch(() => {});
    await closeDb().catch(() => {});
  };

  const handleSignal = (signal: NodeJS.Signals) => {
    console.error(`\n[live-smoke] Received ${signal}, running cleanup...`);
    void cleanup().finally(() => {
      process.exit(1);
    });
  };
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);

  const timeoutRaw = Number.parseInt(process.env.LIVE_TIMEOUT_MS ?? "", 10);
  const platformTimeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw >= 10_000 ? timeoutRaw : DEFAULT_PLATFORM_TIMEOUT_MS;

  const targets: PlatformTarget[] = [
    {
      platform: "youtube",
      label: "YouTube",
      input:
        process.env.LIVE_YOUTUBE_URL?.trim() ||
        "Check this out: https://www.youtube.com/watch?v=jNQXAC9IVRw",
      expectNoise: !process.env.LIVE_YOUTUBE_URL?.trim(),
    },
    {
      platform: "bilibili",
      label: "Bilibili",
      input:
        process.env.LIVE_BILIBILI_URL?.trim() ||
        "【分享一个B站视频】https://b23.tv/BV1MZkvzzESB 快来看看",
      expectNoise: !process.env.LIVE_BILIBILI_URL?.trim(),
    },
    {
      platform: "douyin",
      label: "Douyin",
      input:
        process.env.LIVE_DOUYIN_SHARE?.trim() ||
        "8.74 复制打开抖音，看看【测试视频】 https://www.iesdouyin.com/share/video/6961737553342991651/ 复制此链接，打开Dou音搜索，直接观看视频！",
      expectNoise: !process.env.LIVE_DOUYIN_SHARE?.trim(),
    },
  ];

  const reports: PlatformReport[] = [];

  try {
    const health = await buildHealthReport();
    let ffprobeVersion = "unavailable";
    try {
      const ffprobeRes = await runSafeBinary("ffprobe", ["-version"], { timeoutMs: 3000 });
      ffprobeVersion = ffprobeRes.stdout.split(/\r?\n/)[0]?.trim() || "available";
    } catch {
      ffprobeVersion = "unavailable";
    }

    console.log("=== Cinepull Live Smoke Environment ===");
    console.log(
      JSON.stringify(
        {
          mode: health.mode,
          deliveryMode: health.deliveryMode,
          db: `${health.db} (${dbInfo.host}:${dbInfo.port}/${dbInfo.dbName})`,
          storageDir: path.relative(process.cwd(), storageDir),
          timeoutMs: platformTimeoutMs,
          binaries: {
            ...health.binaries,
            ffprobe: { available: ffprobeVersion !== "unavailable", version: ffprobeVersion },
          },
          proxyEnv: summarizeProxyEnv(),
        },
        null,
        2,
      ),
    );

    if (!health.ok || ffprobeVersion === "unavailable") {
      throw new Error("Required host binaries or test PostgreSQL database are not ready");
    }

    for (const target of targets) {
      const report: PlatformReport = {
        platform: target.platform,
        label: target.label,
        inputSummary: target.input,
        distillOk: false,
        probeSummary: "not run",
        jobSummary: "not run",
        downloadSummary: "not run",
        ffprobeSummary: "not run",
        deleteSummary: "not run",
        transcriptSummary: "not run",
        status: "FAIL",
      };

      console.log(`\n--- [${target.label}] Running live smoke ---`);

      // Step 1: Distill share text
      const distilled = distillShareText(target.input);
      if (!distilled || distilled.platform !== target.platform || !distilled.cleanUrl) {
        report.status = "FAIL";
        report.detail = `distillShareText failed: got ${JSON.stringify(distilled)}`;
        reports.push(report);
        continue;
      }
      if (target.expectNoise && !distilled.hadNoise) {
        report.status = "FAIL";
        report.detail = `Expected hadNoise=true for messy input, got hadNoise=false`;
        reports.push(report);
        continue;
      }

      report.distillOk = true;
      report.distilledUrl = distilled.cleanUrl;
      testUrlHashes.add(hashUrl(distilled.cleanUrl));
      console.log(
        `[distill] cleanUrl=${distilled.cleanUrl} platform=${distilled.platform} hadNoise=${distilled.hadNoise}`,
      );

      // Step 2: POST /api/probe
      const probeRes = await probeRoute(
        new Request("http://127.0.0.1/api/probe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: target.input }),
        }),
      );
      const probeJson = (await probeRes.json()) as Record<string, unknown>;

      let probeSucceeded = false;
      if (probeRes.status !== 200) {
        const errObj = probeJson.error as { code?: string; message?: string } | undefined;
        if (!errObj?.code || !errObj?.message) {
          report.probeSummary = `HTTP ${probeRes.status} (unstructured error)`;
          report.status = "FAIL";
          report.detail = `POST /api/probe returned unstructured error body: ${JSON.stringify(probeJson)}`;
        } else {
          const kind = classifyError(probeRes.status, errObj.code, errObj.message);
          report.probeSummary = `HTTP ${probeRes.status} ${errObj.code}: ${errObj.message}`;
          report.status = kind;
          report.detail = `Probe ${kind}: HTTP ${probeRes.status} (${errObj.code}) — ${errObj.message}`;
        }
        console.log(`[probe] ${report.probeSummary}`);
      } else {
        const cleanUrl = typeof probeJson.cleanUrl === "string" ? probeJson.cleanUrl : undefined;
        if (cleanUrl) {
          testUrlHashes.add(hashUrl(cleanUrl));
        }
        const options = probeJson.options as { video?: unknown[] } | undefined;
        const title = typeof probeJson.title === "string" ? probeJson.title : "";
        const platform = typeof probeJson.platform === "string" ? probeJson.platform : "";
        const videoCount = Array.isArray(options?.video) ? options.video.length : 0;
        if (platform !== target.platform || !title || videoCount === 0) {
          report.probeSummary = `HTTP 200 invalid payload (platform=${platform}, title=${title}, videos=${videoCount})`;
          report.status = "FAIL";
          report.detail = report.probeSummary;
        } else {
          probeSucceeded = true;
          const durationLabel =
            typeof probeJson.durationLabel === "string" ? probeJson.durationLabel : "n/a";
          report.probeSummary = `HTTP 200 title="${title}" duration=${durationLabel} videoOptions=${videoCount}`;
          console.log(`[probe] ${report.probeSummary}`);
        }
      }

      // Steps 3-5: Job -> SSE -> Download -> ffprobe -> Delete (when probe succeeded)
      let pipelineOk = false;
      if (probeSucceeded) {
        const createRes = await createJobRoute(
          new Request("http://127.0.0.1/api/jobs", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ url: target.input, mode: "video", quality: "720p_mp4" }),
          }),
        );
        const createJson = (await createRes.json()) as Record<string, unknown>;

        if (createRes.status !== 200 && createRes.status !== 202) {
          const errObj = createJson.error as { code?: string; message?: string } | undefined;
          const kind = classifyError(createRes.status, errObj?.code, errObj?.message);
          report.jobSummary = `HTTP ${createRes.status} ${errObj?.code ?? "ERROR"}: ${errObj?.message ?? JSON.stringify(createJson)}`;
          report.status = kind;
          report.detail = report.jobSummary;
          console.log(`[jobs] ${report.jobSummary}`);
        } else {
          const jobId = typeof createJson.jobId === "string" ? createJson.jobId : "";
          const jobToken = typeof createJson.jobToken === "string" ? createJson.jobToken : "";
          if (!jobId || !jobToken) {
            report.jobSummary = `Missing jobId/jobToken in create response`;
            report.status = "FAIL";
            report.detail = report.jobSummary;
          } else {
            createdJobIds.push(jobId);
            const initialStatus =
              typeof createJson.status === "string" ? createJson.status : "unknown";
            const cacheHit = createJson.cacheHit === true;
            console.log(
              `[jobs] created jobId=${jobId} status=${initialStatus} cacheHit=${cacheHit}`,
            );

            // Step 3b: SSE stream
            const sseAbort = new AbortController();
            activeSseAbort = sseAbort;
            let sseEvents: ParsedSseEvent[] = [];
            let sseTimedOut = false;
            try {
              const sseRes = await sseJobRoute(
                new Request(
                  `http://127.0.0.1/api/jobs/${encodeURIComponent(jobId)}/events?jobToken=${encodeURIComponent(jobToken)}`,
                  { signal: sseAbort.signal },
                ),
                { params: Promise.resolve({ id: jobId }) },
              );
              sseEvents = await readSseUntilTerminal(sseRes, platformTimeoutMs, sseAbort);
            } catch (err) {
              sseTimedOut = true;
              const msg = err instanceof Error ? err.message : String(err);
              report.jobSummary = `SSE error for ${jobId}: ${msg}`;
              report.status = EXTERNAL_BLOCK_RE.test(msg) ? "EXTERNAL_BLOCK" : "FAIL";
              report.detail = report.jobSummary;
            } finally {
              activeSseAbort = null;
            }

            if (!sseTimedOut) {
              const terminal = sseEvents.at(-1);
              if (!terminal || terminal.event !== "completed") {
                const errCode =
                  typeof terminal?.data.errorCode === "string"
                    ? terminal.data.errorCode
                    : "SSE_NO_COMPLETION";
                const errMsg =
                  typeof terminal?.data.errorMessage === "string"
                    ? terminal.data.errorMessage
                    : `Terminal SSE event: ${JSON.stringify(terminal)}`;
                const kind = classifyError(undefined, errCode, errMsg);
                report.jobSummary = `SSE terminal=${terminal?.event ?? "none"} ${errCode}: ${errMsg}`;
                report.status = kind;
                report.detail = report.jobSummary;
                console.log(`[sse] ${report.jobSummary}`);
              } else {
                const downloadUrl =
                  typeof terminal.data.downloadUrl === "string" ? terminal.data.downloadUrl : "";
                if (!downloadUrl.startsWith(`/api/jobs/${encodeURIComponent(jobId)}/download`)) {
                  report.jobSummary = `Invalid downloadUrl in completed SSE event: ${downloadUrl}`;
                  report.status = "FAIL";
                  report.detail = report.jobSummary;
                } else {
                  report.jobSummary = `completed via SSE (${sseEvents.length} events, jobId=${jobId})`;
                  console.log(`[sse] ${report.jobSummary}`);

                  // Step 4: HMAC Download + ffprobe verification
                  const dlRes = await downloadJobRoute(
                    new Request(`http://127.0.0.1${downloadUrl}`),
                    { params: Promise.resolve({ id: jobId }) },
                  );
                  if (dlRes.status !== 200) {
                    const dlErr = (await dlRes.text()).slice(0, 300);
                    report.downloadSummary = `HTTP ${dlRes.status}: ${dlErr}`;
                    report.status = "FAIL";
                    report.detail = report.downloadSummary;
                  } else {
                    const ext = extractFilenameExt(dlRes.headers.get("content-disposition"), "mp4");
                    const localFile = path.join(downloadDir, `${target.platform}.${ext}`);
                    const bytes = Buffer.from(await dlRes.arrayBuffer());
                    await writeFile(localFile, bytes);

                    const fileStat = await stat(localFile);
                    if (fileStat.size <= 0) {
                      report.downloadSummary = `Downloaded file is 0 bytes`;
                      report.status = "FAIL";
                      report.detail = report.downloadSummary;
                    } else {
                      report.downloadSummary = `HTTP 200 wrote ${fileStat.size} bytes (${path.basename(localFile)})`;
                      console.log(`[download] ${report.downloadSummary}`);

                      const ffRes = await runSafeBinary(
                        "ffprobe",
                        [
                          "-v",
                          "error",
                          "-show_format",
                          "-show_streams",
                          "-of",
                          "json",
                          "--",
                          localFile,
                        ],
                        { timeoutMs: 20_000 },
                      );
                      const ffJson = JSON.parse(ffRes.stdout) as FfprobeOutput;
                      const videoStream = (ffJson.streams ?? []).find(
                        (s) => s.codec_type === "video",
                      );
                      const audioStream = (ffJson.streams ?? []).find(
                        (s) => s.codec_type === "audio",
                      );
                      const durationSec = Number.parseFloat(ffJson.format?.duration ?? "0");
                      const formatSize = Number.parseInt(ffJson.format?.size ?? "0", 10);

                      if (
                        !videoStream ||
                        !ffJson.format?.format_name ||
                        !Number.isFinite(durationSec) ||
                        durationSec <= 0 ||
                        !Number.isFinite(formatSize) ||
                        formatSize <= 0
                      ) {
                        report.ffprobeSummary = `Invalid media container/streams: ${ffRes.stdout.slice(0, 300)}`;
                        report.status = "FAIL";
                        report.detail = report.ffprobeSummary;
                      } else {
                        report.ffprobeSummary = `format=${ffJson.format.format_name} duration=${durationSec.toFixed(2)}s size=${formatSize}B video=${videoStream.codec_name ?? "unknown"}(${videoStream.width ?? "?"}x${videoStream.height ?? "?"}) audio=${audioStream?.codec_name ?? "none"}`;
                        console.log(`[ffprobe] ${report.ffprobeSummary}`);

                        // Step 5: DELETE /api/jobs/[id] + verify storage removed
                        const delRes = await deleteJobRoute(
                          new Request(`http://127.0.0.1/api/jobs/${encodeURIComponent(jobId)}`, {
                            method: "DELETE",
                            headers: { "x-cinepull-job-token": jobToken },
                          }),
                          { params: Promise.resolve({ id: jobId }) },
                        );
                        const delJson = (await delRes.json()) as {
                          deleted?: boolean;
                          deferred?: boolean;
                          error?: { code?: string; message?: string };
                        };

                        if (
                          delRes.status !== 200 ||
                          delJson.deleted !== true ||
                          delJson.deferred !== false
                        ) {
                          report.deleteSummary = `HTTP ${delRes.status} ${JSON.stringify(delJson)}`;
                          report.status = "FAIL";
                          report.detail = `DELETE /api/jobs/${jobId} failed: ${report.deleteSummary}`;
                        } else {
                          let dirExists = true;
                          try {
                            await stat(path.join(storageDir, jobId));
                          } catch (err) {
                            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                              dirExists = false;
                            }
                          }
                          if (dirExists) {
                            report.deleteSummary = `Storage dir ${jobId} still exists after DELETE`;
                            report.status = "FAIL";
                            report.detail = report.deleteSummary;
                          } else {
                            deletedJobIds.add(jobId);
                            pipelineOk = true;
                            report.deleteSummary = `HTTP 200 { deleted: true, deferred: false }, storage dir ENOENT`;
                            console.log(`[delete] ${report.deleteSummary}`);
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }

      // Step 6: POST /api/transcript (0 credits)
      const txRes = await transcriptRoute(
        new Request("http://127.0.0.1/api/transcript", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ url: target.input, format: "md" }),
        }),
      );
      const txJson = (await txRes.json()) as Record<string, unknown>;

      let transcriptDefect: string | null = null;
      if (txRes.status === 200) {
        const creditCost = txJson.creditCost;
        const markdown = typeof txJson.markdown === "string" ? txJson.markdown : "";
        if (creditCost !== 0 || markdown.trim().length === 0) {
          report.transcriptSummary = `HTTP 200 invalid payload (creditCost=${String(creditCost)}, markdownLen=${markdown.length})`;
          transcriptDefect = report.transcriptSummary;
        } else {
          const lang = typeof txJson.language === "string" ? txJson.language : "n/a";
          report.transcriptSummary = `HTTP 200 creditCost=0 markdownBytes=${Buffer.byteLength(markdown, "utf8")} lang=${lang}`;
        }
      } else {
        const errObj = txJson.error as { code?: string; message?: string } | undefined;
        if (txRes.status === 404 && errObj?.code === "NO_SUBTITLES") {
          report.transcriptSummary = `HTTP 404 NO_SUBTITLES (${errObj.message ?? "no public captions"})`;
        } else if (errObj?.code && errObj?.message) {
          const txKind = classifyError(txRes.status, errObj.code, errObj.message);
          report.transcriptSummary = `HTTP ${txRes.status} ${errObj.code} (${txKind}): ${errObj.message}`;
          if (txKind === "FAIL") {
            transcriptDefect = report.transcriptSummary;
          }
        } else {
          report.transcriptSummary = `HTTP ${txRes.status} unstructured error: ${JSON.stringify(txJson)}`;
          transcriptDefect = report.transcriptSummary;
        }
      }
      console.log(`[transcript] ${report.transcriptSummary}`);

      if (transcriptDefect) {
        report.status = "FAIL";
        report.detail = report.detail ? `${report.detail}; ${transcriptDefect}` : transcriptDefect;
      } else if (pipelineOk) {
        report.status = "PASS";
      }

      reports.push(report);
    }

    console.log("\n=== Cinepull Live Smoke Summary ===");
    for (const r of reports) {
      console.log(
        [
          `[${r.status}] ${r.label} (${r.platform})`,
          `  distill: ${r.distillOk ? r.distilledUrl : "FAILED"}`,
          `  probe: ${r.probeSummary}`,
          `  job/sse: ${r.jobSummary}`,
          `  download: ${r.downloadSummary}`,
          `  ffprobe: ${r.ffprobeSummary}`,
          `  delete: ${r.deleteSummary}`,
          `  transcript: ${r.transcriptSummary}`,
          ...(r.detail && r.status !== "PASS" ? [`  detail: ${r.detail}`] : []),
        ].join("\n"),
      );
    }

    const passCount = reports.filter((r) => r.status === "PASS").length;
    const blockCount = reports.filter((r) => r.status === "EXTERNAL_BLOCK").length;
    const failCount = reports.filter((r) => r.status === "FAIL").length;
    const requireAny = process.env.LIVE_REQUIRE_ANY !== "false";
    const requireAll = process.env.LIVE_REQUIRE_ALL === "true";

    console.log(
      `\nTotals: PASS=${passCount}, EXTERNAL_BLOCK=${blockCount}, FAIL=${failCount} (LIVE_REQUIRE_ANY=${String(requireAny)}, LIVE_REQUIRE_ALL=${String(requireAll)})`,
    );

    if (failCount > 0) {
      process.exitCode = 1;
    } else if (requireAll && blockCount > 0) {
      process.exitCode = 1;
    } else if (requireAny && passCount === 0) {
      process.exitCode = 1;
    }
  } finally {
    await cleanup();
  }
}

void main().catch((err) => {
  console.error("[live-smoke] Fatal error:", err);
  process.exitCode = 1;
});
