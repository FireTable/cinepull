"use client";

import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import {
  CheckIcon,
  CloseCrossIcon,
  CopyIcon,
  CreditsBoltIcon,
  DailyCycleIcon,
  FireTableMark,
  GitHubMarkIcon,
  ParallelLayersIcon,
  QualityFrameIcon,
  SignOutIcon,
  SparkStarIcon,
  TrashIcon,
} from "@/components/platform-icons";
import { authClient } from "@/lib/auth/client";
import { startLogtoSignIn, subscribeFiretableAuth } from "@/lib/auth/logto-popup";
import type { StarMissionId } from "@/lib/credits/missions";
import type { AccountSummary, GithubStarMissionItemView } from "@/lib/credits/quotas";
import type { I18nKey } from "@/lib/i18n";
import { formatRemainingCountdown } from "@/lib/i18n";
import type { PublicClientConfig } from "@/lib/window-config";

export type AccountPanel = "missions" | "agent" | "logs";

interface MaskedApiKeyView {
  id: string;
  name: string | null;
  start: string | null;
  prefix: string | null;
  enabled: boolean;
  createdAt: string;
}

interface AccountDialogProps {
  open: boolean;
  activePanel: AccountPanel;
  summary: AccountSummary | null;
  publicConfig: PublicClientConfig;
  t: (key: I18nKey) => string;
  onClose: () => void;
  onPanelChange: (panel: AccountPanel) => void;
  onRefreshSummary: () => Promise<AccountSummary | null>;
  onBeforeRedirect?: () => void;
}

let supportsDisplayTransitionCache: boolean | undefined;

function canTransitionDisplay(): boolean {
  if (supportsDisplayTransitionCache !== undefined) return supportsDisplayTransitionCache;
  if (
    typeof window === "undefined" ||
    !window.CSS?.supports?.("transition-behavior", "allow-discrete") ||
    !document.body
  ) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  if (getComputedStyle(probe).display !== "block") {
    probe.remove();
    supportsDisplayTransitionCache = false;
    return false;
  }
  probe.style.display = "none";
  supportsDisplayTransitionCache = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransitionCache;
}

function supportsTopLayerExit(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(window.CSS?.supports?.("overlay", "auto")) &&
    canTransitionDisplay()
  );
}

async function closeTopLayer(el: HTMLDialogElement): Promise<void> {
  if (!el.open) return;
  if (!supportsTopLayerExit()) {
    el.setAttribute("data-closing", "");
    const animations = el.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400)),
      ]);
    }
    if (!el.hasAttribute("data-closing")) return;
    el.removeAttribute("data-closing");
  }
  el.close();
}

function formatLogRetention(
  cleanupAt: string | null,
  quality: string,
  t: (key: I18nKey) => string,
): string {
  if (quality === "markdown" || quality === "srt") {
    return t("log.inline");
  }
  if (!cleanupAt) return t("stage.expired");
  const { expired, label } = formatRemainingCountdown(cleanupAt);
  return expired ? t("stage.expired") : label;
}

function buildAgentSetupPrompt(
  mcpUrl: string,
  origin: string,
  apiKey: string,
  githubRepo = "FireTable/cinepull",
): string {
  return `Configure Cinepull for me: (1) add the Streamable HTTP MCP server "cinepull" at ${mcpUrl} with header "Authorization: Bearer ${apiKey}" (store the key safely in local env/config; never commit or print it); (2) install the local "cinepull" skill via \`npx skills add ${githubRepo} --skill cinepull\` (or save skills/cinepull/SKILL.md from https://github.com/${githubRepo} into your local skills directory such as ~/.agents/skills/cinepull/SKILL.md); see ${origin}/agent-skill (fallback ${origin}/llms.txt) for tool usage and REST fallback.`;
}

function renderPromptBlock(opts: {
  id: string;
  copyId: string;
  label: string;
  value: string;
  copiedId: string | null;
  t: (key: I18nKey) => string;
  onCopy: (id: string, value: string) => void;
}) {
  const isCopied = opts.copiedId === opts.copyId;
  const copyLabel = isCopied ? opts.t("copied") : opts.t("copy");
  return (
    <div className="prompt-block">
      <p className="row-desc">{opts.label}</p>
      <div className="code-line code-line--wrap">
        <code id={opts.id}>{opts.value}</code>
        <button
          className="stage-icon-btn"
          type="button"
          aria-label={copyLabel}
          title={copyLabel}
          data-copied={isCopied ? "true" : undefined}
          data-copy={opts.value}
          onClick={() => opts.onCopy(opts.copyId, opts.value)}
        >
          {isCopied ? <CheckIcon /> : <CopyIcon />}
          <span className="sr-only">{copyLabel}</span>
        </button>
      </div>
    </div>
  );
}

function renderMissionBtnBody(opts: {
  done: boolean;
  busy: boolean;
  idleLabel: string;
  doneLabel: string;
  verifyingLabel: string;
}) {
  if (opts.done) return opts.doneLabel;
  if (!opts.busy) return opts.idleLabel;
  return (
    <>
      <svg
        className="row-btn-spin"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M21 12a9 9 0 1 1-6.22-8.56" />
      </svg>
      <span>{opts.verifyingLabel}</span>
    </>
  );
}

