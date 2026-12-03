import { MediaEngineError } from "@/lib/engine/types";
import { getServerConfig } from "@/lib/env";
import type { RateLimitHeadersInfo, ResolvedActor } from "@/lib/jobs/quota-hook";

interface BucketState {
  count: number;
  resetAtMs: number;
}

declare global {
  var __cinepullRateLimitBuckets: Map<string, BucketState> | undefined;
}

function getBucketMap(): Map<string, BucketState> {
  if (!globalThis.__cinepullRateLimitBuckets) {
    globalThis.__cinepullRateLimitBuckets = new Map<string, BucketState>();
  }
  return globalThis.__cinepullRateLimitBuckets;
}

export function resetRateLimiterForTests(): void {
  globalThis.__cinepullRateLimitBuckets = new Map<string, BucketState>();
}

export class RateLimitError extends MediaEngineError {
  readonly rateLimit: RateLimitHeadersInfo;

  constructor(message: string, rateLimit: RateLimitHeadersInfo) {
    super("RATE_LIMITED", 429, message);
    this.name = "RateLimitError";
    this.rateLimit = rateLimit;
  }
}

export function applyRateLimitHeaders<T extends Response>(
  response: T,
  info: RateLimitHeadersInfo | null | undefined,
): T {
  if (!info) return response;
  response.headers.set("x-ratelimit-limit", String(info.limit));
  response.headers.set("x-ratelimit-remaining", String(Math.max(0, info.remaining)));
  response.headers.set("x-ratelimit-reset", String(info.resetEpochSeconds));
  if (info.retryAfterSeconds !== undefined) {
    response.headers.set("retry-after", String(Math.max(1, info.retryAfterSeconds)));
  }
  return response;
}

interface DimensionSpec {
  key: string;
  max: number;
  label: string;
}

function pruneExpiredBuckets(map: Map<string, BucketState>, now: number): void {
  if (map.size < 2000) return;
  for (const [k, v] of map) {
    if (now >= v.resetAtMs) {
      map.delete(k);
    }
  }
}

export function checkRateLimit(
  actor: ResolvedActor,
  opts?: { globalQueueCount?: number; enforceInSelfHost?: boolean },
): RateLimitHeadersInfo | null {
  const cfg = getServerConfig();
  if (!cfg.publicMode && !opts?.enforceInSelfHost) {
    return null;
  }

  const now = Date.now();
  const windowMs = cfg.rateLimitWindowMs;

  if (opts?.globalQueueCount !== undefined && opts.globalQueueCount >= cfg.maxQueueDepth) {
    const resetMs = now + windowMs;
    throw new RateLimitError("Download queue is full; try again shortly", {
      limit: cfg.maxQueueDepth,
      remaining: 0,
      resetEpochSeconds: Math.ceil(resetMs / 1000),
      retryAfterSeconds: Math.max(1, Math.ceil(windowMs / 1000)),
    });
  }

  const dimensions: DimensionSpec[] = [];

  // Isolate API-key requests from exhausting the shared IP bucket
  if (actor.type !== "apikey") {
    dimensions.push({
      key: `ip:${actor.ipHash}`,
      max: cfg.rateLimitIpMax,
      label: "IP",
    });
  }

  if (actor.userId) {
    dimensions.push({
      key: `user:${actor.userId}`,
      max: cfg.rateLimitUserMax,
      label: "account",
    });
  }

  if (actor.type === "apikey" && actor.apiKeyId) {
    dimensions.push({
      key: `apikey:${actor.apiKeyId}`,
      max: cfg.rateLimitApiKeyMax,
      label: "API key",
    });
  }

  const map = getBucketMap();
  pruneExpiredBuckets(map, now);

  // First pass: check without mutating so a rejected dimension doesn't burn others
  const snapshots: Array<{ spec: DimensionSpec; bucket: BucketState }> = [];
  for (const spec of dimensions) {
    let bucket = map.get(spec.key);
    if (!bucket || now >= bucket.resetAtMs) {
      bucket = { count: 0, resetAtMs: now + windowMs };
      map.set(spec.key, bucket);
    }
    if (bucket.count >= spec.max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAtMs - now) / 1000));
      throw new RateLimitError(`Rate limit exceeded for ${spec.label}`, {
        limit: spec.max,
        remaining: 0,
        resetEpochSeconds: Math.ceil(bucket.resetAtMs / 1000),
        retryAfterSeconds,
      });
    }
    snapshots.push({ spec, bucket });
  }

  // Second pass: commit increments and pick the most constrained header info
  let tightest: RateLimitHeadersInfo | null = null;
  for (const { spec, bucket } of snapshots) {
    bucket.count += 1;
    const remaining = Math.max(0, spec.max - bucket.count);
    const info: RateLimitHeadersInfo = {
      limit: spec.max,
      remaining,
      resetEpochSeconds: Math.ceil(bucket.resetAtMs / 1000),
    };
    if (
      !tightest ||
      info.remaining < tightest.remaining ||
      (info.remaining === tightest.remaining && info.limit < tightest.limit)
    ) {
      tightest = info;
    }
  }

  return tightest;
}
