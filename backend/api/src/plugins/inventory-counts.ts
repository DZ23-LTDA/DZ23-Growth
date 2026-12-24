import { z } from 'zod';

import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import {
  INVENTORY_COUNT_ERROR_CODES, InventoryCountService, countView, inventoryApproverCount, inventoryCountErrorStatus, postgresCountBackend,
} from '../inventory/counts/index.js';
import { COST_HIDDEN_LABEL, INVENTORY_LEDGER_ERROR_CODES, canViewInventoryCost, inventoryLedgerErrorStatus } from '../inventory/ledger/index.js';
import { inventoryAccessFirst as accessFirst, inventorySessionOf as sessionOf, inventoryUnitAllowed as unitAllowed } from './inventory-route-access.js';
import { documentQuery, documentParams, semFiltros } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { CountApproved, CountReview, InventoryCount, InventoryCountBackend, InventoryScope } from '../inventory/counts/index.js';
import type { InventoryActorContext } from '../inventory/locations/index.js';

/**
 * F5-B5: inventário com contagem cega e ajuste aprovado (ADR-0007 §2.6 (2), §2.9 T1, §2.10; R-F5-04, R-F5-08).
 *
 *   GET  /api/inventory/v2/counts                  estoque: ver      lista (depósitos visíveis; created_at DESC, id DESC)
 *   GET  /api/inventory/v2/counts/:id              estoque: ver      um inventário (contagem cega: sem saldo esperado nem custo)
 *   POST /api/inventory/v2/counts                  estoque: editar   abre com o retrato do saldo (idempotencyKey 16–128)
 *   POST /api/inventory/v2/counts/:id/items        estoque: editar   registra contagens (segunda pessoa no item → 409; recontagem explícita)
 *   POST /api/inventory/v2/counts/:id/close        estoque: editar   encerra a contagem (vai para revisão)
 *   GET  /api/inventory/v2/counts/:id/review       estoque: aprovar  prévia: diferenças e valor ESTIMADO (fora do previewHash)
 *   POST /api/inventory/v2/counts/:id/approve      estoque: aprovar  aprova com previewHash: ajustes pelo razão numa transação
 *   POST /api/inventory/v2/counts/:id/cancel       estoque: excluir  cancela (nada é ajustado)
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa da sessão → RBAC → perfil (403 ACCESS_*, antes do corpo, no
 * `preValidation`) → zod (400) → unidade do usuário (depósito ao alcance; fora → 404, igual ao inexistente; só o dono vê
 * todas) → serviço numa transação da empresa, com a trilha na MESMA transação. Antes da aprovação, FORA da transação, a rota
 * conta quantos usuários da empresa têm `inventory.approve` (aprovador ≠ quem contou quando há mais de um).
 * Junção: `app.ts` chama `registerInventoryCountRoutes(app, …)` depois de `registerAccessControl` e de
 * `registerAuditTrailRoutes`.
 */
export type InventoryCountPluginDependencies = {
  /** Padrão: Postgres (`app.database`). App de teste: `inMemoryCountBackend()`. */
  backend?: InventoryCountBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /**
   * Quantos usuários da empresa têm `inventory.approve`. Padrão: os membros ativos (e dono/administrador do inquilino) lidos
   * numa transação curta e o perfil efetivo de cada um pelo serviço de acesso (`app.access`), a mesma regra das rotas; só
   * conta quem alcança a unidade do depósito (`businessUnitId`; `null` = depósito da empresa; o dono sempre).
   */
  approverCount?: (request: FastifyRequest, scope: InventoryScope, businessUnitId: string | null) => Promise<number>;
};

