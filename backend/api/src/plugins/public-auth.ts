import {
  handlePublicAuthRegister,
  handlePublicAuthLogin,
  handlePublicGoogleAuth,
  handlePublicGoogleAuthConfig,
  handlePublicAuthLogout,
  handlePublicAuthMe,
  handlePublicAuthRefresh,
  handlePublicAuthSessionRename,
  handlePublicAuthSessionRevoke,
  handlePublicAuthOtherSessionsRevoke,
  handlePublicAuthSessions,
  handlePublicAuthSecurityEvents,
  handlePublicAuthSessionCompany,
  handlePublicClaimAccept,
  handlePublicClaimPreview,
  handlePublicTeamInvitationAccept,
  handlePublicTeamInvitationPreview,
  handlePublicOtpRequest,
  handlePublicOtpVerify,
  handlePublicPasswordResetConfirm,
  handlePublicPasswordResetRequest,
  handlePublicPasswordChange,
} from '../routes/auth/index.js';

import { createHash } from 'node:crypto';

import { readAuthRefreshCookie } from '../auth/cookies/auth-cookie.policy.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ConfigService } from '../config/config.service.js';

/**
 * F2-FIX14 item 2 (decisão da dona): o refresh era limitado a 30/min POR IP e derrubava um escritório
 * inteiro atrás do mesmo IP (NAT). Agora o limite é POR SESSÃO (30 por janela) e o IP tem um teto bem
 * maior (600 por janela) só para conter abuso.
 */
export const REFRESH_SESSION_MAX_PER_WINDOW = 30;
export const REFRESH_IP_CAP_PER_WINDOW = 600;

/**
 * Chave do limite por sessão: hash SHA-256 (com prefixo próprio, diferente do hash guardado no banco)
 * do cookie de refresh. O token cru nunca vira chave, log nem métrica. Sem cookie: o IP.
 */
export function refreshRateLimitKey(request: FastifyRequest, config: Pick<ConfigService, 'get'>): string {
  const token = readAuthRefreshCookie(request, config);
  if (!token) return `refresh-ip:${request.ip}`;
  return `refresh-session:${createHash('sha256').update('dz23-refresh-rate-limit:', 'utf8').update(token, 'utf8').digest('hex')}`;
}

export async function registerPublicAuthRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const federatedRateLimit = {
    max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
    timeWindow: config.get('RATE_LIMIT_WINDOW'),
  };

  app.post(
    '/api/auth/login',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request, reply) => handlePublicAuthLogin(request, app, reply),
  );

  app.get('/api/auth/google/config', async (request) => handlePublicGoogleAuthConfig(request, app));
  app.post(
    '/api/auth/google',
    { config: { rateLimit: federatedRateLimit } },
    async (request, reply) => handlePublicGoogleAuth(request, app, reply),
  );

  app.post(
    '/api/auth/register',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request) => handlePublicAuthRegister(request, app),
  );

  app.post(
    '/api/auth/password/reset/request',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request) => handlePublicPasswordResetRequest(request, app),
  );

  app.post(
    '/api/auth/password/reset/confirm',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request) => handlePublicPasswordResetConfirm(request, app),
  );

  app.post(
    '/api/auth/password/change',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 5),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request, reply) => handlePublicPasswordChange(request, app, reply),
  );

  app.post(
    '/api/auth/otp/request',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request) => handlePublicOtpRequest(request, app),
  );

  app.post(
    '/api/auth/otp/verify',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 20),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request) => handlePublicOtpVerify(request, app),
  );

  app.get('/api/claims/:token/preview', async (request) => handlePublicClaimPreview(request, app));
  app.post('/api/claims/:token/accept', async (request) => handlePublicClaimAccept(request, app));
  app.get('/api/auth/invitations/:token/preview', async (request) => handlePublicTeamInvitationPreview(request, app));
  app.post(
    '/api/auth/invitations/:token/accept',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request) => handlePublicTeamInvitationAccept(request, app),
  );

  const refreshIpCap = app.createRateLimit({
    max: REFRESH_IP_CAP_PER_WINDOW,
    timeWindow: config.get('RATE_LIMIT_WINDOW'),
    keyGenerator: (request: FastifyRequest) => `refresh-ip-cap:${request.ip}`,
  });

  app.post(
    '/api/auth/refresh',
    {
      // Teto por IP primeiro (600/janela), depois o limite da sessão (30/janela, chave = hash do cookie).
      // O plugin roda um limitador só por pedido; o teto por IP é conferido à mão (createRateLimit).
      onRequest: async (request, reply) => {
        const limit = await refreshIpCap(request);
        if (limit.isAllowed || !limit.isExceeded) return;
        reply.header('retry-after', limit.ttlInSeconds);
        throw Object.assign(new Error('Muitas renovações de sessão deste endereço. Espere um pouco e tente de novo.'), { statusCode: 429 });
      },
      config: {
        rateLimit: {
          max: REFRESH_SESSION_MAX_PER_WINDOW,
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
          keyGenerator: (request: FastifyRequest) => refreshRateLimitKey(request, config),
        },
      },
    },
    async (request, reply) => handlePublicAuthRefresh(request, app, reply),
  );

  app.post(
    '/api/auth/logout',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 30),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request, reply) => handlePublicAuthLogout(request, app, reply),
  );

  app.get('/api/auth/me', async (request) => handlePublicAuthMe(request, app));
  // F1-E1: troca de empresa no servidor (reemite a sessão no escopo da empresa escolhida).
  app.post(
    '/api/auth/session/company',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 20),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
        },
      },
    },
    async (request, reply) => handlePublicAuthSessionCompany(request, app, reply),
  );
  app.get('/api/auth/sessions', async (request) => handlePublicAuthSessions(request, app));
  app.get('/api/auth/security-events', async (request) => handlePublicAuthSecurityEvents(request, app));
  app.post('/api/auth/sessions/revoke-others', async (request) =>
    handlePublicAuthOtherSessionsRevoke(request, app),
  );
  app.patch('/api/auth/sessions/:sessionId', async (request) =>
    handlePublicAuthSessionRename(request, app),
  );
  app.delete('/api/auth/sessions/:sessionId', async (request) =>
    handlePublicAuthSessionRevoke(request, app),
  );
}
