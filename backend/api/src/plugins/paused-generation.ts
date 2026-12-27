import { z } from 'zod';

import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { BillingGenerationGate, GENERATION_KINDS } from '../billing/generation-gate/generation-gate.js';
import { PostgresGenerationPauses } from '../billing/generation-gate/postgres-generation-gate.js';
import { PlanLicenseRequiredError } from '../billing/usage/plan-limit.service.js';
import { DEFAULT_BUSINESS_TIME_ZONE, businessToday } from '../../../shared/src/business-date.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { successResponse } from '../core/responses.js';
import { requireAuthentication, requirePermission } from '../security/index.js';

import type { GenerationPauseStore, GenerationScope } from '../billing/generation-gate/generation-gate.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const confirmSchema = z.object({
  items: z.array(z.object({ kind: z.enum(GENERATION_KINDS), id: z.string().uuid() }).strict()).min(1).max(500),
}).strict();

/**
 * O que as rotinas deixaram de gerar enquanto a empresa esteve sem assinatura (billing/generation-gate). Ler é sempre aberto a
 * quem cuida da assinatura; confirmar cria compromisso novo e exige assinatura (a conferência geral já recusa sem ela).
 */
export async function registerPausedGenerationRoutes(app: FastifyInstance, dependencies: { pauses?: GenerationPauseStore } = {}): Promise<void> {
  const gate = new BillingGenerationGate({ licenses: app.billing.licenses, pauses: dependencies.pauses ?? new PostgresGenerationPauses(app.database) });
  const contextOf = async (request: FastifyRequest) => {
    const actor = requireAuthentication(request);
    const scope: GenerationScope = { tenantId: request.membershipContext?.tenantId ?? '', companyId: request.membershipContext?.companyId ?? '' };
    requirePermission(request, 'billing:manage', { ...scope, scope: 'company' });
    const now = new Date();
    const zone = dependencies.pauses ? DEFAULT_BUSINESS_TIME_ZONE : await app.database.withTenantScope(scope, (tx) => readCompanyTimeZone(tx, scope));
    return { actorId: actor.id, scope, now, today: businessToday(now, zone) };
  };

  app.get('/api/billing/paused-generation', async (request) => {
    const { scope, today } = await contextOf(request);
    return successResponse(await gate.list(scope, today), request.id);
  });

  app.post('/api/billing/paused-generation/confirm', async (request) => {
    const context = await contextOf(request);
    const { items } = confirmSchema.parse(request.body);
    const result = await gate.confirm(context.scope, { ...context, items });
    if (!result) throw new PlanLicenseRequiredError();
    const { confirmed, ...state } = result;
    if (confirmed.length > 0) {
      await auditSinkOf(app)?.record(request, {
        action: 'billing.generation.confirm', resource: 'billing_generation_pauses',
        summary: `Confirmou a geração do que ficou parado sem assinatura: ${confirmed.map((item) => item.label).join(', ')}`.slice(0, 500),
        after: { items: confirmed.map(({ kind, id, dueDate }) => ({ kind, id, dueDate })) },
      });
    }
    return successResponse(state, request.id);
  });
}
