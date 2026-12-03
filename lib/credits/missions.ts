import { randomBytes } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { getDb } from "@/db/client";
import { account, user } from "@/lib/auth/schema";
import {
  getNetSpentForPrechargeUtcDay,
  resolveEffectiveDailyLimitForUser,
  STARRED_DAILY_LIMIT,
  startOfUtcDay,
} from "@/lib/credits/ledger";
import { creditLedger, userMissions } from "@/lib/credits/schema";
import { MediaEngineError } from "@/lib/engine/types";
import { getServerConfig } from "@/lib/env";

export const GITHUB_STAR_BONUS = 30;
export const X_FOLLOW_BONUS = 15;

export interface GithubStarMissionResult {
  completed: true;
  alreadyCompleted: boolean;
  creditsAwarded: number;
  bonusCredits: number;
  dailyLimit: number | null;
  maxQuality: "4k";
  maxConcurrency: 2;
}

export interface XFollowMissionResult {
  completed: true;
  alreadyCompleted: boolean;
  creditsAwarded: number;
  bonusCredits: number;
}

function parseRepoSlug(repoSlug: string): { owner: string; repo: string } {
  const parts = repoSlug.trim().split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw new MediaEngineError("INTERNAL", 500, `Invalid GITHUB_STAR_REPO format: ${repoSlug}`);
  }
  return { owner: parts[0], repo: parts[1] };
}

