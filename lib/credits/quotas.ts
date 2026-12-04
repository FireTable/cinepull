import { and, eq } from "drizzle-orm";

import { getDb } from "@/db/client";
import { AuthError, extractBearerOrApiKey, verifyApiKeyAndUser } from "@/lib/auth/api-key";
import { getAuth } from "@/lib/auth/config";
import { account, role, user } from "@/lib/auth/schema";
import {
  acquireActorLock,
  countActiveJobsInDb,
  getNetSpentForPrechargeUtcDay,
  GUEST_DAILY_LIMIT,
  HD_UPGRADE_MISSION_KEY,
  isStarredTierUnlocked,
  nextUtcMidnight,
  prechargeCredits,
  refundCredits,
  resolveEffectiveDailyLimitForUser,
  SIGNED_DAILY_LIMIT,
  STAR_MISSION_KEYS,
  startOfUtcDay,
} from "@/lib/credits/ledger";
import {
  getUserDownloadLogs,
  recordDownloadLog,
  type UserDownloadLogItem,
} from "@/lib/credits/logs";
import { resolveStarMissionsConfig, type StarMissionId } from "@/lib/credits/missions";
import { userMissions } from "@/lib/credits/schema";
import {
  MediaEngineError,
  type JobMode,
  type JobSource,
  type QualityTier,
} from "@/lib/engine/types";
import { getServerConfig } from "@/lib/env";
import {
  extractClientIp,
  getQuotaPolicy,
  hasCustomQuotaPolicy,
  hashClientIp,
  setQuotaPolicy,
  type ActorTier,
  type DbTransaction,
  type DownloadLogInput,
  type EligibilityResult,
  type MaxQuality,
  type QuotaCheckResult,
  type QuotaPolicy,
  type ResolvedActor,
} from "@/lib/jobs/quota-hook";
import { checkRateLimit } from "@/lib/security/rate-limit";
import { assertTurnstileIfRequired } from "@/lib/security/turnstile";

export function normalizeMaxQuality(
  raw: string | null | undefined,
  fallback: MaxQuality,
): MaxQuality {
  if (raw === "4k" || raw === "1080p" || raw === "720p") {
    return raw;
  }
  return fallback;
}

export function isQualityAllowedForTier(quality: QualityTier, maxQuality: MaxQuality): boolean {
  if (
    quality === "markdown" ||
    quality === "srt" ||
    quality === "m4a" ||
    quality === "mp3_320k" ||
    quality === "720p_mp4"
  ) {
    return true;
  }
  if (quality === "1080p_mp4") {
    return maxQuality === "1080p" || maxQuality === "4k";
  }
  if (quality === "4k_mp4") {
    return maxQuality === "4k";
  }
  return false;
}

export function assertQualityAllowedForActor(actor: ResolvedActor, quality: QualityTier): void {
  const cfg = getServerConfig();
  if (!cfg.publicMode || actor.roleId === "admin") {
    return;
  }
  if (!isQualityAllowedForTier(quality, actor.maxQuality)) {
    throw new MediaEngineError(
      "QUALITY_NOT_ALLOWED",
      403,
      `Quality ${quality} exceeds your tier limit (${actor.maxQuality})`,
    );
  }
}

async function resolveAuthenticatedActor(
  userRow: typeof user.$inferSelect,
  type: "user" | "apikey",
  ipHash: string,
  apiKeyId?: string,
): Promise<ResolvedActor> {
  const cfg = getServerConfig();
  const db = getDb();

  const hasGithubStar = await isStarredTierUnlocked(db, userRow.id);
  const tier: ActorTier = hasGithubStar ? "starred" : "signed";

  if (!cfg.publicMode || userRow.roleId === "admin") {
    const maxConcurrency =
      typeof userRow.maxConcurrencyOverride === "number" && userRow.maxConcurrencyOverride >= 1
        ? Math.trunc(userRow.maxConcurrencyOverride)
        : 2;
    return {
      type,
      userId: userRow.id,
      ...(apiKeyId ? { apiKeyId } : {}),
      roleId: userRow.roleId,
      ipHash,
      tier,
      maxQuality: "4k",
      maxConcurrency,
    };
  }

  const defaultMaxQuality: MaxQuality = hasGithubStar ? "4k" : "1080p";
  const maxQuality = normalizeMaxQuality(userRow.maxQualityOverride, defaultMaxQuality);
  const defaultConcurrency = hasGithubStar ? 2 : 1;
  const maxConcurrency =
    typeof userRow.maxConcurrencyOverride === "number" && userRow.maxConcurrencyOverride >= 1
      ? Math.trunc(userRow.maxConcurrencyOverride)
      : defaultConcurrency;

  return {
    type,
    userId: userRow.id,
    ...(apiKeyId ? { apiKeyId } : {}),
    roleId: userRow.roleId,
    ipHash,
    tier,
    maxQuality,
    maxConcurrency,
  };
}

