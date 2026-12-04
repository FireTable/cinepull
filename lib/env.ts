import { type LogtoConfig, parseLogtoConfig } from "./auth/logto";
import type { PublicClientConfig } from "./window-config.d.ts";

export type DeliveryMode = "local" | "r2";

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  publicBaseUrl: string;
  endpoint?: string;
}

export interface ServerConfig {
  publicMode: boolean;
  deliveryMode: DeliveryMode;
  dataTmpDir: string;
  jobTtlSeconds: number;
  maxStorageBytes: number;
  maxGlobalConcurrency: number;
  maxQueueDepth: number;
  extractorProxyUrl?: string;
  bgutilPotProviderUrl?: string;
  accelRedirectPrefix?: string;
  githubStarRepo: string;
  githubApiBaseUrl: string;
  xHandle: string;
  databaseUrl?: string;
  betterAuthSecret?: string;
  betterAuthUrl: string;
  downloadHmacSecret?: string;
  initialAdminEmail?: string;
  githubClientId?: string;
  githubClientSecret?: string;
  googleClientId?: string;
  googleClientSecret?: string;
  turnstileSiteKey?: string;
  turnstileSecretKey?: string;
  turnstileVerifyUrl: string;
  emailTestSinkUrl?: string;
  resendApiKey?: string;
  resendFromEmail: string;
  resendApiBaseUrl?: string;
  rateLimitWindowMs: number;
  rateLimitIpMax: number;
  rateLimitUserMax: number;
  rateLimitApiKeyMax: number;
  trustProxyTestIp: boolean;
  trustProxy: boolean;
  logto?: LogtoConfig;
  providers: {
    github: boolean;
    google: boolean;
    logto: boolean;
  };
  r2Configured: boolean;
  ssrfTestAllowOrigins: string[];
  ssrfBlockedHosts: string[];
  ssrfBlockedIps: string[];
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const raw = nonEmpty(value);
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function parseSsrfTestAllowOrigins(
  raw: string | undefined,
  nodeEnv: string | undefined,
): string[] {
  if (nodeEnv === "production") return [];
  const val = nonEmpty(raw);
  if (!val) return [];

  const origins = new Set<string>();
  for (const token of val.split(",")) {
    const entry = token.trim();
    if (!entry) continue;
    try {
      const parsed = new URL(entry);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        !parsed.username &&
        !parsed.password &&
        entry === parsed.origin
      ) {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin entries
    }
  }
  return [...origins];
}

export function parseCsvList(raw: string | undefined): string[] {
  const val = nonEmpty(raw);
  if (!val) return [];
  const items = new Set<string>();
  for (const token of val.split(",")) {
    const clean = token.trim().toLowerCase();
    if (clean) items.add(clean);
  }
  return [...items];
}

export function getServerConfig(): ServerConfig {
  if (typeof window !== "undefined") {
    throw new Error("getServerConfig() is server-only");
  }

  const nodeEnv = process.env.NODE_ENV;
  const databaseUrl =
    nodeEnv === "test"
      ? (nonEmpty(process.env.DATABASE_URL_TEST) ?? nonEmpty(process.env.DATABASE_URL))
      : nonEmpty(process.env.DATABASE_URL);

  const betterAuthSecret = nonEmpty(process.env.BETTER_AUTH_SECRET);
  const downloadHmacSecret = nonEmpty(process.env.DOWNLOAD_HMAC_SECRET) ?? betterAuthSecret;
  const githubClientId = nonEmpty(process.env.GITHUB_CLIENT_ID);
  const githubClientSecret = nonEmpty(process.env.GITHUB_CLIENT_SECRET);
  const googleClientId = nonEmpty(process.env.GOOGLE_CLIENT_ID);
  const googleClientSecret = nonEmpty(process.env.GOOGLE_CLIENT_SECRET);
  const logto = parseLogtoConfig(process.env);

  const r2Configured = Boolean(
    nonEmpty(process.env.R2_ACCOUNT_ID) &&
    nonEmpty(process.env.R2_ACCESS_KEY_ID) &&
    nonEmpty(process.env.R2_SECRET_ACCESS_KEY) &&
    nonEmpty(process.env.R2_BUCKET) &&
    nonEmpty(process.env.R2_PUBLIC_BASE_URL),
  );

  return {
    publicMode: process.env.PUBLIC_MODE === "true",
    deliveryMode: process.env.DELIVERY_MODE === "r2" ? "r2" : "local",
    dataTmpDir: nonEmpty(process.env.DATA_TMP_DIR) ?? "/data/tmp",
    jobTtlSeconds: parsePositiveInt(process.env.JOB_TTL_SECONDS, 1_800),
    maxStorageBytes: parsePositiveInt(process.env.MAX_STORAGE_BYTES, 5 * 1024 * 1024 * 1024),
    maxGlobalConcurrency: parsePositiveInt(process.env.MAX_GLOBAL_CONCURRENCY, 6),
    maxQueueDepth: parsePositiveInt(process.env.MAX_QUEUE_DEPTH, 30),
    extractorProxyUrl: nonEmpty(process.env.EXTRACTOR_PROXY_URL),
    bgutilPotProviderUrl: nonEmpty(process.env.BGUTIL_POT_PROVIDER_URL),
    accelRedirectPrefix: nonEmpty(process.env.ACCEL_REDIRECT_PREFIX),
    githubStarRepo: nonEmpty(process.env.GITHUB_STAR_REPO) ?? "FireTable/cinepull",
    githubApiBaseUrl: nonEmpty(process.env.GITHUB_API_BASE_URL) ?? "https://api.github.com",
    xHandle: nonEmpty(process.env.X_HANDLE) ?? "FireTablePlus",
    databaseUrl,
    betterAuthSecret,
    betterAuthUrl: nonEmpty(process.env.BETTER_AUTH_URL) ?? "http://localhost:3000",
    downloadHmacSecret,
    initialAdminEmail: nonEmpty(process.env.INITIAL_ADMIN_EMAIL),
    githubClientId,
    githubClientSecret,
    googleClientId,
    googleClientSecret,
    turnstileSiteKey: nonEmpty(process.env.TURNSTILE_SITE_KEY),
    turnstileSecretKey: nonEmpty(process.env.TURNSTILE_SECRET_KEY),
    turnstileVerifyUrl:
      nonEmpty(process.env.TURNSTILE_VERIFY_URL) ??
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
    emailTestSinkUrl:
      nodeEnv !== "production" ? nonEmpty(process.env.EMAIL_TEST_SINK_URL) : undefined,
    resendApiKey: nonEmpty(process.env.RESEND_API_KEY),
    resendFromEmail: nonEmpty(process.env.RESEND_FROM_EMAIL) ?? "onboarding@resend.dev",
    resendApiBaseUrl: nonEmpty(process.env.RESEND_API_BASE_URL),
    rateLimitWindowMs: parsePositiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
    rateLimitIpMax: parsePositiveInt(process.env.RATE_LIMIT_IP_MAX, 60),
    rateLimitUserMax: parsePositiveInt(process.env.RATE_LIMIT_USER_MAX, 40),
    rateLimitApiKeyMax: parsePositiveInt(process.env.RATE_LIMIT_API_KEY_MAX, 20),
    trustProxyTestIp: nodeEnv !== "production" && process.env.TRUST_PROXY_TEST_IP === "true",
    trustProxy: process.env.TRUST_PROXY === "true",
    ...(logto ? { logto } : {}),
    providers: {
      github: Boolean(githubClientId && githubClientSecret),
      google: Boolean(googleClientId && googleClientSecret),
      logto: Boolean(logto),
    },
    r2Configured,
    ssrfTestAllowOrigins: parseSsrfTestAllowOrigins(process.env.SSRF_TEST_ALLOW_ORIGINS, nodeEnv),
    ssrfBlockedHosts: parseCsvList(process.env.SSRF_BLOCKED_HOSTS),
    ssrfBlockedIps: parseCsvList(process.env.SSRF_BLOCKED_IPS),
  };
}

export function getExtractorProxyForPlatform(platform: string): string | undefined {
  if (typeof window !== "undefined") {
    throw new Error("getExtractorProxyForPlatform() is server-only");
  }
  const normalized = platform.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  if (normalized.length > 0) {
    const specific = nonEmpty(process.env[`EXTRACTOR_PROXY_${normalized}`]);
    if (specific) return specific;
  }
  return getServerConfig().extractorProxyUrl;
}

export function getR2Config(): R2Config | null {
  if (typeof window !== "undefined") {
    throw new Error("getR2Config() is server-only");
  }
  const accountId = nonEmpty(process.env.R2_ACCOUNT_ID);
  const accessKeyId = nonEmpty(process.env.R2_ACCESS_KEY_ID);
  const secretAccessKey = nonEmpty(process.env.R2_SECRET_ACCESS_KEY);
  const bucket = nonEmpty(process.env.R2_BUCKET);
  const publicBaseUrl = nonEmpty(process.env.R2_PUBLIC_BASE_URL);
  const endpoint = nonEmpty(process.env.R2_ENDPOINT);

  if (!accessKeyId || !secretAccessKey || !bucket) {
    return null;
  }
  if (!endpoint && (!accountId || !publicBaseUrl)) {
    return null;
  }

  return {
    accountId: accountId ?? "custom",
    accessKeyId,
    secretAccessKey,
    bucket,
    publicBaseUrl: publicBaseUrl ?? endpoint ?? "",
    ...(endpoint ? { endpoint } : {}),
  };
}

/**
 * Public provider flags. `logto` is only present when enabled so the flag-off
 * shape stays exactly `{ github, google }`.
 */
export function toPublicProviders(
  providers: ServerConfig["providers"],
): PublicClientConfig["providers"] {
  return {
    github: providers.github,
    google: providers.google,
    ...(providers.logto ? { logto: true } : {}),
  };
}

export function getPublicClientConfig(): PublicClientConfig {
  const cfg = getServerConfig();
  return {
    publicMode: cfg.publicMode,
    deliveryMode: cfg.deliveryMode,
    ...(cfg.turnstileSiteKey ? { turnstileSiteKey: cfg.turnstileSiteKey } : {}),
    providers: toPublicProviders(cfg.providers),
    githubStarRepo: cfg.githubStarRepo,
    xHandle: cfg.xHandle,
  };
}
