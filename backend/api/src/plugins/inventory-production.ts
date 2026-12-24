import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { INVENTORY_LEDGER_ERROR_CODES, canViewInventoryCost, inventoryLedgerErrorStatus, numericToFactor4 } from '../inventory/ledger/index.js';
import {
  INVENTORY_PRODUCTION_ERROR_CODES, InventoryBomService, InventoryProductionService, inventoryProductionErrorStatus, postgresProductionBackend,
} from '../inventory/production/index.js';
import { blindPreviewLine, blindScopeFor, blindWriteGuard, withBlindShortage } from './inventory-blind-count.js';
import { inventoryAccessFirst as accessFirst, inventorySessionOf as sessionOf, inventoryUnitAllowed as unitAllowed } from './inventory-route-access.js';
import { documentQuery, documentParams, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { InventoryActorContext } from '../inventory/locations/index.js';
import type {
  InventoryProductionBackend, InventoryScope, ProductionMovement, ProductionOrder, ProductionPreview, ProductionReversePreview,
} from '../inventory/production/index.js';
import type { BlindScope } from './inventory-blind-count.js';

/**
 * F5-B6: ficha técnica versionada e produção simples (ADR-0007 §2.2, §2.9 (f), §2.10).
 *
 *   GET  /api/inventory/v2/boms                                   estoque: ver      fichas (versões), por produto
 *   GET  /api/inventory/v2/boms/:id                               estoque: ver      uma versão com os componentes
 *   POST /api/inventory/v2/boms                                   estoque: editar   versão nova (a anterior termina na véspera)
 *   GET  /api/inventory/v2/production-orders                      estoque: ver      ordens (depósito visível; created_at DESC, id DESC)
 *   GET  /api/inventory/v2/production-orders/:id                  estoque: ver      uma ordem com o consumo calculado
 *   POST /api/inventory/v2/production-orders                      estoque: criar    rascunho idempotente pela ficha vigente
 *   GET  /api/inventory/v2/production-orders/:id/preview          estoque: criar    disponível e custo ESTIMADO (fora do hash)
 *   POST /api/inventory/v2/production-orders/:id/complete         estoque: criar    consumos + acabado na MESMA transação
 *   POST /api/inventory/v2/production-orders/:id/cancel           estoque: excluir  cancela o rascunho
 *   GET  /api/inventory/v2/production-orders/:id/reverse-preview  estoque: aprovar  o que o estorno desfaz (valores exatos)
 *   POST /api/inventory/v2/production-orders/:id/reverse          estoque: aprovar  estorno pelo valor exato, uma vez
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa da sessão → RBAC → perfil (403 ACCESS_*, antes do corpo, no
 * `preValidation`) → zod (400) → unidade do usuário (depósito da ordem ao alcance; fora → 404, igual ao inexistente) →
 * serviço numa transação da empresa, com a trilha na MESMA transação. Custo (estimado e real) só para quem pode ver custo
 * (R-F5-08); os outros recebem só quantidade e `costVisible: false`.
 * FIX-O13B (R2-M-02): com contagem cega ativa, quem não aprova inventário recebe a prévia sem o disponível do componente em
 * contagem e o 409 de falta de estoque da conclusão sem o número (`inventory-blind-count.ts`).
 * Junção: `app.ts` chama `registerInventoryProductionRoutes(app, …)` depois de `registerAccessControl` e de
 * `registerAuditTrailRoutes`.
 */
export type InventoryProductionPluginDependencies = {
  /** Padrão: Postgres (`app.database`). App de teste: `inMemoryProductionBackend()`. */
  backend?: InventoryProductionBackend<unknown>;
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
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use uma data AAAA-MM-DD.');
const HASH = z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: use o valor da prévia.');
const CENTS = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const idParams = z.object({ id: UUID }).strict();
const page = { page: z.coerce.number().int().min(1).max(100_000).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) };
const bomListQuery = z.object({ productId: UUID.optional(), ...page }).strict();
const bomBody = z.object({
  idempotencyKey: KEY,
  productId: UUID,
  validFrom: DATE,
  notes: z.string().trim().max(500).nullable().optional(),
  // Quantidade por unidade do acabado, texto de máquina com ponto e até 4 casas ("0.2500").
  items: z.array(z.object({ productId: UUID, quantity: z.string().regex(/^\d{1,10}(\.\d{1,4})?$/u, 'Quantidade: número com ponto e até 4 casas, como 0.2500.') }).strict()).min(1).max(100),
}).strict();
const orderListQuery = z.object({ status: z.enum(['rascunho', 'concluida', 'cancelada', 'estornada']).optional(), ...page }).strict();
const orderBody = z.object({
  idempotencyKey: KEY,
  productId: UUID,
  locationId: UUID,
  qtyMilli: z.number().int().positive().max(999_999_999_999_999),
  outputLot: z.object({ code: z.string().trim().min(1).max(60), expiresOn: DATE.nullable().optional(), manufacturedOn: DATE.nullable().optional() }).strict().nullable().optional(),
  reason: z.string().trim().max(500).nullable().optional(),
}).strict();
const previewQuery = z.object({ extraCostCents: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0) }).strict();
const completeBody = z.object({ idempotencyKey: KEY, previewHash: HASH, extraCostCents: CENTS }).strict();
const cancelBody = z.object({ reason: z.string().trim().min(1).max(500) }).strict();
const reverseBody = z.object({ idempotencyKey: KEY, previewHash: HASH, reason: z.string().trim().min(1).max(500) }).strict();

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
  ...INVENTORY_PRODUCTION_ERROR_CODES.filter((code) => inventoryProductionErrorStatus(code) === status),
];
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY), ou a unidade está fora do seu acesso');
const E404 = errorEnvelope(404, codesWith(404), 'Ficha, ordem, depósito ou produto não encontrado nesta empresa (ou de unidade fora do seu acesso)');
const E409 = errorEnvelope(409, codesWith(409), 'Conflito (saldo insuficiente, estado, prévia velha, chave reusada, sem ficha vigente, concorrência)');
// JUNÇÃO O14 (FIX-O14B, Ruling R-O14B-01): a escrita manual de quem não aprova inventário é recusada antes de gravar durante a contagem cega.
const E409_BLIND_WRITE = errorEnvelope(409, [...codesWith(409), 'INVENTORY_COUNT_IN_PROGRESS'],
  'Conflito (saldo insuficiente, estado, prévia velha, chave reusada, sem ficha vigente, concorrência); ou INVENTORY_COUNT_IN_PROGRESS (contagem cega do produto no depósito, para quem não aprova inventário: nada é gravado; details { locationId, productIds, blindCount: true }, sem número)');
