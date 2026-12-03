"use client";

import type { ClipboardEvent, FormEvent, RefObject } from "react";

import { PlatformGlyphIcon, PlatformsRow } from "@/components/platform-icons";
import type { DistillResult } from "@/lib/distill";
import type { I18nKey } from "@/lib/i18n";

interface CommandBarProps {
  value: string;
  parsed: DistillResult | null;
  distilling: boolean;
  probing: boolean;
  stageOpen: boolean;
  errorMessage: string | null;
  inputRef: RefObject<HTMLInputElement | null>;
  turnstileRef: RefObject<HTMLDivElement | null>;
  showTurnstile: boolean;
  t: (key: I18nKey) => string;
  onChange: (raw: string) => void;
  onPaste: (e: ClipboardEvent<HTMLInputElement>) => void;
  onSubmit: (e: FormEvent<HTMLFormElement>) => void;
  onClear: () => void;
  onFocusChange: (focused: boolean) => void;
}

export function CommandBar({
  value,
  parsed,
  distilling,
  probing,
  stageOpen,
  errorMessage,
  inputRef,
  turnstileRef,
  showTurnstile,
  t,
  onChange,
  onPaste,
  onSubmit,
  onClear,
  onFocusChange,
}: CommandBarProps) {
  return (
    <section className="cmd-wrap" aria-label="Video link input">
      <form
        id="pullForm"
        className={distilling ? "cmd-glass distilling" : "cmd-glass"}
        onSubmit={onSubmit}
      >
        <span className="cmd-sweep" aria-hidden="true" />
        <span id="platformGlyph" className="platform-glyph" hidden={!parsed} aria-hidden="true">
          {parsed ? <PlatformGlyphIcon glyph={parsed.glyph} /> : null}
        </span>
        <label className="sr-only" htmlFor="urlInput">
          {t("input.label")}
        </label>
        <input
          ref={inputRef}
          id="urlInput"
          className="cmd-input"
          type="text"
          autoComplete="off"
          spellCheck={false}
          placeholder={t("input.placeholder")}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onPaste={onPaste}
          onFocus={() => onFocusChange(true)}
          onBlur={() => onFocusChange(false)}
        />
        <button
          id="clearBtn"
          className="cmd-clear"
          type="button"
          hidden={!value}
          aria-label={t("input.clear")}
          title={t("input.clear")}
          onClick={onClear}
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
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
          <span className="sr-only">{t("input.clear")}</span>
        </button>
        <button
          id="submitBtn"
          className="cmd-submit"
          type="submit"
          disabled={!parsed || probing}
          aria-busy={probing}
          aria-label={t("input.submit")}
          title={t("input.submit")}
        >
          {probing ? (
            <svg
              className="cmd-submit-spin"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M21 12a9 9 0 1 1-6.22-8.56" />
            </svg>
          ) : (
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M5 12h14M13 6l6 6-6 6" />
            </svg>
          )}
          <span className="sr-only">{t("input.submit")}</span>
        </button>
      </form>

      {errorMessage ? (
        <p id="workspaceError" className="inline-alert" role="alert">
          {errorMessage}
        </p>
      ) : null}

      {showTurnstile ? <div ref={turnstileRef} className="turnstile-slot" /> : null}

      <PlatformsRow hidden={stageOpen} />
    </section>
  );
}
