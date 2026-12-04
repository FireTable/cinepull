import { createHash, randomBytes } from "node:crypto";

import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { role, user } from "@/lib/auth/schema";
import { creditLedger, userMissions } from "@/lib/credits/schema";
import type { DbTransaction, ResolvedActor } from "@/lib/jobs/quota-hook";
import { jobs } from "@/lib/jobs/schema";

export const GUEST_DAILY_LIMIT = 1;
export const SIGNED_DAILY_LIMIT = 2;
export const STARRED_DAILY_LIMIT = 6;

export const STAR_MISSION_KEYS = [
  "github_star",
  "github_star_comfy_colab_kit",
  "github_star_project_xiaochun",
] as const;
export const HD_UPGRADE_MISSION_KEY = "hd_upgrade" as const;

export function hasHdUnlockFromMissionKeys(keys: Iterable<string>): boolean {
  const keySet = keys instanceof Set ? keys : new Set(keys);
  if (keySet.has(HD_UPGRADE_MISSION_KEY)) {
    return true;
  }
  return STAR_MISSION_KEYS.every((k) => keySet.has(k));
}

export async function isStarredTierUnlocked(dbLike: DbLike, userId: string): Promise<boolean> {
  const rows = await dbLike
    .select({ missionKey: userMissions.missionKey })
    .from(userMissions)
    .where(
      and(
        eq(userMissions.userId, userId),
        inArray(userMissions.missionKey, [...STAR_MISSION_KEYS, HD_UPGRADE_MISSION_KEY]),
      ),
    );
  return hasHdUnlockFromMissionKeys(rows.map((r) => r.missionKey));
}

export const ACTIVE_JOB_STATUSES = [
  "queued",
  "probing",
  "downloading",
  "merging",
  "uploading",
] as const;

export function startOfUtcDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
}

export function nextUtcMidnight(now: Date = new Date()): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0, 0),
  );
}

export type PrechargeMathResult =
  | {
      allowed: true;
      fromDaily: number;
      fromBonus: number;
      dailyUsedAfter: number;
      dailyRemainingAfter: number;
      bonusAfter: number;
      totalBalanceAfter: number;
    }
  | {
      allowed: false;
      needed: number;
      available: number;
    };

export function computePrechargeSplit(params: {
  cost: number;
  dailyLimit: number;
  netSpentToday: number;
  bonusCredits: number;
}): PrechargeMathResult {
  const cost = Math.max(0, Math.trunc(params.cost));
  const dailyLimit = Math.max(0, Math.trunc(params.dailyLimit));
  const netBefore = Math.max(0, Math.trunc(params.netSpentToday));
  const bonusBefore = Math.max(0, Math.trunc(params.bonusCredits));

  const dailyUsedBefore = Math.min(dailyLimit, netBefore);
  const dailyRemainingBefore = Math.max(0, dailyLimit - dailyUsedBefore);
  const totalAvailable = dailyRemainingBefore + bonusBefore;

  if (cost > totalAvailable) {
    return {
      allowed: false,
      needed: cost,
      available: totalAvailable,
    };
  }

  const fromDaily = Math.min(cost, dailyRemainingBefore);
  const fromBonus = cost - fromDaily;
  const bonusAfter = bonusBefore - fromBonus;
  const dailyUsedAfter = dailyUsedBefore + fromDaily;
  const dailyRemainingAfter = Math.max(0, dailyLimit - dailyUsedAfter);

  return {
    allowed: true,
    fromDaily,
    fromBonus,
    dailyUsedAfter,
    dailyRemainingAfter,
    bonusAfter,
    totalBalanceAfter: dailyRemainingAfter + bonusAfter,
  };
}

export interface RefundMathResult {
  toDaily: number;
  toBonus: number;
  bonusAfter: number;
  dailyRemainingAfter: number;
  totalBalanceAfter: number;
}

