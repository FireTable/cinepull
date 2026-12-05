import { afterEach, describe, expect, it, vi } from "vitest";

import { buildLogtoAuthOptions, mapLogtoProfileToUser } from "@/lib/auth/config";
import { consumePendingSignInUrl, savePendingSignInUrl } from "@/lib/auth/logto-popup";
import {
  buildLogtoCompletePath,
  buildLogtoStartPath,
  isFiretableAuthMessage,
  logtoAuthorizationParams,
  normalizeLogtoEndpoint,
  parseLogtoConfig,
  parseLogtoDisplay,
  parseLogtoSignInMethod,
  sanitizeReturnTo,
} from "@/lib/auth/logto";
import { getPublicClientConfig, getServerConfig } from "@/lib/env";

const LOGTO_ENV = {
  LOGTO_ENDPOINT: "https://auth.example.com",
  LOGTO_APP_ID: "app_id_fixture",
  LOGTO_APP_SECRET: "app_secret_fixture_never_public",
};

function stubLogtoEnv(values: Partial<typeof LOGTO_ENV>) {
  for (const key of Object.keys(LOGTO_ENV) as Array<keyof typeof LOGTO_ENV>) {
    vi.stubEnv(key, values[key] ?? "");
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Logto config parsing", () => {
  it("is disabled unless endpoint, app id and app secret are all set", () => {
    expect(parseLogtoConfig({})).toBeUndefined();
    expect(parseLogtoConfig({ ...LOGTO_ENV, LOGTO_APP_SECRET: "" })).toBeUndefined();
    expect(parseLogtoConfig({ ...LOGTO_ENV, LOGTO_APP_ID: "  " })).toBeUndefined();
    expect(parseLogtoConfig({ ...LOGTO_ENV, LOGTO_ENDPOINT: undefined })).toBeUndefined();
    expect(parseLogtoConfig({ ...LOGTO_ENV, LOGTO_ENDPOINT: "not a url" })).toBeUndefined();
  });

  it("derives issuer and discovery URL from the endpoint", () => {
    expect(parseLogtoConfig(LOGTO_ENV)).toEqual({
      endpoint: "https://auth.example.com",
      issuer: "https://auth.example.com/oidc",
      discoveryUrl: "https://auth.example.com/oidc/.well-known/openid-configuration",
      appId: "app_id_fixture",
      appSecret: "app_secret_fixture_never_public",
    });
  });

  it("normalizes trailing slashes and an /oidc suffix", () => {
    expect(normalizeLogtoEndpoint("https://auth.example.com/")).toBe("https://auth.example.com");
    expect(normalizeLogtoEndpoint("https://auth.example.com/oidc")).toBe(
      "https://auth.example.com",
    );
    expect(normalizeLogtoEndpoint("https://auth.example.com/oidc/")).toBe(
      "https://auth.example.com",
    );
    expect(normalizeLogtoEndpoint(" https://example.com/tenant/ ")).toBe(
      "https://example.com/tenant",
    );
  });

  it("requires https except for loopback hosts, and rejects credentials or query", () => {
    expect(normalizeLogtoEndpoint("http://auth.example.com")).toBeUndefined();
    expect(normalizeLogtoEndpoint("http://localhost:3001")).toBe("http://localhost:3001");
    expect(normalizeLogtoEndpoint("http://127.0.0.1:3001/")).toBe("http://127.0.0.1:3001");
    expect(normalizeLogtoEndpoint("ftp://auth.example.com")).toBeUndefined();
    expect(normalizeLogtoEndpoint("https://user:pass@auth.example.com")).toBeUndefined();
    expect(normalizeLogtoEndpoint("https://auth.example.com/?x=1")).toBeUndefined();
    expect(normalizeLogtoEndpoint("https://auth.example.com/#frag")).toBeUndefined();
  });
});

describe("Logto feature flag in server/public config", () => {
  it("keeps the flag-off public provider shape exactly { github, google }", () => {
    stubLogtoEnv({});
    expect(getServerConfig().logto).toBeUndefined();
    expect(getServerConfig().providers.logto).toBe(false);
    expect(Object.keys(getPublicClientConfig().providers).sort()).toEqual(["github", "google"]);
  });

  it("exposes only a boolean logto flag when enabled and never the secret", () => {
    stubLogtoEnv(LOGTO_ENV);
    const server = getServerConfig();
    expect(server.providers.logto).toBe(true);
    expect(server.logto?.discoveryUrl).toBe(
      "https://auth.example.com/oidc/.well-known/openid-configuration",
    );
    const pub = getPublicClientConfig();
    expect(pub.providers.logto).toBe(true);
    const serialized = JSON.stringify(pub);
    expect(serialized).not.toContain("app_secret_fixture_never_public");
    expect(serialized).not.toContain("app_id_fixture");
    expect(serialized).not.toContain("auth.example.com");
  });
});

