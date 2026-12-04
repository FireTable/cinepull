import { randomBytes } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import { getDb } from "@/db/client";
import { account, user } from "@/lib/auth/schema";
import {
  getNetSpentForPrechargeUtcDay,
  HD_UPGRADE_MISSION_KEY,
  isStarredTierUnlocked,
  resolveEffectiveDailyLimitForUser,
  STAR_MISSION_KEYS,
  STARRED_DAILY_LIMIT,
  startOfUtcDay,
} from "@/lib/credits/ledger";
import { creditLedger, userMissions } from "@/lib/credits/schema";
import { MediaEngineError } from "@/lib/engine/types";
import { getServerConfig } from "@/lib/env";
import type { DbTransaction } from "@/lib/jobs/quota-hook";

export const STAR_REPO_BONUS = 1;
export const GITHUB_STAR_BONUS = STAR_REPO_BONUS;
export const HD_UPGRADE_BONUS = 1;

export type StarMissionId = "cinepull" | "comfy_colab_kit" | "project_xiaochun";

export interface StarMissionDefinition {
  id: StarMissionId;
  missionKey: (typeof STAR_MISSION_KEYS)[number];
  defaultRepo: string;
  ledgerReason:
    | "mission_github_star"
    | "mission_github_star_comfy_colab_kit"
    | "mission_github_star_project_xiaochun";
}

export const STAR_MISSIONS: readonly StarMissionDefinition[] = [
  {
    id: "cinepull",
    missionKey: "github_star",
    defaultRepo: "FireTable/cinepull",
    ledgerReason: "mission_github_star",
  },
  {
    id: "comfy_colab_kit",
    missionKey: "github_star_comfy_colab_kit",
    defaultRepo: "FireTable/comfy-colab-kit",
    ledgerReason: "mission_github_star_comfy_colab_kit",
  },
  {
    id: "project_xiaochun",
    missionKey: "github_star_project_xiaochun",
    defaultRepo: "FireTable/project-xiaochun",
    ledgerReason: "mission_github_star_project_xiaochun",
  },
] as const;

export interface ResolvedStarMissionConfig extends StarMissionDefinition {
  repo: string;
}

export function resolveStarMissionsConfig(
  githubStarRepoOverride?: string,
): ResolvedStarMissionConfig[] {
  const cinepullRepo = githubStarRepoOverride?.trim() || getServerConfig().githubStarRepo;
  return STAR_MISSIONS.map((m) => ({
    ...m,
    repo: m.id === "cinepull" ? cinepullRepo : m.defaultRepo,
  }));
}

export function isValidStarMissionId(value: unknown): value is StarMissionId {
  return value === "cinepull" || value === "comfy_colab_kit" || value === "project_xiaochun";
}

export interface HdUpgradeMissionResult {
  completed: true;
  alreadyCompleted: boolean;
  creditsAwarded: number;
  bonusCredits: number;
  dailyLimit: number | null;
  maxQuality: "4k";
  maxConcurrency: 2;
}

export interface GithubStarMissionResult {
  missionId: StarMissionId;
  repo: string;
  completed: true;
  alreadyCompleted: boolean;
  creditsAwarded: number;
  starCreditsAwarded: number;
  hdUpgradeAwarded: number;
  hdUpgraded: boolean;
  bonusCredits: number;
  dailyLimit: number | null;
  maxQuality: "4k" | "1080p";
  maxConcurrency: number;
}

