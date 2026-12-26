import { z } from 'zod';

import { AuditWriteError, auditHook } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { InventoryLedgerError } from '../inventory/ledger/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { requireCompanyWideAccess } from '../access-control/require-access.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/index.js';
import type { PendingSaleOutputsService } from '../inventory/pending-sale-outputs.service.js';

/**
 * PEND-278: vendas nascidas de orçamento do caixa que ficaram sem a baixa de estoque.
 *
 *   GET   /api/sales/pending-stock-outputs?after=            estoque: aprovar, empresa inteira (a lista; não grava nada)
 *   POST  /api/sales/pending-stock-outputs/:saleId/complete  estoque: aprovar, empresa inteira (completa a baixa de uma venda)
 *
 * Sessão → empresa → RBAC → perfil antes do corpo; tudo numa transação, com a trilha junto.
 */
export type PendingSaleOutputsPluginDependencies = { /** Sem o razão do Postgres (app de teste em memória), não há o que listar. */ service: PendingSaleOutputsService<unknown> | null; audit?: AuditSink | undefined };

const uuid = z.string().uuid().transform((value) => value.toLowerCase());
const listQuery = z.object({ after: uuid.optional() }).strict();
const saleParams = z.object({ saleId: uuid }).strict();
const completeBody = z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u), items: z.array(z.object({ productId: uuid, takeFromStock: z.boolean() }).strict()).min(1).max(2_000) }).strict();

const common = { tags: ['inventory'], security: [{ bearerAuth: [] }] };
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
  list: {
    ...common, summary: 'Vendas nascidas de orçamento do caixa sem a baixa de estoque (não grava)',
    description: 'Por venda e por produto: o que falta sair (qtyMilli, em milésimos), o saldo em mãos no depósito padrão de venda (onHandMilli), correction (contagem, saldo inicial ou ajuste manual depois da venda, com o dia), returned (devolvido pelo cliente: tudo ou parte) e takesByDefault, a sugestão. Também problem, quando não dá para completar, e o previewHash. Lê 50 vendas por vez: com next, peça de novo com after=next. Exige estoque: aprovar, da empresa inteira.',
    querystring: { type: 'object', properties: { after: { ...saleId, description: 'A última venda lida (next da página anterior)' } } },
    response: { 200: ok('items e next'), 400: E400, 401: E401, 403: E403 },
  },
  complete: {
    ...common, summary: 'Completa o estoque de uma venda da lista',
    description: 'items diz, para cada produto da venda, se ele sai do estoque (takeFromStock) ou se o saldo já está certo. O que sai vai do depósito padrão de venda, com a data de hoje e a data da venda no motivo; o custo entra no resultado do mês de hoje, e mês fechado não muda. A venda, a nota e o financeiro não mudam. A venda sai da lista mesmo quando nada saiu do estoque. Sem saldo, ou se algo mudou desde a lista, nada é gravado. Exige estoque: aprovar, da empresa inteira.',
    params: { type: 'object', required: ['saleId'], properties: { saleId } },
    // Para quem lê o contrato (pessoas e IAs); quem recusa é o zod, com `attachValidation`.
    body: { type: 'object', required: ['previewHash', 'items'], properties: {
      previewHash: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'previewHash da venda na lista que a pessoa viu' },
      items: { type: 'array', minItems: 1, maxItems: 2000, description: 'A escolha para cada produto da venda, todos, uma vez', items: { type: 'object', required: ['productId', 'takeFromStock'],
        properties: { productId: saleId, takeFromStock: { type: 'boolean', description: 'true: sai do estoque; false: o saldo já está certo, não mexe' } } } } } },
    response: { 200: ok('A venda, quantos produtos saíram (taken) e em quantos o saldo não mudou (kept)'), 400: E400, 401: E401, 403: E403,
      409: errorEnvelope(409, ['INVENTORY_PREVIEW_STALE', 'INVENTORY_INSUFFICIENT_STOCK', 'INVENTORY_LOT_EXPIRED', 'INVENTORY_DEFAULT_LOCATION_MISSING', 'INVENTORY_PRODUCT_NOT_FOUND', 'SALES_KIT_COMPONENTS_REQUIRED'],
        'A lista ficou velha, falta saldo ou falta cadastro; confira de novo'),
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
  await requireCompanyWideAccess(request, { resource: 'inventory', action: 'approve' });
};

export function registerPendingSaleOutputsRoutes(app: FastifyInstance, { service, audit: sink }: PendingSaleOutputsPluginDependencies): void {
  app.get('/api/sales/pending-stock-outputs', { schema: schemas.list, attachValidation: true, preValidation: accessFirst('workspace:data:read') }, async (request) => {
    const { scope } = sessionOf(request, 'workspace:data:read');
    const { after } = listQuery.parse(request.query ?? {});
    return successResponse(service ? await service.preview(scope, after ?? null) : { items: [], next: null }, request.id);
  });
  app.post('/api/sales/pending-stock-outputs/:saleId/complete', { schema: schemas.complete, attachValidation: true, preValidation: accessFirst('workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { saleId: id } = saleParams.parse(request.params);
    const { previewHash, items } = completeBody.parse(request.body ?? {});
    if (!service) throw new InventoryLedgerError('INVENTORY_PREVIEW_STALE', 'A venda não está mais na lista. Abra a lista de novo e confira.');
    const hook = auditHook(request, sink);
    return successResponse(await service.complete({ ...session, audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook([event], transaction);
    } }, id, previewHash, items), request.id);
  });
}