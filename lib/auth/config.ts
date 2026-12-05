import { apiKey } from "@better-auth/api-key";
import { APIError, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { eq, sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { type LogtoConfig, LOGTO_PROVIDER_ID, LOGTO_SCOPES } from "@/lib/auth/logto";
import * as authSchema from "@/lib/auth/schema";
import { sendVerificationEmail } from "@/lib/email/send-verification";
import { getServerConfig } from "@/lib/env";

const BUILD_FALLBACK_SECRET = "cinepull-build-fallback-secret-0000000000000000";

export function verificationRedirectUrl(rawUrl: string): string {
  const u = new URL(rawUrl);
  u.searchParams.set("callbackURL", "/login/verified");
  return u.toString();
}

type LogtoProfile = Record<string, unknown>;

function pickString(profile: LogtoProfile, key: string): string | undefined {
  const value = profile[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Maps Logto ID-token / userinfo claims onto the Better Auth user. */
export function mapLogtoProfileToUser(profile: LogtoProfile): { name: string; image?: string } {
  const email = pickString(profile, "email");
  const name =
    pickString(profile, "name") ??
    pickString(profile, "username") ??
    email?.split("@")[0] ??
    "Cinepull User";
  const image = pickString(profile, "picture");
  return image ? { name, image } : { name };
}

/** Plugin + account-linking options added only when Logto is configured. */
export function buildLogtoAuthOptions(logto: LogtoConfig) {
  return {
    plugin: genericOAuth({
      config: [
        {
          providerId: LOGTO_PROVIDER_ID,
          name: "FireTable ID",
          discoveryUrl: logto.discoveryUrl,
          clientId: logto.appId,
          clientSecret: logto.appSecret,
          scopes: [...LOGTO_SCOPES],
          pkce: true,
          postLogoutRedirectURI: "/",
          mapProfileToUser: mapLogtoProfileToUser,
        },
      ],
    }),
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: [LOGTO_PROVIDER_ID],
      },
    },
  };
}

function createAuthInstance() {
  const cfg = getServerConfig();
  const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build";

  if (!cfg.betterAuthSecret && process.env.NODE_ENV === "production" && !isBuildPhase) {
    throw new Error("BETTER_AUTH_SECRET is required in production");
  }

  const secret = cfg.betterAuthSecret ?? BUILD_FALLBACK_SECRET;
  const baseURL = cfg.betterAuthUrl;

  const socialProviders: {
    github?: { clientId: string; clientSecret: string };
    google?: { clientId: string; clientSecret: string };
  } = {};

  if (cfg.githubClientId && cfg.githubClientSecret) {
    socialProviders.github = {
      clientId: cfg.githubClientId,
      clientSecret: cfg.githubClientSecret,
    };
  }

  if (cfg.googleClientId && cfg.googleClientSecret) {
    socialProviders.google = {
      clientId: cfg.googleClientId,
      clientSecret: cfg.googleClientSecret,
    };
  }

  const trustedOrigins = new Set<string>([baseURL]);
  try {
    trustedOrigins.add(new URL(baseURL).origin);
  } catch {
    // Ignore malformed baseURL
  }
  if (process.env.NODE_ENV !== "production") {
    trustedOrigins.add("http://localhost:*");
    trustedOrigins.add("http://127.0.0.1:*");
  }

  const logtoOptions = cfg.logto ? buildLogtoAuthOptions(cfg.logto) : null;

  return betterAuth({
    baseURL,
    secret,
    database: drizzleAdapter(getDb(), {
      provider: "pg",
      schema: {
        user: authSchema.user,
        session: authSchema.session,
        account: authSchema.account,
        verification: authSchema.verification,
        apikey: authSchema.apikey,
      },
    }),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      minPasswordLength: 8,
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-up/email") return;
        const rawEmail = (ctx.body as { email?: unknown } | undefined)?.email;
        if (typeof rawEmail !== "string") return;
        const normalizedEmail = rawEmail.trim().toLowerCase();
        if (!normalizedEmail) return;

        const [existing] = await getDb()
          .select({ id: authSchema.user.id })
          .from(authSchema.user)
          .where(sql`lower(${authSchema.user.email}) = ${normalizedEmail}`)
          .limit(1);

        if (existing) {
          throw new APIError("UNPROCESSABLE_ENTITY", {
            code: "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
            message: "User already exists. Use another email.",
          });
        }
      }),
    },
    user: {
      additionalFields: {
        roleId: {
          type: "string",
          defaultValue: "user",
          input: false,
        },
        banned: {
          type: "boolean",
          defaultValue: false,
          input: false,
        },
        bonusCredits: {
          type: "number",
          defaultValue: 0,
          input: false,
        },
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (created) => {
            const adminEmail = getServerConfig().initialAdminEmail?.toLowerCase();
            if (!adminEmail || !created.email) return;
            if (created.email.toLowerCase() !== adminEmail) return;
            if (created.roleId === "admin") return;

            await getDb()
              .update(authSchema.user)
              .set({ roleId: "admin" })
              .where(eq(authSchema.user.id, created.id));
          },
        },
      },
      session: {
        create: {
          before: async (sessionData) => {
            const [row] = await getDb()
              .select({ banned: authSchema.user.banned })
              .from(authSchema.user)
              .where(eq(authSchema.user.id, sessionData.userId))
              .limit(1);
            if (row?.banned) {
              throw new APIError("FORBIDDEN", {
                message: "User is banned",
                code: "USER_BANNED",
              });
            }
            return { data: sessionData };
          },
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
      ...(process.env.NODE_ENV !== "production" ? { freshAge: 0 } : {}),
    },
    ...(Object.keys(socialProviders).length > 0 ? { socialProviders } : {}),
    ...(logtoOptions ? { account: logtoOptions.account } : {}),
    emailVerification: {
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user: u, url }) => {
        const result = await sendVerificationEmail({
          to: u.email,
          url: verificationRedirectUrl(url),
        });
        if (!result.ok) {
          throw new APIError(
            result.code === "EMAIL_QUOTA_EXCEEDED" ? "TOO_MANY_REQUESTS" : "INTERNAL_SERVER_ERROR",
            {
              message: result.message ?? result.code,
              code: result.code,
            },
          );
        }
      },
    },
    trustedOrigins: [...trustedOrigins],
    plugins: [
      apiKey({
        defaultPrefix: "cp_live_",
        defaultKeyLength: 32,
        startingCharactersConfig: {
          shouldStore: true,
          charactersLength: 14,
        },
        rateLimit: {
          enabled: false,
        },
        keyExpiration: {
          defaultExpiresIn: null,
        },
        enableMetadata: true,
        references: "user",
      }),
      ...(logtoOptions ? [logtoOptions.plugin] : []),
      nextCookies(),
    ],
  });
}