function parseRepoSlug(repoSlug: string): { owner: string; repo: string } {
  const parts = repoSlug.trim().split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw new MediaEngineError("INTERNAL", 500, `Invalid GitHub repo slug format: ${repoSlug}`);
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

/**
 * Atomically awards the 4th milestone (`hd_upgrade`) once all 3 Star missions
 * exist in `user_missions`. Caller must hold `SELECT ... FOR UPDATE` on `user`.
 */
export async function applyHdUpgradeInTx(
  tx: DbTransaction,
  lockedUser: typeof user.$inferSelect,
): Promise<HdUpgradeMissionResult> {
  const missionRows = await tx
    .select({ missionKey: userMissions.missionKey })
    .from(userMissions)
    .where(
      and(
        eq(userMissions.userId, lockedUser.id),
        inArray(userMissions.missionKey, [...STAR_MISSION_KEYS, HD_UPGRADE_MISSION_KEY]),
      ),
    );
  const completedKeys = new Set(missionRows.map((m) => m.missionKey));

  if (completedKeys.has(HD_UPGRADE_MISSION_KEY)) {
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

  const allStarsCompleted = STAR_MISSION_KEYS.every((k) => completedKeys.has(k));
  if (!allStarsCompleted) {
    throw new MediaEngineError(
      "PREREQUISITE_NOT_MET",
      400,
      "Complete all 3 GitHub Star missions first",
    );
  }

  const newBonus = lockedUser.bonusCredits + HD_UPGRADE_BONUS;
  const newDailyLimit =
    lockedUser.roleId === "admin"
      ? null
      : Math.max(lockedUser.dailyLimitOverride ?? 0, STARRED_DAILY_LIMIT);
  const newMaxConcurrency = Math.max(lockedUser.maxConcurrencyOverride ?? 0, 2);

  await tx.insert(userMissions).values({
    id: `um_${randomBytes(12).toString("base64url")}`,
    userId: lockedUser.id,
    missionKey: HD_UPGRADE_MISSION_KEY,
    status: "completed",
    creditsAwarded: HD_UPGRADE_BONUS,
    metadata: { starsRequired: STAR_MISSION_KEYS.length },
  });

  await tx
    .update(user)
    .set({
      bonusCredits: newBonus,
      dailyLimitOverride: newDailyLimit ?? lockedUser.dailyLimitOverride,
      maxQualityOverride: "4k",
      maxConcurrencyOverride: newMaxConcurrency,
      updatedAt: new Date(),
    })
    .where(eq(user.id, lockedUser.id));

  const netSpentToday = await getNetSpentForPrechargeUtcDay(
    tx,
    { userId: lockedUser.id },
    startOfUtcDay(),
    { dailyLimit: newDailyLimit },
  );
  const effectiveDaily = newDailyLimit ?? STARRED_DAILY_LIMIT;
  const dailyRemaining = Math.max(0, effectiveDaily - Math.min(effectiveDaily, netSpentToday));
  const balanceAfter = dailyRemaining + newBonus;

  await tx.insert(creditLedger).values({
    id: `cl_${randomBytes(12).toString("base64url")}`,
    userId: lockedUser.id,
    guestIpHash: null,
    apiKeyId: null,
    jobId: null,
    delta: HD_UPGRADE_BONUS,
    reason: "mission_hd_upgrade",
    balanceAfter,
    idempotencyKey: `mission:${HD_UPGRADE_MISSION_KEY}:${lockedUser.id}`,
  });

  return {
    completed: true,
    alreadyCompleted: false,
    creditsAwarded: HD_UPGRADE_BONUS,
    bonusCredits: newBonus,
    dailyLimit: newDailyLimit,
    maxQuality: "4k",
    maxConcurrency: 2,
  };
}

export async function claimHdUpgradeMission(userId: string): Promise<HdUpgradeMissionResult> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [lockedUser] = await tx.select().from(user).where(eq(user.id, userId)).for("update");
    if (!lockedUser) {
      throw new MediaEngineError("UNAUTHORIZED", 401, "User not found");
    }
    if (lockedUser.banned) {
      throw new MediaEngineError("USER_BANNED", 403, "User is banned");
    }
    return applyHdUpgradeInTx(tx, lockedUser);
  });
}

