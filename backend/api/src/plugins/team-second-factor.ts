import { requireAccess } from '../access-control/require-access.js';
import {
  handleSaveTeamSecondFactorPolicy,
  handleTeamEmailProof,
  handleTeamSecondFactorPeople,
  handleTeamSecondFactorPolicy,
  handleTeamSecondFactorRequests,
  handleTeamSecondFactorResolve,
} from '../routes/access-profiles/team-second-factor.handlers.js';
import { secondFactorRequestListSchema, secondFactorResolveSchema, teamSecondFactorPeopleSchema, teamSecondFactorPolicySchema } from './second-factor-request.schemas.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance } from 'fastify';

/** Exigir de todos (`users.edit`) e decidir o pedido de quem perdeu o aparelho (só o dono). */
export async function registerTeamSecondFactorRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  const limited = { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 30), timeWindow: config.get('RATE_LIMIT_WINDOW') } };
  app.get('/api/access/second-factor-policy', { schema: teamSecondFactorPolicySchema.read }, async (request) => handleTeamSecondFactorPolicy(request, app));
  app.put('/api/access/second-factor-policy', {
    config: limited,
    schema: teamSecondFactorPolicySchema.save,
    // Quem não pode recebe 403 antes de o corpo ser conferido.
    preValidation: async (request) => { await requireAccess(request, { resource: 'users', action: 'edit' }); },
  }, async (request) => handleSaveTeamSecondFactorPolicy(request, app));
  app.get('/api/access/second-factor-people', { schema: teamSecondFactorPeopleSchema.list }, async (request) => handleTeamSecondFactorPeople(request, app));
  app.post('/api/access/second-factor-people/:userId/email-proof', { config: limited, schema: teamSecondFactorPeopleSchema.emailProof }, async (request) => handleTeamEmailProof(request, app));
  app.get('/api/access/second-factor-requests', {
    schema: {
      tags: ['Access'], security: secondFactorRequestListSchema.security, summary: 'Lista os pedidos de recuperação das pessoas das empresas do dono',
      description: 'Para quem não é dono, ou para pessoas que também estão em empresas de outro dono, nada aparece.',
    },
  }, async (request) => handleTeamSecondFactorRequests(request, app));
  app.post('/api/access/second-factor-requests/:id/resolve', {
    config: limited,
    schema: {
      ...secondFactorResolveSchema, tags: ['Access'], summary: 'O dono recusa ou libera um pedido de recuperação da equipe',
      response: { ...secondFactorResolveSchema.response, 403: { description: 'Falta confirmar a identidade (AUTH_STEP_UP_REQUIRED) ou o pedido é da própria pessoa.', type: 'object', additionalProperties: true } },
    },
  }, async (request) => handleTeamSecondFactorResolve(request, app));
}
