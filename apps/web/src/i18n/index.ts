/**
 * Browser i18n for the SPA.
 *
 * The Next tree used `next-intl`, whose runtime is `use-intl`. Ported components
 * keep calling the same hooks; they import them from here instead, so the app
 * carries no `next-*` i18n package.
 */
export {
  IntlProvider,
  useFormatter,
  useLocale,
  useMessages,
  useNow,
  useTimeZone,
  useTranslations,
} from "use-intl";

import en from "./messages/en.json";
import zh from "./messages/zh.json";

export const LOCALES = ["zh", "en"] as const;

export type Locale = (typeof LOCALES)[number];

/** Same default the server used in src/i18n/request.ts. */
export const DEFAULT_LOCALE: Locale = "zh";

/** Cookie the Next server read the locale from; kept so both apps agree. */
export const LOCALE_COOKIE = "NEXT_LOCALE";

export const TIME_ZONE = "Asia/Shanghai";

export const messages: Record<Locale, typeof zh> = { zh, en };

export function isLocale(value: unknown): value is Locale {
  return LOCALES.some((locale) => locale === value);
}

/** Cookie first, then the default. Mirrors the server-side resolution. */
export function readLocaleCookie(cookieSource = document.cookie): Locale {
  const prefix = `${LOCALE_COOKIE}=`;
  const match = cookieSource
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  const value = match ? decodeURIComponent(match.slice(prefix.length)) : "";
  return isLocale(value) ? value : DEFAULT_LOCALE;
}

export function writeLocaleCookie(locale: Locale): void {
  if (!isLocale(locale)) return;
  document.cookie = `${LOCALE_COOKIE}=${encodeURIComponent(locale)};path=/;max-age=31536000`;
}
