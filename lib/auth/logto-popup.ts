"use client";

import {
  buildLogtoStartPath,
  FIRETABLE_AUTH_CHANNEL,
  type FiretableAuthMessage,
  isFiretableAuthMessage,
  type LogtoDisplay,
  type LogtoSignInMethod,
} from "@/lib/auth/logto";

const POPUP_NAME = "firetable-auth";
const POPUP_WIDTH = 460;
const POPUP_HEIGHT = 640;
const PENDING_URL_KEY = "cinepull:pending-url";

/** Persists an in-progress Studio URL across a full-page SSO redirect. */
export function savePendingSignInUrl(value: string): void {
  const trimmed = value.trim();
  if (!trimmed || typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(PENDING_URL_KEY, trimmed);
  } catch {
    // Storage may be unavailable in restricted contexts
  }
}

/** Reads and clears any Studio URL saved prior to an SSO redirect. */
export function consumePendingSignInUrl(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.sessionStorage.getItem(PENDING_URL_KEY);
    if (value) {
      window.sessionStorage.removeItem(PENDING_URL_KEY);
      return value;
    }
    return null;
  } catch {
    return null;
  }
}

/** Small touch screens get a full-page redirect instead of a popup. */
function prefersRedirect(): boolean {
  try {
    return (
      window.matchMedia("(pointer: coarse)").matches ||
      window.innerWidth < POPUP_WIDTH + 80 ||
      typeof BroadcastChannel === "undefined"
    );
  } catch {
    return true;
  }
}

function centeredPopupFeatures(): string {
  const outerLeft = window.screenX ?? 0;
  const outerTop = window.screenY ?? 0;
  const outerWidth = window.outerWidth || window.innerWidth;
  const outerHeight = window.outerHeight || window.innerHeight;
  const left = Math.max(0, Math.round(outerLeft + (outerWidth - POPUP_WIDTH) / 2));
  const top = Math.max(0, Math.round(outerTop + (outerHeight - POPUP_HEIGHT) / 2));
  return `popup=yes,width=${POPUP_WIDTH},height=${POPUP_HEIGHT},left=${left},top=${top}`;
}

/**
 * Starts FireTable ID (Logto) sign-in. Defaults to a full-page OIDC redirect
 * (preserving any active draft separately); passes `display = "popup"` only
 * when a caller explicitly requests a centered popup window.
 */
export function startLogtoSignIn(
  method: LogtoSignInMethod,
  returnTo?: string | null,
  display: LogtoDisplay = "redirect",
): LogtoDisplay {
  const back = returnTo ?? `${window.location.pathname}${window.location.search}`;
  if (display === "popup" && !prefersRedirect()) {
    const popup = window.open(
      buildLogtoStartPath({ method, display: "popup", returnTo: back }),
      POPUP_NAME,
      centeredPopupFeatures(),
    );
    if (popup) {
      try {
        popup.focus();
      } catch {
        // Focus can be refused by the browser; the popup is still open
      }
      return "popup";
    }
  }
  window.location.assign(buildLogtoStartPath({ method, display: "redirect", returnTo: back }));
  return "redirect";
}

/** Subscribes to completion messages from the popup. Returns an unsubscribe fn. */
export function subscribeFiretableAuth(
  handler: (message: FiretableAuthMessage) => void,
): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const channel = new BroadcastChannel(FIRETABLE_AUTH_CHANNEL);
  channel.onmessage = (event: MessageEvent) => {
    if (isFiretableAuthMessage(event.data)) handler(event.data);
  };
  return () => channel.close();
}

export function notifyFiretableAuth(message: FiretableAuthMessage): void {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(FIRETABLE_AUTH_CHANNEL);
  channel.postMessage(message);
  channel.close();
}
