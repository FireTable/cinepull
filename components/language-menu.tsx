"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { type I18nKey, type Lang, SUPPORTED_LANGS } from "@/lib/i18n";

interface LanguageMenuProps {
  lang: Lang;
  t: (key: I18nKey) => string;
  onSelectLang: (next: Lang) => void;
}

type PopoverEl = HTMLDivElement & {
  showPopover: (opts?: { source?: HTMLElement }) => void;
  hidePopover: () => void;
  togglePopover: (opts?: boolean | { source?: HTMLElement }) => boolean;
};

/**
 * Globe icon trigger paired with a native `popover="auto"` language menu.
 * Follows Modern Web Guidance `menu` + `viewport-aware-dropdowns` with progressive
 * fallbacks for browsers missing invoker commands, `focusgroup`, or `position-area`.
 */
export function LanguageMenu({ lang, t, onSelectLang }: LanguageMenuProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<PopoverEl | null>(null);
  const groupRef = useRef<HTMLDivElement | null>(null);
  const enterOnOpenRef = useRef(false);
  const pointerTriggerRef = useRef(false);
  const [open, setOpen] = useState(false);

  const getItems = useCallback((): HTMLButtonElement[] => {
    const group = groupRef.current;
    if (!group) return [];
    return Array.from(group.querySelectorAll<HTMLButtonElement>("button")).filter(
      (btn) => !btn.disabled && btn.getAttribute("aria-disabled") !== "true",
    );
  }, []);

  const hideMenu = useCallback((restoreFocus: boolean) => {
    const pop = popoverRef.current;
    if (pop) {
      try {
        if (pop.matches(":popover-open")) {
          pop.hidePopover();
        }
      } catch {
        pop.classList.remove(":popover-open");
        setOpen(false);
      }
    }
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const positionFallback = useCallback(() => {
    const pop = popoverRef.current;
    const trigger = triggerRef.current;
    if (!pop || !trigger) return;
    if (typeof CSS !== "undefined" && CSS.supports?.("position-area: block-end")) {
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const popWidth = pop.offsetWidth || 160;
    const popHeight = pop.offsetHeight || 168;
    const margin = 8;
    const maxLeft = Math.max(margin, window.innerWidth - popWidth - margin);
    const desiredLeft = rect.right - popWidth;
    const left = Math.max(margin, Math.min(maxLeft, desiredLeft));
    const fitsBelow = rect.bottom + 6 + popHeight <= window.innerHeight - margin;
    const top = fitsBelow ? rect.bottom + 6 : Math.max(margin, rect.top - popHeight - 6);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }, []);

  useEffect(() => {
    const trigger = triggerRef.current;
    const pop = popoverRef.current;
    const group = groupRef.current;
    if (!trigger || !pop || !group) return;

    const supportsFocusGroup =
      typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype;
    if (!supportsFocusGroup) {
      group.setAttribute("role", "menu");
    }

    const onToggle = (ev: Event) => {
      const toggleEv = ev as ToggleEvent;
      const isOpen = toggleEv.newState === "open";
      setOpen(isOpen);

      if (isOpen) {
        window.requestAnimationFrame(() => {
          positionFallback();
          if (enterOnOpenRef.current) {
            enterOnOpenRef.current = false;
            const items = getItems();
            const checked = items.find((b) => b.getAttribute("aria-checked") === "true");
            (checked ?? items[0])?.focus({ preventScroll: true });
          } else if (pointerTriggerRef.current) {
            pointerTriggerRef.current = false;
            trigger.focus({ preventScroll: true });
          }
        });
      } else {
        enterOnOpenRef.current = false;
        pointerTriggerRef.current = false;
      }
    };

    const onDocumentFocusIn = (ev: FocusEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      let currentlyOpen = false;
      try {
        currentlyOpen = pop.matches(":popover-open");
      } catch {
        currentlyOpen = false;
      }
      if (!currentlyOpen) return;
      if (!pop.contains(target) && !trigger.contains(target)) {
        hideMenu(false);
      }
    };

    const onFallbackArrowKeys = (ev: KeyboardEvent) => {
      if (supportsFocusGroup) return;
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) return;
      const items = getItems();
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      const nextIdx =
        ev.key === "Home"
          ? 0
          : ev.key === "End"
            ? items.length - 1
            : current < 0
              ? 0
              : (current + (ev.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      items[nextIdx]?.focus({ preventScroll: true });
    };

    pop.addEventListener("toggle", onToggle);
    document.addEventListener("focusin", onDocumentFocusIn);
    if (!supportsFocusGroup) {
      group.addEventListener("keydown", onFallbackArrowKeys, true);
    }

    return () => {
      pop.removeEventListener("toggle", onToggle);
      document.removeEventListener("focusin", onDocumentFocusIn);
      if (!supportsFocusGroup) {
        group.removeEventListener("keydown", onFallbackArrowKeys, true);
      }
    };
  }, [getItems, hideMenu, positionFallback]);

  const handleTriggerClick = () => {
    const supportsInvoker =
      typeof HTMLButtonElement !== "undefined" &&
      "commandForElement" in HTMLButtonElement.prototype;
    if (supportsInvoker) return;
    const pop = popoverRef.current;
    const trigger = triggerRef.current;
    if (!pop || !trigger) return;
    try {
      pop.togglePopover({ source: trigger });
    } catch {
      try {
        pop.togglePopover();
      } catch {
        // Ignore if popover API unavailable before polyfill loads
      }
    }
  };

  const handleTriggerKeyDown = (ev: React.KeyboardEvent<HTMLButtonElement>) => {
    if (ev.key === "Enter" || ev.key === " ") {
      pointerTriggerRef.current = false;
      enterOnOpenRef.current = true;
      return;
    }
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      pointerTriggerRef.current = false;
      enterOnOpenRef.current = true;
      let isOpen = false;
      try {
        isOpen = Boolean(popoverRef.current?.matches(":popover-open"));
      } catch {
        isOpen = false;
      }
      if (!isOpen) {
        triggerRef.current?.click();
      } else {
        const items = getItems();
        const checked = items.find((b) => b.getAttribute("aria-checked") === "true");
        (checked ?? items[0])?.focus({ preventScroll: true });
      }
    }
  };

  const handleMenuKeyDown = (ev: React.KeyboardEvent<HTMLDivElement>) => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      hideMenu(true);
      return;
    }
    if (ev.key === "Tab") {
      hideMenu(false);
    }
  };

  const handleItemPointerMove = (ev: React.PointerEvent<HTMLButtonElement>) => {
    if (ev.pointerType !== "mouse") return;
    const elAtPoint = document.elementFromPoint(ev.clientX, ev.clientY);
    if (elAtPoint && ev.currentTarget.contains(elAtPoint)) {
      ev.currentTarget.focus({ preventScroll: true });
    }
  };

  const handleSelect = (code: Lang, restoreFocus: boolean) => {
    onSelectLang(code);
    hideMenu(restoreFocus);
  };

  return (
    <>
      <button
        id="langToggle"
        ref={triggerRef}
        className="nav-icon-btn"
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("nav.language")}
        title={t("nav.language")}
        onPointerDown={() => {
          pointerTriggerRef.current = true;
          enterOnOpenRef.current = false;
        }}
        onKeyDown={handleTriggerKeyDown}
        onClick={handleTriggerClick}
        {...({ commandfor: "langMenu", command: "toggle-popover" } as Record<string, string>)}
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
          <circle cx="12" cy="12" r="9.25" />
          <path d="M2.75 12h18.5" />
          <path d="M12 2.75a14.5 14.5 0 0 1 0 18.5 14.5 14.5 0 0 1 0-18.5Z" />
        </svg>
        <span className="sr-only">{t("nav.language")}</span>
      </button>
      <div
        id="langMenu"
        ref={popoverRef}
        popover="auto"
        className="lang-menu-popover"
        onKeyDown={handleMenuKeyDown}
      >
        <div
          ref={groupRef}
          className="lang-menu"
          aria-labelledby="langToggle"
          {...({ focusgroup: "menu nomemory" } as Record<string, string>)}
        >
          <div role="group" aria-label={t("nav.language")}>
            {SUPPORTED_LANGS.map((item) => (
              <button
                key={item.code}
                type="button"
                role="menuitemradio"
                aria-checked={lang === item.code}
                data-lang={item.code}
                onPointerMove={handleItemPointerMove}
                onClick={(ev) => handleSelect(item.code, ev.detail === 0)}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}
