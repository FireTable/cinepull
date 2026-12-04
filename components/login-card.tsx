"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useState } from "react";

import { FireTableMark } from "@/components/platform-icons";
import { SilkCanvas } from "@/components/silk-canvas";
import { authClient } from "@/lib/auth/client";
import { startLogtoSignIn, subscribeFiretableAuth } from "@/lib/auth/logto-popup";
import type { Lang } from "@/lib/i18n";
import { normalizeLang, translate } from "@/lib/i18n";
import type { PublicClientConfig } from "@/lib/window-config";

interface LoginCardProps {
  segment: string;
  initialError: string | null;
}

export function LoginCard({ segment, initialError }: LoginCardProps) {
  const router = useRouter();
  const [lang, setLang] = useState<Lang>("en");
  const [mode, setMode] = useState<"signin" | "signup">(
    segment === "sign-up" || segment === "signup" ? "signup" : "signin",
  );
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const [notice, setNotice] = useState<string | null>(null);
  const [providers, setProviders] = useState<PublicClientConfig["providers"]>({
    github: false,
    google: false,
  });

  useEffect(() => {
    setLang(normalizeLang(document.documentElement.lang));
    if (window.__CONFIG__?.providers) {
      setProviders(window.__CONFIG__.providers);
    }
  }, []);

  const t = (key: Parameters<typeof translate>[1]) => translate(lang, key);
  const hasLogto = Boolean(providers.logto);
  const hasGithub = Boolean(providers.github);
  const hasGoogle = Boolean(providers.google);
  const hasAnyOauth = hasGithub || hasGoogle;

  // FireTable ID popup reports completion over BroadcastChannel("firetable-auth")
  useEffect(() => {
    if (!hasLogto) return;
    return subscribeFiretableAuth((message) => {
      if (!message.ok) {
        setError(translate(normalizeLang(document.documentElement.lang), "auth.completeFailed"));
        return;
      }
      router.push("/");
    });
  }, [hasLogto, router]);

  const handleLogto = (method: "github" | "google" | "email") => {
    setError(null);
    setNotice(null);
    startLogtoSignIn(method, "/", "redirect");
  };

  const handleSocial = async (provider: "github" | "google") => {
    if (hasLogto) {
      handleLogto(provider);
      return;
    }
    setError(null);
    setNotice(null);
    if (!providers[provider]) {
      setError(t("auth.oauthUnavailable"));
      return;
    }
    setBusy(true);
    try {
      const res = await authClient.signIn.social({ provider, callbackURL: "/" });
      if (res?.error) {
        setError(res.error.message || t("auth.invalidCreds"));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("auth.invalidCreds"));
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    setBusy(true);
    try {
      if (mode === "signup") {
        const res = await authClient.signUp.email({
          email: email.trim(),
          password,
          name: name.trim() || email.trim().split("@")[0] || "Cinepull User",
          callbackURL: "/login/verified",
        });
        if (res?.error) {
          setError(res.error.message || t("auth.invalidCreds"));
          return;
        }
        if (res?.data?.token) {
          router.push("/");
          return;
        }
        setNotice(t("auth.checkEmail"));
      } else {
        const res = await authClient.signIn.email({
          email: email.trim(),
          password,
          callbackURL: "/",
        });
        if (res?.error) {
          setError(res.error.message || t("auth.invalidCreds"));
          return;
        }
        router.push("/");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t("auth.invalidCreds"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SilkCanvas />
      <div className="shell">
        <header className="topbar">
          <Link className="brand" href="/">
            Cinepull
          </Link>
          <nav className="nav-actions" aria-label="Account navigation">
            <Link className="nav-link" href="/">
              Studio
            </Link>
          </nav>
        </header>

        <main className="editorial-main">
          <section className="editorial-card login-card" aria-labelledby="loginHeading">
            <h1 id="loginHeading" style={{ fontSize: "2.25rem", marginBottom: "0.375rem" }}>
              {t("auth.title")}
            </h1>
            <p className="dialog-sub" style={{ marginBottom: "1.25rem" }}>
              {t("auth.guestSub")}
            </p>

            {hasLogto ? (
              <div className="auth-stack">
                <button
                  id="loginFiretableIdBtn"
                  className="oauth-btn primary"
                  type="button"
                  disabled={busy}
                  onClick={() => handleLogto("email")}
                >
                  <FireTableMark />
                  <span>{t("auth.firetableId")}</span>
                </button>
                {error ? (
                  <p className="inline-alert" role="alert">
                    {error}
                  </p>
                ) : null}
                {notice ? (
                  <p className="auth-note" role="status">
                    {notice}
                  </p>
                ) : null}
              </div>
            ) : (
              <div className="auth-stack">
                <button
                  id="loginGithubBtn"
                  className="oauth-btn primary"
                  type="button"
                  hidden={!hasGithub}
                  disabled={busy}
                  onClick={() => void handleSocial("github")}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.7c-2.78.6-3.37-1.18-3.37-1.18-.45-1.15-1.11-1.46-1.11-1.46-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.9 1.53 2.34 1.09 2.91.83.09-.65.35-1.09.64-1.34-2.22-.25-4.56-1.11-4.56-4.95 0-1.09.39-1.99 1.03-2.69-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.03a9.5 9.5 0 0 1 5 0c1.91-1.3 2.75-1.03 2.75-1.03.55 1.38.2 2.4.1 2.65.64.7 1.03 1.6 1.03 2.69 0 3.85-2.34 4.7-4.57 4.95.36.31.68.92.68 1.85v2.75c0 .27.18.58.69.48A10 10 0 0 0 12 2Z" />
                  </svg>
                  <span>{t("auth.github")}</span>
                </button>
                <button
                  id="loginGoogleBtn"
                  className={hasGithub ? "oauth-btn" : "oauth-btn primary"}
                  type="button"
                  hidden={!hasGoogle}
                  disabled={busy}
                  onClick={() => void handleSocial("google")}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true">
                    <path d="M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z" />
                  </svg>
                  <span>{t("auth.google")}</span>
                </button>

                <div className="divider-line" hidden={!hasAnyOauth}>
                  <span>{t("auth.or")}</span>
                </div>

                <form className="auth-stack" onSubmit={handleSubmit}>
                  {mode === "signup" ? (
                    <div>
                      <label className="field-label" htmlFor="loginName">
                        {t("auth.name")}
                      </label>
                      <input
                        id="loginName"
                        className="field-input"
                        type="text"
                        placeholder={t("auth.namePlaceholder")}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                      />
                    </div>
                  ) : null}
                  <div>
                    <label className="field-label" htmlFor="loginEmail">
                      {t("auth.email")}
                    </label>
                    <input
                      id="loginEmail"
                      className="field-input"
                      type="email"
                      placeholder="you@domain.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      required
                    />
                  </div>
                  <div>
                    <label className="field-label" htmlFor="loginPassword">
                      {t("auth.password")}
                    </label>
                    <input
                      id="loginPassword"
                      className="field-input"
                      type="password"
                      placeholder={t("auth.passPlaceholder")}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                    />
                  </div>

                  {error ? (
                    <p className="inline-alert" role="alert">
                      {error}
                    </p>
                  ) : null}
                  {notice ? (
                    <p className="auth-note" role="status">
                      {notice}
                    </p>
                  ) : null}

                  <button
                    className={hasAnyOauth ? "oauth-btn" : "oauth-btn primary"}
                    type="submit"
                    disabled={busy}
                  >
                    {mode === "signup" ? t("auth.signUpBtn") : t("auth.emailBtn")}
                  </button>
                  <button
                    className="text-opt"
                    type="button"
                    onClick={() => {
                      setError(null);
                      setNotice(null);
                      setMode((m) => (m === "signin" ? "signup" : "signin"));
                    }}
                  >
                    {mode === "signin" ? t("auth.switchToSignUp") : t("auth.switchToSignIn")}
                  </button>
                </form>
              </div>
            )}
          </section>
        </main>
      </div>
    </>
  );
}
