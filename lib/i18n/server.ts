import { cookies, headers } from "next/headers";

import { LANG_COOKIE_NAME, type Lang, normalizeLang, pickLangFromAcceptLanguage } from "@/lib/i18n";

/**
 * Resolves the visitor's preferred locale during SSR from cookie first,
 * falling back to the Accept-Language request header.
 */
export async function resolveRequestLang(): Promise<Lang> {
  const cookieStore = await cookies();
  const cookieVal = cookieStore.get(LANG_COOKIE_NAME)?.value;
  if (cookieVal && cookieVal.trim().length > 0) {
    return normalizeLang(cookieVal);
  }
  const headerStore = await headers();
  return pickLangFromAcceptLanguage(headerStore.get("accept-language"));
}
