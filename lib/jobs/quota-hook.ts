import { createHash, randomBytes } from "node:crypto";

import { getDb, type DB } from "@/db/client";
import { downloadLogs } from "@/lib/credits/schema";
import {
  computeCreditCost,
  type JobMode,
  type JobSource,
  type QualityTier,
} from "@/lib/engine/types";
import { getServerConfig } from "@/lib/env";

export { computeCreditCost };

export type DbTransaction = Parameters<Parameters<DB["transaction"]>[0]>[0];

export type ActorTier = "guest" | "signed" | "starred";
export type MaxQuality = "720p" | "1080p" | "4k";

export interface ResolvedActor {
  type: "guest" | "user" | "apikey";
  userId?: string;
  apiKeyId?: string;
  roleId: string;
  ipHash: string;
  tier: ActorTier;
  maxQuality: MaxQuality;
  maxConcurrency: number;
}

export type QuotaCheckResult =
  | { allowed: true; creditCost: number }
  | { allowed: false; status: number; code: string; message: string };

export interface RateLimitHeadersInfo {
  limit: number;
  remaining: number;
  resetEpochSeconds: number;
  retryAfterSeconds?: number;
}

export interface EligibilityResult {
  rateLimit: RateLimitHeadersInfo | null;
}

export interface DownloadLogInput {
  actor: ResolvedActor;
  jobId: string | null;
  source: JobSource;
  platform: string;
  urlHash: string;
  quality: string;
  sizeBytes?: number | null;
  durationMs?: number | null;
  creditDelta: number;
  cacheHit: boolean;
  errorCode?: string | null;
}

export interface QuotaPolicy {
  resolveActor(req: Request): Promise<ResolvedActor>;
  checkEligibility?(
    actor: ResolvedActor,
    input: {
      jobId: string;
      mode: JobMode;
      quality: QualityTier;
      creditCost: number;
      source: JobSource;
      turnstileToken?: string;
      req: Request;
      globalQueueCount?: number;
      skipCreditAndConcurrency?: boolean;
    },
  ): Promise<EligibilityResult>;
  checkCreditAndConcurrency?(
    actor: ResolvedActor,
    input: {
      jobId: string;
      mode: JobMode;
      quality: QualityTier;
      creditCost: number;
      skipConcurrency?: boolean;
    },
  ): Promise<void>;
  prechargeInTx?(
    tx: DbTransaction,
    actor: ResolvedActor,
    input: {
      jobId: string;
      mode: JobMode;
      quality: QualityTier;
      creditCost: number;
      source: JobSource;
    },
  ): Promise<QuotaCheckResult>;
  acquireLockInTx?(tx: DbTransaction, actor: ResolvedActor): Promise<void>;
  releasePendingSlot?(jobId: string): void;
  checkAndPrecharge(
    actor: ResolvedActor,
    input: {
      jobId: string;
      mode: JobMode;
      quality: QualityTier;
      creditCost: number;
      source: JobSource;
      turnstileToken?: string;
    },
  ): Promise<QuotaCheckResult>;
  refundOnFailure(input: {
    actor: ResolvedActor;
    jobId: string;
    creditCost: number;
    reason: string;
  }): Promise<{ refunded: boolean } | void>;
  recordDownloadLog(input: DownloadLogInput): Promise<void>;
}

export function extractClientIp(req: Request): string {
  const cfg = getServerConfig();
  const trustProxy = process.env.NODE_ENV === "production" ? cfg.trustProxy : cfg.trustProxyTestIp;

  if (!trustProxy) {
    return "127.0.0.1";
  }

  const cf = req.headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "127.0.0.1";
}

export function hashClientIp(ip: string): string {
  const secret = getServerConfig().downloadHmacSecret ?? "cinepull-ip-salt";
  return createHash("sha256").update(`${secret}:${ip}`).digest("hex").slice(0, 32);
}

class PermissiveSelfHostQuotaPolicy implements QuotaPolicy {
  async resolveActor(req: Request): Promise<ResolvedActor> {
    const ipHash = hashClientIp(extractClientIp(req));
    return {
      type: "guest",
      roleId: "guest",
      ipHash,
      tier: "guest",
      maxQuality: "4k",
      maxConcurrency: 2,
    };
  }

  async checkAndPrecharge(
    _actor: ResolvedActor,
    input: {
      jobId: string;
      mode: JobMode;
      quality: QualityTier;
      creditCost: number;
      source: JobSource;
      turnstileToken?: string;
    },
  ): Promise<QuotaCheckResult> {
    const cfg = getServerConfig();
    return {
      allowed: true,
      creditCost: cfg.publicMode ? input.creditCost : 0,
    };
  }

  async refundOnFailure(): Promise<{ refunded: boolean }> {
    // No-op in self-host fallback
    return { refunded: false };
  }

  async recordDownloadLog(input: DownloadLogInput): Promise<void> {
    try {
      await getDb()
        .insert(downloadLogs)
        .values({
          id: `dl_${randomBytes(12).toString("base64url")}`,
          userId: input.actor.userId ?? null,
          apiKeyId: input.actor.apiKeyId ?? null,
          jobId: input.jobId,
          source: input.source,
          platform: input.platform,
          urlHash: input.urlHash,
          quality: input.quality,
          sizeBytes: input.sizeBytes ?? null,
          durationMs: input.durationMs ?? null,
          creditDelta: input.creditDelta,
          cacheHit: input.cacheHit,
          errorCode: input.errorCode ?? null,
          clientIpHash: input.actor.ipHash,
        });
    } catch {
      // Do not fail completed downloads on audit log insert failure
    }
  }
}

interface QuotaGlobalState {
  policy?: QuotaPolicy;
  isCustom?: boolean;
}

declare global {
  var __cinepullQuotaPolicy: QuotaGlobalState | undefined;
}

function getQuotaState(): QuotaGlobalState {
  if (!globalThis.__cinepullQuotaPolicy) {
    globalThis.__cinepullQuotaPolicy = {};
  }
  return globalThis.__cinepullQuotaPolicy;
}

export function getQuotaPolicy(): QuotaPolicy {
  const state = getQuotaState();
  if (!state.policy) {
    state.policy = new PermissiveSelfHostQuotaPolicy();
    state.isCustom = false;
  }
  return state.policy;
}

export function hasCustomQuotaPolicy(): boolean {
  return Boolean(getQuotaState().isCustom);
}

export function setQuotaPolicy(policy: QuotaPolicy, opts?: { custom?: boolean }): void {
  const state = getQuotaState();
  state.policy = policy;
  state.isCustom = opts?.custom ?? true;
}
