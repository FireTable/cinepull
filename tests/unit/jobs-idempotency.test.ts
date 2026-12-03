import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as dbModule from "@/db/client";
import { setQuotaPolicy, type QuotaPolicy, type ResolvedActor } from "@/lib/jobs/quota-hook";
import { createAndRunJob } from "@/lib/jobs/runner";
import * as ssrfModule from "@/lib/security/ssrf";
import * as managerModule from "@/lib/storage/manager";
import type { JobRow } from "@/lib/storage/manager";

function makeActor(overrides: Partial<ResolvedActor> = {}): ResolvedActor {
  return {
    type: "user",
    userId: "usr_alpha",
    roleId: "user",
    ipHash: "ip_alpha",
    tier: "signed",
    maxQuality: "1080p",
    maxConcurrency: 2,
    ...overrides,
  };
}

function makeResetPolicy(): QuotaPolicy {
  return {
    resolveActor: async () => makeActor(),
    checkAndPrecharge: async () => ({ allowed: true, creditCost: 0 }),
    refundOnFailure: async () => ({ refunded: false }),
    recordDownloadLog: async () => {},
  };
}

function makeJobRow(overrides: Partial<JobRow> = {}): JobRow {
  const now = new Date();
  return {
    id: "cpj_existing_1",
    userId: "usr_alpha",
    apiKeyId: null,
    clientIpHash: "ip_alpha",
    source: "web",
    platform: "bilibili",
    originalUrl: "https://www.bilibili.com/video/BV1XKyfzEEx1",
    canonicalUrl: "https://www.bilibili.com/video/BV1XKyfzEEx1",
    urlHash: "hash_bv1",
    title: "Test Video",
    author: "Tester",
    durationSec: 60,
    mode: "video",
    quality: "720p_mp4",
    formatLabel: "720p MP4",
    status: "completed",
    progressPct: 100,
    speedText: null,
    errorCode: null,
    errorMessage: null,
    creditCost: 1,
    storageMode: "local",
    filePath: "cpj_existing_1/artifact.mp4",
    fileName: "Test Video.mp4",
    mimeType: "video/mp4",
    fileSizeBytes: 1024,
    cacheHit: false,
    downloadCount: 0,
    maxDownloads: 3,
    activeStreams: 0,
    hmacNonce: "nonce_existing",
    expiresAt: new Date(now.getTime() + 1_800_000),
    lastAccessedAt: now,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeFakeDb() {
  return {
    async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        insert() {
          return {
            values(vals: Record<string, unknown>) {
              return {
                returning() {
                  return Promise.resolve([
                    makeJobRow({
                      id: vals.id as string,
                      userId: (vals.userId as string | null) ?? null,
                      clientIpHash: vals.clientIpHash as string,
                      creditCost: (vals.creditCost as number) ?? 0,
                      cacheHit: Boolean(vals.cacheHit),
                      status: (vals.status as string) ?? "completed",
                    }),
                  ]);
                },
              };
            },
          };
        },
        update() {
          return {
            set() {
              return {
                where() {
                  return {
                    returning() {
                      return Promise.resolve([]);
                    },
                  };
                },
              };
            },
          };
        },
      };
      return fn(tx);
    },
  };
}

