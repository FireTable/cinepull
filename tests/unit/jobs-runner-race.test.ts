import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as dbModule from "@/db/client";
import * as aria2Module from "@/lib/engine/aria2";
import * as ffmpegModule from "@/lib/engine/ffmpeg";
import * as probeModule from "@/lib/engine/probe";
import { MediaEngineError } from "@/lib/engine/types";
import { subscribeJobEvents, type JobSseEvent } from "@/lib/jobs/events";
import { setQuotaPolicy, type QuotaPolicy } from "@/lib/jobs/quota-hook";
import { createAndRunJob } from "@/lib/jobs/runner";
import * as ssrfModule from "@/lib/security/ssrf";
import * as managerModule from "@/lib/storage/manager";
import type { JobRow } from "@/lib/storage/manager";
import * as r2Module from "@/lib/storage/r2";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makePermissivePolicy(): QuotaPolicy {
  return {
    async resolveActor() {
      return {
        type: "guest",
        roleId: "guest",
        ipHash: "test-ip-hash",
        tier: "guest",
        maxQuality: "720p",
        maxConcurrency: 1,
      };
    },
    async checkAndPrecharge(_actor, input) {
      return { allowed: true, creditCost: input.creditCost };
    },
    async refundOnFailure() {
      return { refunded: false };
    },
    async recordDownloadLog() {},
  };
}

interface FakeUpdateEvent {
  phase: "start" | "end" | "skipped";
  status?: string;
  progressPct?: number;
}