function toGithubRepoUrl(repo: string): string {
  return `https://github.com/${repo.split("/").map(encodeURIComponent).join("/")}`;
}

function renderRepoMissionTitle(template: string, repo: string, href: string) {
  const placeholder = "{repo}";
  const idx = template.indexOf(placeholder);
  const link = (
    <a className="row-link" href={href} target="_blank" rel="noopener noreferrer">
      {repo}
    </a>
  );
  if (idx < 0) {
    return (
      <>
        {template} {link}
      </>
    );
  }
  return (
    <>
      {template.slice(0, idx)}
      {link}
      {template.slice(idx + placeholder.length)}
    </>
  );
}

export function AccountDialog({
  open,
  activePanel,
  summary,
  publicConfig,
  t,
  onClose,
  onPanelChange,
  onRefreshSummary,
  onBeforeRedirect,
}: AccountDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const keysLoadSeqRef = useRef(0);
  const missionInFlightRef = useRef(false);
  const wasAuthenticatedRef = useRef(false);
  const wasAgentVisibleRef = useRef(false);
  const [authMode, setAuthMode] = useState<"signin" | "signup">("signin");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const [missionBusy, setMissionBusy] = useState<StarMissionId | "hd_upgrade" | null>(null);
  const [missionError, setMissionError] = useState<string | null>(null);
  const [missionErrorAction, setMissionErrorAction] = useState<
    "github_link" | "logto_reauth" | "star_repo" | null
  >(null);
  const [failedStarRepoUrl, setFailedStarRepoUrl] = useState<string | null>(null);

  const [apiKeys, setApiKeys] = useState<MaskedApiKeyView[]>([]);
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysLoaded, setKeysLoaded] = useState(false);
  const [keyName, setKeyName] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [createdKeySecret, setCreatedKeySecret] = useState<string | null>(null);

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [origin, setOrigin] = useState("https://dl.firetable.tech");

  useEffect(() => {
    if (typeof window !== "undefined") {
      setOrigin(window.location.origin);
    }
  }, []);

  const authenticated = Boolean(summary?.authenticated);
  const hasLogto = Boolean(publicConfig.providers?.logto);

  const loadApiKeys = useCallback(async () => {
    const seq = ++keysLoadSeqRef.current;
    setKeysLoading(true);
    setKeyError(null);
    try {
      const res = await fetch("/api/keys", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (seq !== keysLoadSeqRef.current) return;
      if (!res.ok) {
        setApiKeys([]);
        return;
      }
      const data = (await res.json()) as { keys?: MaskedApiKeyView[] };
      if (seq !== keysLoadSeqRef.current) return;
      setApiKeys(Array.isArray(data.keys) ? data.keys : []);
      setKeysLoaded(true);
    } catch {
      if (seq !== keysLoadSeqRef.current) return;
      setApiKeys([]);
    } finally {
      if (seq === keysLoadSeqRef.current) {
        setKeysLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const agentVisible = open && authenticated && activePanel === "agent";
    if (!authenticated) {
      wasAuthenticatedRef.current = false;
      wasAgentVisibleRef.current = false;
      keysLoadSeqRef.current += 1;
      setApiKeys([]);
      setKeysLoaded(false);
      setKeysLoading(false);
      return;
    }
    const becameAuthenticated = !wasAuthenticatedRef.current;
    const becameAgentVisible = agentVisible && !wasAgentVisibleRef.current;
    wasAuthenticatedRef.current = true;
    wasAgentVisibleRef.current = agentVisible;
    if (becameAuthenticated || becameAgentVisible) {
      void loadApiKeys();
    }
  }, [open, authenticated, activePanel, loadApiKeys]);

  // FireTable ID popup reports completion over BroadcastChannel("firetable-auth")
  useEffect(() => {
    if (!hasLogto) return;
    return subscribeFiretableAuth((message) => {
      setAuthBusy(false);
      if (!message.ok) {
        setAuthError(t("auth.completeFailed"));
        return;
      }
      setAuthError(null);
      setAuthNotice(null);
      void onRefreshSummary().then((refreshed) => {
        if (refreshed?.authenticated) onPanelChange("missions");
      });
    });
  }, [hasLogto, onRefreshSummary, onPanelChange, t]);

  // Sync React open prop -> native <dialog>.showModal() / closeTopLayer()
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.removeAttribute("data-closing");
      dialog.showModal();
    } else if (!open && dialog.open) {
      void closeTopLayer(dialog);
    }
  }, [open]);

  // Native cancel, close, and Safari closedBy backdrop fallback
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleCancel = (e: Event) => {
      e.preventDefault();
      void closeTopLayer(dialog);
    };

    const handleClose = () => {
      onClose();
    };

    dialog.addEventListener("cancel", handleCancel);
    dialog.addEventListener("close", handleClose);

    let handleBackdropClick: ((event: MouseEvent) => void) | null = null;
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      handleBackdropClick = (event: MouseEvent) => {
        if (event.target !== dialog) return;
        const r = dialog.getBoundingClientRect();
        const inside =
          r.top <= event.clientY &&
          event.clientY <= r.top + r.height &&
          r.left <= event.clientX &&
          event.clientX <= r.left + r.width;
        if (!inside) {
          void closeTopLayer(dialog);
        }
      };
      dialog.addEventListener("click", handleBackdropClick);
    }

    return () => {
      dialog.removeEventListener("cancel", handleCancel);
      dialog.removeEventListener("close", handleClose);
      if (handleBackdropClick) {
        dialog.removeEventListener("click", handleBackdropClick);
      }
    };
  }, [onClose]);

  const handleCopy = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      // Clipboard may be restricted in headless contexts
    }
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 1200);
  };

  const handleLogtoAuth = (method: "github" | "google" | "email") => {
    setAuthError(null);
    setAuthNotice(null);
    onBeforeRedirect?.();
    startLogtoSignIn(method, undefined, "redirect");
  };

  const handleSocialAuth = async (provider: "github" | "google") => {
    if (hasLogto) {
      handleLogtoAuth(provider);
      return;
    }
    setAuthError(null);
    setAuthNotice(null);
    if (!publicConfig.providers[provider]) {
      setAuthError(t("auth.oauthUnavailable"));
      return;
    }
    setAuthBusy(true);
    try {
      const res = await authClient.signIn.social({
        provider,
        callbackURL: "/",
      });
      if (res?.error) {
        setAuthError(res.error.message || t("auth.invalidCreds"));
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : t("auth.invalidCreds"));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleEmailSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setAuthError(null);
    setAuthNotice(null);
    setAuthBusy(true);
    try {
      if (authMode === "signup") {
        const res = await authClient.signUp.email({
          email: email.trim(),
          password,
          name: name.trim() || email.trim().split("@")[0] || "Cinepull User",
          callbackURL: "/login/verified",
        });
        if (res?.error) {
          setAuthError(res.error.message || t("auth.invalidCreds"));
          return;
        }
        const refreshed = await onRefreshSummary();
        if (refreshed?.authenticated) {
          await loadApiKeys();
          onPanelChange("missions");
        } else {
          setAuthNotice(t("auth.checkEmail"));
        }
      } else {
        const res = await authClient.signIn.email({
          email: email.trim(),
          password,
        });
        if (res?.error) {
          setAuthError(res.error.message || t("auth.invalidCreds"));
          return;
        }
        await loadApiKeys();
        await onRefreshSummary();
        onPanelChange("missions");
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : t("auth.invalidCreds"));
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    setAuthError(null);
    setAuthNotice(null);
    setMissionError(null);
    setMissionErrorAction(null);
    setFailedStarRepoUrl(null);
    setKeyError(null);
    setCreatedKeySecret(null);
    keysLoadSeqRef.current += 1;
    setApiKeys([]);
    setKeysLoaded(false);
    setKeysLoading(false);
    let redirecting = false;
    try {
      const res = await authClient.signOut(
        typeof window !== "undefined" ? { callbackURL: window.location.origin } : undefined,
      );
      const data = res?.data as { url?: unknown; redirect?: unknown } | null | undefined;
      redirecting = Boolean(data?.redirect && typeof data?.url === "string" && data.url);
    } finally {
      if (!redirecting) {
        await onRefreshSummary();
        if (hasLogto && dialogRef.current) {
          void closeTopLayer(dialogRef.current);
        }
      }
    }
  };

  const handleConnectGithub = async () => {
    setMissionError(null);
    setMissionErrorAction(null);
    setFailedStarRepoUrl(null);
    if (hasLogto) {
      onBeforeRedirect?.();
      window.location.assign(
        `/api/sso/logto/github-link?returnTo=${encodeURIComponent("/?open=missions")}`,
      );
      return;
    }
    if (!publicConfig.providers.github) {
      setMissionError(t("auth.oauthUnavailable"));
      return;
    }
    try {
      await authClient.linkSocial({
        provider: "github",
        callbackURL: "/?open=missions",
      });
    } catch (err) {
      setMissionError(err instanceof Error ? err.message : t("error.generic"));
    }
  };

  const handleLogtoReauth = () => {
    setMissionError(null);
    setMissionErrorAction(null);
    setFailedStarRepoUrl(null);
    onBeforeRedirect?.();
    startLogtoSignIn("email", "/?open=missions", "redirect");
  };

  const handleStarMission = async (item: GithubStarMissionItemView) => {
    if (missionInFlightRef.current || item.completed) return;
    missionInFlightRef.current = true;
    setMissionError(null);
    setMissionErrorAction(null);
    setFailedStarRepoUrl(null);
    setMissionBusy(item.id);
    try {
      const res = await fetch("/api/missions/github-star", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ missionId: item.id }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string };
      };
      if (!res.ok) {
        if (body.error?.code === "GITHUB_NOT_LINKED") {
          setMissionError(t("m1.notLinked"));
          setMissionErrorAction(hasLogto || hasGithub ? "github_link" : null);
        } else if (body.error?.code === "LOGTO_REAUTH_REQUIRED") {
          setMissionError(t("m1.logtoReauth"));
          setMissionErrorAction(hasLogto ? "logto_reauth" : hasGithub ? "github_link" : null);
        } else if (body.error?.code === "NOT_STARRED") {
          setFailedStarRepoUrl(toGithubRepoUrl(item.repo));
          setMissionError(t("m2.notStarred").replaceAll("{repo}", item.repo));
          setMissionErrorAction("star_repo");
        } else {
          setMissionError(body.error?.message || t("error.generic"));
        }
        return;
      }
      await onRefreshSummary();
    } catch {
      setMissionError(t("error.generic"));
    } finally {
      missionInFlightRef.current = false;
      setMissionBusy(null);
    }
  };

  const handleHdUpgradeMission = async () => {
    if (missionInFlightRef.current || hdUpgrade.completed) return;
    missionInFlightRef.current = true;
    setMissionError(null);
    setMissionErrorAction(null);
    setFailedStarRepoUrl(null);
    setMissionBusy("hd_upgrade");
    try {
      const res = await fetch("/api/missions/hd-upgrade", {
        method: "POST",
        credentials: "same-origin",
      });
      const body = (await res.json().catch(() => ({}))) as {
        error?: { code?: string; message?: string };
      };
      if (!res.ok) {
        if (body.error?.code === "PREREQUISITE_NOT_MET") {
          setMissionError(t("m4.prereq"));
        } else {
          setMissionError(body.error?.message || t("error.generic"));
        }
        return;
      }
      await onRefreshSummary();
    } catch {
      setMissionError(t("error.generic"));
    } finally {
      missionInFlightRef.current = false;
      setMissionBusy(null);
    }
  };

  const handleCreateKey = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const label = keyName.trim();
    if (!label) return;
    setKeyBusy(true);
    setKeyError(null);
    try {
      const res = await fetch("/api/keys", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: label }),
      });
      const body = (await res.json().catch(() => ({}))) as {
        key?: string;
        error?: { message?: string };
      };
      if (!res.ok) {
        setKeyError(body.error?.message || t("error.generic"));
        return;
      }
      if (body.key) {
        setCreatedKeySecret(body.key);
      }
      setKeyName("");
      await loadApiKeys();
    } catch {
      setKeyError(t("error.generic"));
    } finally {
      setKeyBusy(false);
    }
  };

  const handleRevokeKey = async (id: string) => {
    setKeyError(null);
    try {
      const res = await fetch(`/api/keys/${encodeURIComponent(id)}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: { message?: string };
        };
        setKeyError(body.error?.message || t("error.generic"));
        return;
      }
      await loadApiKeys();
    } catch {
      setKeyError(t("error.generic"));
    }
  };

  const maxQualityLabel =
    summary?.maxQuality === "4k" ? "4K UHD" : summary?.maxQuality === "1080p" ? "1080p" : "720p";

  const dialogTitle = authenticated
    ? summary?.user?.name || summary?.user?.email || "@cinepull"
    : t("auth.title");

  let dialogSub = t("auth.guestSub");
  if (authenticated && summary) {
    const remaining =
      summary.totalRemaining === null ? t("auth.unlimited") : String(summary.totalRemaining);
    dialogSub = `${remaining} ${t("creditsUnit")} · ${maxQualityLabel} ${t("unlocked")}`;
  } else if (summary && !summary.publicMode) {
    dialogSub = t("auth.selfHostSub");
  }

  const remainingLabel =
    summary?.totalRemaining === null ? t("auth.unlimited") : `${summary?.totalRemaining ?? 0}`;
  const creditsSubLabel =
    summary && summary.bonusCredits > 0 && summary.dailyRemaining !== null
      ? `${t("ent.credits")} (${summary.dailyRemaining}+${summary.bonusCredits})`
      : t("ent.credits");
  const dailyQuotaLabel =
    summary?.dailyLimit === null
      ? t("auth.unlimited")
      : `${summary?.dailyLimit ?? 0} ${t("ent.perDay")}`;

  const githubLinked = Boolean(summary?.missions.githubStar.githubLinked);
  const githubStars = summary?.missions.githubStars ?? [];
  const hdUpgrade = summary?.missions.hdUpgrade ?? {
    completed: false,
    starsCompleted: 0,
    totalStars: 3,
    creditsAwarded: 0,
    completedAt: null,
  };
  const recentLogs = summary?.recentLogs ?? [];
  const defaultRepo =
    (publicConfig.githubStarRepo || "FireTable/cinepull").trim() || "FireTable/cinepull";
  const fallbackRepoUrl = toGithubRepoUrl(defaultRepo);

  const handleMissionErrorAction = () => {
    if (missionErrorAction === "logto_reauth") {
      handleLogtoReauth();
    } else if (missionErrorAction === "star_repo") {
      if (typeof window !== "undefined") {
        try {
          window.open(failedStarRepoUrl || fallbackRepoUrl, "_blank", "noopener,noreferrer");
        } catch {
          // Ignore popup restrictions in headless or restricted contexts
        }
      }
    } else if (missionErrorAction === "github_link") {
      void handleConnectGithub();
    }
  };

  const missionErrorCtaLabel =
    missionErrorAction === "logto_reauth"
      ? t("auth.firetableId")
      : missionErrorAction === "star_repo"
        ? t("m2.openRepoBtn")
        : t("m1.connectBtn");

  const mcpUrl = `${origin}/api/mcp`;
  const curlCmd = `curl -X POST ${origin}/api/transcript -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{"url":"..."}'`;
  const agentSetupPrompt = createdKeySecret
    ? buildAgentSetupPrompt(mcpUrl, origin, createdKeySecret, defaultRepo)
    : "";
  const agentTemplatePrompt = buildAgentSetupPrompt(mcpUrl, origin, "<YOUR_API_KEY>", defaultRepo);
  const hasGithub = Boolean(publicConfig.providers?.github);
  const hasGoogle = Boolean(publicConfig.providers?.google);
  const hasAnyOauth = hasGithub || hasGoogle;
  const showLegacyGithubRow = !hasLogto || githubLinked || hasGithub;
  const showDialogEmail =
    authenticated && Boolean(summary?.user?.email) && summary?.user?.name !== summary?.user?.email;

  return (
    <dialog
      ref={dialogRef}
      id="accountDialog"
      className="account-dialog"
      closedby="any"
      aria-labelledby="accountTitle"
    >
      <div className="dialog-head">
        <div className="dialog-head-top">
          <div className="dialog-head-identity">
            <h2 id="accountTitle">{dialogTitle}</h2>
            {showDialogEmail ? <p className="dialog-email">{summary?.user?.email}</p> : null}
          </div>
          <div className="dialog-head-actions">
            <button
              id="signOutBtn"
              className="nav-icon-btn"
              type="button"
              hidden={!authenticated}
              aria-label={t("auth.signOut")}
              title={t("auth.signOut")}
              onClick={handleSignOut}
            >
              <SignOutIcon />
              <span className="sr-only">{t("auth.signOut")}</span>
            </button>
            <button
              id="closeDialogBtn"
              className="nav-icon-btn"
              type="button"
              aria-label={t("modal.close")}
              title={t("modal.close")}
              onClick={() => {
                if (dialogRef.current) {
                  void closeTopLayer(dialogRef.current);
                }
              }}
            >
              <CloseCrossIcon />
              <span className="sr-only">{t("modal.close")}</span>
            </button>
          </div>
        </div>
        {authenticated && summary ? (
          <div id="accountSub" className="entitlements-strip dialog-sub tabular">
            <div className="entitlement-cell">
              <span className="entitlement-value">{remainingLabel}</span>
              <span className="entitlement-meta">
                <CreditsBoltIcon />
                <span className="entitlement-label">{creditsSubLabel}</span>
              </span>
            </div>
            <div className="entitlement-cell">
              <span className="entitlement-value">{maxQualityLabel}</span>
              <span className="entitlement-meta">
                <QualityFrameIcon />
                <span className="entitlement-label">{t("ent.maxQuality")}</span>
              </span>
            </div>
            <div className="entitlement-cell">
              <span className="entitlement-value">{dailyQuotaLabel}</span>
              <span className="entitlement-meta">
                <DailyCycleIcon />
                <span className="entitlement-label">
                  {t("ent.dailyPlan")} · {summary.maxConcurrency}× {t("ent.parallel")}
                </span>
              </span>
            </div>
          </div>
        ) : (
          <p id="accountSub" className="dialog-sub tabular">
            {dialogSub}
          </p>
        )}
      </div>

      <div className="dialog-body">
        <div id="authView" className="auth-layout" hidden={authenticated}>
          {hasLogto ? (
            <div className="auth-stack">
              <button
                id="firetableIdSignBtn"
                className="oauth-btn primary"
                type="button"
                disabled={authBusy}
                onClick={() => handleLogtoAuth("email")}
              >
                <FireTableMark />
                <span>{t("auth.firetableId")}</span>
              </button>
              {authError ? (
                <p id="authError" className="inline-alert" role="alert">
                  {authError}
                </p>
              ) : null}
              {authNotice ? (
                <p id="authNotice" className="auth-note" role="status">
                  {authNotice}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="auth-stack">
              <button
                id="githubSignBtn"
                className="oauth-btn primary"
                type="button"
                hidden={!hasGithub}
                disabled={authBusy}
                onClick={() => void handleSocialAuth("github")}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 2a10 10 0 0 0-3.16 19.49c.5.09.68-.22.68-.48v-1.7c-2.78.6-3.37-1.18-3.37-1.18-.45-1.15-1.11-1.46-1.11-1.46-.91-.62.07-.61.07-.61 1 .07 1.53 1.03 1.53 1.03.9 1.53 2.34 1.09 2.91.83.09-.65.35-1.09.64-1.34-2.22-.25-4.56-1.11-4.56-4.95 0-1.09.39-1.99 1.03-2.69-.1-.25-.45-1.27.1-2.65 0 0 .84-.27 2.75 1.03a9.5 9.5 0 0 1 5 0c1.91-1.3 2.75-1.03 2.75-1.03.55 1.38.2 2.4.1 2.65.64.7 1.03 1.6 1.03 2.69 0 3.85-2.34 4.7-4.57 4.95.36.31.68.92.68 1.85v2.75c0 .27.18.58.69.48A10 10 0 0 0 12 2Z" />
                </svg>
                <span>{t("auth.github")}</span>
              </button>
              <button
                id="googleSignBtn"
                className={hasGithub ? "oauth-btn" : "oauth-btn primary"}
                type="button"
                hidden={!hasGoogle}
                disabled={authBusy}
                onClick={() => void handleSocialAuth("google")}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z" />
                </svg>
                <span>{t("auth.google")}</span>
              </button>

              <div className="divider-line" hidden={!hasAnyOauth}>
                <span>{t("auth.or")}</span>
              </div>

              <form id="emailAuthForm" className="auth-stack" onSubmit={handleEmailSubmit}>
                {authMode === "signup" ? (
                  <div>
                    <label className="field-label" htmlFor="authName">
                      {t("auth.name")}
                    </label>
                    <input
                      id="authName"
                      className="field-input"
                      type="text"
                      placeholder={t("auth.namePlaceholder")}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                  </div>
                ) : null}
                <div>
                  <label className="field-label" htmlFor="authEmail">
                    {t("auth.email")}
                  </label>
                  <input
                    id="authEmail"
                    className="field-input"
                    type="email"
                    placeholder="you@domain.com"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="authPass">
                    {t("auth.password")}
                  </label>
                  <input
                    id="authPass"
                    className="field-input"
                    type="password"
                    placeholder={t("auth.passPlaceholder")}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                </div>
                {authError ? (
                  <p id="authError" className="inline-alert" role="alert">
                    {authError}
                  </p>
                ) : null}
                {authNotice ? (
                  <p id="authNotice" className="auth-note" role="status">
                    {authNotice}
                  </p>
                ) : null}
                <button
                  className={hasAnyOauth ? "oauth-btn" : "oauth-btn primary"}
                  type="submit"
                  disabled={authBusy}
                >
                  {authMode === "signup" ? t("auth.signUpBtn") : t("auth.emailBtn")}
                </button>
                <button
                  id="authModeToggle"
                  className="text-opt"
                  type="button"
                  onClick={() => {
                    setAuthError(null);
                    setAuthNotice(null);
                    setAuthMode((m) => (m === "signin" ? "signup" : "signin"));
                  }}
                >
                  {authMode === "signin" ? t("auth.switchToSignUp") : t("auth.switchToSignIn")}
                </button>
              </form>
            </div>
          )}

          <div>
            <p className="auth-note">{t("auth.note")}</p>
            <table className="tier-table">
              <thead>
                <tr>
                  <th>{t("tier.colState")}</th>
                  <th>{t("tier.colDaily")}</th>
                  <th>{t("tier.colMax")}</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>{t("tier.guest")}</td>
                  <td className="tabular">1 {t("cr")}</td>
                  <td>720p</td>
                </tr>
                <tr>
                  <td>{t("tier.signed")}</td>
                  <td className="tabular">2 {t("cr")}</td>
                  <td>1080p + API</td>
                </tr>
                <tr>
                  <td>{t("tier.starred")}</td>
                  <td className="tabular">6 {t("cr")}</td>
                  <td>4K UHD</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div id="accountView" hidden={!authenticated}>
          <div className="underline-tabs">
            <div className="tab-group" role="tablist" aria-label="Account sections">
              <button
                className="u-tab"
                type="button"
                role="tab"
                aria-selected={activePanel === "missions"}
                data-panel="missions"
                onClick={() => onPanelChange("missions")}
              >
                {t("tab.missions")}
              </button>
              <button
                className="u-tab"
                type="button"
                role="tab"
                aria-selected={activePanel === "agent"}
                data-panel="agent"
                onClick={() => onPanelChange("agent")}
              >
                {t("tab.agent")}
              </button>
              <button
                className="u-tab"
                type="button"
                role="tab"
                aria-selected={activePanel === "logs"}
                data-panel="logs"
                onClick={() => onPanelChange("logs")}
              >
                {t("tab.logs")}
              </button>
            </div>
          </div>

          <div id="panelMissions" className="tab-panel" hidden={activePanel !== "missions"}>
            {missionError ? (
              missionErrorAction ? (
                <button
                  type="button"
                  className="inline-alert inline-alert--actionable inline-alert--interactive"
                  onClick={handleMissionErrorAction}
                >
                  <span>{missionError}</span>
                  <span className="inline-alert-cta">{missionErrorCtaLabel}</span>
                </button>
              ) : (
                <p className="inline-alert" role="alert">
                  {missionError}
                </p>
              )
            ) : null}
            {showLegacyGithubRow ? (
              <div className="hairline-row mission-row">
                <div className="mission-main">
                  <span className="mission-lead" aria-hidden="true">
                    <GitHubMarkIcon />
                  </span>
                  <div className="mission-body">
                    <div className="row-title">{t("m1.title")}</div>
                    <div className="reward-metrics">
                      {hasLogto ? (
                        <span className="reward-item">
                          <SparkStarIcon />
                          <span>{t("m1.logtoDesc")}</span>
                        </span>
                      ) : (
                        <>
                          <span className="reward-item">
                            <DailyCycleIcon />
                            <span>2 {t("ent.perDay")}</span>
                          </span>
                          <span className="reward-item">
                            <QualityFrameIcon />
                            <span>1080p</span>
                          </span>
                          <span className="reward-item">
                            <ParallelLayersIcon />
                            <span>API Key</span>
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
                {githubLinked ? (
                  <button className="row-btn" type="button" data-done="true" disabled>
                    {t("m1.status")}
                  </button>
                ) : hasGithub ? (
                  <button className="row-btn" type="button" onClick={handleConnectGithub}>
                    {t("m1.connectBtn")}
                  </button>
                ) : (
                  <span className="row-status-muted">{t("m1.unavailable")}</span>
                )}
              </div>
            ) : null}
            {githubStars.map((item) => (
              <div key={item.id} className="hairline-row mission-row">
                <div className="mission-main">
                  <span className="mission-lead" aria-hidden="true">
                    <SparkStarIcon />
                  </span>
                  <div className="mission-body">
                    <div className="row-title">
                      {renderRepoMissionTitle(t("m2.title"), item.repo, toGithubRepoUrl(item.repo))}
                    </div>
                    <div className="reward-metrics tabular">
                      <span className="reward-item">
                        <CreditsBoltIcon />
                        <span>{t("m2.rewardBonus")}</span>
                      </span>
                    </div>
                  </div>
                </div>
                <button
                  id={item.id === "cinepull" ? "starMissionBtn" : undefined}
                  className="row-btn"
                  type="button"
                  data-mission={item.id}
                  data-done={item.completed ? "true" : "false"}
                  data-busy={missionBusy === item.id ? "true" : undefined}
                  aria-busy={missionBusy === item.id || undefined}
                  disabled={item.completed || missionBusy !== null}
                  onClick={() => void handleStarMission(item)}
                >
                  {renderMissionBtnBody({
                    done: item.completed,
                    busy: missionBusy === item.id,
                    idleLabel: t("m2.btn"),
                    doneLabel: t("m2.done"),
                    verifyingLabel: t("m2.verifying"),
                  })}
                </button>
              </div>
            ))}
            <div className="hairline-row mission-row">
              <div className="mission-main">
                <span className="mission-lead" aria-hidden="true">
                  <QualityFrameIcon />
                </span>
                <div className="mission-body">
                  <div className="row-title">{t("m4.title")}</div>
                  <div className="reward-metrics tabular">
                    <span className="reward-item">
                      <QualityFrameIcon />
                      <span>{t("m2.rewardQuality")}</span>
                    </span>
                    <span className="reward-item">
                      <CreditsBoltIcon />
                      <span>{t("m4.rewardBonus")}</span>
                    </span>
                    <span className="reward-item">
                      <DailyCycleIcon />
                      <span>{t("m2.rewardDaily")}</span>
                    </span>
                    <span className="reward-item">
                      <ParallelLayersIcon />
                      <span>2× {t("ent.parallel")}</span>
                    </span>
                  </div>
                </div>
              </div>
              {hdUpgrade.completed ? (
                <button
                  id="hdUpgradeBtn"
                  className="row-btn"
                  type="button"
                  data-done="true"
                  disabled
                >
                  {t("m4.done")}
                </button>
              ) : hdUpgrade.starsCompleted >= hdUpgrade.totalStars ? (
                <button
                  id="hdUpgradeBtn"
                  className="row-btn"
                  type="button"
                  data-done="false"
                  data-busy={missionBusy === "hd_upgrade" ? "true" : undefined}
                  aria-busy={missionBusy === "hd_upgrade" || undefined}
                  disabled={missionBusy !== null}
                  onClick={() => void handleHdUpgradeMission()}
                >
                  {renderMissionBtnBody({
                    done: false,
                    busy: missionBusy === "hd_upgrade",
                    idleLabel: t("m4.unlockBtn"),
                    doneLabel: t("m4.done"),
                    verifyingLabel: t("m2.verifying"),
                  })}
                </button>
              ) : (
                <span className="row-status-muted tabular">
                  {hdUpgrade.starsCompleted} / {hdUpgrade.totalStars}
                </span>
              )}
            </div>
          </div>

          <div id="panelAgent" className="tab-panel" hidden={activePanel !== "agent"}>
            <form className="key-form" onSubmit={handleCreateKey}>
              <input
                id="apiKeyNameInput"
                className="field-input"
                type="text"
                maxLength={32}
                placeholder={t("keys.namePlaceholder")}
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                required
              />
              <button id="createApiKeyBtn" className="oauth-btn" type="submit" disabled={keyBusy}>
                {keyBusy ? t("keys.creating") : t("keys.create")}
              </button>
            </form>

            {keyError ? (
              <p className="inline-alert" role="alert">
                {keyError}
              </p>
            ) : null}

            {createdKeySecret ? (
              <div className="key-list">
                <p className="row-desc">{t("keys.createdNotice")}</p>
                <div className="code-line">
                  <code id="createdApiKeyValue">{createdKeySecret}</code>
                  <button
                    className="stage-icon-btn"
                    type="button"
                    aria-label={copiedId === "created-key" ? t("copied") : t("copy")}
                    title={copiedId === "created-key" ? t("copied") : t("copy")}
                    data-copied={copiedId === "created-key" ? "true" : undefined}
                    data-copy={createdKeySecret}
                    onClick={() => void handleCopy("created-key", createdKeySecret)}
                  >
                    {copiedId === "created-key" ? <CheckIcon /> : <CopyIcon />}
                    <span className="sr-only">
                      {copiedId === "created-key" ? t("copied") : t("copy")}
                    </span>
                  </button>
                </div>
                {renderPromptBlock({
                  id: "agentSetupPrompt",
                  copyId: "agent-setup-prompt",
                  label: t("keys.agentPromptLabel"),
                  value: agentSetupPrompt,
                  copiedId,
                  t,
                  onCopy: (id, value) => void handleCopy(id, value),
                })}
              </div>
            ) : null}

            <div className="key-list">
              {keysLoading && !keysLoaded ? null : apiKeys.length === 0 ? (
                <div className="code-line">
                  <code>{t("keys.empty")}</code>
                </div>
              ) : (
                apiKeys.map((k) => {
                  const preview = `${k.start ?? k.prefix ?? "cp_live_"}••••`;
                  return (
                    <div key={k.id} className="hairline-row">
                      <div>
                        <div className="row-title">{k.name || "API Key"}</div>
                        <div className="row-desc tabular">{preview}</div>
                      </div>
                      <div className="key-actions">
                        <button
                          className="stage-icon-btn"
                          type="button"
                          aria-label={t("keys.revoke")}
                          title={t("keys.revoke")}
                          data-danger="true"
                          onClick={() => void handleRevokeKey(k.id)}
                        >
                          <TrashIcon />
                          <span className="sr-only">{t("keys.revoke")}</span>
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="code-line">
              <code>MCP: {mcpUrl}</code>
              <button
                className="stage-icon-btn"
                type="button"
                aria-label={copiedId === "mcp-url" ? t("copied") : t("copy")}
                title={copiedId === "mcp-url" ? t("copied") : t("copy")}
                data-copied={copiedId === "mcp-url" ? "true" : undefined}
                data-copy={mcpUrl}
                onClick={() => void handleCopy("mcp-url", mcpUrl)}
              >
                {copiedId === "mcp-url" ? <CheckIcon /> : <CopyIcon />}
                <span className="sr-only">{copiedId === "mcp-url" ? t("copied") : t("copy")}</span>
              </button>
            </div>
            <div className="code-line">
              <code>{curlCmd}</code>
              <button
                className="stage-icon-btn"
                type="button"
                aria-label={copiedId === "curl-cmd" ? t("copied") : t("copy")}
                title={copiedId === "curl-cmd" ? t("copied") : t("copy")}
                data-copied={copiedId === "curl-cmd" ? "true" : undefined}
                data-copy={curlCmd}
                onClick={() => void handleCopy("curl-cmd", curlCmd)}
              >
                {copiedId === "curl-cmd" ? <CheckIcon /> : <CopyIcon />}
                <span className="sr-only">{copiedId === "curl-cmd" ? t("copied") : t("copy")}</span>
              </button>
            </div>
            {!createdKeySecret
              ? renderPromptBlock({
                  id: "agentPromptTemplate",
                  copyId: "agent-prompt-template",
                  label: t("keys.agentPromptTemplateNotice"),
                  value: agentTemplatePrompt,
                  copiedId,
                  t,
                  onCopy: (id, value) => void handleCopy(id, value),
                })
              : null}
          </div>

          <div id="panelLogs" className="tab-panel" hidden={activePanel !== "logs"}>
            <table className="tier-table">
              <thead>
                <tr>
                  <th>{t("log.source")}</th>
                  <th>{t("log.target")}</th>
                  <th>{t("log.credits")}</th>
                  <th>{t("log.retention")}</th>
                </tr>
              </thead>
              <tbody id="ledgerBody">
                {recentLogs.length === 0 ? (
                  <tr>
                    <td colSpan={4}>{t("log.empty")}</td>
                  </tr>
                ) : (
                  recentLogs.map((item) => {
                    const delta =
                      item.creditDelta > 0 ? `+${item.creditDelta}` : String(item.creditDelta);
                    return (
                      <tr key={item.id}>
                        <td>{item.source}</td>
                        <td>
                          {item.platform} {item.quality}
                        </td>
                        <td className="tabular">{delta}</td>
                        <td className="tabular">
                          {formatLogRetention(item.cleanupAt, item.quality, t)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </dialog>
  );
}
