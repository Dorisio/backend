/**
 * Compatibility shim: the i18n layer moved to `src/i18n/index.ts`, which also
 * owns the full message catalogs, locale resolution and user preference
 * handling. The previous exports are kept so existing imports keep working.
 */
export {
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
  getCatalog,
  resolveLocale,
  translateError,
  type Locale,
} from './index';

/** @deprecated Use `Locale` from '../i18n' instead. */
export type ErrorLocale = import('./index').Locale;