type Session = { scope: InventoryScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const KEY = z.string().trim().min(16).max(128);
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const idParams = z.object({ id: UUID }).strict();
const listQuery = z.object({
  status: z.enum(['aberta', 'contando', 'em_revisao', 'aprovada', 'cancelada']).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
const openBody = z.object({
  idempotencyKey: KEY,
  locationId: UUID,
  blind: z.boolean(),
  productIds: z.array(UUID).min(1).max(500).nullable().optional(),
  reason: z.string().trim().max(500).nullable().optional(),
}).strict();
const recordBody = z.object({
  items: z.array(z.object({
    productId: UUID,
    lotId: UUID.nullable().optional(),
    newLot: z.object({ code: z.string().trim().min(1).max(60), expiresOn: DATE.nullable().optional(), manufacturedOn: DATE.nullable().optional() }).strict().nullable().optional(),
    qtyMilli: z.number().int().min(0).max(999_999_999_999_999),
    recountOf: UUID.nullable().optional(),
  }).strict()).min(1).max(500),
}).strict();
// FIX-F5-O4 (B5): encerrar e cancelar não têm chave de envio (antes aceita e ignorada): a repetição é segura pelo ESTADO
// (encerrar o que já está em revisão e cancelar o já cancelado devolvem o mesmo, `replayed`). Chave no corpo → 400.
const closeBody = z.object({}).strict();
const approveBody = z.object({
  idempotencyKey: KEY,
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: use o valor da prévia.'),
}).strict();
const cancelBody = z.object({ reason: z.string().trim().min(1).max(500) }).strict();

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
  ...INVENTORY_COUNT_ERROR_CODES.filter((code) => inventoryCountErrorStatus(code) === status),
];
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY), ou a unidade está fora do seu acesso');
const E403_APPROVE = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'INVENTORY_COUNT_SELF_APPROVAL_FORBIDDEN'],
  'O perfil não permite aprovar inventário (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY) ou quem contou não aprova quando a empresa tem outro aprovador (INVENTORY_COUNT_SELF_APPROVAL_FORBIDDEN)');
