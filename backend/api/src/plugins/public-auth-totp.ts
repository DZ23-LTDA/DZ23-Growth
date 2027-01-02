import {
  handleRecoveryCodesGenerate,
  handleRecoveryCodesStatus,
  handleStepUpCode,
  handleStepUpPassword,
  handleStepUpStatus,
  handlePublicAuthLoginTotp,
  handlePublicAuthTotpConfirm,
  handlePublicAuthTotpDisable,
  handlePublicAuthTotpSetup,
  handlePublicAuthTotpStatus,
  handleCancelOwnSecondFactorRequest,
  handlePublicSecondFactorRequest,
} from '../routes/auth/index.js';
import { identityConfirmationSchemas } from './identity-confirmation.schemas.js';
import { ownSecondFactorCancelSchema, secondFactorRequestSchema } from './second-factor-request.schemas.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';

/**
 * F1-E3: rotas da verificação em duas etapas. A exigência do código no login não depende deste
 * plugin (o login consulta o mesmo `totpServiceFor(app)`); aqui ficam só a gestão do 2FA e o
 * segundo passo do login. Limites de requisição curtos: código de 6 dígitos não aguenta volume.
 */
export async function registerPublicAuthTotpRoutes(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const strict = {
    config: {
      rateLimit: {
        max: Math.min(config.get('RATE_LIMIT_MAX'), 5),
        timeWindow: config.get('RATE_LIMIT_WINDOW'),
      },
    },
  };
  const login = {
    config: {
      rateLimit: {
        max: Math.min(config.get('RATE_LIMIT_MAX'), 10),
        timeWindow: config.get('RATE_LIMIT_WINDOW'),
      },
    },
  };

  app.get('/api/auth/totp/status', async (request) => handlePublicAuthTotpStatus(request, app));
  app.post('/api/auth/totp/setup', strict, async (request) => handlePublicAuthTotpSetup(request, app));
  app.post('/api/auth/totp/confirm', strict, async (request) => handlePublicAuthTotpConfirm(request, app));
  app.post('/api/auth/totp/disable', strict, async (request) => handlePublicAuthTotpDisable(request, app));
  app.post('/api/auth/login/totp', login, async (request, reply) => handlePublicAuthLoginTotp(request, app, reply));
  // CHAVE-1: confirmação de identidade da sessão aberta e códigos de recuperação da conta.
  app.get('/api/auth/step-up', { schema: identityConfirmationSchemas.status }, async (request) => handleStepUpStatus(request, app));
  app.post('/api/auth/step-up/code', { ...strict, schema: identityConfirmationSchemas.code }, async (request) => handleStepUpCode(request, app));
  app.post('/api/auth/step-up/password', { ...strict, schema: identityConfirmationSchemas.password }, async (request) => handleStepUpPassword(request, app));
  app.get('/api/auth/recovery-codes', { schema: identityConfirmationSchemas.codesStatus }, async (request) => handleRecoveryCodesStatus(request, app));
  app.post('/api/auth/recovery-codes', { ...strict, schema: identityConfirmationSchemas.codesGenerate }, async (request) => handleRecoveryCodesGenerate(request, app));
  app.post('/api/auth/second-factor-requests', { ...strict, schema: secondFactorRequestSchema }, async (request) => handlePublicSecondFactorRequest(request, app));
  app.post('/api/auth/second-factor-requests/cancel', { ...strict, schema: ownSecondFactorCancelSchema }, async (request) => handleCancelOwnSecondFactorRequest(request, app));
}