export async function resolveActor(req: Request): Promise<ResolvedActor> {
  const cfg = getServerConfig();
  const ipHash = hashClientIp(extractClientIp(req));

  const extracted = extractBearerOrApiKey(req);
  if (extracted !== null) {
    if (extracted.kind === "malformed" || !extracted.token) {
      throw new MediaEngineError("INVALID_API_KEY", 401, "Invalid API key");
    }
    try {
      const verified = await verifyApiKeyAndUser(extracted.token);
      return resolveAuthenticatedActor(verified.user, "apikey", ipHash, verified.apiKey.id);
    } catch (err) {
      if (err instanceof AuthError) {
        throw new MediaEngineError(err.code, err.status, err.message);
      }
      throw new MediaEngineError("INVALID_API_KEY", 401, "Invalid API key");
    }
  }

  const cookieHeader = req.headers.get("cookie");
  if (cookieHeader && cookieHeader.trim().length > 0) {
    const session = await getAuth().api.getSession({ headers: req.headers });
    if (session?.user) {
      const [dbUser] = await getDb()
        .select()
        .from(user)
        .where(eq(user.id, session.user.id))
        .limit(1);

      if (dbUser) {
        if (dbUser.banned) {
          throw new MediaEngineError("USER_BANNED", 403, "User is banned");
        }
        return resolveAuthenticatedActor(dbUser, "user", ipHash);
      }
    }
  }

  return {
    type: "guest",
    roleId: "guest",
    ipHash,
    tier: "guest",
    maxQuality: cfg.publicMode ? "720p" : "4k",
    maxConcurrency: cfg.publicMode ? 1 : 2,
  };
}

// In-memory pre-insert concurrency reservation map (actorKey -> Set<jobId>)
declare global {
  var __cinepullPendingConcurrency: Map<string, Set<string>> | undefined;
}

function getPendingConcurrencyMap(): Map<string, Set<string>> {
  if (!globalThis.__cinepullPendingConcurrency) {
    globalThis.__cinepullPendingConcurrency = new Map<string, Set<string>>();
  }
  return globalThis.__cinepullPendingConcurrency;
}

function actorConcurrencyKey(actor: ResolvedActor): string {
  return actor.userId ? `user:${actor.userId}` : `guest:${actor.ipHash}`;
}

export function releasePendingConcurrencySlot(jobId: string): void {
  const map = getPendingConcurrencyMap();
  for (const [key, set] of map) {
    if (set.delete(jobId) && set.size === 0) {
      map.delete(key);
    }
  }
}

export async function reserveConcurrencySlot(actor: ResolvedActor, jobId: string): Promise<void> {
  const cfg = getServerConfig();
  if (!cfg.publicMode) {
    return;
  }

  const db = getDb();
  const dbActive = await countActiveJobsInDb(
    db,
    actor.userId ? { userId: actor.userId } : { guestIpHash: actor.ipHash },
  );

  const map = getPendingConcurrencyMap();
  const key = actorConcurrencyKey(actor);
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }

  const totalActive = dbActive + set.size;
  if (totalActive >= actor.maxConcurrency) {
    throw new MediaEngineError(
      "RATE_LIMITED",
      429,
      `Concurrency limit (${actor.maxConcurrency}) reached; wait for an active job to finish`,
    );
  }

  set.add(jobId);
}

export interface ActorLimitsView {
  tier: ActorTier;
  authenticated: boolean;
  dailyLimit: number | null;
  dailyUsed: number;
  dailyRemaining: number | null;
  bonusCredits: number;
  totalRemaining: number | null;
  maxQuality: MaxQuality;
  maxConcurrency: number;
}

export interface GithubStarMissionItemView {
  id: StarMissionId;
  repo: string;
  completed: boolean;
  creditsAwarded: number;
  completedAt: string | null;
}

export interface HdUpgradeMissionView {
  completed: boolean;
  starsCompleted: number;
  totalStars: number;
  creditsAwarded: number;
  completedAt: string | null;
}

