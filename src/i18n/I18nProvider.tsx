import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import { en } from './en';
import { ta } from './ta';
import type { Language, TranslationDictionary } from './types';

interface I18nContextValue {
  readonly language: Language;
  readonly t: TranslationDictionary;
  readonly setLanguage: (language: Language) => void;
  readonly toggleLanguage: () => void;
}

const dictionaries: Record<Language, TranslationDictionary> = {
  en,
  ta,
};

const I18nContext = createContext<I18nContextValue | undefined>(undefined);

export function I18nProvider({
  children,
  initialLanguage = 'en',
}: {
  readonly children: React.ReactNode;
  readonly initialLanguage?: Language;
}) {
  const [language, setLanguage] = useState<Language>(initialLanguage);

  const toggleLanguage = useCallback(() => {
    setLanguage((prev) => (prev === 'en' ? 'ta' : 'en'));
  }, []);

  const value = useMemo<I18nContextValue>(
    () => ({
      language,
      t: dictionaries[language],
      setLanguage,
      toggleLanguage,
    }),
    [language, toggleLanguage],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used inside an I18nProvider');
  }
  return ctx;
}
