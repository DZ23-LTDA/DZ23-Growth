import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { z } from 'zod';

import { requireAccess } from '../../access-control/require-access.js';
import { accountChangesFor } from '../../auth/account-changes/account-change.runtime.js';
import { AccountChangeRejected } from '../../auth/account-changes/account-change.service.js';
import { successResponse } from '../../core/responses.js';
import { requireAuthentication } from '../../security/index.js';
import { requireIdentityConfirmation } from '../auth/identity-confirmation.js';
import { PublicAuthError } from '../auth/public-auth.errors.js';
import { resolutionError, resolutionSchema, secondFactorRequestParamsSchema } from '../platform/second-factor-requests.handlers.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessScope } from '../../access-control/access.repository.js';
import type { OpenSecondFactorRequest } from '../../auth/account-changes/account-change.service.js';
import type { SuccessResponse } from '../../core/responses.js';
import type { DatabaseTransaction } from '../../database/index.js';

/*
 * Segundo fator da equipe: a empresa pode pedir de todos, e o dono ajuda quem perdeu o aparelho. Dono, administrador e quem mexe com
 * dinheiro, contratos, notas, acessos, consulta de crédito ou pedidos de privacidade precisam sempre: isso não é configuração, e nenhuma rota dispensa.
 */
const personParamsSchema = z.object({ userId: z.string().uuid() }).strict();
const policySchema = z.object({ requiredForAll: z.boolean() }).strict();
export type TeamSecondFactorPolicy = { requiredForAll: boolean };

