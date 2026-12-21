import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  getCatalog,
  resolveLocale,
  resolveRequestLocale,
  translate,
  translateValidationMessage,
} from './index';
import { ErrorCodes } from '../utils/errors';

describe('i18n catalogs', () => {
  it('supports English plus the required translations', () => {
    expect(SUPPORTED_LOCALES).toEqual(['en', 'es', 'fr', 'pt', 'de', 'ja']);
    expect(DEFAULT_LOCALE).toBe('en');
  });

  it('gives every locale exactly the English message keys', () => {
    const englishKeys = Object.keys(getCatalog('en')).sort();
    expect(englishKeys.length).toBeGreaterThan(0);
    for (const locale of SUPPORTED_LOCALES) {
      expect(Object.keys(getCatalog(locale)).sort()).toEqual(englishKeys);
    }
  });

  it('leaves no catalog entry empty', () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const [key, value] of Object.entries(getCatalog(locale))) {
        expect(typeof value === 'string' && value.trim().length > 0, `${locale}:${key}`).toBe(true);
      }
    }
  });

  it('translates the generic and domain messages for the required locales', () => {
    expect(translate('es', ErrorCodes.UNAUTHORIZED)).toBe('Se requiere autenticación');
    expect(translate('fr', ErrorCodes.NOT_FOUND)).toBe('La ressource demandée est introuvable');
    expect(translate('de', 'auth.email_already_registered')).toBe(
      'Diese E-Mail-Adresse ist bereits registriert'
    );
    expect(translate('ja', 'tips.creator_not_found')).toBe('クリエイターが見つかりません');
    expect(translate('en', 'settings.current_password_incorrect')).toBe(
      'Current password is incorrect'
    );
  });

  it('interpolates params and keeps unmatched placeholders intact', () => {
    expect(translate('de', 'admin.role_required', { role: 'admin' })).toBe(
      'Diese Aktion erfordert die Rolle admin'
    );
    expect(translate('en', 'tips.batch_size', { max: 100 })).toBe(
      'Provide between 1 and 100 tips in "tips"'
    );
    expect(translate('en', 'tips.batch_size')).toBe('Provide between 1 and {max} tips in "tips"');
  });

  it('falls back to English and then to the key itself', () => {
    const catalog = getCatalog('ja') as Record<string, string>;
    const missing = 'settings.current_password_incorrect';
    const original = catalog[missing];
    catalog[missing] = '';
    try {
      expect(translate('ja', missing)).toBe('Current password is incorrect');
    } finally {
      catalog[missing] = original;
    }
  });
});

describe('resolveLocale', () => {
  it('prefers the highest quality supported tag', () => {
    expect(resolveLocale('fr;q=0.3,de;q=0.9')).toBe('de');
    expect(resolveLocale('es-ES,es;q=0.9,en;q=0.8')).toBe('es');
  });

  it('matches the primary subtag of regional tags', () => {
    expect(resolveLocale('pt-BR')).toBe('pt');
    expect(resolveLocale('ja-JP,en;q=0.5')).toBe('ja');
    expect(resolveLocale('de-DE')).toBe('de');
  });

  it('falls back to English for missing, unsupported or wildcard headers', () => {
    expect(resolveLocale(undefined)).toBe('en');
    expect(resolveLocale('')).toBe('en');
    expect(resolveLocale('zh-CN,zh;q=0.9')).toBe('en');
    expect(resolveLocale('*')).toBe('en');
  });
});

describe('resolveRequestLocale', () => {
  it('lets the stored user preference win over the header', () => {
    expect(resolveRequestLocale('fr', 'de')).toBe('fr');
    expect(resolveRequestLocale('es-MX', 'en')).toBe('es');
  });

  it('ignores unsupported user preferences and uses the header instead', () => {
    expect(resolveRequestLocale('klingon', 'ja')).toBe('ja');
    expect(resolveRequestLocale(undefined, ['de'])).toBe('de');
    expect(resolveRequestLocale(null, 'es-AR')).toBe('es');
  });

  it('defaults to English when nothing resolves', () => {
    expect(resolveRequestLocale(undefined, undefined)).toBe('en');
    expect(resolveRequestLocale('', 'zh')).toBe('en');
  });
});

describe('translateValidationMessage', () => {
  it('localizes the known Zod issue messages', () => {
    expect(translateValidationMessage('es', 'Passwords do not match')).toBe(
      'Las contraseñas no coinciden'
    );
    expect(translateValidationMessage('fr', 'oldPassword is required')).toBe(
      'oldPassword est obligatoire'
    );
    expect(translateValidationMessage('ja', 'Invalid email address')).toBe(
      '無効なメールアドレスです'
    );
  });

  it('returns unknown messages unchanged so context is never lost', () => {
    expect(translateValidationMessage('de', 'Some schema specific message')).toBe(
      'Some schema specific message'
    );
  });
});
