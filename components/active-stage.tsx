"use client";

import { type CSSProperties, type RefObject, useEffect, useRef } from "react";

import { LockIcon } from "@/components/platform-icons";
import type { FormatOption, JobMode, ProbeResult } from "@/lib/engine/types";
import type { I18nKey, Lang } from "@/lib/i18n";
import { formatTtlText } from "@/lib/i18n";
import type { MaxQuality } from "@/lib/jobs/quota-hook";

export type CtaState = "idle" | "pulling" | "done";

export interface StageErrorState {
  message: string;
  action?: "signin" | "missions";
}

export interface ActiveJobInfo {
  jobId: string;
  jobToken: string;
  expiresAt: string;
  downloadUrl: string | null;
  fileName: string | null;
  fileSizeBytes: number | null;
}

interface ActiveStageProps {
  probe: ProbeResult | null;
  lang: Lang;
  mode: JobMode;
  selectedIdx: number;
  drawerOpen: boolean;
  ctaState: CtaState;
  progressPct: number;
  speedText: string | null;
  justSaved: boolean;
  copiedNotice: boolean;
  thumbFailed: boolean;
  stageError: StageErrorState | null;
  activeJob: ActiveJobInfo | null;
  doneSizeLabel: string;
  maxQuality?: MaxQuality;
  authenticated?: boolean;
  thumbWrapRef: RefObject<HTMLDivElement | null>;
  t: (key: I18nKey) => string;
  onThumbError: () => void;
  onModeChange: (mode: JobMode) => void;
  onToggleDrawer: () => void;
  onCloseDrawer?: () => void;
  onSelectQuality: (idx: number) => void;
  onPullClick: () => void;
  onCopyLink: () => void;
  onDeleteJob: () => void;
  onStageErrorAction: () => void;
}

function sanitizeText(value: string | null | undefined, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "undefined" || trimmed === "null") return fallback;
  return trimmed;
}

function formatPlatformLabel(platform: ProbeResult["platform"]): string {
  switch (platform) {
    case "youtube":
      return "YouTube";
    case "bilibili":
      return "Bilibili";
    case "douyin":
      return "Douyin";
    case "xiaohongshu":
      return "Xiaohongshu";
    case "tiktok":
      return "TikTok";
    case "x":
      return "X";
    case "instagram":
      return "Instagram";
    case "m3u8":
      return "HLS";
    default:
      return "Direct";
  }
}

function isQualityOptionLocked(optionId: FormatOption["id"], maxQuality: MaxQuality): boolean {
  if (optionId === "4k_mp4") return maxQuality !== "4k";
  if (optionId === "1080p_mp4") return maxQuality === "720p";
  return false;
}