export interface AccountSummary {
  publicMode: boolean;
  authenticated: boolean;
  actorType: "guest" | "user" | "apikey";
  user: {
    id: string;
    email: string;
    name: string | null;
    image: string | null;
    emailVerified: boolean;
    roleId: string;
  } | null;
  tier: ActorTier;
  dailyLimit: number | null;
  dailyUsed: number;
  dailyRemaining: number | null;
  bonusCredits: number;
  totalRemaining: number | null;
  maxQuality: MaxQuality;
  maxConcurrency: number;
  resetAt: string;
  missions: {
    githubStar: {
      completed: boolean;
      creditsAwarded: number;
      completedAt: string | null;
      githubLinked: boolean;
    };
    githubStars: GithubStarMissionItemView[];
    hdUpgrade: HdUpgradeMissionView;
  };
  recentLogs: UserDownloadLogItem[];
}

export async function getActorLimits(actor: ResolvedActor): Promise<ActorLimitsView> {
  const cfg = getServerConfig();
  const db = getDb();
  const dayStart = startOfUtcDay();

  if (!cfg.publicMode) {
    let bonusCredits = 0;
    if (actor.userId) {
      const [u] = await db
        .select({ bonusCredits: user.bonusCredits })
        .from(user)
        .where(eq(user.id, actor.userId))
        .limit(1);
      bonusCredits = u?.bonusCredits ?? 0;
    }
    return {
      tier: actor.tier,
      authenticated: Boolean(actor.userId),
      dailyLimit: null,
      dailyUsed: 0,
      dailyRemaining: null,
      bonusCredits,
      totalRemaining: null,
      maxQuality: "4k",
      maxConcurrency: actor.maxConcurrency,
    };
  }

  if (!actor.userId) {
    const used = await getNetSpentForPrechargeUtcDay(db, { guestIpHash: actor.ipHash }, dayStart, {
      dailyLimit: GUEST_DAILY_LIMIT,
    });
    const dailyUsed = Math.min(GUEST_DAILY_LIMIT, used);
    const dailyRemaining = Math.max(0, GUEST_DAILY_LIMIT - dailyUsed);
    return {
      tier: "guest",
      authenticated: false,
      dailyLimit: GUEST_DAILY_LIMIT,
      dailyUsed,
      dailyRemaining,
      bonusCredits: 0,
      totalRemaining: dailyRemaining,
      maxQuality: actor.maxQuality,
      maxConcurrency: actor.maxConcurrency,
    };
  }

  const [u] = await db.select().from(user).where(eq(user.id, actor.userId)).limit(1);
  if (!u) {
    return {
      tier: actor.tier,
      authenticated: false,
      dailyLimit: GUEST_DAILY_LIMIT,
      dailyUsed: 0,
      dailyRemaining: GUEST_DAILY_LIMIT,
      bonusCredits: 0,
      totalRemaining: GUEST_DAILY_LIMIT,
      maxQuality: "720p",
      maxConcurrency: 1,
    };
  }

  const dailyLimit = await resolveEffectiveDailyLimitForUser(db, u);
  const netUsed = await getNetSpentForPrechargeUtcDay(db, { userId: u.id }, dayStart, {
    dailyLimit,
  });

  if (dailyLimit === null) {
    return {
      tier: actor.tier,
      authenticated: true,
      dailyLimit: null,
      dailyUsed: netUsed,
      dailyRemaining: null,
      bonusCredits: u.bonusCredits,
      totalRemaining: null,
      maxQuality: actor.maxQuality,
      maxConcurrency: actor.maxConcurrency,
    };
  }

  const dailyUsed = Math.min(dailyLimit, netUsed);
  const dailyRemaining = Math.max(0, dailyLimit - dailyUsed);
  return {
    tier: actor.tier,
    authenticated: true,
    dailyLimit,
    dailyUsed,
    dailyRemaining,
    bonusCredits: u.bonusCredits,
    totalRemaining: dailyRemaining + u.bonusCredits,
    maxQuality: actor.maxQuality,
    maxConcurrency: actor.maxConcurrency,
  };
}