export type AuthInstance = ReturnType<typeof createAuthInstance>;
export type AuthSession = AuthInstance["$Infer"]["Session"];

interface AuthCacheSlot {
  fingerprint: string;
  instance: AuthInstance;
}

declare global {
  var __cinepullAuthSlot: AuthCacheSlot | undefined;
}

function buildConfigFingerprint(): string {
  const cfg = getServerConfig();
  return [
    process.env.NODE_ENV ?? "",
    cfg.betterAuthSecret ?? "",
    cfg.betterAuthUrl,
    cfg.githubClientId ?? "",
    cfg.githubClientSecret ?? "",
    cfg.googleClientId ?? "",
    cfg.googleClientSecret ?? "",
    cfg.logto?.discoveryUrl ?? "",
    cfg.logto?.appId ?? "",
    cfg.logto?.appSecret ?? "",
  ].join("|");
}

export function getAuth(): AuthInstance {
  const fingerprint = buildConfigFingerprint();
  const existing = globalThis.__cinepullAuthSlot;
  if (existing && existing.fingerprint === fingerprint) {
    return existing.instance;
  }

  const instance = createAuthInstance();
  globalThis.__cinepullAuthSlot = { fingerprint, instance };
  return instance;
}

export function resetAuthForTests(): void {
  globalThis.__cinepullAuthSlot = undefined;
}
