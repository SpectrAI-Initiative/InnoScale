import { createContext, useContext } from "react";
import type { Locale } from "./index";

interface LocaleContextValue {
  locale: Locale;
  /** Persists the choice in the cookie both apps read and switches without a reload. */
  setLocale: (locale: Locale) => void;
}

export const LocaleContext = createContext<LocaleContextValue | null>(null);

export function useLocaleSwitch(): LocaleContextValue {
  const context = useContext(LocaleContext);
  if (!context) throw new Error("useLocaleSwitch must be used inside <LocaleProvider>");
  return context;
}
