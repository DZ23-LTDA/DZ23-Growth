import type { ConfigService } from '../../config/config.service.js';
import type { FastifyReply, FastifyRequest } from 'fastify';

const productionCookieName = '__Host-dz23_rt';
const nonProductionCookieName = 'dz23_rt';
const refreshCookieMaxAgeSeconds = 30 * 24 * 60 * 60;

export function authRefreshCookieName(config: Pick<ConfigService, 'get'>): string {
  return config.get('NODE_ENV') === 'production' ? productionCookieName : nonProductionCookieName;
}

export function readAuthRefreshCookie(
  request: FastifyRequest,
  config: Pick<ConfigService, 'get'>,
): string | undefined {
  const value = request.cookies[authRefreshCookieName(config)];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function setAuthRefreshCookie(
  reply: FastifyReply,
  config: Pick<ConfigService, 'get'>,
  refreshToken: string,
): void {
  reply.setCookie(authRefreshCookieName(config), refreshToken, cookieOptions(config, refreshCookieMaxAgeSeconds));
}

export function clearAuthRefreshCookie(
  reply: FastifyReply,
  config: Pick<ConfigService, 'get'>,
): void {
  reply.clearCookie(authRefreshCookieName(config), cookieOptions(config, 0));
}

function cookieOptions(config: Pick<ConfigService, 'get'>, maxAge: number) {
  return {
    path: '/',
    httpOnly: true,
    secure: config.get('NODE_ENV') === 'production',
    sameSite: 'strict' as const,
    maxAge,
  };
}
