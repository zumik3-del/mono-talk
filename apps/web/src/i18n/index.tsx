import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { enMessages, type MessageKey, type Messages } from "./messages/en";
import { ruMessages } from "./messages/ru";

export type { MessageKey } from "./messages/en";

export const LOCALES = ["ru", "en"] as const;

export type Locale = (typeof LOCALES)[number];

const DICTIONARIES: Readonly<Record<Locale, Messages>> = {
  ru: ruMessages,
  en: enMessages,
};

const STORAGE_KEY = "mono-talk.locale";

export type MessageParams = Readonly<Record<string, string | number>>;

export interface I18nContextValue {
  readonly locale: Locale;
  readonly messages: Messages;
  readonly setLocale: (next: Locale) => void;
  readonly t: (key: MessageKey, params?: MessageParams) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function isLocale(value: string): value is Locale {
  return (LOCALES as readonly string[]).includes(value);
}

function detectLocale(): Locale {
  const stored = globalThis.localStorage.getItem(STORAGE_KEY);
  if (stored !== null && isLocale(stored)) {
    return stored;
  }
  return globalThis.navigator.language.toLowerCase().startsWith("ru")
    ? "ru"
    : "en";
}

function interpolate(template: string, params?: MessageParams): string {
  if (params === undefined) {
    return template;
  }
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(detectLocale);

  useEffect(() => {
    globalThis.document.documentElement.lang = locale;
  }, [locale]);

  const setLocale = useCallback((next: Locale): void => {
    globalThis.localStorage.setItem(STORAGE_KEY, next);
    setLocaleState(next);
  }, []);

  const value = useMemo<I18nContextValue>(() => {
    const messages = DICTIONARIES[locale];
    return {
      locale,
      messages,
      setLocale,
      t: (key, params) => interpolate(messages[key], params),
    };
  }, [locale, setLocale]);

  return <I18nContext value={value}>{children}</I18nContext>;
}

export function useI18n(): I18nContextValue {
  const value = useContext(I18nContext);
  if (value === null) {
    throw new Error("useI18n must be used inside <I18nProvider>");
  }
  return value;
}

/**
 * Maps a server error code to its `errors.<CODE>` message key, falling back to
 * `errors.INTERNAL` for unknown codes (design §8.9).
 */
export function errorMessageKey(code: string | null): MessageKey {
  const key = `errors.${code ?? "INTERNAL"}`;
  return key in enMessages ? (key as MessageKey) : "errors.INTERNAL";
}
