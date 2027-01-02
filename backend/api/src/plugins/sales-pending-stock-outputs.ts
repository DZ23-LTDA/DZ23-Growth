import { z } from 'zod';

import { AuditWriteError, auditHook } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { InventoryLedgerError } from '../inventory/ledger/index.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { requireCompanyWideAccess } from '../access-control/require-access.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditEvent, AuditSink } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { PendingSaleOutputsService } from '../inventory/pending-sale-outputs.service.js';
import type { PendingSaleReturnsService } from '../inventory/pending-sale-returns.service.js';

/**
 * PEND-278 e PEND-328: vendas nascidas de orçamento do caixa, ou geradas por contrato recorrente, que ficaram sem a baixa de estoque.
 *
 *   GET   /api/sales/pending-stock-outputs?after=            estoque: aprovar, empresa inteira (a lista; não grava nada)
 *   POST  /api/sales/pending-stock-outputs/:saleId/complete  estoque: aprovar, empresa inteira (completa a baixa de uma venda)
 *
 *   GET   /api/sales/pending-stock-returns?afterReturn=&afterSale=              estoque: aprovar, empresa inteira (mercadoria devolvida com nota; não grava nada)
 *   POST  /api/sales/pending-stock-returns/:returnId/sales/:saleId/complete    estoque: aprovar, empresa inteira (volta ao estoque ou não mexe)
 *
 * Sessão → empresa → RBAC → perfil antes do corpo; tudo numa transação, com a trilha junto.
 */
export type PendingSaleOutputsPluginDependencies = { /** Sem o razão do Postgres (app de teste em memória), não há o que listar. */ service: PendingSaleOutputsService<unknown> | null; returns: PendingSaleReturnsService<unknown> | null; audit?: AuditSink | undefined };

const uuid = z.string().uuid().transform((value) => value.toLowerCase());
const listQuery = z.object({ after: uuid.optional() }).strict();
const saleParams = z.object({ saleId: uuid }).strict();
const completeBody = z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u), items: z.array(z.object({ productId: uuid, takeFromStock: z.boolean() }).strict()).min(1).max(2_000) }).strict();

const returnsQuery = z.object({ afterReturn: uuid.optional(), afterSale: uuid.optional() }).strict().refine((query) => (query.afterReturn === undefined) === (query.afterSale === undefined), 'Mande afterReturn e afterSale juntos');
const returnParams = z.object({ returnId: uuid, saleId: uuid }).strict();
const returnBody = z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/u), items: z.array(z.object({ productId: uuid, putBack: z.boolean() }).strict()).min(1).max(2_000) }).strict();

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
    ...common, summary: 'Vendas de orçamento do caixa ou de contrato recorrente sem a baixa de estoque (não grava)',
    description: 'source diz de onde a venda nasceu: orcamento_do_caixa ou contrato (gerada antes de o contrato mexer no estoque, ou num mês sem saldo). Por venda e por produto: o que falta sair (qtyMilli, em milésimos), o saldo em mãos no depósito padrão de venda (onHandMilli), correction (contagem, saldo inicial ou ajuste manual depois da venda, com o dia), returned (devolvido pelo cliente: tudo ou parte) e takesByDefault, a sugestão. Também problem, quando não dá para completar, e o previewHash. Lê 50 vendas por vez: com next, peça de novo com after=next. Exige estoque: aprovar, da empresa inteira.',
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
  returns: {
    ...common, summary: 'Mercadoria devolvida pelo cliente que ainda não voltou ao estoque (não grava)',
    description: 'Notas de devolução autorizadas de vendas que baixaram estoque, sem decisão. Por devolução, venda e produto: quanto o cliente devolveu (qtyMilli, em milésimos; kit pelos componentes), o saldo em mãos (onHandMilli), correction (entrada manual, ajuste, saldo inicial ou contagem no dia da devolução ou depois) e returnsByDefault (a sugestão). problem diz por que não dá para decidir agora. next traz a chave da próxima página.',
    querystring: { type: 'object', properties: { afterReturn: { ...saleId, description: 'returnId de next da página anterior' }, afterSale: { ...saleId, description: 'saleId de next da página anterior' } } },
    response: { 200: ok('items e next'), 400: E400, 401: E401, 403: E403 },
  },
  completeReturn: {
    ...common, summary: 'Volta ao estoque a mercadoria devolvida, ou anota que não voltou',
    description: 'items diz, para cada produto da devolução, se ele volta ao estoque (putBack) ou não. O que volta entra hoje, no depósito e no lote de onde saiu, pela parte exata do valor da saída; no relatório de CMV, diminui o mês de hoje. Nas margens dos Indicadores o custo sai no dia em que o financeiro lançou a devolução, junto com o valor dela; o mês da venda não muda. Se a nota for cancelada, a mercadoria sai do estoque de novo. A nota, a venda e o financeiro não mudam. Se algo mudou desde a lista: 409 e nada é gravado.',
    params: { type: 'object', required: ['returnId', 'saleId'], properties: { returnId: saleId, saleId } },
    body: { type: 'object', required: ['previewHash', 'items'], properties: {
      previewHash: { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'previewHash da devolução na lista que a pessoa viu' },
      items: { type: 'array', minItems: 1, maxItems: 2000, description: 'A escolha para cada produto da devolução, todos, uma vez', items: { type: 'object', required: ['productId', 'putBack'],
        properties: { productId: saleId, putBack: { type: 'boolean', description: 'true: volta ao estoque; false: não mexe no saldo' } } } } } },
    response: { 200: ok('A devolução, quantos produtos voltaram (returned) e em quantos o saldo não mudou (kept)'), 400: E400, 401: E401, 403: E403,
      409: errorEnvelope(409, ['INVENTORY_PREVIEW_STALE', 'INVENTORY_LOCATION_INACTIVE'], 'A lista ficou velha, há contagem em andamento ou o depósito está inativo; confira de novo'),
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

export function registerPendingSaleOutputsRoutes(app: FastifyInstance, { service, returns, audit: sink }: PendingSaleOutputsPluginDependencies): void {
  const auditOf = (request: FastifyRequest) => {
    const hook = auditHook(request, sink);
    return async (event: AuditEvent, transaction: DatabaseTransaction | undefined) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook([event], transaction);
    };
  };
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
    return successResponse(await service.complete({ ...session, audit: auditOf(request) }, id, previewHash, items), request.id);
  });
  app.get('/api/sales/pending-stock-returns', { schema: schemas.returns, attachValidation: true, preValidation: accessFirst('workspace:data:read') }, async (request) => {
    const { scope } = sessionOf(request, 'workspace:data:read');
    const { afterReturn, afterSale } = returnsQuery.parse(request.query ?? {});
    return successResponse(returns ? await returns.preview(scope, afterReturn && afterSale ? { returnId: afterReturn, saleId: afterSale } : null) : { items: [], next: null }, request.id);
  });
  app.post('/api/sales/pending-stock-returns/:returnId/sales/:saleId/complete', { schema: schemas.completeReturn, attachValidation: true, preValidation: accessFirst('workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const key = returnParams.parse(request.params);
    const { previewHash, items } = returnBody.parse(request.body ?? {});
    if (!returns) throw new InventoryLedgerError('INVENTORY_PREVIEW_STALE', 'A devolução não está mais na lista. Abra a lista de novo e confira.');
    return successResponse(await returns.complete({ ...session, audit: auditOf(request) }, key, previewHash, items), request.id);
  });
}