export async function claimGithubStarMission(userId: string): Promise<GithubStarMissionResult> {
  const db = getDb();
  const cfg = getServerConfig();

  const [existingBefore] = await db
    .select()
    .from(userMissions)
    .where(and(eq(userMissions.userId, userId), eq(userMissions.missionKey, "github_star")))
    .limit(1);

  if (existingBefore) {
    const [u] = await db.select().from(user).where(eq(user.id, userId)).limit(1);
    const effectiveLimit = u ? await resolveEffectiveDailyLimitForUser(db, u) : STARRED_DAILY_LIMIT;
    return {
      completed: true,
      alreadyCompleted: true,
      creditsAwarded: 0,
      bonusCredits: u?.bonusCredits ?? 0,
      dailyLimit: effectiveLimit,
      maxQuality: "4k",
      maxConcurrency: 2,
    };
  }

  const [githubAccount] = await db
    .select()
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, "github")))
    .limit(1);

  if (!githubAccount?.accessToken) {
    throw new MediaEngineError(
      "GITHUB_NOT_LINKED",
      400,
      "Link your GitHub account before verifying star status",
    );
  }

  const { owner, repo } = parseRepoSlug(cfg.githubStarRepo);
  const apiBase = cfg.githubApiBaseUrl.replace(/\/+$/, "");
  const checkUrl = `${apiBase}/user/starred/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  let ghRes: Response;
  try {
    ghRes = await fetch(checkUrl, {
      method: "GET",
      headers: {
        authorization: `Bearer ${githubAccount.accessToken}`,
        accept: "application/vnd.github+json",
        "user-agent": "Cinepull",
        "x-github-api-version": "2022-11-28",
      },
    });
  } catch (err) {
    throw new MediaEngineError(
      "UPSTREAM_ERROR",
      502,
      err instanceof Error ? err.message : "Failed to verify GitHub star status",
    );
  }

  if (ghRes.status === 404) {
    throw new MediaEngineError("NOT_STARRED", 400, `Please star ${owner}/${repo} on GitHub first`);
  }

  if (ghRes.status !== 204) {
    throw new MediaEngineError(
      "UPSTREAM_ERROR",
      502,
      `GitHub API returned unexpected status ${ghRes.status}`,
    );
  }

  return db.transaction(async (tx) => {
    const [lockedUser] = await tx.select().from(user).where(eq(user.id, userId)).for("update");
    if (!lockedUser) {
      throw new MediaEngineError("UNAUTHORIZED", 401, "User not found");
    }
    if (lockedUser.banned) {
      throw new MediaEngineError("USER_BANNED", 403, "User is banned");
    }

    const [existingInTx] = await tx
      .select()
      .from(userMissions)
      .where(and(eq(userMissions.userId, userId), eq(userMissions.missionKey, "github_star")))
      .limit(1);

    if (existingInTx) {
      const effectiveLimit = await resolveEffectiveDailyLimitForUser(tx, lockedUser);
      return {
        completed: true,
        alreadyCompleted: true,
        creditsAwarded: 0,
        bonusCredits: lockedUser.bonusCredits,
        dailyLimit: effectiveLimit,
        maxQuality: "4k",
        maxConcurrency: 2,
      };
    }

    const newBonus = lockedUser.bonusCredits + GITHUB_STAR_BONUS;
    const newDailyLimit =
      lockedUser.roleId === "admin"
        ? null
        : Math.max(lockedUser.dailyLimitOverride ?? 0, STARRED_DAILY_LIMIT);

    await tx.insert(userMissions).values({
      id: `um_${randomBytes(12).toString("base64url")}`,
      userId,
      missionKey: "github_star",
      status: "completed",
      creditsAwarded: GITHUB_STAR_BONUS,
      metadata: { repo: `${owner}/${repo}` },
    });

    await tx
      .update(user)
      .set({
        bonusCredits: newBonus,
        dailyLimitOverride: newDailyLimit ?? lockedUser.dailyLimitOverride,
        maxQualityOverride: "4k",
        maxConcurrencyOverride: 2,
        updatedAt: new Date(),
      })
      .where(eq(user.id, userId));

    const netSpentToday = await getNetSpentForPrechargeUtcDay(tx, { userId }, startOfUtcDay(), {
      dailyLimit: newDailyLimit,
    });
    const effectiveDaily = newDailyLimit ?? STARRED_DAILY_LIMIT;
    const dailyRemaining = Math.max(0, effectiveDaily - Math.min(effectiveDaily, netSpentToday));
    const balanceAfter = dailyRemaining + newBonus;

    await tx.insert(creditLedger).values({
      id: `cl_${randomBytes(12).toString("base64url")}`,
      userId,
      guestIpHash: null,
      apiKeyId: null,
      jobId: null,
      delta: GITHUB_STAR_BONUS,
      reason: "mission_github_star",
      balanceAfter,
      idempotencyKey: `mission:github_star:${userId}`,
    });

    return {
      completed: true,
      alreadyCompleted: false,
      creditsAwarded: GITHUB_STAR_BONUS,
      bonusCredits: newBonus,
      dailyLimit: newDailyLimit,
      maxQuality: "4k",
      maxConcurrency: 2,
    };
  });
}

export async function claimXFollowMission(userId: string): Promise<XFollowMissionResult> {
  const db = getDb();
  const cfg = getServerConfig();

  return db.transaction(async (tx) => {
    const [lockedUser] = await tx.select().from(user).where(eq(user.id, userId)).for("update");
    if (!lockedUser) {
      throw new MediaEngineError("UNAUTHORIZED", 401, "User not found");
    }
    if (lockedUser.banned) {
      throw new MediaEngineError("USER_BANNED", 403, "User is banned");
    }

    const [existingInTx] = await tx
      .select()
      .from(userMissions)
      .where(and(eq(userMissions.userId, userId), eq(userMissions.missionKey, "x_follow")))
      .limit(1);

    if (existingInTx) {
      return {
        completed: true,
        alreadyCompleted: true,
        creditsAwarded: 0,
        bonusCredits: lockedUser.bonusCredits,
      };
    }

    const newBonus = lockedUser.bonusCredits + X_FOLLOW_BONUS;

    await tx.insert(userMissions).values({
      id: `um_${randomBytes(12).toString("base64url")}`,
      userId,
      missionKey: "x_follow",
      status: "completed",
      creditsAwarded: X_FOLLOW_BONUS,
      metadata: { handle: cfg.xHandle },
    });

    await tx
      .update(user)
      .set({
        bonusCredits: newBonus,
        updatedAt: new Date(),
      })
      .where(eq(user.id, userId));

    const dailyLimit = (await resolveEffectiveDailyLimitForUser(tx, lockedUser)) ?? 0;
    const netSpentToday = await getNetSpentForPrechargeUtcDay(tx, { userId }, startOfUtcDay(), {
      dailyLimit,
    });
    const dailyRemaining =
      dailyLimit > 0 ? Math.max(0, dailyLimit - Math.min(dailyLimit, netSpentToday)) : 0;
    const balanceAfter = dailyRemaining + newBonus;

    await tx.insert(creditLedger).values({
      id: `cl_${randomBytes(12).toString("base64url")}`,
      userId,
      guestIpHash: null,
      apiKeyId: null,
      jobId: null,
      delta: X_FOLLOW_BONUS,
      reason: "mission_x_follow",
      balanceAfter,
      idempotencyKey: `mission:x_follow:${userId}`,
    });

    return {
      completed: true,
      alreadyCompleted: false,
      creditsAwarded: X_FOLLOW_BONUS,
      bonusCredits: newBonus,
    };
  });
}
