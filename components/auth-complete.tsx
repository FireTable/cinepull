"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { sanitizeReturnTo } from "@/lib/auth/logto";
import { notifyFiretableAuth } from "@/lib/auth/logto-popup";
import type { Lang } from "@/lib/i18n";
import { normalizeLang, translate } from "@/lib/i18n";

interface AuthCompleteProps {
  display: "popup" | "redirect";
  returnTo: string;
  error: string | null;
}

/**
 * Landing page after the Logto OAuth callback. In a popup it reports the
 * outcome on BroadcastChannel("firetable-auth") and closes itself; on a
 * full-page redirect it navigates back to the sanitized return path.
 */
export function AuthComplete({ display, returnTo, error }: AuthCompleteProps) {
  const [lang, setLang] = useState<Lang>("en");
  const [state, setState] = useState<"working" | "done" | "failed">(error ? "failed" : "working");
  const target = sanitizeReturnTo(returnTo);
  const t = (key: Parameters<typeof translate>[1]) => translate(lang, key);

  useEffect(() => {
    setLang(normalizeLang(document.documentElement.lang));
    const ok = !error;

    if (display === "popup") {
      notifyFiretableAuth(
        ok
          ? { type: "firetable-auth:complete", ok }
          : { type: "firetable-auth:complete", ok, error },
      );
      if (ok) window.close();
      // window.close() can be refused (e.g. opener severed); show a manual hint instead
      const timer = window.setTimeout(() => setState(ok ? "done" : "failed"), 400);
      return () => window.clearTimeout(timer);
    }

    if (ok) {
      window.location.replace(target);
    }
    return undefined;
  }, [display, error, target]);

  const message =
    state === "failed"
      ? t("auth.completeFailed")
      : state === "done"
        ? t("auth.completeDone")
        : t("auth.completing");

  return (
    <div className="shell">
      <main className="editorial-main">
        <section className="editorial-card login-card" aria-live="polite">
          <p className={state === "failed" ? "inline-alert" : "auth-note"} role="status">
            {message}
          </p>
          {state === "failed" && error ? (
            <p className="auth-note">
              <code>{error.slice(0, 80)}</code>
            </p>
          ) : null}
          {state !== "working" ? (
            <p style={{ marginTop: "1rem" }}>
              {display === "popup" ? (
                <button className="oauth-btn" type="button" onClick={() => window.close()}>
                  {t("modal.close")}
                </button>
              ) : (
                <Link className="seo-cta" href={state === "failed" ? "/login" : target}>
                  {state === "failed" ? t("auth.title") : "Cinepull"}
                </Link>
              )}
            </p>
          ) : null}
        </section>
      </main>
    </div>
  );
}
