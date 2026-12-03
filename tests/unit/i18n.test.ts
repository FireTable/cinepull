import { describe, expect, it } from "vitest";

import {
  formatTtlText,
  I18N_DICTIONARY,
  type I18nKey,
  normalizeLang,
  pickLangFromAcceptLanguage,
  SUPPORTED_LANGS,
  translate,
} from "@/lib/i18n";

describe("i18n locales and helpers", () => {
  it("defines non-empty translations for every key across en, zh-CN, ja, and ko", () => {
    expect(SUPPORTED_LANGS.map((l) => l.code)).toEqual(["en", "zh-CN", "ja", "ko"]);
    const keys = Object.keys(I18N_DICTIONARY.en) as I18nKey[];
    expect(keys.length).toBeGreaterThan(80);

    for (const { code } of SUPPORTED_LANGS) {
      const dict = I18N_DICTIONARY[code];
      expect(dict).toBeDefined();
      for (const key of keys) {
        expect(typeof dict[key]).toBe("string");
        expect(dict[key].trim().length, `${code}:${key}`).toBeGreaterThan(0);
        expect(translate(code, key)).toBe(dict[key]);
      }
    }
  });

  it("normalizes language codes and aliases", () => {
    expect(normalizeLang("zh")).toBe("zh-CN");
    expect(normalizeLang("zh-CN")).toBe("zh-CN");
    expect(normalizeLang("zh_Hans")).toBe("zh-CN");
    expect(normalizeLang("ja")).toBe("ja");
    expect(normalizeLang("jp")).toBe("ja");
    expect(normalizeLang("ja-JP")).toBe("ja");
    expect(normalizeLang("ko")).toBe("ko");
    expect(normalizeLang("kr")).toBe("ko");
    expect(normalizeLang("ko-KR")).toBe("ko");
    expect(normalizeLang("en-US")).toBe("en");
    expect(normalizeLang("")).toBe("en");
    expect(normalizeLang(null)).toBe("en");
    expect(normalizeLang("fr-FR")).toBe("en");
  });

  it("picks highest-priority supported locale from Accept-Language header", () => {
    expect(pickLangFromAcceptLanguage("zh-CN,zh;q=0.9,en;q=0.8")).toBe("zh-CN");
    expect(pickLangFromAcceptLanguage("en-US;q=0.7,ja-JP;q=0.9,ko;q=0.5")).toBe("ja");
    expect(pickLangFromAcceptLanguage("fr-FR,ko-KR;q=0.8,en;q=0.6")).toBe("ko");
    expect(pickLangFromAcceptLanguage("de-DE,fr;q=0.8")).toBe("en");
    expect(pickLangFromAcceptLanguage(undefined)).toBe("en");
  });

  it("formats TTL labels in all 4 supported locales", () => {
    const futureIso = new Date(Date.now() + 25 * 60_000).toISOString();
    expect(formatTtlText("en", futureIso, true)).toContain("Ready · Auto-deletes in");
    expect(formatTtlText("zh-CN", futureIso, true)).toContain("已就绪 ·");
    expect(formatTtlText("ja", futureIso, true)).toContain("準備完了 ·");
    expect(formatTtlText("ko", futureIso, true)).toContain("준비 완료 ·");
  });
});