function createFakeJobDb(opts: {
  onUpdateSet?: (
    values: Record<string, unknown>,
    currentRow: JobRow,
  ) => Promise<"apply" | "throw"> | "apply" | "throw";
}) {
  let storedRow: JobRow | null = null;
  const updateTimeline: FakeUpdateEvent[] = [];

  const fakeDb = {
    select() {
      return {
        from() {
          return {
            where() {
              return {
                limit() {
                  return Promise.resolve(storedRow ? [storedRow] : []);
                },
              };
            },
          };
        },
      };
    },
    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        insert() {
          return {
            values(vals: Record<string, unknown>) {
              return {
                returning() {
                  const row: JobRow = {
                    id: vals.id as string,
                    userId: (vals.userId as string | null) ?? null,
                    apiKeyId: (vals.apiKeyId as string | null) ?? null,
                    clientIpHash: vals.clientIpHash as string,
                    source: vals.source as string,
                    platform: vals.platform as string,
                    originalUrl: vals.originalUrl as string,
                    canonicalUrl: vals.canonicalUrl as string,
                    urlHash: vals.urlHash as string,
                    title: (vals.title as string | null) ?? null,
                    author: (vals.author as string | null) ?? null,
                    durationSec: (vals.durationSec as number | null) ?? null,
                    mode: vals.mode as string,
                    quality: vals.quality as string,
                    formatLabel: vals.formatLabel as string,
                    status: (vals.status as string) ?? "queued",
                    progressPct: (vals.progressPct as number) ?? 0,
                    speedText: (vals.speedText as string | null) ?? null,
                    errorCode: (vals.errorCode as string | null) ?? null,
                    errorMessage: (vals.errorMessage as string | null) ?? null,
                    creditCost: (vals.creditCost as number) ?? 0,
                    storageMode: (vals.storageMode as string) ?? "local",
                    filePath: (vals.filePath as string | null) ?? null,
                    fileName: (vals.fileName as string | null) ?? null,
                    mimeType: (vals.mimeType as string | null) ?? null,
                    fileSizeBytes: (vals.fileSizeBytes as number | null) ?? null,
                    cacheHit: Boolean(vals.cacheHit),
                    downloadCount: (vals.downloadCount as number) ?? 0,
                    maxDownloads: (vals.maxDownloads as number) ?? 3,
                    activeStreams: (vals.activeStreams as number) ?? 0,
                    hmacNonce: vals.hmacNonce as string,
                    expiresAt: vals.expiresAt as Date,
                    lastAccessedAt: vals.lastAccessedAt as Date,
                    deletedAt: null,
                    createdAt: vals.createdAt as Date,
                    updatedAt: vals.updatedAt as Date,
                  };
                  storedRow = row;
                  return Promise.resolve([row]);
                },
              };
            },
          };
        },
      };
      return fn(tx);
    },
    update() {
      return {
        set(values: Record<string, unknown>) {
          return {
            where() {
              const execute = async (): Promise<JobRow[]> => {
                if (!storedRow) return [];
                updateTimeline.push({
                  phase: "start",
                  status: values.status as string | undefined,
                  progressPct: values.progressPct as number | undefined,
                });

                const action = opts.onUpdateSet
                  ? await opts.onUpdateSet(values, storedRow)
                  : "apply";
                if (action === "throw") {
                  throw new Error("Simulated transient progress DB error");
                }

                // Simulate SQL WHERE active-status guard for progress writes
                const activePreUpload = new Set(["queued", "probing", "downloading", "merging"]);
                const activePipeline = new Set([
                  "queued",
                  "probing",
                  "downloading",
                  "merging",
                  "uploading",
                ]);
                const nextStatus = values.status as string | undefined;
                if (
                  (nextStatus === "probing" ||
                    nextStatus === "downloading" ||
                    nextStatus === "merging") &&
                  values.title === undefined &&
                  !activePreUpload.has(storedRow.status)
                ) {
                  updateTimeline.push({
                    phase: "skipped",
                    status: nextStatus,
                    progressPct: values.progressPct as number | undefined,
                  });
                  return [];
                }
                if (
                  (nextStatus === "completed" || nextStatus === "failed") &&
                  !activePipeline.has(storedRow.status)
                ) {
                  updateTimeline.push({
                    phase: "skipped",
                    status: nextStatus,
                    progressPct: values.progressPct as number | undefined,
                  });
                  return [];
                }

                storedRow = {
                  ...storedRow,
                  ...values,
                } as JobRow;

                updateTimeline.push({
                  phase: "end",
                  status: storedRow.status,
                  progressPct: storedRow.progressPct,
                });
                return [storedRow];
              };

              const promise = execute();
              return Object.assign(promise, {
                returning: () => promise,
              });
            },
          };
        },
      };
    },
  };

  return {
    fakeDb,
    getRow: () => storedRow,
    updateTimeline,
  };
}

