import { describe, expect, it } from 'vitest';

import { resolvePasskeyConfig } from '../api/src/plugins/public-passkeys.js';

import type { ConfigService } from '../api/src/config/config.service.js';

function config(values: Record<string, string | undefined>): ConfigService {
  return { get: (key: string) => values[key] } as unknown as ConfigService;
}

describe('WebAuthn production configuration', () => {
  it('uses the application origin and allows a registrable parent RP ID', () => {
    expect(resolvePasskeyConfig(config({
      APP_PUBLIC_URL: 'https://www.dz23.com.br',
      WEBAUTHN_ORIGIN: 'https://app.dz23.com.br',
      WEBAUTHN_RP_ID: 'dz23.com.br',
    }))).toEqual({ rpName: 'DZ23', origin: 'https://app.dz23.com.br', rpId: 'dz23.com.br' });
  });

  it('falls back to APP_PUBLIC_URL without weakening origin validation', () => {
    expect(resolvePasskeyConfig(config({ APP_PUBLIC_URL: 'https://app.dz23.com.br' }))).toEqual({
      rpName: 'DZ23', origin: 'https://app.dz23.com.br', rpId: 'app.dz23.com.br',
    });
  });

  it('fails closed when the configured RP ID cannot authenticate the origin', () => {
    expect(() => resolvePasskeyConfig(config({
      APP_PUBLIC_URL: 'https://www.dz23.com.br',
      WEBAUTHN_ORIGIN: 'https://app.dz23.com.br',
      WEBAUTHN_RP_ID: 'www.dz23.com.br',
    }))).toThrow('WEBAUTHN_RP_ID_ORIGIN_MISMATCH');
  });
});
