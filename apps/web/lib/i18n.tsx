'use client';
import { NextIntlClientProvider } from 'next-intl';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import ar from '../messages/ar.json';
import en from '../messages/en.json';

export type Locale = 'ar' | 'en';
const MESSAGES: Record<Locale, typeof ar> = { ar, en };
const STORAGE_KEY = 'devpilot_locale';

interface LocaleContextValue { locale: Locale; setLocale: (l: Locale) => void; toggleLocale: () => void }
const LocaleContext = createContext<LocaleContextValue>({ locale: 'ar', setLocale: () => {}, toggleLocale: () => {} });
export const useLocale = () => useContext(LocaleContext);

/**
 * next-intl without locale routing: keeps /login, /register, /dashboard paths
 * stable while switching ar/en (and dir/lang) client-side, persisted locally.
 */
export function LocaleProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>('ar');

  useEffect(() => {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === 'ar' || saved === 'en') setLocaleState(saved);
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
  }, [locale]);

  const setLocale = useCallback((l: Locale) => {
    setLocaleState(l);
    window.localStorage.setItem(STORAGE_KEY, l);
  }, []);
  const toggleLocale = useCallback(() => setLocale(locale === 'ar' ? 'en' : 'ar'), [locale, setLocale]);
  const value = useMemo(() => ({ locale, setLocale, toggleLocale }), [locale, setLocale, toggleLocale]);

  return (
    <LocaleContext.Provider value={value}>
      <NextIntlClientProvider locale={locale} messages={MESSAGES[locale]} timeZone="Asia/Jerusalem">
        {children}
      </NextIntlClientProvider>
    </LocaleContext.Provider>
  );
}
