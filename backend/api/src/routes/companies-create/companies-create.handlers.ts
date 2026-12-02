import { AuditWriteError, recordAuditMaybeInForeignTransaction } from '../../audit-trail/audit-writer.js';
import { AuthPluginError } from '../../security/auth/auth-errors.js';
import { requireAuthentication } from '../../security/index.js';
import { successResponse } from '../../core/responses.js';
import {
  assertCanCreateAdditionalCompany,
  createAdditionalCompany,
  createAdditionalCompanySchema,
} from '../../companies/use-cases/create-additional-company.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AuditSink } from '../../audit-trail/index.js';
import type { AdditionalCompanyActor, AdditionalCompanyRepository } from '../../companies/use-cases/create-additional-company.js';

export type CompaniesCreateRouteDependencies = {
  repository: AdditionalCompanyRepository;
  /** Trilha da app; sem ela a criação é recusada (falha fechada: nada sem auditoria). */
  audit: AuditSink | undefined;
};

/**
 * F2-H1: `POST /api/companies/additional`. Ordem: sessão → papel do inquilino (antes de ler o corpo)
 * → zod → criação numa transação com a trilha → 201 `{ companyId }`. O inquilino é SEMPRE o da
 * sessão (nunca do corpo). A troca para a empresa nova é do front (POST /api/auth/session/company).
 */
export async function handleCreateAdditionalCompany(
  request: FastifyRequest,
  reply: FastifyReply,
  dependencies: CompaniesCreateRouteDependencies,
) {
  const user = requireAuthentication(request);
  const membership = request.membershipContext;
  if (!membership?.tenantId) {
    throw new AuthPluginError('AUTH_REQUIRED', 'Authentication is required.');
  }
  const actor: AdditionalCompanyActor = {
    userId: user.id,
    tenantId: membership.tenantId,
    tenantRole: membership.tenantRole,
    sessionCompanyId: membership.companyId ?? null,
  };
  assertCanCreateAdditionalCompany(actor.tenantRole);
  const body = createAdditionalCompanySchema.parse(request.body);
  const sink = dependencies.audit;
  const result = await createAdditionalCompany({
    repository: dependencies.repository,
    audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
    },
    logUsage: (usage) => request.log.info(
      { event: 'company_additional_created', ...usage },
      'empresa adicional criada (DEC-67: uso registrado, sem bloqueio)',
    ),
  }, actor, body);
  return reply.status(201).send(successResponse({ companyId: result.companyId }, request.id));
}
