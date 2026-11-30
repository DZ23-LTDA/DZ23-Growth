import { describe, expect, it } from 'vitest';

import { assertAllowedAuthOrigin, AuthOriginError } from '../api/src/security/origin/auth-origin.guard.js';

import type { ConfigService } from '../api/src/config/config.service.js';
import type { FastifyRequest } from 'fastify';

function config(): Pick<ConfigService, 'get'> {
  const values = {
    NODE_ENV: 'production',
    APP_PUBLIC_URL: 'https://app.dz23.com.br',
    AUTH_PUBLIC_URL: 'https://auth.dz23.com.br',
    CORS_ORIGIN: 'https://www.dz23.com.br,https://dz23.com.br,http://localhost:5173',
  } as const;

  return {
    get: ((key: keyof typeof values) => values[key]) as ConfigService['get'],
  };
}

function request(origin?: string, fetchSite = 'same-site'): FastifyRequest {
  return {
    headers: {
      ...(origin ? { origin } : {}),
      'sec-fetch-site': fetchSite,
    },
  } as FastifyRequest;
}

describe('assertAllowedAuthOrigin', () => {
  it.each(['https://app.dz23.com.br', 'https://auth.dz23.com.br', 'https://www.dz23.com.br', 'https://dz23.com.br'])(
    'allows the canonical authentication origin %s',
    (origin) => {
      expect(() => assertAllowedAuthOrigin(request(origin), config())).not.toThrow();
    },
  );

  it.each(['http://localhost:5173', 'https://attacker.example'])(
    'rejects an unsafe or unconfigured authentication origin: %s', (origin) => {
    expect(() => assertAllowedAuthOrigin(request(origin), config())).toThrow(AuthOriginError);
    },
  );

  it('rejects missing origins in production', () => {
    expect(() => assertAllowedAuthOrigin(request(), config())).toThrow(AuthOriginError);
  });

  it('rejects cross-site browser requests even from a configured URL', () => {
    expect(() => assertAllowedAuthOrigin(request('https://app.dz23.com.br', 'cross-site'), config())).toThrow(
      AuthOriginError,
    );
  });
});
