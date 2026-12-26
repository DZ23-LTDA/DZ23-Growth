import { z } from 'zod';

import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { UncollectedTaxesChangedError } from '../sales/uncollected-taxes.service.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { UncollectedTaxesService } from '../sales/uncollected-taxes.service.js';

/**
 * R27-B6 (PEND-146): vendas já confirmadas sem o IPI e o ICMS-ST que estão na nota.
 *
 *   GET   /api/sales/uncollected-taxes?after=     configurações do financeiro: aprovar (a prévia; não grava nada)
 *   POST  /api/sales/uncollected-taxes/charge     configurações do financeiro: aprovar (cobra a diferença das vendas escolhidas)
 *
 * Sessão → empresa → RBAC → perfil antes do corpo; tudo numa transação, com a trilha junto.
 */
export type UncollectedTaxesPluginDependencies = { /** Sem a conta do preço (app de teste em memória), não há o que comparar. */ service: UncollectedTaxesService<unknown> | null; audit?: AuditSink | undefined };

const uuid = z.string().uuid().transform((value) => value.toLowerCase());
const previewQuery = z.object({ after: uuid.optional() }).strict();
const chargeBody = z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u), after: uuid.nullish(), saleIds: z.array(uuid).min(1).max(50), dueDate: z.string().date() }).strict();

const common = { tags: ['sales'], security: [{ bearerAuth: [] }] };
const errorEnvelope = (status: number, codes: readonly string[], description: string) => ({
  description: `${status}: ${description}`, type: 'object', required: ['success', 'error'],
  properties: { success: { type: 'boolean', enum: [false] }, data: { nullable: true }, requestId: { type: 'string' }, timestamp: { type: 'string', format: 'date-time' },
    error: { type: 'object', required: ['code', 'message'], additionalProperties: true, properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } } } },
} as const);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação');
const saleId = { type: 'string', format: 'uuid' } as const;

const schemas = {
  preview: {
    ...common, summary: 'Vendas já confirmadas sem o IPI e o ICMS-ST na cobrança (prévia; não grava)',
    description: 'Por venda, em centavos: quanto foi cobrado (chargedCents), quanto a nota dá (noteCents), a diferença e o que já foi recebido; noteIssued diz se a nota já saiu. Lê 50 vendas por vez: com next, peça de novo com after=next. Exige configurações do financeiro: aprovar.',
    querystring: { type: 'object', properties: { after: { ...saleId, description: 'A última venda lida (next da página anterior)' } } },
    response: { 200: ok('items, totals, next e previewHash'), 400: E400, 401: E401, 403: E403 },
  },
  charge: {
    ...common, summary: 'Cobra a diferença de IPI e ICMS-ST das vendas escolhidas na prévia',
    description: 'Cria um título a receber por venda, só com a diferença e fora da receita; a venda, a nota e o título de antes não mudam. Se algo mudou desde a prévia, nada é gravado. Exige configurações do financeiro: aprovar.',
    // Para quem lê o contrato (pessoas e IAs); quem recusa é o zod, com `attachValidation`.
    body: { type: 'object', required: ['previewHash', 'saleIds', 'dueDate'], properties: {
      previewHash: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'previewHash da prévia que a pessoa viu' }, after: { ...saleId, nullable: true, description: 'O mesmo after da prévia' },
      saleIds: { type: 'array', minItems: 1, maxItems: 50, items: saleId }, dueDate: { type: 'string', format: 'date', description: 'Vencimento dos títulos novos' } } },
    response: { 200: ok('Vendas cobradas e a soma, em centavos'), 400: E400, 401: E401, 403: E403,
      409: errorEnvelope(409, ['SALES_UNCOLLECTED_TAXES_CHANGED'], 'A prévia ficou velha ou a venda escolhida não está nela; confira de novo'),
      503: errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado') },
  },
} as const;

type Permission = 'workspace:data:read' | 'workspace:data:write';
function sessionOf(request: FastifyRequest, permission: Permission) {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}
const accessFirst = (permission: Permission) => async (request: FastifyRequest) => {
  sessionOf(request, permission);
  await requireAccess(request, { resource: 'finance_setup', action: 'approve' });
};

export function registerUncollectedTaxesRoutes(app: FastifyInstance, { service, audit: sink }: UncollectedTaxesPluginDependencies): void {
  app.get('/api/sales/uncollected-taxes', { schema: schemas.preview, attachValidation: true, preValidation: accessFirst('workspace:data:read') }, async (request) => {
    const { scope } = sessionOf(request, 'workspace:data:read');
    const { after } = previewQuery.parse(request.query ?? {});
    return successResponse(service ? await service.preview(scope, after ?? null) : { items: [], totals: { sales: 0, differenceCents: 0 }, next: null, previewHash: '0'.repeat(64) }, request.id);
  });
  app.post('/api/sales/uncollected-taxes/charge', { schema: schemas.charge, attachValidation: true, preValidation: accessFirst('workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { after, ...body } = chargeBody.parse(request.body ?? {});
    if (!service) throw new UncollectedTaxesChangedError();
    const hook = auditHook(request, sink);
    return successResponse(await service.charge({ ...session, audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook([event], transaction);
    } }, { ...body, after: after ?? null }), request.id);
  });
}
