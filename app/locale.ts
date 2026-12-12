export type Language = 'en' | 'pt-BR';

const storageKey = 'governance.language';
function initialLanguage(): Language {
  try {
    const stored = localStorage.getItem(storageKey);
    if (stored === 'pt-BR' || stored === 'en') return stored;
  } catch { /* Private browsing may disable storage. */ }
  return globalThis.navigator?.language?.startsWith('pt') ? 'pt-BR' : 'en';
}

export let language = initialLanguage();
if (typeof document !== 'undefined') document.documentElement.lang = language;

export function setLanguage(next: Language) {
  language = next;
  document.documentElement.lang = next;
  try { localStorage.setItem(storageKey, next); } catch { /* Session only. */ }
}

export function t(english: string, portuguese: string): string {
  return language === 'pt-BR' ? portuguese : english;
}

export function number(value: number | bigint) {
  return value.toLocaleString(language);
}
