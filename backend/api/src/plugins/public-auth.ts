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

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';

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
    async (request) => handlePublicPasswordChange(request, app),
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

  app.post(
    '/api/auth/refresh',
    {
      config: {
        rateLimit: {
          max: Math.min(config.get('RATE_LIMIT_MAX'), 30),
          timeWindow: config.get('RATE_LIMIT_WINDOW'),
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