export function computeRefundSplit(params: {
  refundAmount: number;
  dailyLimit: number;
  netSpentBeforeRefund: number;
  bonusCredits: number;
  sameUtcDay: boolean;
  netSpentAtOriginalPrecharge?: number;
}): RefundMathResult {
  const refundAmount = Math.max(0, Math.trunc(params.refundAmount));
  const dailyLimit = Math.max(0, Math.trunc(params.dailyLimit));
  const netBefore = Math.max(0, Math.trunc(params.netSpentBeforeRefund));
  const bonusBefore = Math.max(0, Math.trunc(params.bonusCredits));

  if (params.sameUtcDay) {
    const excessBefore = Math.max(0, netBefore - dailyLimit);
    const netAfter = Math.max(0, netBefore - refundAmount);
    const excessAfter = Math.max(0, netAfter - dailyLimit);
    const toBonus = Math.min(refundAmount, Math.max(0, excessBefore - excessAfter));
    const toDaily = refundAmount - toBonus;
    const bonusAfter = bonusBefore + toBonus;
    const dailyRemainingAfter = Math.max(0, dailyLimit - netAfter);

    return {
      toDaily,
      toBonus,
      bonusAfter,
      dailyRemainingAfter,
      totalBalanceAfter: dailyRemainingAfter + bonusAfter,
    };
  }

  const netAtOrig = Math.max(0, Math.trunc(params.netSpentAtOriginalPrecharge ?? refundAmount));
  const excessBeforeOrig = Math.max(0, Math.max(0, netAtOrig - refundAmount) - dailyLimit);
  const excessAfterOrig = Math.max(0, netAtOrig - dailyLimit);
  const toBonus = Math.min(refundAmount, Math.max(0, excessAfterOrig - excessBeforeOrig));
  const bonusAfter = bonusBefore + toBonus;
  const dailyRemainingAfter = Math.max(0, dailyLimit - netBefore);

  return {
    toDaily: 0,
    toBonus,
    bonusAfter,
    dailyRemainingAfter,
    totalBalanceAfter: dailyRemainingAfter + bonusAfter,
  };
}