export async function handleTeamSecondFactorPolicy(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<TeamSecondFactorPolicy>> {
  const scope = await teamScope(request);
  const requiredForAll = await app.database.withTenantScope(scope, (transaction) => readPolicy(transaction, scope));
  return successResponse({ requiredForAll }, request.id);
}

/** Quem muda confirma a identidade: na prática, já ativou a própria proteção antes de pedir a dos outros. */
export async function handleSaveTeamSecondFactorPolicy(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<TeamSecondFactorPolicy>> {
  const scope = await teamScope(request);
  const { requiredForAll } = policySchema.parse(request.body);
  await requireIdentityConfirmation(app, request);
  const actorId = requireAuthentication(request).id;
  await app.database.withTenantScope(scope, async (transaction) => {
    const before = await readPolicy(transaction, scope);
    if (before === requiredForAll) return;
    const updated = await transaction.execute(sql`
      UPDATE public.company_settings SET second_factor_for_all = ${requiredForAll}, updated_by = ${actorId}, updated_at = now()
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL
      RETURNING id
    `);
    // Empresa que nunca gravou configurações ainda não tem linha.
    if (updated.rows.length === 0) {
      await transaction.execute(sql`
        INSERT INTO public.company_settings (id, tenant_id, company_id, second_factor_for_all, created_by, updated_by)
        VALUES (${randomUUID()}::uuid, ${scope.tenantId}, ${scope.companyId}, ${requiredForAll}, ${actorId}, ${actorId})
      `);
    }
    await app.auditTrail.recordInTransaction(request, {
      action: 'access.second_factor.policy', resource: 'company_settings', recordId: scope.companyId,
      summary: requiredForAll ? 'Passou a pedir a verificação em duas etapas de todos da empresa' : 'Deixou de pedir a verificação em duas etapas de todos da empresa',
      before: { requiredForAll: before }, after: { requiredForAll },
    }, transaction);
  });
  return successResponse({ requiredForAll }, request.id);
}

/** Só aparecem as pessoas que estão inteiramente nas empresas deste dono. Para quem não é dono, a lista vem vazia. */
export async function handleTeamSecondFactorRequests(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<OpenSecondFactorRequest[]>> {
  const ownerId = requireAuthentication(request).id;
  return successResponse(await accountChangesFor(app).listTeamSecondFactorRequests(ownerId), request.id);
}

/** O dono decide como a administração master decide: com a própria identidade confirmada, motivo escrito e como conferiu quem pediu. */
export async function handleTeamSecondFactorResolve(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<{ resolved: true }>> {
  const ownerId = requireAuthentication(request).id;
  const { id } = secondFactorRequestParamsSchema.parse(request.params);
  const resolution = resolutionSchema.parse(request.body);
  await requireIdentityConfirmation(app, request);
  try {
    await accountChangesFor(app).resolveSecondFactorRequest({ id, ownerId, ...resolution });
  } catch (error) {
    if (!(error instanceof AccountChangeRejected)) throw error;
    throw resolutionError(error.reason);
  }
  request.log.info({ event: 'team_second_factor_request_resolved', requestId: id, decision: resolution.decision, ownerId }, 'pedido de segundo fator resolvido pelo dono');
  return successResponse({ resolved: true }, request.id);
}

/** Quem da empresa precisa e ainda não ativou. `canSendEmail` false: o pedido de comprovação não teria como chegar. */
export type PendingProtection = {
  enforced: boolean;
  canSendEmail: boolean;
  people: Array<{ userId: string; name: string; email: string; emailProven: boolean; dueAt: string | null }>;
};

export async function handleTeamSecondFactorPeople(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<PendingProtection>> {
  const scope = await teamScope(request);
  const [enforced, people] = await Promise.all([app.secondFactorPolicy.enforced(), pendingPeople(app, scope)]);
  return successResponse({ enforced, canSendEmail: app.secondFactorPolicy.emailProblem() === undefined, people }, request.id);
}

/** Manda de novo, para o e-mail da própria pessoa, o link que comprova o endereço. Quem pede não vê o link nem cadastra nada por ela. */
export async function handleTeamEmailProof(request: FastifyRequest, app: FastifyInstance): Promise<SuccessResponse<{ requested: true }>> {
  const scope = await teamScope(request);
  const { userId } = personParamsSchema.parse(request.params);
  const person = (await pendingPeople(app, scope)).find((item) => item.userId === userId && !item.emailProven);
  if (!person) throw new PublicAuthError('TEAM_EMAIL_PROOF_NOT_PENDING', 'Esta pessoa não está mais esperando a comprovação do e-mail. Atualize a lista.');
  if (app.secondFactorPolicy.emailProblem()) {
    throw new PublicAuthError('TEAM_EMAIL_UNAVAILABLE', 'O envio de e-mail não está funcionando agora. Nada foi enviado; enquanto isso, ninguém nesta situação é bloqueado.');
  }
  await app.accountFlows.requestEmailProof(person.email, app.database);
  await app.auditTrail.record(request, {
    action: 'access.second_factor.email_proof', resource: 'users', recordId: userId, summary: 'Pediu que a pessoa comprove o e-mail para proteger a conta',
  });
  return successResponse({ requested: true }, request.id);
}

async function pendingPeople(app: FastifyInstance, scope: AccessScope): Promise<PendingProtection['people']> {
  const result = await app.database.getClient().execute(sql`
    SELECT user_id::text AS user_id, name, email, email_proven, due_at FROM public.list_company_second_factor_pending(${scope.tenantId}, ${scope.companyId})
  `);
  return (result.rows as Array<{ user_id: string; name: string; email: string; email_proven: boolean; due_at: string | Date | null }>).map((row) => ({
    userId: row.user_id, name: row.name, email: row.email, emailProven: row.email_proven, dueAt: row.due_at ? new Date(row.due_at).toISOString() : null,
  }));
}

async function teamScope(request: FastifyRequest): Promise<AccessScope> {
  await requireAccess(request, { resource: 'users', action: 'edit' });
  const membership = request.membershipContext!;
  return { tenantId: membership.tenantId, companyId: membership.companyId! };
}

async function readPolicy(transaction: DatabaseTransaction, scope: AccessScope): Promise<boolean> {
  const result = await transaction.execute(sql`
    SELECT second_factor_for_all FROM public.company_settings
     WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND deleted_at IS NULL
  `);
  return (result.rows as Array<{ second_factor_for_all: boolean }>)[0]?.second_factor_for_all === true;
}