const E422 = errorEnvelope(422, codesWith(422), 'Regra da ficha ou da produção (componente = produto, ciclo, lote, quantidade)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Estoque'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const read = { 200: ok('Leitura do estoque'), 400: E400, 401: E401, 403: E403 };
const write = { 200: ok('O mesmo de antes (mesma chave)'), 201: ok('Gravado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };

const schemas = {
  bomList: { tags, security, summary: 'Fichas técnicas (versões)', description: 'Exige estoque: ver. Filtro opcional por produto; versão mais nova primeiro.', response: read },
  bomGet: { tags, security, params, summary: 'Uma versão da ficha técnica', description: 'Exige estoque: ver.', response: { ...read, 404: E404 } },
  bomCreate: {
    tags, security, summary: 'Versão nova da ficha técnica (idempotente)',
    description: 'Corpo { idempotencyKey (16–128), productId, validFrom (AAAA-MM-DD, hoje ou depois), notes?, items: [{ productId, quantity ("0.2500", por unidade do acabado) }] (1–100) }. A versão anterior termina na véspera. Componente = produto → 422 BOM_SELF_REFERENCE; ciclo → 422 BOM_CYCLE. Exige estoque: editar.',
    response: write,
  },
  orderList: { tags, security, summary: 'Ordens de produção', description: 'Exige estoque: ver. Só as de depósito ao alcance; mais recentes primeiro. Custo só para quem pode ver.', response: read },
  orderGet: { tags, security, params, summary: 'Uma ordem de produção', description: 'Exige estoque: ver. Custo real só para quem pode ver custo.', response: { ...read, 404: E404 } },
  orderCreate: {
    tags, security, summary: 'Ordem de produção em rascunho (idempotente)',
    description: 'Corpo { idempotencyKey, productId, locationId, qtyMilli, outputLot? { code, expiresOn?, manufacturedOn? } (obrigatório se o produto controla lote), reason? }. Usa a ficha vigente hoje. Exige estoque: criar.',
    response: write,
  },
  orderPreview: {
    tags, security, params, summary: 'Prévia da produção',
    description: 'Query extraCostCents (custo adicional informado, centavos ≥ 0). Disponível agora e custo ESTIMADO ao custo médio (fora do previewHash, que cobre o custo adicional). Exige estoque: criar. FIX-O13B (R2-M-02): com contagem cega ativa, quem não aprova inventário recebe o componente em contagem no depósito da ordem SEM availableQtyMilli e sufficient (e sem o estimado quando a contagem é na empresa; o sufficient geral também some), com blindCount: true na linha e blindCountActive: true na resposta; o previewHash não muda.',
    response: { ...read, 404: E404, 409: E409 },
  },
  orderComplete: {
    tags, security, params, summary: 'Conclui a produção',
    description: 'Corpo { idempotencyKey, previewHash, extraCostCents }. Consumos (FEFO nos com lote; vencido não sai) e o acabado (Σ consumos + adicional) na MESMA transação; sem saldo, 409 e nada é gravado. Exige estoque: criar. FIX-O13B (R2-M-02, contagem cega): para quem não aprova inventário, o 409 INVENTORY_INSUFFICIENT_STOCK/INVENTORY_LOT_EXPIRED de produto em contagem cega vem com mensagem genérica e details sem availableQtyMilli/expiredQtyMilli, com blindCount: true. FIX-O14B (R3-B-03, Ruling R-O14B-01): com contagem cega ativa (aberta, contando ou em revisão) do produto no depósito (componente ou acabado no depósito da ordem), quem não aprova inventário recebe 409 INVENTORY_COUNT_IN_PROGRESS ANTES de gravar (mensagem pt-BR: a operação fica parada até a contagem terminar; esperar ou pedir a quem aprova o inventário; details { locationId, productIds, blindCount: true }, sem número nenhum). Quem aprova inventário e o dono seguem normalmente.',
    response: { ...write, 409: E409_BLIND_WRITE },
  },
  orderCancel: { tags, security, params, summary: 'Cancela o rascunho', description: 'Corpo { reason }. Só rascunho. Exige estoque: excluir.', response: write },
  reversePreview: {
    tags, security, params, summary: 'Prévia do estorno da produção',
    description: 'Exige estoque: aprovar. Os movimentos que o estorno desfaz, com o valor exato, e o disponível do acabado agora.',
    response: { ...read, 404: E404, 409: E409 },
  },
  reverse: {
    tags, security, params, summary: 'Estorna a produção concluída',
    description: 'Corpo { idempotencyKey, previewHash, reason }. O acabado sai pelo valor da entrada (limitado ao valor em estoque) e os componentes voltam pelo valor exato do consumo, na mesma transação; uma vez só. Exige estoque: aprovar.',
    response: write,
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso, sessão e custo
 * ---------------------------------------------------------------------------------------------- */

async function costVisible(request: FastifyRequest, action: AccessAction): Promise<boolean> {
  return canViewInventoryCost(await requireCompanyWideAccess(request, { resource: 'inventory', action }));
}

const COST_FIELDS = ['extraCostCents', 'consumedValueCents', 'outputValueCents', 'reversedOutputValueCents', 'reversedConsumedValueCents', 'reverseCostDifferenceCents'] as const;

function orderView(order: ProductionOrder, canCost: boolean) {
  if (canCost) return order;
  const view: Record<string, unknown> = { ...order };
  for (const field of COST_FIELDS) delete view[field];
  return view;
}

function movementView(movement: ProductionMovement, canCost: boolean) {
  const { valueCents, ...rest } = movement;
  return canCost ? { ...rest, valueCents } : rest;
}

/**
 * FIX-O13B (R2-M-02, d): na prévia de quem não aprova inventário, o componente em contagem cega no depósito da ordem vem sem
 * o disponível e sem "suficiente" — e o "suficiente" geral some (diria o mesmo); em contagem na empresa, sem o estimado — e os
 * custos estimados somados somem também. O previewHash não muda.
 */
function previewView(preview: ProductionPreview, canCost: boolean, blind: BlindScope) {
  const lines = preview.lines.map(({ estimatedValueCents, ...line }) => blindPreviewLine(canCost ? { ...line, estimatedValueCents } : line, preview.order.locationId, blind));
  const locationHidden = lines.some((line) => line.location);
  const companyHidden = lines.some((line) => line.company);
  return {
    order: orderView(preview.order, canCost),
    previewHash: preview.previewHash,
    ...(locationHidden ? {} : { sufficient: preview.sufficient }),
    lines: lines.map((line) => line.line),
    ...(canCost
      ? {
        extraCostCents: preview.extraCostCents,
        ...(companyHidden ? {} : { estimatedConsumedValueCents: preview.estimatedConsumedValueCents, estimatedOutputValueCents: preview.estimatedOutputValueCents }),
        estimated: true,
      }
      : { cost: 'custo: sem permissão' }),
    ...(locationHidden || companyHidden ? { blindCountActive: true } : {}),
  };
}

function reversePreviewView(preview: ProductionReversePreview, canCost: boolean) {
  return {
    order: orderView(preview.order, canCost), previewHash: preview.previewHash, sufficient: preview.sufficient, outputAvailableQtyMilli: preview.outputAvailableQtyMilli,
    movements: preview.movements.map((movement) => movementView(movement, canCost)),
    ...(canCost ? {} : { cost: 'custo: sem permissão' }),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerInventoryProductionRoutes(app: FastifyInstance, dependencies: InventoryProductionPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresProductionBackend(app.database) as InventoryProductionBackend<unknown>);
  const boms = new InventoryBomService<unknown>(backend);
  const production = new InventoryProductionService<unknown>(backend);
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

  app.get('/api/inventory/v2/boms', { schema: { ...schemas.bomList, ...documentQuery(bomListQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = bomListQuery.parse(request.query ?? {});
    const result = await boms.list(session.scope, { ...(query.productId ? { productId: query.productId } : {}), limit: query.pageSize, offset: (query.page - 1) * query.pageSize });
    return successResponse({ items: result.items, page: query.page, pageSize: query.pageSize, total: result.total }, request.id);
  });

  app.get('/api/inventory/v2/boms/:id', { schema: { ...schemas.bomGet, ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id } = idParams.parse(request.params ?? {});
    return successResponse({ bom: await boms.get(session.scope, id) }, request.id);
  });

  app.post('/api/inventory/v2/boms', { schema: schemas.bomCreate, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = bomBody.parse(request.body ?? {});
    const items = body.items.map((item) => ({ productId: item.productId, factor4: numericToFactor4(item.quantity) }));
    const result = await boms.createVersion(contextOf(request, session), body.productId, items, body.validFrom, { idempotencyKey: body.idempotencyKey, notes: body.notes ?? null });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ bom: result.bom, closed: result.closed, replayed: result.replayed }, request.id));
  });

  app.get('/api/inventory/v2/production-orders', { schema: { ...schemas.orderList, ...documentQuery(orderListQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = orderListQuery.parse(request.query ?? {});
    const canCost = await costVisible(request, 'view');
    const { ids } = await visibility(request, session, 'workspace:data:read');
    const result = await production.list(session.scope, {
      locationIds: [...ids], ...(query.status ? { status: query.status } : {}), limit: query.pageSize, offset: (query.page - 1) * query.pageSize,
    });
    return successResponse({ items: result.items.map((order) => orderView(order, canCost)), page: query.page, pageSize: query.pageSize, total: result.total, costVisible: canCost }, request.id);
  });

  app.get('/api/inventory/v2/production-orders/:id', { schema: { ...schemas.orderGet, ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id } = idParams.parse(request.params ?? {});
    const canCost = await costVisible(request, 'view');
    const { visible } = await visibility(request, session, 'workspace:data:read');
    return successResponse({ order: orderView(await production.get(session.scope, id, { visible }), canCost), costVisible: canCost }, request.id);
  });

  app.post('/api/inventory/v2/production-orders', { schema: schemas.orderCreate, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey, ...body } = orderBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'create');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const result = await production.create(contextOf(request, session), {
      productId: body.productId, locationId: body.locationId, qtyMilli: body.qtyMilli, reason: body.reason ?? null,
      outputLot: body.outputLot ? { code: body.outputLot.code, expiresOn: body.outputLot.expiresOn ?? null, manufacturedOn: body.outputLot.manufacturedOn ?? null } : null,
    }, idempotencyKey, { visible });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ order: orderView(result.order, canCost), replayed: result.replayed, costVisible: canCost }, request.id));
  });

  app.get('/api/inventory/v2/production-orders/:id/preview', { schema: { ...schemas.orderPreview, ...documentQuery(previewQuery), ...documentParams(idParams) }, preValidation: accessFirst('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const query = previewQuery.parse(request.query ?? {});
    const canCost = await costVisible(request, 'create');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const preview = await production.preview(session.scope, id, { extraCostCents: query.extraCostCents }, { visible });
    // Lido DEPOIS da prévia: uma contagem aberta até aqui já esconde.
    return successResponse({ ...previewView(preview, canCost, await blindOf(request, session)), costVisible: canCost }, request.id);
  });

  app.post('/api/inventory/v2/production-orders/:id/complete', { schema: schemas.orderComplete, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = completeBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'create');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    // FIX-O14B (R3-B-03, Ruling R-O14B-01): componente ou acabado em contagem cega no depósito da ordem → quem não aprova não
    // conclui (409 antes de gravar; sem o rateio FEFO por lote na resposta).
    const beforePost = blindWriteGuard(request, backend.blindCounts, session.scope);
    const result = await withBlindShortage(() => production.complete(contextOf(request, session), id, body, { visible, beforePost }), () => blindOf(request, session));
    return reply.status(result.replayed ? 200 : 201).send(successResponse({
      order: orderView(result.order, canCost), movements: result.movements.map((movement) => movementView(movement, canCost)), replayed: result.replayed, costVisible: canCost,
    }, request.id));
  });

  app.post('/api/inventory/v2/production-orders/:id/cancel', { schema: schemas.orderCancel, preValidation: accessFirst('delete') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = cancelBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'delete');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const result = await production.cancel(contextOf(request, session), id, body.reason, { visible });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ order: orderView(result.order, canCost), replayed: result.replayed, costVisible: canCost }, request.id));
  });

  app.get('/api/inventory/v2/production-orders/:id/reverse-preview', { schema: { ...schemas.reversePreview, ...semFiltros(), ...documentParams(idParams) }, preValidation: accessFirst('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const canCost = await costVisible(request, 'approve');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    return successResponse({ ...reversePreviewView(await production.reversePreview(session.scope, id, { visible }), canCost), costVisible: canCost }, request.id);
  });

  app.post('/api/inventory/v2/production-orders/:id/reverse', { schema: schemas.reverse, preValidation: accessFirst('approve') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = reverseBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'approve');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const result = await production.reverse(contextOf(request, session), id, body, { visible });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({
      order: orderView(result.order, canCost), movements: result.movements.map((movement) => movementView(movement, canCost)), replayed: result.replayed, costVisible: canCost,
    }, request.id));
  });
}
