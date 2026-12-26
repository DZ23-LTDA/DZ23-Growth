import { z } from 'zod';

import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { CancelledReturnsService } from '../fiscal/settlement/cancelled-returns.service.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FinanceScope } from '../finance/ledger/ledger.types.js';
import type { CancelledReturnsBackend } from '../fiscal/settlement/cancelled-returns.service.js';

/**
 * R27 DIN-1 (PEND-216 e PEND-162): notas de devolução canceladas que ainda pesam no financeiro.
 *
 *   GET   /api/finance/cancelled-returns        configurações do financeiro: aprovar (a prévia; não grava nada)
 *   POST  /api/finance/cancelled-returns/fix    configurações do financeiro: aprovar (confirma a prévia que a pessoa viu)
 *
 * Sessão → empresa → RBAC → perfil antes do corpo; serviço numa transação da empresa com a trilha na mesma transação.
 */
export type FinanceCancelledReturnsPluginDependencies = { backend: CancelledReturnsBackend<unknown>; audit?: AuditSink };

const fixBody = z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u) }).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: { type: 'object', required: ['code', 'message'], additionalProperties: true, properties: {
        code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } } },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação');
const common = { tags: ['Finance'], security: [{ bearerAuth: [] }] };
const schemas = {
  preview: {
    ...common, summary: 'Notas de devolução canceladas que ainda pesam no financeiro (prévia; não grava)',
    description: 'Por nota: abatimento a estornar, crédito a cancelar, crédito já usado (vira pendência) e valor preso em outra operação, em centavos. Até 100 por vez. Exige configurações do financeiro: aprovar.',
    response: { 200: ok('Prévia e previewHash'), 401: E401, 403: E403 },
  },
  fix: {
    ...common, summary: 'Desfaz no financeiro as notas de devolução canceladas da prévia',
    description: 'Corpo { previewHash }. Tudo numa transação; se algo mudou desde a prévia, nada é gravado. O que já foi usado ou está em outra operação vira pendência. Exige configurações do financeiro: aprovar.',
    // Para quem lê o contrato (pessoas e IAs); quem recusa é o zod, com `attachValidation`.
    body: { type: 'object', required: ['previewHash'], properties: { previewHash: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'previewHash da prévia que a pessoa viu' } } },
    response: { 200: ok('Notas acertadas e valores'), 400: errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido'), 401: E401, 403: E403,
      409: errorEnvelope(409, ['FINANCE_CANCELLED_RETURNS_CHANGED'], 'A prévia ficou velha; confira de novo'),
      503: errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado') },
  },
} as const;

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): { scope: FinanceScope; actorId: string } {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}
const accessFirst = (permission: 'workspace:data:read' | 'workspace:data:write') => async (request: FastifyRequest) => {
  sessionOf(request, permission);
  await requireAccess(request, { resource: 'finance_setup', action: 'approve' });
};

export async function registerFinanceCancelledReturnsRoutes(app: FastifyInstance, dependencies: FinanceCancelledReturnsPluginDependencies): Promise<void> {
  const service = new CancelledReturnsService(dependencies.backend);
  const sink = dependencies.audit ?? auditSinkOf(app);

  app.get('/api/finance/cancelled-returns', { schema: schemas.preview, preValidation: accessFirst('workspace:data:read') }, async (request) =>
    successResponse(await service.preview(sessionOf(request, 'workspace:data:read').scope), request.id));
  app.post('/api/finance/cancelled-returns/fix', { schema: schemas.fix, attachValidation: true, preValidation: accessFirst('workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { previewHash } = fixBody.parse(request.body ?? {});
    const hook = auditHook(request, sink);
    return successResponse(await service.fix({ ...session, audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook([event], transaction);
    } }, previewHash), request.id);
  });
}