export async function acquireGuestAdvisoryLock(tx: DbTransaction, ipHash: string): Promise<void> {
  const digest = createHash("sha256").update(`guest:${ipHash}`).digest();
  const key1 = digest.readInt32BE(0);
  const key2 = digest.readInt32BE(4);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${key1}, ${key2})`);
}

export async function acquireActorLock(
  tx: DbTransaction,
  actor: Pick<ResolvedActor, "userId" | "ipHash">,
): Promise<typeof user.$inferSelect | null> {
  if (actor.userId) {
    const [lockedUser] = await tx
      .select()
      .from(user)
      .where(eq(user.id, actor.userId))
      .for("update");
    return lockedUser ?? null;
  }
  await acquireGuestAdvisoryLock(tx, actor.ipHash);
  return null;
}

type DbLike = ReturnType<typeof getDb> | DbTransaction;

interface PrechargeDayAccounting {
  netDailySpent: number;
  unrefundedBonusSpent: number;
  allTagged: boolean;
}

export async function getPrechargeDayAccounting(
  dbLike: DbLike,
  actor: { userId?: string | null; guestIpHash?: string | null },
  dayStart: Date,
  options?: { dailyLimit?: number | null },
): Promise<PrechargeDayAccounting> {
  const dayEnd = nextUtcMidnight(dayStart);
  const actorCond = actor.userId
    ? eq(creditLedger.userId, actor.userId)
    : and(isNull(creditLedger.userId), eq(creditLedger.guestIpHash, actor.guestIpHash ?? ""));

  const [prechargeRow] = await dbLike
    .select({
      total: sql<number>`COALESCE(SUM(-${creditLedger.delta}), 0)::int`,
      taggedFromDaily: sql<number>`COALESCE(SUM(CASE WHEN ${creditLedger.metadata} ? 'fromDaily' THEN (${creditLedger.metadata}->>'fromDaily')::int ELSE 0 END), 0)::int`,
      taggedFromBonus: sql<number>`COALESCE(SUM(CASE WHEN ${creditLedger.metadata} ? 'fromBonus' THEN (${creditLedger.metadata}->>'fromBonus')::int ELSE 0 END), 0)::int`,
      untaggedTotal: sql<number>`COALESCE(SUM(CASE WHEN ${creditLedger.metadata} IS NULL OR NOT (${creditLedger.metadata} ? 'fromDaily') THEN -${creditLedger.delta} ELSE 0 END), 0)::int`,
      untaggedCount: sql<number>`COALESCE(SUM(CASE WHEN ${creditLedger.metadata} IS NULL OR NOT (${creditLedger.metadata} ? 'fromDaily') THEN 1 ELSE 0 END), 0)::int`,
    })
    .from(creditLedger)
    .where(
      and(
        actorCond,
        eq(creditLedger.reason, "download_precharge"),
        gte(creditLedger.createdAt, dayStart),
        lt(creditLedger.createdAt, dayEnd),
      ),
    );

  const prechargeTotal = prechargeRow?.total ?? 0;
  if (prechargeTotal <= 0) {
    return { netDailySpent: 0, unrefundedBonusSpent: 0, allTagged: true };
  }

  const origDayPrechargeJobIds = dbLike
    .select({ jobId: creditLedger.jobId })
    .from(creditLedger)
    .where(
      and(
        actorCond,
        eq(creditLedger.reason, "download_precharge"),
        gte(creditLedger.createdAt, dayStart),
        lt(creditLedger.createdAt, dayEnd),
        isNotNull(creditLedger.jobId),
      ),
    );

  const [refundRow] = await dbLike
    .select({
      total: sql<number>`COALESCE(SUM(${creditLedger.delta}), 0)::int`,
      taggedToDaily: sql<number>`COALESCE(SUM(CASE WHEN ${creditLedger.metadata} ? 'toDaily' THEN (${creditLedger.metadata}->>'toDaily')::int ELSE 0 END), 0)::int`,
      taggedToBonus: sql<number>`COALESCE(SUM(CASE WHEN ${creditLedger.metadata} ? 'toBonus' THEN (${creditLedger.metadata}->>'toBonus')::int ELSE 0 END), 0)::int`,
      untaggedTotal: sql<number>`COALESCE(SUM(CASE WHEN ${creditLedger.metadata} IS NULL OR NOT (${creditLedger.metadata} ? 'toDaily') THEN ${creditLedger.delta} ELSE 0 END), 0)::int`,
      untaggedCount: sql<number>`COALESCE(SUM(CASE WHEN ${creditLedger.metadata} IS NULL OR NOT (${creditLedger.metadata} ? 'toDaily') THEN 1 ELSE 0 END), 0)::int`,
    })
    .from(creditLedger)
    .where(
      and(
        actorCond,
        eq(creditLedger.reason, "download_refund"),
        inArray(creditLedger.jobId, origDayPrechargeJobIds),
      ),
    );

  const allTagged =
    (prechargeRow?.untaggedCount ?? 0) === 0 && (refundRow?.untaggedCount ?? 0) === 0;

  if (!allTagged && typeof options?.dailyLimit === "number") {
    const rows = await dbLike
      .select({
        id: creditLedger.id,
        delta: creditLedger.delta,
        reason: creditLedger.reason,
        metadata: creditLedger.metadata,
        createdAt: creditLedger.createdAt,
      })
      .from(creditLedger)
      .where(
        and(
          actorCond,
          or(
            and(
              eq(creditLedger.reason, "download_precharge"),
              gte(creditLedger.createdAt, dayStart),
              lt(creditLedger.createdAt, dayEnd),
            ),
            and(
              eq(creditLedger.reason, "download_refund"),
              inArray(creditLedger.jobId, origDayPrechargeJobIds),
            ),
          ),
        ),
      )
      .orderBy(
        asc(creditLedger.createdAt),
        sql`CASE WHEN ${creditLedger.reason} = 'download_precharge' THEN 0 ELSE 1 END`,
        asc(creditLedger.id),
      );

    const limit = Math.max(0, Math.trunc(options.dailyLimit));
    let netDailySpent = 0;
    let unrefundedBonusSpent = 0;

    for (const row of rows) {
      const meta = row.metadata as Record<string, unknown> | null;
      if (row.reason === "download_precharge") {
        const cost = Math.max(0, -row.delta);
        if (
          meta !== null &&
          typeof meta.fromDaily === "number" &&
          typeof meta.fromBonus === "number"
        ) {
          netDailySpent += Math.max(0, Math.trunc(meta.fromDaily));
          unrefundedBonusSpent += Math.max(0, Math.trunc(meta.fromBonus));
        } else {
          const dailyRemaining = Math.max(0, limit - netDailySpent);
          const fromDaily = Math.min(cost, dailyRemaining);
          const fromBonus = cost - fromDaily;
          netDailySpent += fromDaily;
          unrefundedBonusSpent += fromBonus;
        }
      } else if (row.reason === "download_refund") {
        const refundAmount = Math.max(0, row.delta);
        if (meta !== null && typeof meta.toDaily === "number" && typeof meta.toBonus === "number") {
          const toDaily = Math.max(0, Math.trunc(meta.toDaily));
          const toBonus = Math.max(0, Math.trunc(meta.toBonus));
          const bonusSub = Math.min(unrefundedBonusSpent, toBonus);
          const excessBonus = toBonus - bonusSub;
          unrefundedBonusSpent -= bonusSub;
          netDailySpent = Math.max(0, netDailySpent - toDaily - excessBonus);
        } else {
          const isSameDayRefund = row.createdAt.getTime() < dayEnd.getTime();
          const toBonus = Math.min(refundAmount, unrefundedBonusSpent);
          const toDaily = isSameDayRefund ? refundAmount - toBonus : 0;
          unrefundedBonusSpent -= toBonus;
          netDailySpent = Math.max(0, netDailySpent - toDaily);
        }
      }
    }

    return { netDailySpent, unrefundedBonusSpent, allTagged };
  }

  const dailyCharged = (prechargeRow?.taggedFromDaily ?? 0) + (prechargeRow?.untaggedTotal ?? 0);
  const dailyRefunded = (refundRow?.taggedToDaily ?? 0) + (refundRow?.untaggedTotal ?? 0);
  const bonusDiff = (prechargeRow?.taggedFromBonus ?? 0) - (refundRow?.taggedToBonus ?? 0);
  const unrefundedBonusSpent = Math.max(0, bonusDiff);
  const excessBonusRefunded = Math.max(0, -bonusDiff);
  const netDailySpent = Math.max(0, dailyCharged - dailyRefunded - excessBonusRefunded);

  return { netDailySpent, unrefundedBonusSpent, allTagged };
}

export async function getNetSpentForPrechargeUtcDay(
  dbLike: DbLike,
  actor: { userId?: string | null; guestIpHash?: string | null },
  dayStart: Date,
  options?: { dailyLimit?: number | null },
): Promise<number> {
  const accounting = await getPrechargeDayAccounting(dbLike, actor, dayStart, options);
  return accounting.netDailySpent;
}

export async function getNetSpentInUtcWindow(
  dbLike: DbLike,
  actor: { userId?: string | null; guestIpHash?: string | null },
  windowStart: Date,
  options?: { dailyLimit?: number | null },
): Promise<number> {
  return getNetSpentForPrechargeUtcDay(dbLike, actor, startOfUtcDay(windowStart), options);
}

export async function resolveEffectiveDailyLimitForUser(
  dbLike: DbLike,
  userRow: Pick<typeof user.$inferSelect, "id" | "roleId" | "dailyLimitOverride">,
): Promise<number | null> {
  if (userRow.roleId === "admin") {
    return null;
  }
  if (typeof userRow.dailyLimitOverride === "number") {
    return Math.max(0, userRow.dailyLimitOverride);
  }

  if (await isStarredTierUnlocked(dbLike, userRow.id)) {
    return STARRED_DAILY_LIMIT;
  }

  const [roleRow] = await dbLike
    .select({ creditLimit: role.creditLimit })
    .from(role)
    .where(eq(role.id, userRow.roleId))
    .limit(1);

  return roleRow?.creditLimit ?? SIGNED_DAILY_LIMIT;
}

export async function countActiveJobsInDb(
  dbLike: DbLike,
  actor: { userId?: string | null; guestIpHash?: string | null },
): Promise<number> {
  const actorCond = actor.userId
    ? eq(jobs.userId, actor.userId)
    : and(isNull(jobs.userId), eq(jobs.clientIpHash, actor.guestIpHash ?? ""));

  const [row] = await dbLike
    .select({ count: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(actorCond, inArray(jobs.status, [...ACTIVE_JOB_STATUSES]), isNull(jobs.deletedAt)));

  return row?.count ?? 0;
}

export type PrechargeTxResult =
  | {
      ok: true;
      creditCost: number;
      balanceAfter: number;
      alreadyCharged: boolean;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
    };

export async function prechargeCredits(
  tx: DbTransaction,
  actor: ResolvedActor,
  cost: number,
  jobId: string,
): Promise<PrechargeTxResult> {
  const idempotencyKey = `precharge:${jobId}`;
  const [existing] = await tx
    .select()
    .from(creditLedger)
    .where(eq(creditLedger.idempotencyKey, idempotencyKey))
    .limit(1);

  if (existing) {
    return {
      ok: true,
      creditCost: Math.abs(existing.delta),
      balanceAfter: existing.balanceAfter,
      alreadyCharged: true,
    };
  }

  const dayStart = startOfUtcDay();

  if (actor.userId) {
    const [lockedUser] = await tx
      .select()
      .from(user)
      .where(eq(user.id, actor.userId))
      .for("update");

    if (!lockedUser) {
      return {
        ok: false,
        status: 401,
        code: "UNAUTHORIZED",
        message: "User account not found",
      };
    }
    if (lockedUser.banned) {
      return {
        ok: false,
        status: 403,
        code: "USER_BANNED",
        message: "User is banned",
      };
    }

    const activeCount = await countActiveJobsInDb(tx, { userId: lockedUser.id });
    if (activeCount > actor.maxConcurrency) {
      return {
        ok: false,
        status: 429,
        code: "RATE_LIMITED",
        message: `Concurrency limit (${actor.maxConcurrency}) reached`,
      };
    }

    const dailyLimit = await resolveEffectiveDailyLimitForUser(tx, lockedUser);
    if (dailyLimit === null || cost <= 0) {
      return {
        ok: true,
        creditCost: 0,
        balanceAfter: lockedUser.bonusCredits,
        alreadyCharged: false,
      };
    }

    const netSpentToday = await getNetSpentForPrechargeUtcDay(
      tx,
      { userId: lockedUser.id },
      dayStart,
      { dailyLimit },
    );
    const split = computePrechargeSplit({
      cost,
      dailyLimit,
      netSpentToday,
      bonusCredits: lockedUser.bonusCredits,
    });

    if (!split.allowed) {
      return {
        ok: false,
        status: 402,
        code: "INSUFFICIENT_CREDITS",
        message: `Insufficient credits: need ${split.needed}, available ${split.available}`,
      };
    }

    if (split.fromBonus > 0) {
      await tx
        .update(user)
        .set({ bonusCredits: split.bonusAfter, updatedAt: new Date() })
        .where(eq(user.id, lockedUser.id));
    }

    await tx.insert(creditLedger).values({
      id: `cl_${randomBytes(12).toString("base64url")}`,
      userId: lockedUser.id,
      guestIpHash: null,
      apiKeyId: actor.apiKeyId ?? null,
      jobId,
      delta: -cost,
      reason: "download_precharge",
      balanceAfter: split.totalBalanceAfter,
      idempotencyKey,
      metadata: {
        fromDaily: split.fromDaily,
        fromBonus: split.fromBonus,
      },
    });

    return {
      ok: true,
      creditCost: cost,
      balanceAfter: split.totalBalanceAfter,
      alreadyCharged: false,
    };
  }

  // Guest actor: serialize by ipHash via transaction-scoped advisory lock
  await acquireGuestAdvisoryLock(tx, actor.ipHash);

  const activeCount = await countActiveJobsInDb(tx, { guestIpHash: actor.ipHash });
  if (activeCount > actor.maxConcurrency) {
    return {
      ok: false,
      status: 429,
      code: "RATE_LIMITED",
      message: `Concurrency limit (${actor.maxConcurrency}) reached`,
    };
  }

  if (cost <= 0) {
    const netSpentToday = await getNetSpentForPrechargeUtcDay(
      tx,
      { guestIpHash: actor.ipHash },
      dayStart,
      { dailyLimit: GUEST_DAILY_LIMIT },
    );
    return {
      ok: true,
      creditCost: 0,
      balanceAfter: Math.max(0, GUEST_DAILY_LIMIT - netSpentToday),
      alreadyCharged: false,
    };
  }

  const netSpentToday = await getNetSpentForPrechargeUtcDay(
    tx,
    { guestIpHash: actor.ipHash },
    dayStart,
    { dailyLimit: GUEST_DAILY_LIMIT },
  );
  const split = computePrechargeSplit({
    cost,
    dailyLimit: GUEST_DAILY_LIMIT,
    netSpentToday,
    bonusCredits: 0,
  });

  if (!split.allowed) {
    return {
      ok: false,
      status: 402,
      code: "INSUFFICIENT_CREDITS",
      message: `Daily guest quota exceeded: need ${split.needed}, remaining ${split.available}`,
    };
  }

  await tx.insert(creditLedger).values({
    id: `cl_${randomBytes(12).toString("base64url")}`,
    userId: null,
    guestIpHash: actor.ipHash,
    apiKeyId: null,
    jobId,
    delta: -cost,
    reason: "download_precharge",
    balanceAfter: split.totalBalanceAfter,
    idempotencyKey,
    metadata: {
      fromDaily: split.fromDaily,
      fromBonus: 0,
    },
  });

  return {
    ok: true,
    creditCost: cost,
    balanceAfter: split.totalBalanceAfter,
    alreadyCharged: false,
  };
}

export async function refundCredits(jobId: string): Promise<{
  refunded: boolean;
  amount: number;
  toBonus: number;
}> {
  const db = getDb();
  const prechargeKey = `precharge:${jobId}`;
  const refundKey = `refund:${jobId}`;

  return db.transaction(async (tx) => {
    const [precharge] = await tx
      .select()
      .from(creditLedger)
      .where(eq(creditLedger.idempotencyKey, prechargeKey))
      .limit(1);

    if (!precharge || precharge.delta >= 0) {
      return { refunded: false, amount: 0, toBonus: 0 };
    }

    const [existingRefund] = await tx
      .select({ id: creditLedger.id })
      .from(creditLedger)
      .where(eq(creditLedger.idempotencyKey, refundKey))
      .limit(1);

    if (existingRefund) {
      return { refunded: false, amount: 0, toBonus: 0 };
    }

    const refundAmount = Math.abs(precharge.delta);
    const now = new Date();
    const dayStart = startOfUtcDay(now);
    const origDayStart = startOfUtcDay(precharge.createdAt);
    const sameUtcDay = origDayStart.getTime() === dayStart.getTime();

    if (precharge.userId) {
      const [lockedUser] = await tx
        .select()
        .from(user)
        .where(eq(user.id, precharge.userId))
        .for("update");

      if (!lockedUser) {
        return { refunded: false, amount: 0, toBonus: 0 };
      }

      // Re-check inside lock to prevent double refund races
      const [doubleCheck] = await tx
        .select({ id: creditLedger.id })
        .from(creditLedger)
        .where(eq(creditLedger.idempotencyKey, refundKey))
        .limit(1);
      if (doubleCheck) {
        return { refunded: false, amount: 0, toBonus: 0 };
      }

      const dailyLimit = (await resolveEffectiveDailyLimitForUser(tx, lockedUser)) ?? 0;
      const origAccounting = await getPrechargeDayAccounting(
        tx,
        { userId: lockedUser.id },
        origDayStart,
        { dailyLimit },
      );
      const hasTaggedPrecharge =
        precharge.metadata !== null &&
        typeof precharge.metadata?.fromDaily === "number" &&
        typeof precharge.metadata?.fromBonus === "number";

      let toBonus: number;

      if (hasTaggedPrecharge) {
        const prechargeBonus = Math.max(0, Math.trunc(precharge.metadata!.fromBonus as number));
        toBonus = origAccounting.allTagged
          ? Math.min(refundAmount, origAccounting.unrefundedBonusSpent)
          : Math.min(refundAmount, prechargeBonus, origAccounting.unrefundedBonusSpent);
      } else {
        toBonus = Math.min(refundAmount, origAccounting.unrefundedBonusSpent);
      }

      const toDaily = sameUtcDay ? refundAmount - toBonus : 0;
      const bonusAfter = lockedUser.bonusCredits + toBonus;
      const todayNetDaily = sameUtcDay
        ? origAccounting.netDailySpent
        : (
            await getPrechargeDayAccounting(tx, { userId: lockedUser.id }, dayStart, {
              dailyLimit,
            })
          ).netDailySpent;
      const dailyUsedAfter = Math.max(0, todayNetDaily - toDaily);
      const dailyRemainingAfter = Math.max(0, dailyLimit - dailyUsedAfter);
      const totalBalanceAfter = dailyRemainingAfter + bonusAfter;
      const refundMetadata: Record<string, unknown> = { toDaily, toBonus };

      if (toBonus > 0) {
        await tx
          .update(user)
          .set({ bonusCredits: bonusAfter, updatedAt: now })
          .where(eq(user.id, lockedUser.id));
      }

      await tx.insert(creditLedger).values({
        id: `cl_${randomBytes(12).toString("base64url")}`,
        userId: lockedUser.id,
        guestIpHash: null,
        apiKeyId: precharge.apiKeyId,
        jobId,
        delta: refundAmount,
        reason: "download_refund",
        balanceAfter: totalBalanceAfter,
        idempotencyKey: refundKey,
        ...(refundMetadata ? { metadata: refundMetadata } : {}),
      });

      return { refunded: true, amount: refundAmount, toBonus };
    }

    if (!precharge.guestIpHash) {
      return { refunded: false, amount: 0, toBonus: 0 };
    }

    await acquireGuestAdvisoryLock(tx, precharge.guestIpHash);

    const [doubleCheck] = await tx
      .select({ id: creditLedger.id })
      .from(creditLedger)
      .where(eq(creditLedger.idempotencyKey, refundKey))
      .limit(1);
    if (doubleCheck) {
      return { refunded: false, amount: 0, toBonus: 0 };
    }

    const netSpentBeforeRefund = await getNetSpentForPrechargeUtcDay(
      tx,
      { guestIpHash: precharge.guestIpHash },
      dayStart,
      { dailyLimit: GUEST_DAILY_LIMIT },
    );
    const split = computeRefundSplit({
      refundAmount,
      dailyLimit: GUEST_DAILY_LIMIT,
      netSpentBeforeRefund,
      bonusCredits: 0,
      sameUtcDay,
    });

    await tx.insert(creditLedger).values({
      id: `cl_${randomBytes(12).toString("base64url")}`,
      userId: null,
      guestIpHash: precharge.guestIpHash,
      apiKeyId: null,
      jobId,
      delta: refundAmount,
      reason: "download_refund",
      balanceAfter: split.totalBalanceAfter,
      idempotencyKey: refundKey,
      ...(precharge.metadata && typeof precharge.metadata.fromDaily === "number"
        ? { metadata: { toDaily: split.toDaily, toBonus: 0 } }
        : {}),
    });

    return { refunded: true, amount: refundAmount, toBonus: 0 };
  });
}