describe("job runner progress vs terminal status race protection", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("PUBLIC_MODE", "false");
    vi.stubEnv("DELIVERY_MODE", "local");
    vi.stubEnv("DOWNLOAD_HMAC_SECRET", "test_hmac_secret_00112233445566778899aabbccddeeff");
    setQuotaPolicy(makePermissivePolicy(), { custom: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    setQuotaPolicy(makePermissivePolicy(), { custom: false });
  });

  it("awaits in-flight reportProgress DB writes and skips queued progress ticks before committing completed", async () => {
    const firstProgressEntered = createDeferred<void>();
    const firstProgressRelease = createDeferred<void>();
    let progressDbCallCount = 0;

    const { fakeDb, getRow, updateTimeline } = createFakeJobDb({
      async onUpdateSet(values): Promise<"apply" | "throw"> {
        if (values.status === "downloading" && values.title === undefined) {
          progressDbCallCount += 1;
          if (progressDbCallCount === 1) {
            firstProgressEntered.resolve();
            await firstProgressRelease.promise;
          }
        }
        return "apply";
      },
    });

    vi.spyOn(dbModule, "getDb").mockReturnValue(
      fakeDb as unknown as ReturnType<typeof dbModule.getDb>,
    );
    vi.spyOn(ssrfModule, "assertSafeUrl").mockResolvedValue({
      canonicalUrl: "https://cdn.example.com/fast.mp4",
      resolvedIps: ["93.184.216.34"],
      hops: 0,
      bypassExtractorProxy: true,
    });
    vi.spyOn(managerModule, "findDedupCandidate").mockResolvedValue(null);
    vi.spyOn(managerModule, "ensureJobDir").mockResolvedValue("/tmp/unused-job-dir");
    vi.spyOn(managerModule, "cleanupJobArtifact").mockResolvedValue(undefined);
    vi.spyOn(probeModule, "probeMedia").mockResolvedValue({
      originalUrl: "https://cdn.example.com/fast.mp4",
      cleanUrl: "https://cdn.example.com/fast.mp4",
      canonicalUrl: "https://cdn.example.com/fast.mp4",
      platform: "direct",
      glyph: "link",
      title: "Fast Download Race Test",
      author: "Tester",
      durationSec: 5,
      durationLabel: "0:05",
      thumbnailUrl: null,
      options: {
        video: [{ id: "720p_mp4", name: "720p MP4", ext: "mp4", cost: 1, size: "1 MB" }],
        audio: [],
        text: [],
      },
      engineHint: "aria2",
      bypassExtractorProxy: true,
      detectedExt: "mp4",
    });

    vi.spyOn(aria2Module, "downloadWithAria2").mockImplementation(async (params) => {
      // First tick triggers in-flight DB write (held by firstProgressRelease)
      params.onProgress?.({ stage: "downloading", pct: 40, speedText: "5 MB/s" });
      await firstProgressEntered.promise;
      // Second tick queues onto progressWriteChain right before download completes
      params.onProgress?.({ stage: "downloading", pct: 90, speedText: "12 MB/s" });
      return {
        absPath: "/tmp/unused-job-dir/artifact.mp4",
        fileName: "artifact.mp4",
        ext: "mp4",
        sizeBytes: 1024,
      };
    });
    vi.spyOn(ffmpegModule, "probeWithFfprobe").mockResolvedValue({
      streams: [{ codec_type: "video" }],
      format: { duration: "5.0" },
    });

    const created = await createAndRunJob({
      req: new Request("http://127.0.0.1:3000/api/jobs", { method: "POST" }),
      url: "https://cdn.example.com/fast.mp4",
      mode: "video",
      quality: "720p_mp4",
    });

    const events: JobSseEvent[] = [];
    const terminalPromise = new Promise<void>((resolve) => {
      const unsub = subscribeJobEvents(created.job.id, (ev) => {
        events.push(ev);
        if (ev.type === "completed" || ev.type === "failed") {
          unsub();
          resolve();
        }
      });
    });

    await firstProgressEntered.promise;
    // Give pipeline plenty of event-loop turns to attempt a premature completed write if unguarded
    await new Promise((r) => setTimeout(r, 40));
    expect(updateTimeline.some((e) => e.status === "completed")).toBe(false);
    expect(getRow()?.status).toBe("downloading");

    firstProgressRelease.resolve();
    await terminalPromise;

    // Only the first in-flight progress write executed; the second queued tick was skipped after terminalTransitionStarted=true
    expect(progressDbCallCount).toBe(1);

    const endEvents = updateTimeline.filter((e) => e.phase === "end").map((e) => e.status);
    expect(endEvents).toEqual(["probing", "downloading", "downloading", "completed"]);

    const finalRow = getRow();
    expect(finalRow?.status).toBe("completed");
    expect(finalRow?.progressPct).toBe(100);
    expect(finalRow?.speedText).toBeNull();
    expect(finalRow?.filePath).toBe(`${created.job.id}/artifact.mp4`);
    expect(events.at(-1)?.type).toBe("completed");
  });

  it("awaits in-flight reportProgress DB writes before committing failed so failed status cannot revert to downloading", async () => {
    const progressEntered = createDeferred<void>();
    const progressRelease = createDeferred<void>();

    const { fakeDb, getRow, updateTimeline } = createFakeJobDb({
      async onUpdateSet(values): Promise<"apply" | "throw"> {
        if (values.status === "downloading" && values.title === undefined) {
          progressEntered.resolve();
          await progressRelease.promise;
        }
        return "apply";
      },
    });

    vi.spyOn(dbModule, "getDb").mockReturnValue(
      fakeDb as unknown as ReturnType<typeof dbModule.getDb>,
    );
    vi.spyOn(ssrfModule, "assertSafeUrl").mockResolvedValue({
      canonicalUrl: "https://cdn.example.com/fail.mp4",
      resolvedIps: ["93.184.216.34"],
      hops: 0,
      bypassExtractorProxy: true,
    });
    vi.spyOn(managerModule, "findDedupCandidate").mockResolvedValue(null);
    vi.spyOn(managerModule, "ensureJobDir").mockResolvedValue("/tmp/unused-job-dir");
    vi.spyOn(managerModule, "cleanupJobArtifact").mockResolvedValue(undefined);
    vi.spyOn(probeModule, "probeMedia").mockResolvedValue({
      originalUrl: "https://cdn.example.com/fail.mp4",
      cleanUrl: "https://cdn.example.com/fail.mp4",
      canonicalUrl: "https://cdn.example.com/fail.mp4",
      platform: "direct",
      glyph: "link",
      title: "Fail Race Test",
      author: "Tester",
      durationSec: 5,
      durationLabel: "0:05",
      thumbnailUrl: null,
      options: {
        video: [{ id: "720p_mp4", name: "720p MP4", ext: "mp4", cost: 1, size: "1 MB" }],
        audio: [],
        text: [],
      },
      engineHint: "aria2",
      bypassExtractorProxy: true,
      detectedExt: "mp4",
    });

    vi.spyOn(aria2Module, "downloadWithAria2").mockImplementation(async (params) => {
      params.onProgress?.({ stage: "downloading", pct: 75, speedText: "8 MB/s" });
      await progressEntered.promise;
      throw new MediaEngineError("DOWNLOAD_FAILED", 502, "Simulated upstream reset");
    });

    const created = await createAndRunJob({
      req: new Request("http://127.0.0.1:3000/api/jobs", { method: "POST" }),
      url: "https://cdn.example.com/fail.mp4",
      mode: "video",
      quality: "720p_mp4",
    });

    const events: JobSseEvent[] = [];
    const terminalPromise = new Promise<void>((resolve) => {
      const unsub = subscribeJobEvents(created.job.id, (ev) => {
        events.push(ev);
        if (ev.type === "completed" || ev.type === "failed") {
          unsub();
          resolve();
        }
      });
    });

    await progressEntered.promise;
    await new Promise((r) => setTimeout(r, 40));
    expect(updateTimeline.some((e) => e.status === "failed")).toBe(false);

    progressRelease.resolve();
    await terminalPromise;

    const endEvents = updateTimeline.filter((e) => e.phase === "end").map((e) => e.status);
    expect(endEvents).toEqual(["probing", "downloading", "downloading", "failed"]);

    const finalRow = getRow();
    expect(finalRow?.status).toBe("failed");
    expect(finalRow?.errorCode).toBe("DOWNLOAD_FAILED");
    expect(finalRow?.speedText).toBeNull();
    expect(events.at(-1)?.type).toBe("failed");
  });

  it("prevents backward progress/stage regressions and survives failed progress DB ticks", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let progressTick = 0;

    const { fakeDb, getRow, updateTimeline } = createFakeJobDb({
      async onUpdateSet(values) {
        if (
          values.title === undefined &&
          (values.status === "downloading" || values.status === "merging")
        ) {
          progressTick += 1;
          if (progressTick === 1) {
            return "throw";
          }
        }
        return "apply";
      },
    });

    vi.spyOn(dbModule, "getDb").mockReturnValue(
      fakeDb as unknown as ReturnType<typeof dbModule.getDb>,
    );
    vi.spyOn(ssrfModule, "assertSafeUrl").mockResolvedValue({
      canonicalUrl: "https://cdn.example.com/monotonic.mp4",
      resolvedIps: ["93.184.216.34"],
      hops: 0,
      bypassExtractorProxy: true,
    });
    vi.spyOn(managerModule, "findDedupCandidate").mockResolvedValue(null);
    vi.spyOn(managerModule, "ensureJobDir").mockResolvedValue("/tmp/unused-job-dir");
    vi.spyOn(managerModule, "cleanupJobArtifact").mockResolvedValue(undefined);
    vi.spyOn(probeModule, "probeMedia").mockResolvedValue({
      originalUrl: "https://cdn.example.com/monotonic.mp4",
      cleanUrl: "https://cdn.example.com/monotonic.mp4",
      canonicalUrl: "https://cdn.example.com/monotonic.mp4",
      platform: "direct",
      glyph: "link",
      title: "Monotonic Progress Test",
      author: "Tester",
      durationSec: 5,
      durationLabel: "0:05",
      thumbnailUrl: null,
      options: {
        video: [{ id: "720p_mp4", name: "720p MP4", ext: "mp4", cost: 1, size: "1 MB" }],
        audio: [],
        text: [],
      },
      engineHint: "aria2",
      bypassExtractorProxy: true,
      detectedExt: "mp4",
    });

    vi.spyOn(aria2Module, "downloadWithAria2").mockImplementation(async (params) => {
      // First tick triggers DB error inside progressWriteChain
      params.onProgress?.({ stage: "downloading", pct: 80, speedText: "4 MB/s" });
      // Backward pct should clamp to 80
      params.onProgress?.({ stage: "downloading", pct: 25, speedText: "2 MB/s" });
      // Stage advance to merging
      params.onProgress?.({ stage: "merging", pct: 97 });
      // Stage regression + backward pct should stay at merging / 97
      params.onProgress?.({ stage: "downloading", pct: 40 });
      params.onProgress?.({ stage: "probing", pct: 10 });
      await new Promise((r) => setTimeout(r, 20));
      return {
        absPath: "/tmp/unused-job-dir/artifact.mp4",
        fileName: "artifact.mp4",
        ext: "mp4",
        sizeBytes: 2048,
      };
    });
    vi.spyOn(ffmpegModule, "probeWithFfprobe").mockResolvedValue({
      streams: [{ codec_type: "video" }],
      format: { duration: "5.0" },
    });

    const created = await createAndRunJob({
      req: new Request("http://127.0.0.1:3000/api/jobs", { method: "POST" }),
      url: "https://cdn.example.com/monotonic.mp4",
      mode: "video",
      quality: "720p_mp4",
    });

    const sseEvents: JobSseEvent[] = [];
    await new Promise<void>((resolve) => {
      const unsub = subscribeJobEvents(created.job.id, (ev) => {
        sseEvents.push(ev);
        if (ev.type === "completed" || ev.type === "failed") {
          unsub();
          resolve();
        }
      });
    });

    const progressPcts = sseEvents
      .filter((e) => e.type === "progress")
      .map((e) => ({ status: e.status, pct: e.progressPct }));
    for (let i = 1; i < progressPcts.length; i++) {
      expect(progressPcts[i].pct).toBeGreaterThanOrEqual(progressPcts[i - 1].pct);
    }
    expect(progressPcts.some((e) => e.status === "probing")).toBe(false);
    expect(progressPcts.at(-1)).toEqual({ status: "merging", pct: 97 });

    const dbProgressWrites = updateTimeline.filter(
      (e) => e.phase === "end" && e.status === "merging",
    );
    expect(dbProgressWrites.some((e) => e.progressPct === 97)).toBe(true);
    expect(updateTimeline.some((e) => e.phase === "end" && (e.progressPct ?? 100) === 25)).toBe(
      false,
    );
    expect(errSpy).toHaveBeenCalled();
    expect(getRow()?.status).toBe("completed");
    expect(getRow()?.progressPct).toBe(100);
  });

  it("cleans up uploaded R2 object via cleanupTarget if an exception occurs after uploadFileToR2", async () => {
    vi.stubEnv("DELIVERY_MODE", "r2");

    const { fakeDb, getRow } = createFakeJobDb({
      async onUpdateSet(values) {
        if (values.status === "completed") {
          return "throw";
        }
        return "apply";
      },
    });

    vi.spyOn(dbModule, "getDb").mockReturnValue(
      fakeDb as unknown as ReturnType<typeof dbModule.getDb>,
    );
    vi.spyOn(ssrfModule, "assertSafeUrl").mockResolvedValue({
      canonicalUrl: "https://cdn.example.com/r2-post-upload-fail.mp4",
      resolvedIps: ["93.184.216.34"],
      hops: 0,
      bypassExtractorProxy: true,
    });
    vi.spyOn(managerModule, "findDedupCandidate").mockResolvedValue(null);
    vi.spyOn(managerModule, "ensureJobDir").mockResolvedValue("/tmp/unused-job-dir-r2");
    const cleanupSpy = vi.spyOn(managerModule, "cleanupJobArtifact").mockResolvedValue(undefined);
    const uploadSpy = vi.spyOn(r2Module, "uploadFileToR2").mockResolvedValue({ sizeBytes: 2048 });
    vi.spyOn(probeModule, "probeMedia").mockResolvedValue({
      originalUrl: "https://cdn.example.com/r2-post-upload-fail.mp4",
      cleanUrl: "https://cdn.example.com/r2-post-upload-fail.mp4",
      canonicalUrl: "https://cdn.example.com/r2-post-upload-fail.mp4",
      platform: "direct",
      glyph: "link",
      title: "R2 Cleanup Target Test",
      author: "Tester",
      durationSec: 5,
      durationLabel: "0:05",
      thumbnailUrl: null,
      options: {
        video: [{ id: "720p_mp4", name: "720p MP4", ext: "mp4", cost: 1, size: "1 MB" }],
        audio: [],
        text: [],
      },
      engineHint: "aria2",
      bypassExtractorProxy: true,
      detectedExt: "mp4",
    });
    vi.spyOn(aria2Module, "downloadWithAria2").mockResolvedValue({
      absPath: "/tmp/unused-job-dir-r2/artifact.mp4",
      fileName: "artifact.mp4",
      ext: "mp4",
      sizeBytes: 2048,
    });
    vi.spyOn(ffmpegModule, "probeWithFfprobe").mockResolvedValue({
      streams: [{ codec_type: "video" }],
      format: { duration: "5.0" },
    });

    const created = await createAndRunJob({
      req: new Request("http://127.0.0.1:3000/api/jobs", { method: "POST" }),
      url: "https://cdn.example.com/r2-post-upload-fail.mp4",
      mode: "video",
      quality: "720p_mp4",
    });

    const events: JobSseEvent[] = [];
    await new Promise<void>((resolve) => {
      const unsub = subscribeJobEvents(created.job.id, (ev) => {
        events.push(ev);
        if (ev.type === "completed" || ev.type === "failed") {
          unsub();
          resolve();
        }
      });
    });

    const expectedR2Key = `jobs/${created.job.id}/artifact.mp4`;
    expect(uploadSpy).toHaveBeenCalledWith(
      "/tmp/unused-job-dir-r2/artifact.mp4",
      expectedR2Key,
      "video/mp4",
    );
    expect(cleanupSpy).toHaveBeenCalledWith({
      id: created.job.id,
      storageMode: "r2",
      filePath: expectedR2Key,
    });
    expect(getRow()?.status).toBe("failed");
    expect(events.at(-1)?.type).toBe("failed");
  });
});
