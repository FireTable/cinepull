"use client";

import type { PlatformGlyph } from "@/lib/distill";

export function PlatformGlyphIcon({ glyph }: { glyph: PlatformGlyph }) {
  switch (glyph) {
    case "youtube":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M21.6 7.2a2.7 2.7 0 0 0-1.9-1.9C18 4.8 12 4.8 12 4.8s-6 0-7.7.5A2.7 2.7 0 0 0 2.4 7.2 28 28 0 0 0 2 12a28 28 0 0 0 .4 4.8 2.7 2.7 0 0 0 1.9 1.9c1.7.5 7.7.5 7.7.5s6 0 7.7-.5a2.7 2.7 0 0 0 1.9-1.9A28 28 0 0 0 22 12a28 28 0 0 0-.4-4.8ZM10 15.2V8.8l5.5 3.2-5.5 3.2Z" />
        </svg>
      );
    case "bilibili":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m7 4 3 3M17 4l-3 3" />
          <rect x="3" y="7" width="18" height="12" rx="3.2" />
          <path d="M8.5 12v2M15.5 12v2" />
        </svg>
      );
    case "douyin":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M16.6 5.8A4.8 4.8 0 0 1 15.3 2.5h-3v12.8a2.7 2.7 0 1 1-1.9-2.6V9.6a5.8 5.8 0 1 0 4.9 5.7V8.9a7.7 7.7 0 0 0 4.5 1.4V7.3a4.7 4.7 0 0 1-3.2-1.5Z" />
        </svg>
      );
    case "x":
      return (
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M18.2 3h3l-6.6 7.5L22.3 21h-6l-4.7-6.2L6.2 21h-3l7-8L2.7 3h6.2l4.2 5.6L18.2 3Zm-1 16.2h1.7L8 4.7H6.2l11 14.5Z" />
        </svg>
      );
    case "instagram":
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" />
          <circle cx="12" cy="12" r="4" />
          <circle cx="17.2" cy="6.8" r="0.9" fill="currentColor" stroke="none" />
        </svg>
      );
    case "link":
    default:
      return (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M4 18a10 10 0 0 1 16 0" />
          <path d="M7.5 18a6.5 6.5 0 0 1 9 0" />
          <circle cx="12" cy="18" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      );
  }
}

export function PlatformsRow({ hidden }: { hidden: boolean }) {
  return (
    <div
      id="platformsRow"
      className="platforms-row"
      hidden={hidden}
      aria-label="Supports YouTube, Bilibili, Douyin, X, Instagram, and HLS streams"
    >
      <PlatformGlyphIcon glyph="youtube" />
      <PlatformGlyphIcon glyph="bilibili" />
      <PlatformGlyphIcon glyph="douyin" />
      <PlatformGlyphIcon glyph="x" />
      <PlatformGlyphIcon glyph="instagram" />
      <PlatformGlyphIcon glyph="link" />
    </div>
  );
}

/** Monochrome FireTable emblem for the unified Logto sign-in CTA. */
export function FireTableMark() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12.6 2.2c.4 2.4-.5 4.4-2.1 5.9-1.2 1.1-1.9 2.3-1.9 3.7 0 1.4.8 2.5 2.1 3 .2-1.5 1.1-2.6 2.5-3.4.2 1.6.9 2.7 2 3.5.7.5 1.3 1.3 1.3 2.3 0 2.6-2.1 4.6-4.8 4.6-3.1 0-5.4-2.3-5.4-5.6 0-3.1 1.8-5.8 3.9-8 1.3-1.4 2.2-3.1 2.4-6Z" />
    </svg>
  );
}