export function ActiveStage({
  probe,
  lang,
  mode,
  selectedIdx,
  drawerOpen,
  ctaState,
  progressPct,
  speedText,
  justSaved,
  copiedNotice,
  thumbFailed,
  stageError,
  activeJob,
  doneSizeLabel,
  maxQuality = "4k",
  authenticated = false,
  thumbWrapRef,
  t,
  onThumbError,
  onModeChange,
  onToggleDrawer,
  onCloseDrawer,
  onSelectQuality,
  onPullClick,
  onCopyLink,
  onDeleteJob,
  onStageErrorAction,
}: ActiveStageProps) {
  const qualityAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!drawerOpen || !onCloseDrawer) return;

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        onCloseDrawer();
      }
    };
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (target && qualityAnchorRef.current && !qualityAnchorRef.current.contains(target)) {
        onCloseDrawer();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [drawerOpen, onCloseDrawer]);

  const options: FormatOption[] = probe ? probe.options[mode] : [];
  const selectedOption = options[selectedIdx] ?? options[0] ?? null;

  const safeTitle = sanitizeText(probe?.title, t("stage.untitled"));
  const safeAuthor = sanitizeText(probe?.author, "Cinepull");
  const safeDuration = sanitizeText(probe?.durationLabel, "0:00");

  const sourceLine = selectedOption
    ? `${safeAuthor} · ${selectedOption.size || "—"} · ${selectedOption.cost} ${t("creditsUnit")}`
    : `${safeAuthor} · ${t("stage.noOptions")}`;

  const clampedPct = Math.max(0, Math.min(100, Math.round(progressPct)));
  const progRatio =
    ctaState === "done"
      ? 1
      : ctaState === "pulling"
        ? Math.max(0, Math.min(1, clampedPct / 100))
        : 0;

  let ctaLeftText = t("stage.noOptions");
  if (ctaState === "pulling") {
    ctaLeftText = `${t("cta.pulling")} · ${speedText || t("stage.starting")}`;
  } else if (ctaState === "done") {
    ctaLeftText = justSaved
      ? t("cta.saved")
      : `${t("cta.save")} ${selectedOption?.name ?? ""} · ${doneSizeLabel || selectedOption?.size || "—"}`;
  } else if (selectedOption) {
    ctaLeftText = `${t("cta.download")} ${selectedOption.name}`;
  }

  const expiryDisplay = copiedNotice
    ? t("stage.copied")
    : formatTtlText(lang, activeJob?.expiresAt, ctaState === "done");

  const cleanDescription =
    typeof probe?.description === "string" && probe.description.trim()
      ? probe.description.trim()
      : null;
  const cleanTags = Array.isArray(probe?.tags)
    ? probe.tags.filter((tag) => typeof tag === "string" && tag.trim().length > 0).slice(0, 8)
    : [];
  const cleanPublishedAt =
    typeof probe?.publishedAt === "string" && probe.publishedAt.trim()
      ? probe.publishedAt.trim()
      : null;
  const cleanResolution =
    typeof probe?.resolutionLabel === "string" && probe.resolutionLabel.trim()
      ? probe.resolutionLabel.trim()
      : null;
  const cleanCodecSummary =
    typeof probe?.codecSummary === "string" && probe.codecSummary.trim()
      ? probe.codecSummary.trim()
      : null;
  const cleanPartLabel =
    typeof probe?.partLabel === "string" && probe.partLabel.trim() ? probe.partLabel.trim() : null;
  const isStreamCapped = Boolean(probe?.streamCapped);

  const hasDetails = Boolean(
    probe &&
    (cleanDescription ||
      cleanTags.length > 0 ||
      cleanPublishedAt ||
      cleanResolution ||
      cleanCodecSummary ||
      cleanPartLabel ||
      isStreamCapped ||
      safeTitle.length > 38),
  );

  const metaParts: string[] = [];
  if (probe) {
    metaParts.push(formatPlatformLabel(probe.platform));
    if (cleanPartLabel) metaParts.push(cleanPartLabel);
    if (cleanResolution) metaParts.push(cleanResolution);
    if (cleanCodecSummary) metaParts.push(cleanCodecSummary);
    if (cleanPublishedAt) metaParts.push(cleanPublishedAt);
    if (isStreamCapped) metaParts.push(t("stage.streamCap720p"));
  }

  return (
    <section id="mediaStage" className="stage" hidden={!probe} aria-label="Selected media">
      <div className="stage-main">
        <div className="preview-col stagger-1">
          <div ref={thumbWrapRef} id="thumbWrap" className="thumb-wrap">
            <svg viewBox="0 0 640 360" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
              <defs>
                <linearGradient id="filmBg" x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0%" stopColor="#11121a" />
                  <stop offset="52%" stopColor="#1e2235" />
                  <stop offset="100%" stopColor="#0d0e14" />
                </linearGradient>
                <radialGradient id="silkGlow" cx="64%" cy="44%" r="54%">
                  <stop offset="0%" stopColor="#e8b488" stopOpacity="0.32" />
                  <stop offset="50%" stopColor="#6b84e8" stopOpacity="0.22" />
                  <stop offset="100%" stopColor="#0d0e14" stopOpacity="0" />
                </radialGradient>
              </defs>
              <rect width="640" height="360" fill="url(#filmBg)" />
              <rect width="640" height="360" fill="url(#silkGlow)" />
              <g fill="none">
                <path
                  d="M-40 310 C 120 210, 260 110, 680 140"
                  stroke="#e8b488"
                  strokeOpacity="0.34"
                  strokeWidth="1.5"
                />
                <path
                  d="M-40 335 C 140 245, 290 145, 680 175"
                  stroke="#829bff"
                  strokeOpacity="0.3"
                  strokeWidth="1.25"
                />
                <path
                  d="M-40 270 C 150 170, 310 90, 680 105"
                  stroke="#ffffff"
                  strokeOpacity="0.16"
                  strokeWidth="1"
                />
                <circle
                  cx="408"
                  cy="176"
                  r="88"
                  stroke="#f4f2ed"
                  strokeOpacity="0.2"
                  strokeWidth="1"
                />
                <circle
                  cx="408"
                  cy="176"
                  r="52"
                  fill="#0c0d13"
                  fillOpacity="0.72"
                  stroke="#e8b488"
                  strokeOpacity="0.45"
                  strokeWidth="1.2"
                />
              </g>
            </svg>
            {probe?.thumbnailUrl && !thumbFailed ? (
              <img
                src={probe.thumbnailUrl}
                alt=""
                referrerPolicy="no-referrer"
                className="thumb-img"
                onError={onThumbError}
              />
            ) : null}
            <span id="stageDuration" className="duration-badge tabular">
              {safeDuration}
            </span>
          </div>
        </div>

        <div className="control-col stagger-3">
          <div className="media-head stagger-2">
            <h2 id="stageTitle" className="media-title" title={safeTitle}>
              {safeTitle}
            </h2>
            <p id="stageSource" className="media-source tabular">
              {sourceLine}
            </p>
          </div>

          <div className="stage-bar">
            <div className="mode-tabs" role="tablist" aria-label="Output mode">
              {(["video", "audio", "text"] as const).map((m) => (
                <button
                  key={m}
                  className="mode-tab"
                  type="button"
                  role="tab"
                  data-mode={m}
                  aria-selected={mode === m}
                  onClick={() => onModeChange(m)}
                >
                  {m === "video"
                    ? t("mode.video")
                    : m === "audio"
                      ? t("mode.audio")
                      : t("mode.text")}
                </button>
              ))}
            </div>
            <div ref={qualityAnchorRef} className="quality-anchor">
              <button
                id="qualityToggleBtn"
                className="quality-trigger tabular"
                type="button"
                aria-expanded={drawerOpen}
                aria-controls="qualityDrawer"
                disabled={options.length === 0}
                onClick={onToggleDrawer}
              >
                {selectedOption ? `${selectedOption.name} ▾` : "—"}
              </button>

              <div
                id="qualityDrawer"
                className="quality-drawer"
                hidden={!drawerOpen || options.length === 0}
                role="radiogroup"
                aria-label="Choose quality"
              >
                {options.map((opt, idx) => {
                  const locked = mode === "video" && isQualityOptionLocked(opt.id, maxQuality);
                  const lockHint =
                    opt.id === "4k_mp4" && authenticated ? t("q.unlockStar") : t("q.unlockSignIn");
                  const codecPrefix =
                    typeof opt.codecLabel === "string" && opt.codecLabel.trim()
                      ? `${opt.codecLabel.trim()} · `
                      : "";
                  return (
                    <button
                      key={opt.id}
                      className="q-row"
                      type="button"
                      role="radio"
                      aria-checked={idx === selectedIdx}
                      aria-disabled={locked || undefined}
                      data-locked={locked ? "true" : undefined}
                      data-idx={idx}
                      disabled={locked}
                      onClick={() => onSelectQuality(idx)}
                    >
                      <span className="q-name-wrap">
                        <span>{opt.name}</span>
                        {locked ? <LockIcon /> : null}
                      </span>
                      <span className="q-meta tabular">
                        {codecPrefix}
                        {opt.size || "—"} · {locked ? lockHint : `${opt.cost} ${t("creditsUnit")}`}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <button
            id="pullCta"
            className="sweep-cta"
            type="button"
            data-state={ctaState}
            disabled={!selectedOption}
            style={{ "--prog-ratio": String(progRatio) } as CSSProperties}
            onClick={onPullClick}
          >
            <span className="cta-wash" aria-hidden="true" />
            <span className="cta-content">
              <span id="ctaLeft" className="tabular">
                {ctaLeftText}
              </span>
              <span className="cta-cost tabular" hidden={ctaState !== "idle" || !selectedOption}>
                {selectedOption ? `${selectedOption.cost} ${t("cr")}` : ""}
              </span>
              <span id="ctaRight" className="cta-pct tabular" hidden={ctaState !== "pulling"}>
                {clampedPct}%
              </span>
            </span>
          </button>

          <div className="stage-foot stagger-4" hidden={ctaState === "idle"}>
            <span id="expiryText" className="tabular">
              {expiryDisplay}
            </span>
            <div className="stage-foot-links">
              <button
                id="copyLinkBtn"
                className="stage-icon-btn"
                type="button"
                aria-label={t("stage.copy")}
                title={t("stage.copy")}
                data-copied={copiedNotice ? "true" : undefined}
                onClick={onCopyLink}
              >
                <span className="sr-only">{t("stage.copy")}</span>
                {copiedNotice ? (
                  <svg
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M20 6 9 17l-5-5" />
                  </svg>
                ) : (
                  <svg
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
                    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
                  </svg>
                )}
              </button>
              <button
                id="deleteJobBtn"
                className="stage-icon-btn"
                type="button"
                aria-label={t("stage.delete")}
                title={t("stage.delete")}
                onClick={onDeleteJob}
              >
                <span className="sr-only">{t("stage.delete")}</span>
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 6h18" />
                  <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                  <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                </svg>
              </button>
            </div>
          </div>
        </div>
      </div>

      {stageError ? (
        <div
          id="stageError"
          className={stageError.action ? "inline-alert inline-alert--actionable" : "inline-alert"}
          role="alert"
        >
          <span>{stageError.message}</span>
          {stageError.action ? (
            <button
              id="stageErrorAction"
              type="button"
              className="inline-alert-cta"
              onClick={onStageErrorAction}
            >
              {stageError.action === "signin" ? t("error.ctaSignIn") : t("error.ctaMissions")}
            </button>
          ) : null}
        </div>
      ) : null}

      {hasDetails && probe ? (
        <div className="stage-details stagger-4" aria-label={t("stage.details")}>
          <div className="stage-details-head">
            <div className="stage-meta-line tabular">
              <span>{metaParts.join(" · ")}</span>
              <a
                className="stage-source-link"
                href={probe.canonicalUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("stage.sourceLink")} ↗
              </a>
            </div>
          </div>

          {cleanDescription ? <p className="stage-desc">{cleanDescription}</p> : null}

          {cleanTags.length > 0 ? (
            <div className="stage-tags">
              {cleanTags.map((tag) => (
                <span key={tag} className="stage-tag">
                  #{tag}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
