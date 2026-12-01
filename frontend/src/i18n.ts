import i18n, { type BackendModule } from 'i18next';
import { initReactI18next } from 'react-i18next';
import { DEFAULT_LOCALE, FALLBACK_LOCALE, localeDefinition, localeRegistry, normalizeLocale, persistLocale, readInitialLocale } from './i18n/registry';

const catalogBackend: BackendModule = {
  type: 'backend',
  init() {},
  read(language, _namespace, callback) {
    localeDefinition(language).load().then(data => callback(null, data), error => callback(error, false));
  },
};

await i18n.use(catalogBackend).use(initReactI18next).init({
  lng: readInitialLocale(),
  fallbackLng: FALLBACK_LOCALE,
  supportedLngs: localeRegistry.map(locale => locale.code),
  nonExplicitSupportedLngs: false,
  load: 'currentOnly',
  interpolation: { escapeValue: false },
  returnNull: false,
  returnEmptyString: false,
});

const syncDocumentLanguage = (language?: string) => {
  if (typeof document === 'undefined') return;
  const locale = localeRegistry.find(item => item.code === normalizeLocale(language)) ?? localeRegistry.find(item => item.code === DEFAULT_LOCALE)!;
  document.documentElement.lang = locale.code;
  document.documentElement.dir = locale.direction;
};
syncDocumentLanguage(i18n.resolvedLanguage || i18n.language);
i18n.on('languageChanged', language => {
  const locale = normalizeLocale(language);
  syncDocumentLanguage(locale);
  persistLocale(locale);
});

export default i18n;