export async function claimGithubStarMission(
  userId: string,
  missionId: StarMissionId = "cinepull",
): Promise<GithubStarMissionResult> {
  const db = getDb();
  const cfg = getServerConfig();
  const missionDef = resolveStarMissionsConfig(cfg.githubStarRepo).find((m) => m.id === missionId);
  if (!missionDef) {
    throw new MediaEngineError("INVALID_REQUEST", 400, `Unknown missionId: ${String(missionId)}`);
  }

  const existingMissions = await db
    .select({ missionKey: userMissions.missionKey })
    .from(userMissions)
    .where(
      and(
        eq(userMissions.userId, userId),
        inArray(userMissions.missionKey, [...STAR_MISSION_KEYS, HD_UPGRADE_MISSION_KEY]),
      ),
    );
  const existingKeys = new Set(existingMissions.map((m) => m.missionKey));

  if (existingKeys.has(missionDef.missionKey)) {
    const allStarsDone = STAR_MISSION_KEYS.every((k) => existingKeys.has(k));
    if (!allStarsDone || existingKeys.has(HD_UPGRADE_MISSION_KEY)) {
      const [u] = await db.select().from(user).where(eq(user.id, userId)).limit(1);
      const effectiveLimit = u ? await resolveEffectiveDailyLimitForUser(db, u) : null;
      const unlocked = Boolean(
        u && (u.roleId === "admin" || (await isStarredTierUnlocked(db, userId))),
      );
      const maxQuality =
        u?.maxQualityOverride === "4k" || unlocked ? ("4k" as const) : ("1080p" as const);
      const maxConcurrency =
        typeof u?.maxConcurrencyOverride === "number" && u.maxConcurrencyOverride >= 1
          ? Math.trunc(u.maxConcurrencyOverride)
          : unlocked
            ? 2
            : 1;
      return {
        missionId,
        repo: missionDef.repo,
        completed: true,
        alreadyCompleted: true,
        creditsAwarded: 0,
        starCreditsAwarded: 0,
        hdUpgradeAwarded: 0,
        hdUpgraded: existingKeys.has(HD_UPGRADE_MISSION_KEY) || unlocked,
        bonusCredits: u?.bonusCredits ?? 0,
        dailyLimit: effectiveLimit,
        maxQuality,
        maxConcurrency,
      };
    }
  }

  const { owner, repo } = parseRepoSlug(missionDef.repo);
  if (!existingKeys.has(missionDef.missionKey)) {
    const githubAccessToken = await resolveGithubAccessToken(userId);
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
      throw new MediaEngineError(
        "NOT_STARRED",
        400,
        `Please star ${owner}/${repo} on GitHub first`,
      );
    }

    if (ghRes.status !== 204) {
      throw new MediaEngineError(
        "UPSTREAM_ERROR",
        502,
        `GitHub API returned unexpected status ${ghRes.status}`,
      );
    }
  }

  return db.transaction(async (tx) => {
    const [lockedUser] = await tx.select().from(user).where(eq(user.id, userId)).for("update");
    if (!lockedUser) {
      throw new MediaEngineError("UNAUTHORIZED", 401, "User not found");
    }
    if (lockedUser.banned) {
      throw new MediaEngineError("USER_BANNED", 403, "User is banned");
    }

    const txMissions = await tx
      .select({ missionKey: userMissions.missionKey })
      .from(userMissions)
      .where(
        and(
          eq(userMissions.userId, userId),
          inArray(userMissions.missionKey, [...STAR_MISSION_KEYS, HD_UPGRADE_MISSION_KEY]),
        ),
      );
    const txKeys = new Set(txMissions.map((m) => m.missionKey));

    let currentUser = lockedUser;
    let starCreditsAwarded = 0;
    const alreadyCompleted = txKeys.has(missionDef.missionKey);

    if (!alreadyCompleted) {
      const newBonus = lockedUser.bonusCredits + STAR_REPO_BONUS;
      await tx.insert(userMissions).values({
        id: `um_${randomBytes(12).toString("base64url")}`,
        userId,
        missionKey: missionDef.missionKey,
        status: "completed",
        creditsAwarded: STAR_REPO_BONUS,
        metadata: { missionId, repo: `${owner}/${repo}` },
      });

      const [updatedUser] = await tx
        .update(user)
        .set({
          bonusCredits: newBonus,
          updatedAt: new Date(),
        })
        .where(eq(user.id, userId))
        .returning();
      if (updatedUser) {
        currentUser = updatedUser;
      }

      const dailyLimit = await resolveEffectiveDailyLimitForUser(tx, currentUser);
      const netSpentToday = await getNetSpentForPrechargeUtcDay(tx, { userId }, startOfUtcDay(), {
        dailyLimit,
      });
      const effectiveDaily = dailyLimit ?? 0;
      const dailyRemaining =
        effectiveDaily > 0
          ? Math.max(0, effectiveDaily - Math.min(effectiveDaily, netSpentToday))
          : 0;
      const balanceAfter = dailyRemaining + newBonus;

      await tx.insert(creditLedger).values({
        id: `cl_${randomBytes(12).toString("base64url")}`,
        userId,
        guestIpHash: null,
        apiKeyId: null,
        jobId: null,
        delta: STAR_REPO_BONUS,
        reason: missionDef.ledgerReason,
        balanceAfter,
        idempotencyKey: `mission:${missionDef.missionKey}:${userId}`,
      });

      txKeys.add(missionDef.missionKey);
      starCreditsAwarded = STAR_REPO_BONUS;
    }

    let hdUpgradeAwarded = 0;
    let hdUpgraded = txKeys.has(HD_UPGRADE_MISSION_KEY);
    if (!hdUpgraded && STAR_MISSION_KEYS.every((k) => txKeys.has(k))) {
      const hdRes = await applyHdUpgradeInTx(tx, currentUser);
      hdUpgradeAwarded = hdRes.creditsAwarded;
      hdUpgraded = true;
      currentUser = {
        ...currentUser,
        bonusCredits: hdRes.bonusCredits,
        dailyLimitOverride: hdRes.dailyLimit ?? currentUser.dailyLimitOverride,
        maxQualityOverride: "4k",
        maxConcurrencyOverride: Math.max(currentUser.maxConcurrencyOverride ?? 0, 2),
      };
    }

    const finalDailyLimit = await resolveEffectiveDailyLimitForUser(tx, currentUser);
    const unlocked =
      currentUser.roleId === "admin" || hdUpgraded || STAR_MISSION_KEYS.every((k) => txKeys.has(k));
    const maxQuality =
      currentUser.maxQualityOverride === "4k" || unlocked ? ("4k" as const) : ("1080p" as const);
    const maxConcurrency =
      typeof currentUser.maxConcurrencyOverride === "number" &&
      currentUser.maxConcurrencyOverride >= 1
        ? Math.trunc(currentUser.maxConcurrencyOverride)
        : unlocked
          ? 2
          : 1;

    return {
      missionId,
      repo: missionDef.repo,
      completed: true,
      alreadyCompleted,
      creditsAwarded: starCreditsAwarded + hdUpgradeAwarded,
      starCreditsAwarded,
      hdUpgradeAwarded,
      hdUpgraded,
      bonusCredits: currentUser.bonusCredits,
      dailyLimit: finalDailyLimit,
      maxQuality,
      maxConcurrency,
    };
  });
}
