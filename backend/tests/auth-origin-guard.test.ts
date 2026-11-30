import { describe, expect, it } from 'vitest';

import {
  AuthOriginError,
  assertAllowedAuthOrigin,
} from '../api/src/security/index.js';
import type { ConfigService } from '../api/src/config/config.service.js';
import type { FastifyRequest } from 'fastify';

function config(values: Record<string, string>) {
  return {
    get(key: string) {
      return values[key] ?? '';
    },
  } as Pick<ConfigService, 'get'>;
}

function request(origin?: string, fetchSite?: string) {
  return {
    headers: {
      ...(origin ? { origin } : {}),
      ...(fetchSite ? { 'sec-fetch-site': fetchSite } : {}),
    },
  } as FastifyRequest;
}

const production = config({
  NODE_ENV: 'production',
  APP_PUBLIC_URL: 'https://app.dz23.com.br',
  AUTH_PUBLIC_URL: 'https://app.dz23.com.br',
  CORS_ORIGIN: 'https://app.dz23.com.br,https://admin.dz23.com.br',
});

describe('authentication origin guard', () => {
  it('accepts an exact configured same-site origin', () => {
    expect(() => assertAllowedAuthOrigin(
      request('https://app.dz23.com.br', 'same-origin'),
      production,
    )).not.toThrow();
  });

  it('rejects missing origins in production', () => {
    expect(() => assertAllowedAuthOrigin(request(), production)).toThrow(AuthOriginError);
  });

  it('rejects unconfigured and cross-site origins', () => {
    expect(() => assertAllowedAuthOrigin(
      request('https://evil.example', 'cross-site'),
      production,
    )).toThrow(AuthOriginError);
  });

  it('does not trust an allowed Origin paired with cross-site fetch metadata', () => {
    expect(() => assertAllowedAuthOrigin(
      request('https://app.dz23.com.br', 'cross-site'),
      production,
    )).toThrow(AuthOriginError);
  });
});