export async function getAccountSummary(actor: ResolvedActor): Promise<AccountSummary> {
  const cfg = getServerConfig();
  const db = getDb();
  const limits = await getActorLimits(actor);
  const resetAt = nextUtcMidnight().toISOString();

  const starConfigs = resolveStarMissionsConfig(cfg.githubStarRepo);

  if (!actor.userId) {
    return {
      publicMode: cfg.publicMode,
      authenticated: false,
      actorType: "guest",
      user: null,
      tier: limits.tier,
      dailyLimit: limits.dailyLimit,
      dailyUsed: limits.dailyUsed,
      dailyRemaining: limits.dailyRemaining,
      bonusCredits: 0,
      totalRemaining: limits.totalRemaining,
      maxQuality: limits.maxQuality,
      maxConcurrency: limits.maxConcurrency,
      resetAt,
      missions: {
        githubStar: {
          completed: false,
          creditsAwarded: 0,
          completedAt: null,
          githubLinked: false,
        },
        githubStars: starConfigs.map((m) => ({
          id: m.id,
          repo: m.repo,
          completed: false,
          creditsAwarded: 0,
          completedAt: null,
        })),
        hdUpgrade: {
          completed: false,
          starsCompleted: 0,
          totalStars: STAR_MISSION_KEYS.length,
          creditsAwarded: 0,
          completedAt: null,
        },
      },
      recentLogs: [],
    };
  }

  const [u] = await db.select().from(user).where(eq(user.id, actor.userId)).limit(1);
  const missions = await db
    .select()
    .from(userMissions)
    .where(eq(userMissions.userId, actor.userId));
  const [ghAcc] = await db
    .select({ id: account.id, accessToken: account.accessToken })
    .from(account)
    .where(and(eq(account.userId, actor.userId), eq(account.providerId, "github")))
    .limit(1);

  const byKey = new Map(missions.map((m) => [m.missionKey, m]));
  const starRow = byKey.get("github_star");
  const hdRow = byKey.get(HD_UPGRADE_MISSION_KEY);
  const githubStars: GithubStarMissionItemView[] = starConfigs.map((m) => {
    const row = byKey.get(m.missionKey);
    return {
      id: m.id,
      repo: m.repo,
      completed: Boolean(row),
      creditsAwarded: row?.creditsAwarded ?? 0,
      completedAt: row?.completedAt ? row.completedAt.toISOString() : null,
    };
  });
  const starsCompleted = githubStars.filter((s) => s.completed).length;
  const recentLogs = await getUserDownloadLogs(actor.userId, 20);

  return {
    publicMode: cfg.publicMode,
    authenticated: Boolean(u),
    actorType: actor.type,
    user: u
      ? {
          id: u.id,
          email: u.email,
          name: u.name,
          image: u.image,
          emailVerified: u.emailVerified,
          roleId: u.roleId,
        }
      : null,
    tier: limits.tier,
    dailyLimit: limits.dailyLimit,
    dailyUsed: limits.dailyUsed,
    dailyRemaining: limits.dailyRemaining,
    bonusCredits: limits.bonusCredits,
    totalRemaining: limits.totalRemaining,
    maxQuality: limits.maxQuality,
    maxConcurrency: limits.maxConcurrency,
    resetAt,
    missions: {
      githubStar: {
        completed: Boolean(starRow),
        creditsAwarded: starRow?.creditsAwarded ?? 0,
        completedAt: starRow?.completedAt ? starRow.completedAt.toISOString() : null,
        githubLinked: Boolean(ghAcc?.accessToken),
      },
      githubStars,
      hdUpgrade: {
        completed: Boolean(hdRow) || starsCompleted >= STAR_MISSION_KEYS.length,
        starsCompleted,
        totalStars: STAR_MISSION_KEYS.length,
        creditsAwarded: hdRow?.creditsAwarded ?? 0,
        completedAt: hdRow?.completedAt ? hdRow.completedAt.toISOString() : null,
      },
    },
    recentLogs,
  };
}

export class M3QuotaPolicy implements QuotaPolicy {
  async resolveActor(req: Request): Promise<ResolvedActor> {
    return resolveActor(req);
  }

  async checkEligibility(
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
  ): Promise<EligibilityResult> {
    await assertTurnstileIfRequired(actor, input.req, input.turnstileToken);
    const rateLimit = checkRateLimit(actor, { globalQueueCount: input.globalQueueCount });
    assertQualityAllowedForActor(actor, input.quality);

    if (!input.skipCreditAndConcurrency) {
      await this.checkCreditAndConcurrency(actor, {
        jobId: input.jobId,
        mode: input.mode,
        quality: input.quality,
        creditCost: input.creditCost,
      });
    }

    return { rateLimit };
  }