const E404 = errorEnvelope(404, codesWith(404), 'Inventário, depósito, produto ou lote não encontrado nesta empresa (ou de unidade fora do seu acesso)');
const E409 = errorEnvelope(409, codesWith(409), 'Conflito (etapa, item já contado, recontagem velha, prévia velha, chave reusada, depósito ocupado, saldo, concorrência)');
const E422 = errorEnvelope(422, codesWith(422), 'Regra do inventário (formato, recorte, lote e validade, tamanho)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Estoque'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const read = { 200: ok('Leitura do estoque'), 400: E400, 401: E401, 403: E403 };
const write = { 200: ok('O mesmo de antes (mesma chave ou repetição)'), 201: ok('Gravado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };

const schemas = {
  list: { tags, security, summary: 'Inventários do estoque', description: 'Exige estoque: ver. Só os de depósitos ao alcance; mais recentes primeiro.', response: read },
  get: {
    tags, security, params, summary: 'Um inventário',
    description: 'Exige estoque: ver. Contagem cega: sem saldo esperado nem custo; o retrato só sem cegueira ou depois de aprovado.', response: { ...read, 404: E404 },
  },
  open: {
    tags, security, summary: 'Abre um inventário (idempotente)',
    description: 'Corpo { idempotencyKey (16–128), locationId, blind, productIds? (1–500; sem = depósito inteiro), reason? }. Grava o retrato do saldo. Exige estoque: editar.',
    response: write,
  },
  record: {
    tags, security, params, summary: 'Registra contagens',
    description: 'Corpo { items: [{ productId, lotId?, newLot? { code, expiresOn?, manufacturedOn? }, qtyMilli (≥ 0), recountOf? }] (1–500) }. Segunda pessoa no mesmo item → 409; recontagem explícita. Exige estoque: editar.',
    response: write,
  },
  close: { tags, security, params, summary: 'Encerra a contagem', description: 'Corpo vazio {}. Vai para revisão (repetir devolve o mesmo, replayed). Exige estoque: editar.', response: write },
  review: {
    tags, security, params, summary: 'Prévia do ajuste do inventário',
    description: 'Exige estoque: aprovar. Diferença = contado − (retrato ± movimentos até a contagem do item); valor ESTIMADO ao custo médio (fora do previewHash).',
    response: { ...read, 404: E404, 409: E409 },
  },
  approve: {
    tags, security, params, summary: 'Aprova o inventário',
    description: 'Corpo { idempotencyKey, previewHash }. Ajustes pelo razão numa transação, valor real; mesma chave → a mesma resposta. Exige estoque: aprovar.',
    response: { ...write, 403: E403_APPROVE },
  },
  cancel: { tags, security, params, summary: 'Cancela o inventário', description: 'Corpo { reason }. Repetir o cancelamento devolve o mesmo (replayed). Exige estoque: excluir.', response: write },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso, sessão, custo e visões
 * ---------------------------------------------------------------------------------------------- */

async function costVisible(request: FastifyRequest, action: AccessAction): Promise<boolean> {
  return canViewInventoryCost(await requireCompanyWideAccess(request, { resource: 'inventory', action }));
}

/**
 * Visão de quem conta (sem custo, retrato só sem cegueira ou depois de aprovado). Os valores REAIS do ajuste só existem
 * depois de aprovado e só saem para quem pode ver custo (R-F5-08): durante a contagem nenhuma leitura leva campo de valor.
 */
function countOut(count: InventoryCount, canCost: boolean) {
  const view = countView(count);
  return canCost && count.status === 'aprovada' ? { ...view, approvedShortageCents: count.approvedShortageCents, approvedSurplusCents: count.approvedSurplusCents } : view;
}

function reviewOut(review: CountReview, canCost: boolean) {
  return {
    count: countOut(review.count, canCost),
    previewHash: review.previewHash,
    uncountedLines: review.uncountedLines,
    lines: review.lines.map(({ estimatedValueCents, costUnknown, ...line }) => (canCost ? { ...line, estimatedValueCents, costUnknown } : line)),
    ...(canCost ? { estimatedShortageCents: review.estimatedShortageCents, estimatedSurplusCents: review.estimatedSurplusCents, estimated: true } : { cost: COST_HIDDEN_LABEL }),
  };
}

function approvedOut(result: CountApproved, canCost: boolean) {
  return {
    count: countOut(result.count, canCost),
    lines: result.lines.map(({ estimatedValueCents, costUnknown, valueCents, ...line }) => (canCost ? { ...line, estimatedValueCents, costUnknown, valueCents } : line)),
    movements: result.movements.map(({ valueCents, ...movement }) => (canCost ? { ...movement, valueCents } : movement)),
    ...(canCost ? { shortageCents: result.shortageCents, surplusCents: result.surplusCents } : { cost: COST_HIDDEN_LABEL }),
    replayed: result.replayed,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerInventoryCountRoutes(app: FastifyInstance, dependencies: InventoryCountPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresCountBackend(app.database) as InventoryCountBackend<unknown>);
  const service = new InventoryCountService<unknown>(backend);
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
    const allowed = locations.filter((location) => unitAllowed(request, session, permission, location.businessUnitId));
    const ids = new Set(allowed.map((location) => location.id));
    const unitOf = new Map(allowed.map((location) => [location.id, location.businessUnitId] as const));
    return { ids, visible: (locationId: string) => ids.has(locationId.toLowerCase()), unitOf: (locationId: string) => unitOf.get(locationId.toLowerCase()) ?? null };
  };

  /**
   * Quantos usuários da empresa aprovam inventário E alcançam a unidade do depósito (FIX-F5-O4 M1; o dono sempre) — FORA da
   * transação da aprovação (cada perfil numa leitura própria).
   */
  const approverCount = dependencies.approverCount ?? ((_request: FastifyRequest, scope: InventoryScope, businessUnitId: string | null) => inventoryApproverCount(backend, scope,
    (candidate) => app.access.effectiveFor(scope.tenantId, scope.companyId, candidate.userId, { activeTenantRole: candidate.tenantRole, companyRole: candidate.companyRole }),
    businessUnitId));

  app.get('/api/inventory/v2/counts', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const canCost = await costVisible(request, 'view');
    const { ids } = await visibility(request, session, 'workspace:data:read');
    const result = await service.list(session.scope, {
      locationIds: [...ids], ...(query.status ? { status: query.status } : {}), limit: query.pageSize, offset: (query.page - 1) * query.pageSize,
    });
    return successResponse({ items: result.items.map((count) => countOut(count, canCost)), page: query.page, pageSize: query.pageSize, total: result.total, costVisible: canCost }, request.id);
  });

  app.get('/api/inventory/v2/counts/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const { id } = idParams.parse(request.params ?? {});
    const canCost = await costVisible(request, 'view');
    const { visible } = await visibility(request, session, 'workspace:data:read');
    return successResponse({ count: countOut(await service.get(session.scope, id, { visible }), canCost), costVisible: canCost }, request.id);
  });

  app.post('/api/inventory/v2/counts', { schema: schemas.open, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { idempotencyKey, ...body } = openBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'edit');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const result = await service.open(contextOf(request, session), {
      locationId: body.locationId, blind: body.blind, productIds: body.productIds ?? null, reason: body.reason ?? null,
    }, idempotencyKey, { visible });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ count: countOut(result.count, canCost), replayed: result.replayed, costVisible: canCost }, request.id));
  });

  app.post('/api/inventory/v2/counts/:id/items', { schema: schemas.record, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = recordBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'edit');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const result = await service.recordCount(contextOf(request, session), id, body.items.map((item) => ({
      productId: item.productId, lotId: item.lotId ?? null, qtyMilli: item.qtyMilli, recountOf: item.recountOf ?? null,
      newLot: item.newLot ? { code: item.newLot.code, expiresOn: item.newLot.expiresOn ?? null, manufacturedOn: item.newLot.manufacturedOn ?? null } : null,
    })), { visible });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ count: countOut(result.count, canCost), replayed: result.replayed, costVisible: canCost }, request.id));
  });

  app.post('/api/inventory/v2/counts/:id/close', { schema: schemas.close, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    closeBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'edit');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const result = await service.close(contextOf(request, session), id, { visible });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ count: countOut(result.count, canCost), replayed: result.replayed, costVisible: canCost }, request.id));
  });

  app.get('/api/inventory/v2/counts/:id/review', { schema: { ...schemas.review, ...semFiltros(), ...documentParams(idParams) }, preValidation: accessFirst('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const canCost = await costVisible(request, 'approve');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    return successResponse({ ...reviewOut(await service.review(session.scope, id, { visible }), canCost), costVisible: canCost }, request.id);
  });

  app.post('/api/inventory/v2/counts/:id/approve', { schema: schemas.approve, preValidation: accessFirst('approve') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = approveBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'approve');
    const { visible, unitOf } = await visibility(request, session, 'workspace:data:write');
    // A unidade do depósito do inventário (leitura curta; fora do alcance → 404 igual ao inexistente, antes de contar ninguém).
    const target = await service.get(session.scope, id, { visible });
    const approvers = await approverCount(request, session.scope, unitOf(target.locationId));
    const result = await service.approve(contextOf(request, session), id, { previewHash: body.previewHash, idempotencyKey: body.idempotencyKey, approverCount: approvers }, { visible });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ ...approvedOut(result, canCost), costVisible: canCost }, request.id));
  });

  app.post('/api/inventory/v2/counts/:id/cancel', { schema: schemas.cancel, preValidation: accessFirst('delete') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = cancelBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'delete');
    const { visible } = await visibility(request, session, 'workspace:data:write');
    const result = await service.cancel(contextOf(request, session), id, body.reason, { visible });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ count: countOut(result.count, canCost), replayed: result.replayed, costVisible: canCost }, request.id));
  });
}
