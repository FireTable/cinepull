import fs from "node:fs";
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..");
const E2E_ROOT = path.resolve(import.meta.dirname, "..");

let envLoaded = false;

export function loadEnvFileIfPresent(filePath = path.join(PROJECT_ROOT, ".env.test")) {
  if (!fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, "utf8");
  const parsed = {};

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    } else {
      const hashIdx = value.indexOf(" #");
      if (hashIdx >= 0) {
        value = value.slice(0, hashIdx).trim();
      }
    }

    parsed[key] = value;
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
  return parsed;
}

export function assertIsolatedTestDbUrl(databaseUrl, opts = {}) {
  const allowNon5433 = opts.allowNon5433 === true || process.env.ALLOW_NON_5433_DB === "true";

  if (!databaseUrl || typeof databaseUrl !== "string") {
    throw new Error("DATABASE_URL_TEST is required for Cinepull E2E tests.");
  }

  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch (err) {
    throw new Error(
      `Invalid PostgreSQL connection URL: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const effectivePort = parsed.port || "5432";
  if (!allowNon5433 && effectivePort !== "5433") {
    throw new Error(
      `Refusing to connect to PostgreSQL port ${effectivePort}; Cinepull E2E isolation requires port 5433 (set ALLOW_NON_5433_DB=true to override).`,
    );
  }

  return databaseUrl;
}

export function getTestEnv(overrides = {}) {
  if (!envLoaded) {
    loadEnvFileIfPresent(path.join(PROJECT_ROOT, ".env.test"));
    envLoaded = true;
  }

  const baseUrl = String(
    overrides.baseUrl || process.env.CINEPULL_BASE_URL || "http://127.0.0.1:3000",
  ).replace(/\/+$/, "");

  const rawDbUrl =
    overrides.databaseUrl ||
    process.env.DATABASE_URL_TEST ||
    process.env.DATABASE_URL ||
    "postgresql://postgres:postgres@127.0.0.1:5433/cinepull_test";

  const databaseUrl = assertIsolatedTestDbUrl(rawDbUrl, {
    allowNon5433: overrides.allowNon5433,
  });

  const chromeExecutablePath =
    overrides.chromeExecutablePath ||
    process.env.CHROME_PATH ||
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

  const rawDataTmpDir =
    overrides.dataTmpDir ||
    process.env.DATA_TMP_DIR ||
    path.join(PROJECT_ROOT, ".data-tmp", "e2e-run");
  const dataTmpDir = path.isAbsolute(rawDataTmpDir)
    ? path.resolve(rawDataTmpDir)
    : path.resolve(PROJECT_ROOT, rawDataTmpDir);

  return {
    projectRoot: PROJECT_ROOT,
    e2eRoot: E2E_ROOT,
    baseUrl,
    databaseUrl,
    chromeExecutablePath,
    dataTmpDir,
    turnstileDummyToken: "XXXX.DUMMY.TOKEN.XXXX",
    githubStarRepo: process.env.GITHUB_STAR_REPO || "sol1560/Cinepull",
    xHandle: process.env.X_HANDLE || "FireTable",
    publicMode:
      overrides.publicMode !== undefined
        ? Boolean(overrides.publicMode)
        : process.env.PUBLIC_MODE === "true",
    deliveryMode: overrides.deliveryMode || process.env.DELIVERY_MODE || "local",
  };
}

export function buildAppServerEnv({
  fixtureBaseUrl,
  port = 3000,
  publicMode = false,
  deliveryMode = "local",
  dataTmpDir,
  databaseUrl,
  extra = {},
} = {}) {
  const testEnv = getTestEnv({ databaseUrl, dataTmpDir, publicMode, deliveryMode });
  const appBaseUrl = `http://127.0.0.1:${port}`;
  const cleanFixtureUrl = fixtureBaseUrl ? String(fixtureBaseUrl).replace(/\/+$/, "") : "";

  const env = {
    ...process.env,
    NODE_ENV: "test",
    PORT: String(port),
    HOSTNAME: "127.0.0.1",
    DATABASE_URL: testEnv.databaseUrl,
    DATABASE_URL_TEST: testEnv.databaseUrl,
    PUBLIC_MODE: publicMode ? "true" : "false",
    DELIVERY_MODE: deliveryMode,
    DATA_TMP_DIR: testEnv.dataTmpDir,
    JOB_TTL_SECONDS: process.env.JOB_TTL_SECONDS || "21600",
    MAX_STORAGE_BYTES: process.env.MAX_STORAGE_BYTES || "5368709120",
    BETTER_AUTH_URL: appBaseUrl,
    BETTER_AUTH_SECRET:
      process.env.BETTER_AUTH_SECRET || "test_secret_aabbccddeeff00112233445566778899",
    DOWNLOAD_HMAC_SECRET:
      process.env.DOWNLOAD_HMAC_SECRET || "test_hmac_secret_00112233445566778899aabbccddeeff",
    RATE_LIMIT_WINDOW_MS: process.env.RATE_LIMIT_WINDOW_MS || "60000",
    TRUST_PROXY_TEST_IP: process.env.TRUST_PROXY_TEST_IP || "true",
    GITHUB_STAR_REPO: testEnv.githubStarRepo,
    X_HANDLE: testEnv.xHandle,
    ...(cleanFixtureUrl
      ? {
          SSRF_TEST_ALLOW_ORIGINS: cleanFixtureUrl,
          TURNSTILE_VERIFY_URL: `${cleanFixtureUrl}/turnstile/siteverify`,
          TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
          TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
          GITHUB_API_BASE_URL: `${cleanFixtureUrl}/stub/github`,
          EMAIL_TEST_SINK_URL: `${cleanFixtureUrl}/stub/resend/sink`,
          RESEND_API_BASE_URL: `${cleanFixtureUrl}/stub/resend`,
        }
      : {}),
    ...extra,
  };

  return env;
}
