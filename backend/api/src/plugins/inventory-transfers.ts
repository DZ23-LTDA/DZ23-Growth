import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { INVENTORY_LEDGER_ERROR_CODES, canViewInventoryCost, inventoryLedgerErrorStatus } from '../inventory/ledger/index.js';
import { INVENTORY_TRANSFER_ERROR_CODES, InventoryTransferService, inventoryTransferErrorStatus, postgresTransferBackend } from '../inventory/transfers/index.js';
import { blindPreviewLine, blindScopeFor, blindWriteGuard, withBlindShortage } from './inventory-blind-count.js';
import { inventoryAccessFirst as accessFirst, inventorySessionOf as sessionOf, inventoryUnitAllowed as unitAllowed } from './inventory-route-access.js';
import { documentQuery, documentParams, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { InventoryActorContext } from '../inventory/locations/index.js';
import type { InventoryScope, InventoryTransferBackend, Transfer, TransferPreview } from '../inventory/transfers/index.js';
import type { BlindScope } from './inventory-blind-count.js';

/**
 * F5-B4: transferência entre depósitos (ADR-0007 §2.9 (e), §2.10).
 *
 *   GET  /api/inventory/v2/transfers                 estoque: ver      lista (origem e destino visíveis; created_at DESC, id DESC)
 *   GET  /api/inventory/v2/transfers/:id             estoque: ver      uma transferência com as linhas
 *   POST /api/inventory/v2/transfers                 estoque: criar    rascunho idempotente (idempotencyKey 16–128)
 *   GET  /api/inventory/v2/transfers/:id/preview     estoque: criar    prévia: disponível na origem e valor ESTIMADO (fora do hash)
 *   POST /api/inventory/v2/transfers/:id/complete    estoque: criar    conclui com previewHash: saída e entrada na MESMA transação
 *   POST /api/inventory/v2/transfers/:id/cancel      estoque: excluir  cancela o rascunho
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa da sessão → RBAC → perfil (403 ACCESS_*, antes do corpo, no
 * `preValidation`) → zod (400) → unidade do usuário (os DOIS depósitos ao alcance; fora → 404, igual ao inexistente) →
 * serviço numa transação da empresa, com a trilha na MESMA transação. Valor (estimado e real) só para quem pode ver custo
 * (R-F5-08); os outros recebem só quantidade e `costVisible: false`.
 * FIX-O13B (R2-M-02): com contagem cega ativa, quem não aprova inventário recebe a prévia sem o disponível da linha em contagem
 * e o 409 de falta de estoque da conclusão sem o número (`inventory-blind-count.ts`).
 * Junção: `app.ts` chama `registerInventoryTransferRoutes(app, …)` depois de `registerAccessControl` e de
 * `registerAuditTrailRoutes`.
 */
export type InventoryTransferPluginDependencies = {
  /** Padrão: Postgres (`app.database`). App de teste: `inMemoryTransferBackend()`. */
  backend?: InventoryTransferBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
};

type Session = { scope: InventoryScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const KEY = z.string().trim().min(16).max(128);
const idParams = z.object({ id: UUID }).strict();
const listQuery = z.object({
  status: z.enum(['rascunho', 'concluida', 'cancelada']).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
const createBody = z.object({
  idempotencyKey: KEY,
  fromLocationId: UUID,
  toLocationId: UUID,
  reason: z.string().trim().max(500).nullable().optional(),
  items: z.array(z.object({ productId: UUID, lotId: UUID.nullable().optional(), qtyMilli: z.number().int().positive().max(999_999_999_999_999) }).strict()).min(1).max(200),
}).strict();
const completeBody = z.object({
  idempotencyKey: KEY,
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: use o valor da prévia.'),
}).strict();
const cancelBody = z.object({ reason: z.string().trim().min(1).max(500), idempotencyKey: KEY.optional() }).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (o esquema Fastify só descreve; quem valida é o zod, depois do acesso)
 * ---------------------------------------------------------------------------------------------- */

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const codesWith = (status: number) => [
  ...INVENTORY_LEDGER_ERROR_CODES.filter((code) => inventoryLedgerErrorStatus(code) === status),
  ...INVENTORY_TRANSFER_ERROR_CODES.filter((code) => inventoryTransferErrorStatus(code) === status),
];
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY), ou a unidade está fora do seu acesso');
const E404 = errorEnvelope(404, codesWith(404), 'Transferência, depósito, produto ou lote não encontrado nesta empresa (ou de unidade fora do seu acesso)');
const E409 = errorEnvelope(409, codesWith(409), 'Conflito (saldo insuficiente, estado, prévia velha, chave reusada, depósito inativo, concorrência)');
// JUNÇÃO O14 (FIX-O14B, Ruling R-O14B-01): a escrita manual de quem não aprova inventário é recusada antes de gravar durante a contagem cega.
const E409_BLIND_WRITE = errorEnvelope(409, [...codesWith(409), 'INVENTORY_COUNT_IN_PROGRESS'],
  'Conflito (saldo insuficiente, estado, prévia velha, chave reusada, depósito inativo, concorrência); ou INVENTORY_COUNT_IN_PROGRESS (contagem cega do produto no depósito, para quem não aprova inventário: nada é gravado; details { locationId, productIds, blindCount: true }, sem número)');
const E422 = errorEnvelope(422, codesWith(422), 'Regra da transferência (mesmo depósito, linhas, lote, quantidade)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Estoque'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const read = { 200: ok('Leitura do estoque'), 400: E400, 401: E401, 403: E403 };
const write = { 200: ok('O mesmo de antes (mesma chave)'), 201: ok('Gravado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };

const schemas = {
  list: { tags, security, summary: 'Transferências entre depósitos', description: 'Exige estoque: ver. Só as de origem e destino ao alcance; mais recentes primeiro.', response: read },
  get: { tags, security, params, summary: 'Uma transferência', description: 'Exige estoque: ver. Valor real só para quem pode ver custo.', response: { ...read, 404: E404 } },
  create: {
    tags, security, summary: 'Transferência em rascunho (idempotente)',
    description: 'Corpo { idempotencyKey (16–128), fromLocationId, toLocationId (diferente), reason?, items: [{ productId, lotId? (null = FEFO), qtyMilli }] (1–200) }. Exige estoque: criar.',
    response: write,
  },
  preview: {
    tags, security, params, summary: 'Prévia da transferência',
    description: 'Exige estoque: criar. Disponível na origem agora e valor ESTIMADO ao custo médio (fora do previewHash; uma venda no meio não invalida a prévia). FIX-O13B (R2-M-02): com contagem cega ativa, quem não aprova inventário recebe a linha do produto em contagem na origem SEM availableQtyMilli e sufficient (e sem o estimado quando a contagem é na empresa), com blindCount: true na linha e blindCountActive: true na resposta; o previewHash não muda.',
    response: { ...read, 404: E404, 409: E409 },
  },
  complete: {
    tags, security, params, summary: 'Conclui a transferência',
    description: 'Corpo { idempotencyKey, previewHash }. Saída e entrada na MESMA transação, pelo mesmo valor; lote e validade acompanham; sem saldo, 409 e nada é gravado. Exige estoque: criar. FIX-O13B (R2-M-02, contagem cega): para quem não aprova inventário, o 409 INVENTORY_INSUFFICIENT_STOCK/INVENTORY_LOT_EXPIRED de produto em contagem cega vem com mensagem genérica e details sem availableQtyMilli/expiredQtyMilli, com blindCount: true. FIX-O14B (R3-B-03, Ruling R-O14B-01): com contagem cega ativa (aberta, contando ou em revisão) do produto no depósito de origem ou de destino, quem não aprova inventário recebe 409 INVENTORY_COUNT_IN_PROGRESS ANTES de gravar (mensagem pt-BR: a operação fica parada até a contagem terminar; esperar ou pedir a quem aprova o inventário; details { locationId, productIds, blindCount: true }, sem número nenhum). Quem aprova inventário e o dono seguem normalmente.',
    response: { ...write, 409: E409_BLIND_WRITE },
  },
  cancel: { tags, security, params, summary: 'Cancela o rascunho', description: 'Corpo { reason, idempotencyKey? }. Só rascunho. Exige estoque: excluir.', response: write },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso, sessão e custo
 * ---------------------------------------------------------------------------------------------- */

// FIX-F5-O3b (B4): sessão (`sessionOf`), barreiras antes do corpo (`accessFirst`), marca do DONO (vê todas as unidades,
// FIX-F5-O3 M5) e filtro de unidade (`unitAllowed`) vêm do helper compartilhado dos plugins de estoque
// (`inventory-route-access.ts`).

async function costVisible(request: FastifyRequest, action: Extract<AccessAction, 'view' | 'create' | 'delete'>): Promise<boolean> {
  return canViewInventoryCost(await requireCompanyWideAccess(request, { resource: 'inventory', action }));
}

function transferView(transfer: Transfer, canCost: boolean) {
  const { completedValueCents, ...rest } = transfer;
  return canCost ? { ...rest, completedValueCents } : rest;
}

/**
 * FIX-O13B (R2-M-02, a): na prévia de quem não aprova inventário, a linha do produto em contagem cega na ORIGEM vem sem o
 * disponível e sem "suficiente"; em contagem na empresa, sem o estimado — e então o total estimado some também (a soma sem a
 * linha seria a pista). O previewHash não muda: cobre só o que a pessoa decide.
 */
function previewView(preview: TransferPreview, canCost: boolean, blind: BlindScope) {
  const lines = preview.lines.map(({ estimatedValueCents, ...line }) => blindPreviewLine(canCost ? { ...line, estimatedValueCents } : line, preview.transfer.fromLocationId, blind));
  const companyHidden = lines.some((line) => line.company);
  return {
    transfer: transferView(preview.transfer, canCost),
    previewHash: preview.previewHash,
    lines: lines.map((line) => line.line),
    ...(canCost ? { ...(companyHidden ? {} : { estimatedValueCents: preview.estimatedValueCents }), estimated: true } : { cost: 'custo: sem permissão' }),
    ...(lines.some((line) => line.location || line.company) ? { blindCountActive: true } : {}),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerInventoryTransferRoutes(app: FastifyInstance, dependencies: InventoryTransferPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresTransferBackend(app.database) as InventoryTransferBackend<unknown>);
  const service = new InventoryTransferService<unknown>(backend);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = (request: FastifyRequest, session: Session): InventoryActorContext => {
    const hook = auditHook(request, sink);
    return {
      ...session,
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction);
      },
    };
  };

  /** Depósitos ao alcance (empresa e unidades da pessoa), lidos numa transação curta ANTES da operação (preparar fora). */
  const visibility = async (request: FastifyRequest, session: Session, permission: Permission) => {
    const locations = await backend.transaction(session.scope, (tx) => backend.ledgerRepository.allLocations(tx, session.scope));
    const ids = new Set(locations.filter((location) => unitAllowed(request, session, permission, location.businessUnitId)).map((location) => location.id));
    return { ids, visible: (locationId: string) => ids.has(locationId.toLowerCase()) };
  };
  /** FIX-O13B (R2-M-02): o recorte da contagem cega de quem pede (todos os depósitos da empresa), numa transação curta. */
  const blindOf = (request: FastifyRequest, session: Session) => backend.transaction(session.scope, async (tx) =>
    blindScopeFor(request, backend.blindCounts, tx, session.scope, (await backend.ledgerRepository.allLocations(tx, session.scope)).map((location) => location.id)));

  app.get('/api/inventory/v2/transfers', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const canCost = await costVisible(request, 'view');
    const { ids } = await visibility(request, session, 'workspace:data:read');
    const result = await service.list(session.scope, {
      locationIds: [...ids], ...(query.status ? { status: query.status } : {}), limit: query.pageSize, offset: (query.page - 1) * query.pageSize,
    });
    return successResponse({ items: result.items.map((transfer) => transferView(transfer, canCost)), page: query.page, pageSize: query.pageSize, total: result.total, costVisible: canCost }, request.id);
  });

  app.get('/api/inventory/v2/transfers/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id } = idParams.parse(request.params ?? {});
    const canCost = await costVisible(request, 'view');
    const { visible } = await visibility(request, session, 'workspace:data:read');
    return successResponse({ transfer: transferView(await service.get(session.scope, id, { visible }), canCost), costVisible: canCost }, request.id);
  });

  app.post('/api/inventory/v2/transfers', { schema: schemas.create, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey, ...body } = createBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'create');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const result = await service.create(contextOf(request, session), {
      fromLocationId: body.fromLocationId, toLocationId: body.toLocationId, reason: body.reason ?? null,
      items: body.items.map((item) => ({ productId: item.productId, lotId: item.lotId ?? null, qtyMilli: item.qtyMilli })),
    }, idempotencyKey, { visible });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ transfer: transferView(result.transfer, canCost), replayed: result.replayed, costVisible: canCost }, request.id));
  });

  app.get('/api/inventory/v2/transfers/:id/preview', { schema: { ...schemas.preview, ...semFiltros(), ...documentParams(idParams) }, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const canCost = await costVisible(request, 'create');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const preview = await service.preview(session.scope, id, { visible });
    // Lido DEPOIS da prévia: uma contagem aberta até aqui já esconde.
    return successResponse({ ...previewView(preview, canCost, await blindOf(request, session)), costVisible: canCost }, request.id);
  });

  app.post('/api/inventory/v2/transfers/:id/complete', { schema: schemas.complete, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = completeBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'create');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    // FIX-O14B (R3-B-03, Ruling R-O14B-01): produto em contagem cega na origem ou no destino → quem não aprova não conclui.
    const beforePost = blindWriteGuard(request, backend.blindCounts, session.scope);
    const result = await withBlindShortage(() => service.complete(contextOf(request, session), id, { previewHash: body.previewHash, idempotencyKey: body.idempotencyKey }, { visible, beforePost }),
      () => blindOf(request, session));
    return reply.status(result.replayed ? 200 : 201).send(successResponse({
      transfer: transferView(result.transfer, canCost),
      movements: result.movements.map(({ valueCents, ...movement }) => (canCost ? { ...movement, valueCents } : movement)),
      replayed: result.replayed, costVisible: canCost,
    }, request.id));
  });

  app.post('/api/inventory/v2/transfers/:id/cancel', { schema: schemas.cancel, preValidation: accessFirst('delete') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = cancelBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'delete');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const result = await service.cancel(contextOf(request, session), id, body.reason, { visible });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ transfer: transferView(result.transfer, canCost), replayed: result.replayed, costVisible: canCost }, request.id));
  });
}