describe("job idempotency & same-actor deduplication", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("PUBLIC_MODE", "true");
    vi.stubEnv("DELIVERY_MODE", "local");
    vi.stubEnv("DOWNLOAD_HMAC_SECRET", "test_hmac_secret_00112233445566778899aabbccddeeff");
  });

  afterEach(() => {
    setQuotaPolicy(makeResetPolicy(), { custom: false });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("matches same actor accurately for users and anonymous guests", () => {
    expect(
      managerModule.isSameActorJob(
        { userId: "usr_a", ipHash: "ip_1" },
        { userId: "usr_a", clientIpHash: "ip_2" },
      ),
    ).toBe(true);
    expect(
      managerModule.isSameActorJob(
        { userId: "usr_a", ipHash: "ip_1" },
        { userId: "usr_b", clientIpHash: "ip_1" },
      ),
    ).toBe(false);
    expect(
      managerModule.isSameActorJob(
        { ipHash: "ip_guest" },
        { userId: null, clientIpHash: "ip_guest" },
      ),
    ).toBe(true);
    expect(
      managerModule.isSameActorJob(
        { ipHash: "ip_guest" },
        { userId: "usr_a", clientIpHash: "ip_guest" },
      ),
    ).toBe(false);
  });

  it("reuses same-actor completed cache with cacheHit=true and zero extra precharge", async () => {
    const actor = makeActor();
    const prechargeSpy = vi.fn(async () => ({ allowed: true as const, creditCost: 1 }));
    const creditAndConcSpy = vi.fn(async () => {});
    const logSpy = vi.fn(async () => {});

    const policy: QuotaPolicy = {
      resolveActor: async () => actor,
      checkEligibility: async () => ({ rateLimit: null }),
      checkCreditAndConcurrency: creditAndConcSpy,
      acquireLockInTx: async () => {},
      prechargeInTx: prechargeSpy,
      releasePendingSlot: () => {},
      checkAndPrecharge: async () => ({ allowed: true, creditCost: 1 }),
      refundOnFailure: async () => ({ refunded: false }),
      recordDownloadLog: logSpy,
    };
    setQuotaPolicy(policy, { custom: true });

    vi.spyOn(ssrfModule, "assertSafeUrl").mockResolvedValue({
      canonicalUrl: "https://www.bilibili.com/video/BV1XKyfzEEx1",
      resolvedIps: ["1.1.1.1"],
      hops: 0,
      bypassExtractorProxy: false,
    });
    vi.spyOn(dbModule, "getDb").mockReturnValue(
      makeFakeDb() as unknown as ReturnType<typeof dbModule.getDb>,
    );
    vi.spyOn(managerModule, "findSameActorActiveJob").mockResolvedValue(null);
    vi.spyOn(managerModule, "findDedupCandidate").mockResolvedValue({
      candidate: makeJobRow({ userId: "usr_alpha", clientIpHash: "ip_alpha" }),
      ext: "mp4",
      localFileAbs: "/tmp/fake.mp4",
    });
    vi.spyOn(managerModule, "isolateDedupArtifact").mockResolvedValue({
      filePath: "cpj_new/artifact.mp4",
      fileSizeBytes: 1024,
    });

    const out = await createAndRunJob({
      req: new Request("https://dl.firetable.tech/api/jobs", { method: "POST" }),
      url: "https://www.bilibili.com/video/BV1XKyfzEEx1",
      mode: "video",
      quality: "720p_mp4",
      actor,
    });

    expect(out.job.cacheHit).toBe(true);
    expect(out.job.creditCost).toBe(0);
    expect(out.downloadUrl).toContain("/api/jobs/");
    expect(prechargeSpy).not.toHaveBeenCalled();
    expect(creditAndConcSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        cacheHit: true,
        creditDelta: 0,
      }),
    );
  });

  it("charges credits when a different actor hits the shared dedup cache", async () => {
    const actor = makeActor({ userId: "usr_beta", ipHash: "ip_beta" });
    const prechargeSpy = vi.fn(async () => ({ allowed: true as const, creditCost: 1 }));
    const creditAndConcSpy = vi.fn(async () => {});
    const logSpy = vi.fn(async () => {});

    const policy: QuotaPolicy = {
      resolveActor: async () => actor,
      checkEligibility: async () => ({ rateLimit: null }),
      checkCreditAndConcurrency: creditAndConcSpy,
      acquireLockInTx: async () => {},
      prechargeInTx: prechargeSpy,
      releasePendingSlot: () => {},
      checkAndPrecharge: async () => ({ allowed: true, creditCost: 1 }),
      refundOnFailure: async () => ({ refunded: false }),
      recordDownloadLog: logSpy,
    };
    setQuotaPolicy(policy, { custom: true });

    vi.spyOn(ssrfModule, "assertSafeUrl").mockResolvedValue({
      canonicalUrl: "https://www.bilibili.com/video/BV1XKyfzEEx1",
      resolvedIps: ["1.1.1.1"],
      hops: 0,
      bypassExtractorProxy: false,
    });
    vi.spyOn(dbModule, "getDb").mockReturnValue(
      makeFakeDb() as unknown as ReturnType<typeof dbModule.getDb>,
    );
    vi.spyOn(managerModule, "findSameActorActiveJob").mockResolvedValue(null);
    vi.spyOn(managerModule, "findDedupCandidate").mockResolvedValue({
      candidate: makeJobRow({ userId: "usr_alpha", clientIpHash: "ip_alpha" }),
      ext: "mp4",
      localFileAbs: "/tmp/fake.mp4",
    });
    vi.spyOn(managerModule, "isolateDedupArtifact").mockResolvedValue({
      filePath: "cpj_new/artifact.mp4",
      fileSizeBytes: 1024,
    });

    const out = await createAndRunJob({
      req: new Request("https://dl.firetable.tech/api/jobs", { method: "POST" }),
      url: "https://www.bilibili.com/video/BV1XKyfzEEx1",
      mode: "video",
      quality: "720p_mp4",
      actor,
    });

    expect(out.job.cacheHit).toBe(true);
    expect(out.job.creditCost).toBe(1);
    expect(creditAndConcSpy).toHaveBeenCalledTimes(1);
    expect(prechargeSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        cacheHit: true,
        creditDelta: -1,
      }),
    );
  });

  it("coalesces duplicate in-flight submission to existing jobId with reused=true and zero charge", async () => {
    const actor = makeActor({ type: "guest", userId: undefined, roleId: "guest", ipHash: "ip_g1" });
    const prechargeSpy = vi.fn(async () => ({ allowed: true as const, creditCost: 1 }));
    const creditAndConcSpy = vi.fn(async () => {});

    const policy: QuotaPolicy = {
      resolveActor: async () => actor,
      checkEligibility: async () => ({ rateLimit: null }),
      checkCreditAndConcurrency: creditAndConcSpy,
      acquireLockInTx: async () => {},
      prechargeInTx: prechargeSpy,
      releasePendingSlot: () => {},
      checkAndPrecharge: async () => ({ allowed: true, creditCost: 1 }),
      refundOnFailure: async () => ({ refunded: false }),
      recordDownloadLog: async () => {},
    };
    setQuotaPolicy(policy, { custom: true });

    const activeRow = makeJobRow({
      id: "cpj_inflight_1",
      userId: null,
      clientIpHash: "ip_g1",
      status: "downloading",
      filePath: null,
    });

    vi.spyOn(ssrfModule, "assertSafeUrl").mockResolvedValue({
      canonicalUrl: "https://www.youtube.com/shorts/ucJwkYxy6Wo",
      resolvedIps: ["142.250.1.1"],
      hops: 0,
      bypassExtractorProxy: false,
    });
    vi.spyOn(dbModule, "getDb").mockReturnValue(
      makeFakeDb() as unknown as ReturnType<typeof dbModule.getDb>,
    );
    vi.spyOn(managerModule, "findSameActorActiveJob").mockResolvedValue(activeRow);

    const out = await createAndRunJob({
      req: new Request("https://dl.firetable.tech/api/jobs", { method: "POST" }),
      url: "https://www.youtube.com/shorts/ucJwkYxy6Wo",
      mode: "video",
      quality: "720p_mp4",
      actor,
    });

    expect(out.reused).toBe(true);
    expect(out.job.id).toBe("cpj_inflight_1");
    expect(creditAndConcSpy).not.toHaveBeenCalled();
    expect(prechargeSpy).not.toHaveBeenCalled();
  });
});
