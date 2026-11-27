import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { translate, type Lang, type Translate } from "./i18n";

const I18nContext = createContext<{ lang: Lang; t: Translate }>({ lang: "ru", t: (key, params) => translate("ru", key, params) });

/** Everything inside speaks `lang`; the page says so to the browser too (hyphenation, the screen reader's voice). */
export function I18nProvider({ lang, children }: { lang: Lang; children: ReactNode }) {
  const value = useMemo(() => ({ lang, t: ((key, params) => translate(lang, key, params)) as Translate }), [lang]);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

/** The function that gives a text of the dictionary in the current language. */
export const useT = (): Translate => useContext(I18nContext).t;

export const useLang = (): Lang => useContext(I18nContext).lang;
