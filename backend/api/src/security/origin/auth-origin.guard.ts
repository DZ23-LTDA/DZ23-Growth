import type { ConfigService } from '../../config/config.service.js';
import type { FastifyRequest } from 'fastify';

export class AuthOriginError extends Error {
  readonly code = 'AUTH_ORIGIN_FORBIDDEN';
  readonly statusCode = 403;

  constructor() {
    super('Authentication request origin is not allowed.');
    this.name = 'AuthOriginError';
  }
}

export function assertAllowedAuthOrigin(
  request: FastifyRequest,
  config: Pick<ConfigService, 'get'>,
): void {
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || origin.length === 0) {
    if (config.get('NODE_ENV') === 'production') throw new AuthOriginError();
    return;
  }

  const allowed = new Set([
    config.get('APP_PUBLIC_URL'),
    config.get('AUTH_PUBLIC_URL'),
    ...config.get('CORS_ORIGIN').split(','),
  ].map(normalizeOrigin).filter((value): value is string => Boolean(value)));
  const normalizedOrigin = normalizeOrigin(origin);
  if (!normalizedOrigin || !allowed.has(normalizedOrigin) || !isSafeProtocol(normalizedOrigin, config.get('NODE_ENV'))) {
    throw new AuthOriginError();
  }

  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none') {
    throw new AuthOriginError();
  }
}

function isSafeProtocol(origin: string, nodeEnv: string): boolean {
  const url = new URL(origin);
  if (url.protocol === 'https:') return true;
  return nodeEnv !== 'production' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
}

function normalizeOrigin(value: string): string | undefined {
  try {
    return new URL(value.trim()).origin;
  } catch {
    return undefined;
  }
}
