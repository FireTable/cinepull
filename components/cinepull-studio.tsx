"use client";

import Link from "next/link";
import {
  type ClipboardEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { AccountDialog, type AccountPanel } from "@/components/account-dialog";
import {
  type ActiveJobInfo,
  ActiveStage,
  type CtaState,
  type StageErrorState,
} from "@/components/active-stage";
import { CommandBar } from "@/components/command-bar";
import { LanguageMenu } from "@/components/language-menu";
import { SilkCanvas } from "@/components/silk-canvas";
import {
  consumePendingSignInUrl,
  savePendingSignInUrl,
  startLogtoSignIn,
} from "@/lib/auth/logto-popup";
import type { AccountSummary, ActorLimitsView } from "@/lib/credits/quotas";
import { type DistillResult, distillShareText } from "@/lib/distill";
import {
  type FormatOption,
  formatBytes,
  type JobMode,
  type ProbeResult,
  type TranscriptResult,
} from "@/lib/engine/types";
import {
  type I18nKey,
  LANG_COOKIE_NAME,
  type Lang,
  mapApiErrorToMessage,
  normalizeLang,
  translate,
} from "@/lib/i18n";
import type { JobSseEvent } from "@/lib/jobs/events";
import type { PublicClientConfig } from "@/lib/window-config";

type ProbeApiResponse = ProbeResult & {
  userLimits?: ActorLimitsView;
};

interface TurnstileApi {
  render: (
    container: HTMLElement,
    options: {
      sitekey: string;
      callback?: (token: string) => void;
      "expired-callback"?: () => void;
      "error-callback"?: () => void;
      theme?: "light" | "dark" | "auto";
    },
  ) => string;
  getResponse?: (widgetId?: string) => string | undefined;
  reset?: (widgetId?: string) => void;
  remove?: (widgetId?: string) => void;
}

type TurnstileWindow = Window & {
  turnstile?: TurnstileApi;
  __TURNSTILE_TOKEN__?: string;
};

const THEME_KEY = "cinepull:color-scheme";
const LANG_KEY = "cinepull:lang";

const DEFAULT_CONFIG: PublicClientConfig = {
  publicMode: false,
  deliveryMode: "local",
  providers: { github: false, google: false },
  githubStarRepo: "FireTable/cinepull",
  xHandle: "FireTable",
};

function pickDefaultOptionIndex(
  options: FormatOption[],
  mode: JobMode,
  maxQuality: "720p" | "1080p" | "4k",
): number {
  if (options.length === 0) return 0;
  if (mode !== "video") return 0;
  if (maxQuality === "4k") return 0;
  if (maxQuality === "1080p") {
    const idx = options.findIndex((o) => o.id !== "4k_mp4");
    return idx >= 0 ? idx : 0;
  }
  const idx720 = options.findIndex((o) => o.id === "720p_mp4");
  if (idx720 >= 0) return idx720;
  const fallback = options.findIndex((o) => o.id !== "4k_mp4" && o.id !== "1080p_mp4");
  return fallback >= 0 ? fallback : options.length - 1;
}

function triggerBrowserDownload(url: string, fileName?: string | null) {
  const link = document.createElement("a");
  link.href = url;
  if (fileName) {
    link.download = fileName;
  }
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function triggerBlobDownload(content: string, ext: "md" | "srt", title: string) {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff_-]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "transcript";
  const mime = ext === "srt" ? "application/x-subrip;charset=utf-8" : "text/markdown;charset=utf-8";
  const blob = new Blob([content], { type: mime });
  const objectUrl = URL.createObjectURL(blob);
  triggerBrowserDownload(objectUrl, `${slug}.${ext}`);
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
  return blob.size;
}

export interface CinepullStudioProps {
  initialLang?: Lang;
  initialPublicConfig?: PublicClientConfig;
}

export function CinepullStudio({
  initialLang = "en",
  initialPublicConfig,
}: CinepullStudioProps = {}) {
  const [lang, setLang] = useState<Lang>(initialLang);
  const [publicConfig, setPublicConfig] = useState<PublicClientConfig>(
    initialPublicConfig ?? DEFAULT_CONFIG,
  );
  const [summary, setSummary] = useState<AccountSummary | null>(null);

  const [inputValue, setInputValue] = useState("");
  const [parsed, setParsed] = useState<DistillResult | null>(null);
  const [distilling, setDistilling] = useState(false);
  const [distillPulseKey, setDistillPulseKey] = useState(0);
  const [inputFocused, setInputFocused] = useState(false);

  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<ProbeApiResponse | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [stageError, setStageError] = useState<StageErrorState | null>(null);

  const [mode, setMode] = useState<JobMode>("video");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [ctaState, setCtaState] = useState<CtaState>("idle");
  const [progressPct, setProgressPct] = useState(0);
  const [speedText, setSpeedText] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const [copiedNotice, setCopiedNotice] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  const [activeJob, setActiveJob] = useState<ActiveJobInfo | null>(null);
  const [transcriptResult, setTranscriptResult] = useState<
    (TranscriptResult & { ext: "md" | "srt"; sizeBytes: number }) | null
  >(null);
  const [, setTtlTick] = useState(0);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogPanel, setDialogPanel] = useState<AccountPanel>("missions");

  const inputRef = useRef<HTMLInputElement | null>(null);
  const thumbWrapRef = useRef<HTMLDivElement | null>(null);
  const turnstileRef = useRef<HTMLDivElement | null>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);
  const turnstileTokenRef = useRef<string | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const distillTimerRef = useRef<number | null>(null);
  const activeProbeUrlRef = useRef<string | null>(null);
  const probeSeqRef = useRef(0);
  const probeAbortRef = useRef<AbortController | null>(null);
  const pullInFlightRef = useRef(false);
  const pullSeqRef = useRef(0);
  const pullAbortRef = useRef<AbortController | null>(null);
  const lastNativeInputRef = useRef<Event | null>(null);
  const prevInputValueRef = useRef("");
  const langRef = useRef<Lang>("en");
  const summaryRef = useRef<AccountSummary | null>(null);
  const didInitRef = useRef(false);

  langRef.current = lang;
  summaryRef.current = summary;
  const t = useCallback((key: I18nKey) => translate(lang, key), [lang]);

  const buildStageError = useCallback(
    (code: string | undefined, fallbackMessage?: string): StageErrorState => {
      const isAuth = Boolean(summaryRef.current?.authenticated);
      if (code === "INSUFFICIENT_CREDITS") {
        return {
          message: translate(
            langRef.current,
            isAuth ? "error.insufficientCredits" : "error.insufficientCreditsGuest",
          ),
          action: isAuth ? "missions" : "signin",
        };
      }
      if (code === "QUALITY_NOT_ALLOWED") {
        return {
          message: translate(langRef.current, "error.qualityLocked"),
          action: isAuth ? "missions" : "signin",
        };
      }
      return {
        message: mapApiErrorToMessage(langRef.current, code, fallbackMessage),
      };
    },
    [],
  );

  const updateInputValue = useCallback((next: string) => {
    prevInputValueRef.current = next;
    setInputValue(next);
  }, []);

  const closeJobListeners = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const cancelActivePull = useCallback(() => {
    pullSeqRef.current += 1;
    pullInFlightRef.current = false;
    pullAbortRef.current?.abort();
    pullAbortRef.current = null;
    closeJobListeners();
  }, [closeJobListeners]);

  const refreshSummary = useCallback(async (): Promise<AccountSummary | null> => {
    try {
      const res = await fetch("/api/account/summary", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!res.ok) return null;
      const data = (await res.json()) as AccountSummary;
      setSummary(data);
      return data;
    } catch {
      return null;
    }
  }, []);

  const triggerDistillSweep = useCallback(() => {
    setDistilling(false);
    setDistillPulseKey((k) => k + 1);
    if (distillTimerRef.current !== null) {
      window.clearTimeout(distillTimerRef.current);
    }
    window.requestAnimationFrame(() => {
      setDistilling(true);
      distillTimerRef.current = window.setTimeout(() => {
        setDistilling(false);
      }, 460);
    });
  }, []);

  const readTurnstileToken = useCallback((): string | undefined => {
    if (typeof window === "undefined") return undefined;
    const tw = window as TurnstileWindow;
    if (turnstileTokenRef.current) return turnstileTokenRef.current;
    if (typeof tw.__TURNSTILE_TOKEN__ === "string" && tw.__TURNSTILE_TOKEN__) {
      return tw.__TURNSTILE_TOKEN__;
    }
    if (tw.turnstile && turnstileWidgetIdRef.current) {
      const fromWidget = tw.turnstile.getResponse?.(turnstileWidgetIdRef.current);
      if (fromWidget) return fromWidget;
    }
    const hiddenInput = document.querySelector<HTMLInputElement>(
      'input[name="cf-turnstile-response"]',
    );
    if (hiddenInput?.value) return hiddenInput.value;
    return undefined;
  }, []);

  const resetTurnstileWidget = useCallback(() => {
    turnstileTokenRef.current = null;
    if (typeof window === "undefined") return;
    const tw = window as TurnstileWindow;
    if (tw.turnstile && turnstileWidgetIdRef.current) {
      tw.turnstile.reset?.(turnstileWidgetIdRef.current);
    }
  }, []);

  const probeUrl = useCallback(
    async (cleanUrl: string) => {
      if (activeProbeUrlRef.current === cleanUrl) return;
      probeAbortRef.current?.abort();
      const controller = new AbortController();
      probeAbortRef.current = controller;
      const seq = ++probeSeqRef.current;
      activeProbeUrlRef.current = cleanUrl;
      cancelActivePull();
      setProbing(true);
      setWorkspaceError(null);
      setStageError(null);

      try {
        const token = readTurnstileToken();
        const res = await fetch("/api/probe", {
          method: "POST",
          credentials: "same-origin",
          signal: controller.signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: cleanUrl,
            ...(token ? { turnstileToken: token } : {}),
          }),
        });
        if (controller.signal.aborted || seq !== probeSeqRef.current) return;
        resetTurnstileWidget();

        const body = (await res.json().catch(() => ({}))) as ProbeApiResponse & {
          error?: { code?: string; message?: string };
        };
        if (controller.signal.aborted || seq !== probeSeqRef.current) return;
        if (!res.ok) {
          setProbe(null);
          setWorkspaceError(
            mapApiErrorToMessage(langRef.current, body.error?.code, body.error?.message),
          );
          return;
        }

        const nextMode: JobMode =
          body.options.video.length > 0
            ? "video"
            : body.options.audio.length > 0
              ? "audio"
              : "text";
        const maxQuality = body.userLimits?.maxQuality ?? summary?.maxQuality ?? "4k";
        const nextIdx = pickDefaultOptionIndex(body.options[nextMode], nextMode, maxQuality);

        setProbe(body);
        setMode(nextMode);
        setSelectedIdx(nextIdx);
        setDrawerOpen(false);
        setThumbFailed(false);
        setCtaState("idle");
        setProgressPct(0);
        setSpeedText(null);
        setJustSaved(false);
        setActiveJob(null);
        setTranscriptResult(null);
      } catch {
        if (controller.signal.aborted || seq !== probeSeqRef.current) return;
        setProbe(null);
        setWorkspaceError(translate(langRef.current, "error.generic"));
      } finally {
        if (seq === probeSeqRef.current) {
          activeProbeUrlRef.current = null;
          probeAbortRef.current = null;
          setProbing(false);
        }
      }
    },
    [cancelActivePull, readTurnstileToken, resetTurnstileWidget, summary?.maxQuality],
  );

  // Initial sync with <head> script, fetch summary, and handle ?url= prefill
  useEffect(() => {
    if (didInitRef.current) return;
    didInitRef.current = true;

    const detectedLang = normalizeLang(document.documentElement.lang);
    if (detectedLang !== langRef.current) {
      langRef.current = detectedLang;
      setLang(detectedLang);
    }

    const params = new URLSearchParams(window.location.search);
    const themeParam = params.get("theme");
    let storedTheme: string | null = null;
    try {
      storedTheme = localStorage.getItem(THEME_KEY);
    } catch {
      storedTheme = null;
    }
    const desiredTheme =
      themeParam === "light" || themeParam === "dark"
        ? themeParam
        : storedTheme === "light" || storedTheme === "dark"
          ? storedTheme
          : "light dark";
    let meta = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "color-scheme";
      document.head.prepend(meta);
    }
    if (meta.content !== desiredTheme) {
      meta.content = desiredTheme;
    }

    if (window.__CONFIG__) {
      setPublicConfig(window.__CONFIG__);
    }

    void refreshSummary();

    const urlParam = params.get("url");
    const pendingUrl = consumePendingSignInUrl();
    const initialUrl = urlParam || pendingUrl;
    if (initialUrl) {
      const distilled = distillShareText(initialUrl);
      if (distilled) {
        updateInputValue(distilled.cleanUrl);
        setParsed(distilled);
        if (distilled.hadNoise) {
          triggerDistillSweep();
        }
        void probeUrl(distilled.cleanUrl);
      }
    }
  }, [probeUrl, refreshSummary, triggerDistillSweep, updateInputValue]);

  // Turnstile loader (ONLY when PUBLIC_MODE=true, turnstileSiteKey set, and not authenticated)
  const showTurnstile = Boolean(
    publicConfig.publicMode && publicConfig.turnstileSiteKey && !summary?.authenticated,
  );

  useEffect(() => {
    const removeWidget = () => {
      const widgetId = turnstileWidgetIdRef.current;
      turnstileWidgetIdRef.current = null;
      turnstileTokenRef.current = null;
      if (widgetId && typeof window !== "undefined") {
        const tw = window as TurnstileWindow;
        try {
          tw.turnstile?.remove?.(widgetId);
        } catch {
          // Ignore Turnstile teardown errors if container already unmounted
        }
      }
    };

    if (!showTurnstile || !publicConfig.turnstileSiteKey) {
      removeWidget();
      return;
    }
    const siteKey = publicConfig.turnstileSiteKey;
    const container = turnstileRef.current;
    if (!container) return;

    let cancelled = false;

    const renderWidget = () => {
      if (cancelled) return;
      const tw = window as TurnstileWindow;
      if (!tw.turnstile || turnstileWidgetIdRef.current) return;
      turnstileWidgetIdRef.current = tw.turnstile.render(container, {
        sitekey: siteKey,
        theme: "auto",
        callback: (token) => {
          turnstileTokenRef.current = token;
        },
        "expired-callback": () => {
          turnstileTokenRef.current = null;
        },
        "error-callback": () => {
          turnstileTokenRef.current = null;
        },
      });
    };

    const tw = window as TurnstileWindow;
    if (tw.turnstile) {
      renderWidget();
      return () => {
        cancelled = true;
        removeWidget();
      };
    }

    const existing = document.querySelector<HTMLScriptElement>(
      'script[data-cinepull-turnstile="true"]',
    );
    if (existing) {
      existing.addEventListener("load", renderWidget);
      return () => {
        cancelled = true;
        existing.removeEventListener("load", renderWidget);
        removeWidget();
      };
    }

    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.dataset.cinepullTurnstile = "true";
    script.addEventListener("load", renderWidget);
    document.head.appendChild(script);

    return () => {
      cancelled = true;
      script.removeEventListener("load", renderWidget);
      removeWidget();
    };
  }, [publicConfig.turnstileSiteKey, showTurnstile]);

  // Track native input events on #urlInput before React's delegated onChange runs
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const onNativeInput = (event: Event) => {
      lastNativeInputRef.current = event;
    };
    el.addEventListener("input", onNativeInput);
    return () => {
      el.removeEventListener("input", onNativeInput);
    };
  }, []);

  // Global window paste, pointer parallax, and cross-tab storage sync
  useEffect(() => {
    const onWindowPaste = (e: globalThis.ClipboardEvent) => {
      const activeEl = document.activeElement;
      if (activeEl === inputRef.current) return;
      const dlg = document.getElementById("accountDialog");
      if (dlg instanceof HTMLDialogElement && dlg.open) return;
      if (
        activeEl instanceof HTMLInputElement ||
        activeEl instanceof HTMLTextAreaElement ||
        (activeEl instanceof HTMLElement && activeEl.isContentEditable)
      ) {
        return;
      }

      const text = e.clipboardData?.getData("text");
      if (!text) return;
      const distilled = distillShareText(text);
      if (!distilled) return;

      e.preventDefault();
      updateInputValue(distilled.cleanUrl);
      setParsed(distilled);
      if (distilled.hadNoise) {
        triggerDistillSweep();
      }
      void probeUrl(distilled.cleanUrl);
    };

    const onPointerMove = (e: PointerEvent) => {
      const wrap = thumbWrapRef.current;
      if (!wrap) return;
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (w <= 0 || h <= 0) return;
      const nx = (e.clientX / w - 0.5) * 2;
      const ny = (e.clientY / h - 0.5) * 2;
      wrap.style.setProperty("--px", `${(nx * 6).toFixed(1)}px`);
      wrap.style.setProperty("--py", `${(ny * 4).toFixed(1)}px`);
    };

    const onStorage = (e: StorageEvent) => {
      if (e.key === THEME_KEY) {
        let meta = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
        if (!meta) {
          meta = document.createElement("meta");
          meta.name = "color-scheme";
          document.head.prepend(meta);
        }
        meta.content = e.newValue === "light" || e.newValue === "dark" ? e.newValue : "light dark";
      } else if (e.key === LANG_KEY) {
        const nextLang = normalizeLang(e.newValue);
        document.documentElement.lang = nextLang;
        setLang(nextLang);
      }
    };

    window.addEventListener("paste", onWindowPaste);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("storage", onStorage);

    return () => {
      window.removeEventListener("paste", onWindowPaste);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("storage", onStorage);
    };
  }, [probeUrl, triggerDistillSweep, updateInputValue]);

  // Live TTL countdown refresh while stage is open with a job
  useEffect(() => {
    if (!activeJob?.expiresAt) return;
    const timer = window.setInterval(() => {
      setTtlTick((n) => n + 1);
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [activeJob?.expiresAt]);

  useEffect(() => {
    return () => {
      probeAbortRef.current?.abort();
      cancelActivePull();
      if (distillTimerRef.current !== null) {
        window.clearTimeout(distillTimerRef.current);
      }
    };
  }, [cancelActivePull]);

  useEffect(() => {
    if (summary?.authenticated) {
      setStageError((prev) => (prev?.action === "signin" ? null : prev));
    }
  }, [summary?.authenticated]);

  const handleThemeToggle = () => {
    let meta = document.querySelector('meta[name="color-scheme"]') as HTMLMetaElement | null;
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "color-scheme";
      meta.content = "light dark";
      document.head.prepend(meta);
    }
    const darkMql = window.matchMedia("(prefers-color-scheme: dark)");
    const currentResolved =
      meta.content === "light" || meta.content === "dark"
        ? meta.content
        : darkMql.matches
          ? "dark"
          : "light";
    const target = currentResolved === "dark" ? "light" : "dark";
    const sys = darkMql.matches ? "dark" : "light";

    try {
      if (target === sys) {
        localStorage.removeItem(THEME_KEY);
        meta.content = "light dark";
      } else {
        localStorage.setItem(THEME_KEY, target);
        meta.content = target;
      }
    } catch {
      meta.content = target === sys ? "light dark" : target;
    }
  };

  const handleLangSelect = (next: Lang) => {
    document.documentElement.lang = next;
    try {
      localStorage.setItem(LANG_KEY, next);
      document.cookie = `${LANG_COOKIE_NAME}=${encodeURIComponent(next)}; path=/; max-age=31536000; samesite=lax`;
    } catch {
      // Ignore storage failures
    }
    setLang(next);
  };

  const handleInputChange = (raw: string) => {
    setWorkspaceError(null);
    const nativeEvent = lastNativeInputRef.current;
    lastNativeInputRef.current = null;
    const prevValue = prevInputValueRef.current;

    const distilled = distillShareText(raw);
    setParsed(distilled);

    if (!raw.trim()) {
      updateInputValue("");
      return;
    }

    const isInteractiveTyping =
      typeof InputEvent !== "undefined" &&
      nativeEvent instanceof InputEvent &&
      ((nativeEvent.inputType === "insertText" &&
        typeof nativeEvent.data === "string" &&
        nativeEvent.data.length <= 2) ||
        (nativeEvent.inputType.startsWith("delete") &&
          Math.abs(raw.length - prevValue.length) <= 2));

    if (isInteractiveTyping) {
      updateInputValue(raw);
      return;
    }

    let hasDottedHost = false;
    if (distilled && distilled.hadNoise) {
      try {
        hasDottedHost = new URL(distilled.cleanUrl).hostname.includes(".");
      } catch {
        hasDottedHost = false;
      }
    }

    if (distilled && distilled.hadNoise && hasDottedHost) {
      updateInputValue(distilled.cleanUrl);
      triggerDistillSweep();
    } else {
      updateInputValue(raw);
    }
  };

  const handleInputPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData?.getData("text") ?? "";
    const distilled = distillShareText(text);
    if (!distilled) return;

    e.preventDefault();
    setWorkspaceError(null);
    updateInputValue(distilled.cleanUrl);
    setParsed(distilled);
    if (distilled.hadNoise) {
      triggerDistillSweep();
    }
    void probeUrl(distilled.cleanUrl);
  };

  const handleFormSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const distilled = distillShareText(inputValue);
    if (!distilled) return;
    updateInputValue(distilled.cleanUrl);
    setParsed(distilled);
    if (distilled.hadNoise) {
      triggerDistillSweep();
    }
    void probeUrl(distilled.cleanUrl);
  };

  const resetStageToIdle = useCallback(() => {
    probeAbortRef.current?.abort();
    probeAbortRef.current = null;
    probeSeqRef.current += 1;
    activeProbeUrlRef.current = null;
    setProbing(false);
    cancelActivePull();
    updateInputValue("");
    setParsed(null);
    setProbe(null);
    setWorkspaceError(null);
    setStageError(null);
    setDistilling(false);
    setDrawerOpen(false);
    setCtaState("idle");
    setProgressPct(0);
    setSpeedText(null);
    setJustSaved(false);
    setCopiedNotice(false);
    setActiveJob(null);
    setTranscriptResult(null);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  }, [cancelActivePull, updateInputValue]);

  const handleModeChange = (nextMode: JobMode) => {
    if (!probe) return;
    cancelActivePull();
    const maxQuality = probe.userLimits?.maxQuality ?? summary?.maxQuality ?? "4k";
    const nextIdx = pickDefaultOptionIndex(probe.options[nextMode], nextMode, maxQuality);
    setMode(nextMode);
    setSelectedIdx(nextIdx);
    setDrawerOpen(false);
    setStageError(null);
    setCtaState("idle");
    setProgressPct(0);
    setSpeedText(null);
    setJustSaved(false);
    setActiveJob(null);
    setTranscriptResult(null);
  };

  const handleSelectQuality = (idx: number) => {
    cancelActivePull();
    setSelectedIdx(idx);
    setDrawerOpen(false);
    setStageError(null);
    setCtaState("idle");
    setProgressPct(0);
    setSpeedText(null);
    setJustSaved(false);
    setActiveJob(null);
    setTranscriptResult(null);
  };

  const pollJobStatusOnce = useCallback(
    async (jobId: string, jobToken: string, expectedSeq?: number): Promise<boolean> => {
      try {
        if (expectedSeq !== undefined && expectedSeq !== pullSeqRef.current) return true;
        const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
          credentials: "same-origin",
          cache: "no-store",
          headers: jobToken ? { "x-cinepull-job-token": jobToken } : {},
        });
        if (expectedSeq !== undefined && expectedSeq !== pullSeqRef.current) return true;
        if (!res.ok) return false;
        const data = (await res.json()) as {
          status: string;
          progressPct?: number;
          speedText?: string | null;
          downloadUrl?: string | null;
          expiresAt?: string;
          fileName?: string | null;
          fileSizeBytes?: number | null;
          errorCode?: string | null;
          errorMessage?: string | null;
        };
        if (expectedSeq !== undefined && expectedSeq !== pullSeqRef.current) return true;

        if (data.status === "completed" && data.downloadUrl) {
          closeJobListeners();
          pullInFlightRef.current = false;
          setProgressPct(100);
          setCtaState("done");
          setActiveJob((prev) => ({
            jobId,
            jobToken,
            expiresAt: data.expiresAt ?? prev?.expiresAt ?? "",
            downloadUrl: data.downloadUrl ?? null,
            fileName: data.fileName ?? prev?.fileName ?? null,
            fileSizeBytes: data.fileSizeBytes ?? prev?.fileSizeBytes ?? null,
          }));
          void refreshSummary();
          return true;
        }

        if (data.status === "failed" || data.status === "deleted" || data.status === "expired") {
          closeJobListeners();
          pullInFlightRef.current = false;
          setCtaState("idle");
          setProgressPct(0);
          setSpeedText(null);
          setStageError(
            buildStageError(data.errorCode ?? undefined, data.errorMessage ?? undefined),
          );
          void refreshSummary();
          return true;
        }

        if (typeof data.progressPct === "number") {
          const nextPct = data.progressPct;
          setProgressPct((prev) => Math.max(prev, nextPct));
        }
        if (data.speedText) {
          setSpeedText(data.speedText);
        }
      } catch {
        // Ignore transient poll errors
      }
      return false;
    },
    [buildStageError, closeJobListeners, refreshSummary],
  );

  const handlePullClick = async () => {
    if (!probe) return;

    const options = probe.options[mode];
    const opt = options[selectedIdx] ?? options[0];
    if (!opt) return;

    if (ctaState === "done") {
      if (mode === "text" && transcriptResult) {
        const content =
          transcriptResult.ext === "srt" && transcriptResult.srt
            ? transcriptResult.srt
            : transcriptResult.markdown;
        triggerBlobDownload(content, transcriptResult.ext, transcriptResult.title);
      } else if (activeJob?.downloadUrl) {
        triggerBrowserDownload(activeJob.downloadUrl, activeJob.fileName);
      }
      setJustSaved(true);
      window.setTimeout(() => setJustSaved(false), 1400);
      return;
    }

    if (ctaState === "pulling" || pullInFlightRef.current) return;

    pullInFlightRef.current = true;
    const seq = ++pullSeqRef.current;
    pullAbortRef.current?.abort();
    const controller = new AbortController();
    pullAbortRef.current = controller;

    setStageError(null);
    setJustSaved(false);
    const token = readTurnstileToken();

    if (mode === "text") {
      const ext: "md" | "srt" = opt.id === "srt" ? "srt" : "md";
      setCtaState("pulling");
      setProgressPct(28);
      setSpeedText(ext === "srt" ? "SRT" : "Markdown");

      try {
        const res = await fetch("/api/transcript", {
          method: "POST",
          credentials: "same-origin",
          signal: controller.signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: probe.cleanUrl,
            format: ext,
            source: "web",
            ...(token ? { turnstileToken: token } : {}),
          }),
        });
        if (controller.signal.aborted || seq !== pullSeqRef.current) return;
        resetTurnstileWidget();

        const body = (await res.json().catch(() => ({}))) as TranscriptResult & {
          error?: { code?: string; message?: string };
        };
        if (controller.signal.aborted || seq !== pullSeqRef.current) return;
        if (!res.ok) {
          setCtaState("idle");
          setProgressPct(0);
          setSpeedText(null);
          setStageError(buildStageError(body.error?.code, body.error?.message));
          if (
            body.error?.code === "INSUFFICIENT_CREDITS" ||
            body.error?.code === "QUALITY_NOT_ALLOWED"
          ) {
            void refreshSummary();
          }
          return;
        }

        const content = ext === "srt" && body.srt ? body.srt : body.markdown;
        const sizeBytes = triggerBlobDownload(content, ext, body.title || probe.title);
        setTranscriptResult({ ...body, ext, sizeBytes });
        setProgressPct(100);
        setCtaState("done");
        void refreshSummary();
      } catch {
        if (controller.signal.aborted || seq !== pullSeqRef.current) return;
        setCtaState("idle");
        setProgressPct(0);
        setSpeedText(null);
        setStageError({ message: translate(langRef.current, "error.generic") });
      } finally {
        if (seq === pullSeqRef.current) {
          pullInFlightRef.current = false;
          if (pullAbortRef.current === controller) pullAbortRef.current = null;
        }
      }
      return;
    }

    // Video or Audio job
    setCtaState("pulling");
    setProgressPct(2);
    setSpeedText(null);

    try {
      const res = await fetch("/api/jobs", {
        method: "POST",
        credentials: "same-origin",
        signal: controller.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: probe.cleanUrl,
          mode,
          quality: opt.id,
          source: "web",
          ...(token ? { turnstileToken: token } : {}),
        }),
      });
      if (controller.signal.aborted || seq !== pullSeqRef.current) return;
      resetTurnstileWidget();

      const body = (await res.json().catch(() => ({}))) as {
        jobId?: string;
        status?: string;
        expiresAt?: string;
        jobToken?: string;
        downloadUrl?: string;
        cacheHit?: boolean;
        error?: { code?: string; message?: string };
      };
      if (controller.signal.aborted || seq !== pullSeqRef.current) return;

      if (!res.ok || !body.jobId) {
        pullInFlightRef.current = false;
        if (pullAbortRef.current === controller) pullAbortRef.current = null;
        setCtaState("idle");
        setProgressPct(0);
        setSpeedText(null);
        setStageError(buildStageError(body.error?.code, body.error?.message));
        if (
          body.error?.code === "INSUFFICIENT_CREDITS" ||
          body.error?.code === "QUALITY_NOT_ALLOWED"
        ) {
          void refreshSummary();
        }
        return;
      }

      const jobId = body.jobId;
      const jobToken = body.jobToken ?? "";
      const expiresAt = body.expiresAt ?? "";

      if (res.status === 200 && body.status === "completed" && body.downloadUrl) {
        pullInFlightRef.current = false;
        if (pullAbortRef.current === controller) pullAbortRef.current = null;
        setActiveJob({
          jobId,
          jobToken,
          expiresAt,
          downloadUrl: body.downloadUrl,
          fileName: null,
          fileSizeBytes: null,
        });
        setProgressPct(100);
        setCtaState("done");
        if (!opt.size || opt.size === "—") {
          void pollJobStatusOnce(jobId, jobToken, seq);
        } else {
          void refreshSummary();
        }
        return;
      }

      setActiveJob({
        jobId,
        jobToken,
        expiresAt,
        downloadUrl: null,
        fileName: null,
        fileSizeBytes: null,
      });

      const sseUrl = `/api/jobs/${encodeURIComponent(jobId)}/events${
        jobToken ? `?jobToken=${encodeURIComponent(jobToken)}` : ""
      }`;
      const es = new EventSource(sseUrl, { withCredentials: true });
      eventSourceRef.current = es;

      const handleProgressFrame = (raw: MessageEvent<string>) => {
        if (seq !== pullSeqRef.current) {
          es.close();
          return;
        }
        try {
          const ev = JSON.parse(raw.data) as JobSseEvent;
          if (typeof ev.progressPct === "number") {
            const nextPct = ev.progressPct;
            setProgressPct((prev) => Math.max(prev, nextPct));
          }
          if (ev.speedText) {
            setSpeedText(ev.speedText);
          }
        } catch {
          // Ignore malformed SSE payload
        }
      };

      es.addEventListener("status", handleProgressFrame as EventListener);
      es.addEventListener("progress", handleProgressFrame as EventListener);

      es.addEventListener("completed", ((raw: MessageEvent<string>) => {
        es.close();
        if (eventSourceRef.current === es) eventSourceRef.current = null;
        if (seq !== pullSeqRef.current) return;
        pullInFlightRef.current = false;
        if (pullAbortRef.current === controller) pullAbortRef.current = null;
        try {
          const ev = JSON.parse(raw.data) as JobSseEvent;
          setActiveJob({
            jobId,
            jobToken,
            expiresAt: ev.expiresAt ?? expiresAt,
            downloadUrl: ev.downloadUrl ?? null,
            fileName: ev.fileName ?? null,
            fileSizeBytes: ev.fileSizeBytes ?? null,
          });
        } catch {
          // Handled via poll fallback if needed
        }
        setProgressPct(100);
        setCtaState("done");
        void refreshSummary();
      }) as EventListener);

      es.addEventListener("failed", ((raw: MessageEvent<string>) => {
        es.close();
        if (eventSourceRef.current === es) eventSourceRef.current = null;
        if (seq !== pullSeqRef.current) return;
        pullInFlightRef.current = false;
        if (pullAbortRef.current === controller) pullAbortRef.current = null;
        let code: string | undefined;
        let msg: string | undefined;
        try {
          const ev = JSON.parse(raw.data) as JobSseEvent;
          code = ev.errorCode ?? undefined;
          msg = ev.errorMessage ?? undefined;
        } catch {
          // Ignore parse errors
        }
        setCtaState("idle");
        setProgressPct(0);
        setSpeedText(null);
        setStageError(buildStageError(code, msg));
        void refreshSummary();
      }) as EventListener);

      es.onerror = () => {
        if (seq !== pullSeqRef.current) {
          es.close();
          return;
        }
        void (async () => {
          const settled = await pollJobStatusOnce(jobId, jobToken, seq);
          if (seq !== pullSeqRef.current) return;
          if (!settled && es.readyState === EventSource.CLOSED) {
            if (pollTimerRef.current !== null) {
              window.clearTimeout(pollTimerRef.current);
              pollTimerRef.current = null;
            }
            pollTimerRef.current = window.setTimeout(async function repeat() {
              if (seq !== pullSeqRef.current) return;
              const done = await pollJobStatusOnce(jobId, jobToken, seq);
              if (!done && seq === pullSeqRef.current) {
                pollTimerRef.current = window.setTimeout(repeat, 1200);
              }
            }, 1000);
          }
        })();
      };
    } catch {
      if (controller.signal.aborted || seq !== pullSeqRef.current) return;
      pullInFlightRef.current = false;
      if (pullAbortRef.current === controller) pullAbortRef.current = null;
      setCtaState("idle");
      setProgressPct(0);
      setSpeedText(null);
      setStageError({ message: translate(langRef.current, "error.generic") });
    }
  };

  const handleCopyLink = async () => {
    if (!probe) return;
    let copyValue = probe.cleanUrl;
    if (mode === "text" && transcriptResult) {
      copyValue =
        transcriptResult.ext === "srt" && transcriptResult.srt
          ? transcriptResult.srt
          : transcriptResult.markdown;
    } else if (activeJob?.downloadUrl) {
      copyValue = new URL(activeJob.downloadUrl, window.location.origin).toString();
    }

    try {
      await navigator.clipboard.writeText(copyValue);
    } catch {
      // Clipboard may be blocked in automated browsers
    }
    setCopiedNotice(true);
    window.setTimeout(() => setCopiedNotice(false), 1400);
  };

  const handleDeleteJob = async () => {
    const jobToDelete = activeJob;
    cancelActivePull();
    if (jobToDelete?.jobId) {
      try {
        await fetch(`/api/jobs/${encodeURIComponent(jobToDelete.jobId)}`, {
          method: "DELETE",
          credentials: "same-origin",
          headers: jobToDelete.jobToken ? { "x-cinepull-job-token": jobToDelete.jobToken } : {},
        });
      } catch {
        // Best-effort server delete before resetting UI
      }
    }
    resetStageToIdle();
  };

  const openAccountModal = (panel: AccountPanel) => {
    setDialogPanel(panel);
    setDialogOpen(true);
    void refreshSummary();
  };

  const savePendingDraft = () => {
    savePendingSignInUrl(inputValue.trim() || probe?.cleanUrl || "");
  };

  const handleAuthNavClick = async () => {
    if (!publicConfig.providers?.logto || summary?.authenticated) {
      openAccountModal("missions");
      return;
    }
    if (summary === null) {
      const fresh = await refreshSummary();
      if (fresh?.authenticated) {
        openAccountModal("missions");
        return;
      }
    }
    savePendingDraft();
    startLogtoSignIn("email", `${window.location.pathname}${window.location.search}`, "redirect");
  };

  const handleStageErrorAction = () => {
    if (
      stageError?.action === "signin" &&
      publicConfig.providers?.logto &&
      !summary?.authenticated
    ) {
      savePendingDraft();
      startLogtoSignIn("email", `${window.location.pathname}${window.location.search}`, "redirect");
      return;
    }
    openAccountModal("missions");
  };

  const currentOptions = probe ? probe.options[mode] : [];
  const selectedOption = currentOptions[selectedIdx] ?? currentOptions[0] ?? null;

  let doneSizeLabel = selectedOption?.size ?? "—";
  if (mode === "text" && transcriptResult) {
    doneSizeLabel = formatBytes(transcriptResult.sizeBytes);
  } else if (activeJob?.fileSizeBytes) {
    doneSizeLabel = formatBytes(activeJob.fileSizeBytes);
  }

  let authNavLabel = t("nav.signIn");
  if (summary?.authenticated) {
    const rawHandle = summary.user?.name || summary.user?.email?.split("@")[0] || "user";
    const handle = rawHandle.startsWith("@") ? rawHandle : `@${rawHandle}`;
    const remainingText =
      summary.totalRemaining === null ? "∞" : `${summary.totalRemaining} ${t("cr")}`;
    authNavLabel = `${handle} · ${remainingText}`;
  }

  const githubRepoHref = `https://github.com/${publicConfig.githubStarRepo}`;

  return (
    <>
      <SilkCanvas
        focusActive={inputFocused}
        pulling={ctaState === "pulling"}
        distillPulseKey={distillPulseKey}
      />

      <div className="shell">
        <header className="topbar">
          <Link className="brand" href="/">
            Cinepull
          </Link>
          <nav className="nav-actions" aria-label="Workspace controls">
            <button
              id="agentNavBtn"
              className="nav-icon-btn"
              type="button"
              aria-label={t("nav.agent")}
              title={t("nav.agent")}
              onClick={() => openAccountModal("agent")}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 7V3.5M9.5 3.5h5" />
                <rect x="4" y="7" width="16" height="12" rx="3.5" />
                <path d="M2 13h2M20 13h2" />
                <circle cx="9.5" cy="12.5" r="0.9" fill="currentColor" stroke="none" />
                <circle cx="14.5" cy="12.5" r="0.9" fill="currentColor" stroke="none" />
              </svg>
              <span className="sr-only">{t("nav.agent")}</span>
            </button>
            <LanguageMenu lang={lang} t={t} onSelectLang={handleLangSelect} />
            <button
              id="themeToggle"
              className="nav-icon-btn theme-btn"
              type="button"
              onClick={handleThemeToggle}
            >
              <span className="icon-light">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="4" />
                  <path d="M12 2.5v2M12 19.5v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2.5 12h2M19.5 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
                </svg>
                <span className="sr-only">{t("nav.switchToLight")}</span>
              </span>
              <span className="icon-dark">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M20.5 14.5A8.5 8.5 0 0 1 9.5 3.5a8.5 8.5 0 1 0 11 11Z" />
                </svg>
                <span className="sr-only">{t("nav.switchToDark")}</span>
              </span>
            </button>
            <button
              id="authNavBtn"
              className="nav-icon-btn"
              type="button"
              data-authenticated={summary?.authenticated ? "true" : undefined}
              aria-label={authNavLabel}
              title={authNavLabel}
              onClick={() => void handleAuthNavClick()}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="8.5" r="3.5" />
                <path d="M5 19.5a7 7 0 0 1 14 0" />
              </svg>
              <span className="sr-only">{authNavLabel}</span>
            </button>
          </nav>
        </header>

        <main id="workspace" className="workspace" data-active={probe ? "true" : "false"}>
          <div className="hero-head">
            <h1>{t("hero.title")}</h1>
            <p className="subtitle">{t("hero.subtitle")}</p>
          </div>

          <CommandBar
            value={inputValue}
            parsed={parsed}
            distilling={distilling}
            probing={probing}
            stageOpen={Boolean(probe)}
            errorMessage={workspaceError}
            inputRef={inputRef}
            turnstileRef={turnstileRef}
            showTurnstile={showTurnstile}
            t={t}
            onChange={handleInputChange}
            onPaste={handleInputPaste}
            onSubmit={handleFormSubmit}
            onClear={resetStageToIdle}
            onFocusChange={setInputFocused}
          />

          <ActiveStage
            probe={probe}
            lang={lang}
            mode={mode}
            selectedIdx={selectedIdx}
            drawerOpen={drawerOpen}
            ctaState={ctaState}
            progressPct={progressPct}
            speedText={speedText}
            justSaved={justSaved}
            copiedNotice={copiedNotice}
            thumbFailed={thumbFailed}
            stageError={stageError}
            activeJob={activeJob}
            doneSizeLabel={doneSizeLabel}
            thumbWrapRef={thumbWrapRef}
            t={t}
            onThumbError={() => setThumbFailed(true)}
            onModeChange={handleModeChange}
            onToggleDrawer={() => setDrawerOpen((o) => !o)}
            onCloseDrawer={() => setDrawerOpen(false)}
            onSelectQuality={handleSelectQuality}
            onPullClick={() => void handlePullClick()}
            onCopyLink={() => void handleCopyLink()}
            onDeleteJob={() => void handleDeleteJob()}
            onStageErrorAction={handleStageErrorAction}
          />
        </main>

        <footer className="site-footer">
          <div className="footer-links">
            <a href={githubRepoHref} target="_blank" rel="noopener noreferrer">
              GitHub
            </a>
            <a
              href="#agent"
              id="footerAgentLink"
              onClick={(e) => {
                e.preventDefault();
                openAccountModal("agent");
              }}
            >
              {t("footer.skill")}
            </a>
            <Link href="/agent-skill">Agent Skill</Link>
            <a href="/llms.txt">llms.txt</a>
          </div>
          <span>{t("footer.note")}</span>
        </footer>
      </div>

      <AccountDialog
        open={dialogOpen}
        activePanel={dialogPanel}
        summary={summary}
        publicConfig={publicConfig}
        t={t}
        onClose={() => setDialogOpen(false)}
        onPanelChange={setDialogPanel}
        onRefreshSummary={refreshSummary}
        onBeforeRedirect={savePendingDraft}
      />
    </>
  );
}
