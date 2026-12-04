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

async function refreshLogtoUserAccessToken(
  userId: string,
  accountRowId: string,
  refreshToken: string,
): Promise<string | null> {
  const cfg = getServerConfig();
  if (!cfg.logto) return null;

  const res = await fetch(`${cfg.logto.issuer}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: cfg.logto.appId,
      client_secret: cfg.logto.appSecret,
      refresh_token: refreshToken,
    }).toString(),
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);

  if (!res || !res.ok) return null;

  const tokenData = (await res.json().catch(() => null)) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  } | null;

  const newAccessToken =
    typeof tokenData?.access_token === "string" && tokenData.access_token.trim()
      ? tokenData.access_token.trim()
      : null;
  if (!newAccessToken) return null;

  const nextRefreshToken =
    typeof tokenData?.refresh_token === "string" && tokenData.refresh_token.trim()
      ? tokenData.refresh_token.trim()
      : refreshToken;
  const expiresSec =
    typeof tokenData?.expires_in === "number" && Number.isFinite(tokenData.expires_in)
      ? Math.max(60, tokenData.expires_in)
      : 3600;

  await getDb()
    .update(account)
    .set({
      accessToken: newAccessToken,
      refreshToken: nextRefreshToken,
      accessTokenExpiresAt: new Date(Date.now() + expiresSec * 1000),
      updatedAt: new Date(),
    })
    .where(and(eq(account.id, accountRowId), eq(account.userId, userId)));

  return newAccessToken;
}

async function fetchLogtoGithubAccessToken(
  endpoint: string,
  logtoAccessToken: string,
): Promise<{ status: number; accessToken: string | null }> {
  let res: Response;
  try {
    res = await fetch(`${endpoint}/api/my-account/identities/github/access-token`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${logtoAccessToken}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    throw new MediaEngineError(
      "UPSTREAM_ERROR",
      502,
      err instanceof Error ? err.message : "Failed to fetch GitHub identity token from Logto",
    );
  }

  if (!res.ok) {
    return { status: res.status, accessToken: null };
  }

  const body = (await res.json().catch(() => null)) as { access_token?: unknown } | null;
  const token =
    typeof body?.access_token === "string" && body.access_token.trim()
      ? body.access_token.trim()
      : null;
  return { status: 200, accessToken: token };
}

/**
 * Resolves the user's GitHub OAuth access token in memory without persisting
 * Logto Secret Vault tokens into Cinepull's database.
 */
async function resolveGithubAccessToken(userId: string): Promise<string> {
  const db = getDb();
  const cfg = getServerConfig();

  const [githubAccount] = await db
    .select()
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, "github")))
    .limit(1);

  if (githubAccount?.accessToken) {
    return githubAccount.accessToken;
  }

  if (cfg.logto) {
    const [logtoAccount] = await db
      .select()
      .from(account)
      .where(and(eq(account.userId, userId), eq(account.providerId, "logto")))
      .limit(1);

    if (logtoAccount) {
      let currentAccessToken = logtoAccount.accessToken;
      let refreshed = false;
      const expiresAtMs = logtoAccount.accessTokenExpiresAt?.getTime() ?? null;
      const needsRefresh =
        !currentAccessToken || (expiresAtMs !== null && expiresAtMs < Date.now() + 30_000);

      if (needsRefresh && logtoAccount.refreshToken) {
        currentAccessToken = await refreshLogtoUserAccessToken(
          userId,
          logtoAccount.id,
          logtoAccount.refreshToken,
        );
        refreshed = true;
      }

      if (currentAccessToken) {
        let vaultRes = await fetchLogtoGithubAccessToken(cfg.logto.endpoint, currentAccessToken);
        if (
          (vaultRes.status === 401 || vaultRes.status === 403) &&
          !refreshed &&
          logtoAccount.refreshToken
        ) {
          const renewed = await refreshLogtoUserAccessToken(
            userId,
            logtoAccount.id,
            logtoAccount.refreshToken,
          );
          if (renewed) {
            vaultRes = await fetchLogtoGithubAccessToken(cfg.logto.endpoint, renewed);
          }
        }

        if (vaultRes.status === 200 && vaultRes.accessToken) {
          return vaultRes.accessToken;
        }
        if (vaultRes.status === 401 || vaultRes.status === 403) {
          throw new MediaEngineError(
            "LOGTO_REAUTH_REQUIRED",
            401,
            "Sign in with GitHub via FireTable to grant verification permission.",
          );
        }
        if (vaultRes.status !== 404) {
          throw new MediaEngineError(
            "UPSTREAM_ERROR",
            502,
            `Logto Account API returned unexpected status ${vaultRes.status}`,
          );
        }
      }
    }
  }

  throw new MediaEngineError(
    "GITHUB_NOT_LINKED",
    400,
    "Link your GitHub account before verifying star status",
  );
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

  const githubAccessToken = await resolveGithubAccessToken(userId);

  const { owner, repo } = parseRepoSlug(cfg.githubStarRepo);
  const apiBase = cfg.githubApiBaseUrl.replace(/\/+$/, "");
  const checkUrl = `${apiBase}/user/starred/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  let ghRes: Response;
  try {
    ghRes = await fetch(checkUrl, {
      method: "GET",
      headers: {
        authorization: `Bearer ${githubAccessToken}`,
        accept: "application/vnd.github+json",
        "user-agent": "Cinepull",
        "x-github-api-version": "2022-11-28",
      },
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    throw new MediaEngineError(
      "UPSTREAM_ERROR",
      502,
      err instanceof Error ? err.message : "Failed to verify GitHub star status",
    );
  }

  if (ghRes.status === 401) {
    throw new MediaEngineError(
      "LOGTO_REAUTH_REQUIRED",
      401,
      "GitHub token expired or unauthorized. Reconnect GitHub and try again.",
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