describe("Logto Better Auth options", () => {
  it("registers genericOAuth provider `logto` and trusts it for account linking", () => {
    const logto = parseLogtoConfig(LOGTO_ENV);
    expect(logto).toBeDefined();
    const opts = buildLogtoAuthOptions(logto!);
    expect(opts.plugin.id).toBe("generic-oauth");
    expect(opts.account.accountLinking).toEqual({ enabled: true, trustedProviders: ["logto"] });
    const [provider] = (
      opts.plugin as unknown as {
        options: {
          config: Array<{
            providerId: string;
            discoveryUrl: string;
            scopes: string[];
            pkce: boolean;
            postLogoutRedirectURI?: string;
          }>;
        };
      }
    ).options.config;
    expect(provider).toMatchObject({
      providerId: "logto",
      discoveryUrl: "https://auth.example.com/oidc/.well-known/openid-configuration",
      scopes: ["openid", "profile", "email", "identities", "offline_access"],
      pkce: true,
      postLogoutRedirectURI: "/",
    });
  });

  it("builds end-session URL with post_logout_redirect_uri and client_id", async () => {
    const logto = parseLogtoConfig(LOGTO_ENV);
    expect(logto).toBeDefined();
    const opts = buildLogtoAuthOptions(logto!);
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          issuer: "https://auth.example.com/oidc",
          authorization_endpoint: "https://auth.example.com/oidc/auth",
          token_endpoint: "https://auth.example.com/oidc/token",
          userinfo_endpoint: "https://auth.example.com/oidc/me",
          end_session_endpoint: "https://auth.example.com/oidc/session/end",
          jwks_uri: "https://auth.example.com/oidc/jwks",
          id_token_signing_alg_values_supported: ["ES384"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const initResult = await (
        opts.plugin as unknown as {
          init: (ctx: {
            baseURL: string;
            socialProviders: unknown[];
            logger: { error: () => void; warn: () => void };
          }) => Promise<{
            context: {
              socialProviders: Array<{
                id: string;
                createEndSessionURL: (data: {
                  idToken?: string | null;
                  postLogoutRedirectURI?: string;
                }) => Promise<URL | null>;
              }>;
            };
          }>;
        }
      ).init({
        baseURL: "https://dl.firetable.tech",
        socialProviders: [],
        logger: { error: vi.fn(), warn: vi.fn() },
      });

      const provider = initResult.context.socialProviders.find((p) => p.id === "logto");
      expect(provider).toBeDefined();

      const defaultLogout = await provider!.createEndSessionURL({ idToken: "id_tok_1" });
      expect(defaultLogout?.toString()).toBe(
        "https://auth.example.com/oidc/session/end?id_token_hint=id_tok_1&post_logout_redirect_uri=https%3A%2F%2Fdl.firetable.tech%2F&client_id=app_id_fixture",
      );

      const customOriginLogout = await provider!.createEndSessionURL({
        idToken: "id_tok_2",
        postLogoutRedirectURI: "http://localhost:3100",
      });
      expect(customOriginLogout?.toString()).toBe(
        "https://auth.example.com/oidc/session/end?id_token_hint=id_tok_2&post_logout_redirect_uri=http%3A%2F%2Flocalhost%3A3100%2F&client_id=app_id_fixture",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("maps Logto claims to a user with a non-empty name", () => {
    expect(mapLogtoProfileToUser({ name: "Ada", picture: "https://img.example/a.png" })).toEqual({
      name: "Ada",
      image: "https://img.example/a.png",
    });
    expect(mapLogtoProfileToUser({ name: null, username: "ada_l" })).toEqual({ name: "ada_l" });
    expect(mapLogtoProfileToUser({ email: "ada@example.com" })).toEqual({ name: "ada" });
    expect(mapLogtoProfileToUser({})).toEqual({ name: "Cinepull User" });
  });
});

describe("Logto sign-in entry points", () => {
  it("maps buttons to direct_sign_in params", () => {
    expect(logtoAuthorizationParams("github")).toEqual({ direct_sign_in: "social:github" });
    expect(logtoAuthorizationParams("google")).toEqual({ direct_sign_in: "social:google" });
    expect(logtoAuthorizationParams("email")).toEqual({});
  });

  it("parses method/display query values defensively", () => {
    expect(parseLogtoSignInMethod("github")).toBe("github");
    expect(parseLogtoSignInMethod("google")).toBe("google");
    expect(parseLogtoSignInMethod("social:evil")).toBe("email");
    expect(parseLogtoSignInMethod(null)).toBe("email");
    expect(parseLogtoDisplay("popup")).toBe("popup");
    expect(parseLogtoDisplay("iframe")).toBe("redirect");
    expect(parseLogtoDisplay(undefined)).toBe("redirect");
  });

  it("builds same-origin start and completion paths with sanitized returnTo", () => {
    expect(buildLogtoStartPath({ method: "github", display: "popup", returnTo: "/?x=1" })).toBe(
      "/api/sso/logto?method=github&display=popup&returnTo=%2F%3Fx%3D1",
    );
    expect(
      buildLogtoStartPath({ method: "email", display: "redirect", returnTo: "https://evil.com" }),
    ).toBe("/api/sso/logto?method=email&display=redirect&returnTo=%2F");
    expect(buildLogtoCompletePath({ display: "popup", returnTo: "//evil.com" })).toBe(
      "/login/complete?display=popup&returnTo=%2F",
    );
  });

  it("validates BroadcastChannel messages", () => {
    expect(isFiretableAuthMessage({ type: "firetable-auth:complete", ok: true })).toBe(true);
    expect(isFiretableAuthMessage({ type: "firetable-auth:complete", ok: "yes" })).toBe(false);
    expect(isFiretableAuthMessage({ type: "other", ok: true })).toBe(false);
    expect(isFiretableAuthMessage(null)).toBe(false);
  });

  it("saves and consumes pending sign-in draft URL safely", () => {
    expect(consumePendingSignInUrl()).toBeNull();
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
    try {
      savePendingSignInUrl("   ");
      expect(consumePendingSignInUrl()).toBeNull();
      savePendingSignInUrl("  https://youtu.be/dQw4w9WgXcQ  ");
      expect(consumePendingSignInUrl()).toBe("https://youtu.be/dQw4w9WgXcQ");
      expect(consumePendingSignInUrl()).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("sanitizeReturnTo", () => {
  it("keeps same-origin relative paths", () => {
    expect(sanitizeReturnTo("/")).toBe("/");
    expect(sanitizeReturnTo("/youtube-downloader")).toBe("/youtube-downloader");
    expect(sanitizeReturnTo("/?url=https%3A%2F%2Fyoutu.be%2Fx#top")).toBe(
      "/?url=https%3A%2F%2Fyoutu.be%2Fx#top",
    );
    expect(sanitizeReturnTo("/a/../b")).toBe("/b");
  });

  it("rejects absolute, protocol-relative and scheme URLs", () => {
    for (const bad of [
      "https://evil.com",
      "http://evil.com/path",
      "//evil.com",
      "//evil.com/path",
      "javascript:alert(1)",
      "data:text/html,hi",
      "evil.com",
      "",
      "   ",
    ]) {
      expect(sanitizeReturnTo(bad), bad).toBe("/");
    }
  });

  it("rejects backslash and control-character tricks", () => {
    for (const bad of ["/\\evil.com", "\\\\evil.com", "/\tevil", "/%0a", "/\n/evil.com"]) {
      const out = sanitizeReturnTo(bad);
      expect(out.startsWith("//"), bad).toBe(false);
      expect(out.includes("evil.com") && !out.startsWith("/%"), bad).toBe(false);
    }
    expect(sanitizeReturnTo("/\\evil.com")).toBe("/");
    expect(sanitizeReturnTo("/\tevil")).toBe("/");
  });

  it("rejects the completion page and API routes to avoid loops", () => {
    expect(sanitizeReturnTo("/login/complete?display=popup")).toBe("/");
    expect(sanitizeReturnTo("/api/auth/sign-out")).toBe("/");
  });

  it("handles non-string input and custom fallback", () => {
    expect(sanitizeReturnTo(null)).toBe("/");
    expect(sanitizeReturnTo(undefined, "/login")).toBe("/login");
    expect(sanitizeReturnTo("https://evil.com", "/login")).toBe("/login");
  });
});