  async checkCreditAndConcurrency(
    actor: ResolvedActor,
    input: {
      jobId: string;
      mode: JobMode;
      quality: QualityTier;
      creditCost: number;
      skipConcurrency?: boolean;
    },
  ): Promise<void> {
    const cfg = getServerConfig();
    if (cfg.publicMode && actor.roleId !== "admin" && input.creditCost > 0) {
      const db = getDb();
      const dayStart = startOfUtcDay();
      let available = 0;
      if (actor.userId) {
        const [u] = await db.select().from(user).where(eq(user.id, actor.userId)).limit(1);
        if (!u) {
          throw new MediaEngineError("UNAUTHORIZED", 401, "User account not found");
        }
        const dailyLimit = await resolveEffectiveDailyLimitForUser(db, u);
        if (dailyLimit === null) {
          available = Number.POSITIVE_INFINITY;
        } else {
          const netSpentToday = await getNetSpentForPrechargeUtcDay(
            db,
            { userId: u.id },
            dayStart,
            {
              dailyLimit,
            },
          );
          const dailyRemaining = Math.max(0, dailyLimit - Math.min(dailyLimit, netSpentToday));
          available = dailyRemaining + Math.max(0, u.bonusCredits);
        }
      } else {
        const netSpentToday = await getNetSpentForPrechargeUtcDay(
          db,
          { guestIpHash: actor.ipHash },
          dayStart,
          { dailyLimit: GUEST_DAILY_LIMIT },
        );
        available = Math.max(0, GUEST_DAILY_LIMIT - Math.min(GUEST_DAILY_LIMIT, netSpentToday));
      }
      if (available < input.creditCost) {
        throw new MediaEngineError(
          "INSUFFICIENT_CREDITS",
          402,
          `Insufficient credits: need ${input.creditCost}, available ${available}`,
        );
      }
    }

    if (!input.skipConcurrency) {
      await reserveConcurrencySlot(actor, input.jobId);
    }
  }

  async acquireLockInTx(tx: DbTransaction, actor: ResolvedActor): Promise<void> {
    await acquireActorLock(tx, actor);
  }

  async prechargeInTx(
    tx: DbTransaction,
    actor: ResolvedActor,
    input: {
      jobId: string;
      mode: JobMode;
      quality: QualityTier;
      creditCost: number;
      source: JobSource;
    },
  ): Promise<QuotaCheckResult> {
    const cfg = getServerConfig();
    if (!cfg.publicMode || actor.roleId === "admin") {
      return { allowed: true, creditCost: 0 };
    }

    const res = await prechargeCredits(tx, actor, input.creditCost, input.jobId);
    if (!res.ok) {
      return {
        allowed: false,
        status: res.status,
        code: res.code,
        message: res.message,
      };
    }

    return { allowed: true, creditCost: res.creditCost };
  }

  releasePendingSlot(jobId: string): void {
    releasePendingConcurrencySlot(jobId);
  }

  async checkAndPrecharge(
    actor: ResolvedActor,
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
    if (!cfg.publicMode || actor.roleId === "admin") {
      return { allowed: true, creditCost: 0 };
    }

    assertQualityAllowedForActor(actor, input.quality);
    const res = await getDb().transaction(async (tx) => {
      return prechargeCredits(tx, actor, input.creditCost, input.jobId);
    });
    if (!res.ok) {
      return {
        allowed: false,
        status: res.status,
        code: res.code,
        message: res.message,
      };
    }
    return { allowed: true, creditCost: res.creditCost };
  }

  async refundOnFailure(input: {
    actor: ResolvedActor;
    jobId: string;
    creditCost: number;
    reason: string;
  }): Promise<{ refunded: boolean }> {
    if (input.creditCost <= 0) return { refunded: false };
    const res = await refundCredits(input.jobId);
    return { refunded: res.refunded };
  }

  async recordDownloadLog(input: DownloadLogInput): Promise<void> {
    await recordDownloadLog(input);
  }
}

export function ensureM3QuotaPolicy(): void {
  if (hasCustomQuotaPolicy()) {
    return;
  }
  const current = getQuotaPolicy();
  if (current instanceof M3QuotaPolicy) {
    return;
  }
  setQuotaPolicy(new M3QuotaPolicy(), { custom: false });
}

// Keep unused role import from lint complaints while referencing role table cleanly
export { role, SIGNED_DAILY_LIMIT };
