import { z } from 'zod';

import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { INVENTORY_LEDGER_ERROR_CODES, InventoryLedgerError, inventoryLedgerErrorStatus } from '../inventory/ledger/index.js';
import {
  INVENTORY_HOLD_ERROR_CODES, InventoryBlockService, InventoryReservationService, inventoryHoldErrorStatus, manualReservationOwner, postgresHoldBackend, toInventoryBlock,
  toInventoryReservation,
} from '../inventory/reservations/index.js';
import { blindScopeFor, refuseDuringBlindCount, withBlindShortage } from './inventory-blind-count.js';
import { inventoryAccessFirst as accessFirst, inventorySessionOf as sessionOf, inventoryUnitAllowed as unitAllowed } from './inventory-route-access.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditEvent, AuditSink } from '../audit-trail/audit-trail.service.js';
import type { LedgerLocationRow } from '../inventory/ledger/index.js';
import type { HoldOptions, InventoryHoldBackend, InventoryScope } from '../inventory/reservations/index.js';

/**
 * F5-B4: reservas e bloqueios do estoque (ADR-0007 §2.8).
 *
 *   GET  /api/inventory/v2/reservations               estoque: ver      reservas (filtros; created_at DESC, id DESC)
 *   POST /api/inventory/v2/reservations               estoque: criar    reserva MANUAL idempotente (idempotencyKey 16–128)
 *   POST /api/inventory/v2/reservations/:id/release   estoque: excluir  libera reserva manual (venda/OS: pelo documento)
 *   GET  /api/inventory/v2/blocks                     estoque: ver      bloqueios com a liberação de cada um
 *   POST /api/inventory/v2/blocks                     estoque: editar   bloqueia quantidade por depósito × lote (idempotente)
 *   POST /api/inventory/v2/blocks/:id/release         estoque: aprovar  libera o bloqueio (linha nova, uma vez só)
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa da sessão → RBAC → perfil (403 ACCESS_*, antes do corpo, no
 * `preValidation`) → zod (400) → unidade do usuário (depósito de unidade fora do acesso some da lista e dá 404, igual ao
 * inexistente) → serviço numa transação da empresa, com a trilha na MESMA transação. Reserva de venda e de OS são criadas
 * e liberadas pelos serviços delas (B8, E3) pela porta `ReservationPort`; aqui só a manual.
 * FIX-O13B (R2-M-02): com contagem cega ativa do produto, o 409 de falta de estoque de quem não aprova inventário vem com a
 * mensagem genérica e sem o disponível (`withBlindShortage`).
 * Junção: `app.ts` chama `registerInventoryReservationRoutes(app, …)` depois de `registerAccessControl` e de
 * `registerAuditTrailRoutes`.
 */
export type InventoryReservationPluginDependencies = {
  /** Padrão: Postgres (`app.database`). App de teste: `inMemoryHoldBackend()`. */
  backend?: InventoryHoldBackend<unknown>;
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
const QTY = z.number().int().positive().max(999_999_999_999_999);
const REASON = z.string().trim().min(1).max(500);
const idParams = z.object({ id: UUID }).strict();
const page = { page: z.coerce.number().int().min(1).max(100_000).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) };
const reservationsQuery = z.object({
  locationId: UUID.optional(),
  productId: UUID.optional(),
  status: z.enum(['ativa', 'consumida', 'liberada', 'expirada']).optional(),
  ownerKind: z.enum(['venda', 'ordem_servico', 'manual']).optional(),
  ownerId: z.string().min(1).max(200).optional(),
  ...page,
}).strict();
const reserveBody = z.object({
  idempotencyKey: KEY,
  productId: UUID,
  locationId: UUID,
  lotId: UUID.nullable().optional(),
  qtyMilli: QTY,
  expiresAt: z.string().max(40).nullable().optional(),
  reason: REASON,
}).strict();
// FIX-F5-O3 (B3): sem `idempotencyKey` — era aceita e ignorada; liberar já é idempotente pelo estado (liberada → a mesma, 200).
const releaseReservationBody = z.object({ reason: REASON }).strict();
const blocksQuery = z.object({ locationId: UUID.optional(), productId: UUID.optional(), open: z.enum(['true', 'false']).optional(), ...page }).strict();
const blockBody = z.object({ idempotencyKey: KEY, productId: UUID, locationId: UUID, lotId: UUID.nullable().optional(), qtyMilli: QTY, reason: REASON }).strict();
const releaseBlockBody = z.object({ idempotencyKey: KEY, reason: REASON }).strict();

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

const ledgerCodes = (status: number) => INVENTORY_LEDGER_ERROR_CODES.filter((code) => inventoryLedgerErrorStatus(code) === status);
const holdCodes = (status: number) => INVENTORY_HOLD_ERROR_CODES.filter((code) => inventoryHoldErrorStatus(code) === status);
const codesWith = (status: number) => [...ledgerCodes(status), ...holdCodes(status)];
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY), ou a unidade está fora do seu acesso');
const E404 = errorEnvelope(404, codesWith(404), 'Produto, depósito, reserva ou bloqueio não encontrado nesta empresa (ou de unidade fora do seu acesso)');
const E409 = errorEnvelope(409, codesWith(409), 'Conflito (disponível insuficiente, chave reusada com outro corpo, reserva de documento, já liberado, depósito inativo, concorrência)');
// JUNÇÃO O14 (FIX-O14B, Ruling R-O14B-01): a escrita manual de quem não aprova inventário é recusada antes de gravar durante a contagem cega.
const E409_BLIND_WRITE = errorEnvelope(409, [...codesWith(409), 'INVENTORY_COUNT_IN_PROGRESS'],
  'Conflito (disponível insuficiente, chave reusada com outro corpo, reserva de documento, já liberado, depósito inativo, concorrência); ou INVENTORY_COUNT_IN_PROGRESS (contagem cega do produto no depósito, para quem não aprova inventário: nada é gravado; details { locationId, productIds, blindCount: true }, sem número)');
const E422 = errorEnvelope(422, codesWith(422), 'Regra do pedido (lote, quantidade, validade, motivo)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Estoque'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const read = { 200: ok('Leitura do estoque'), 400: E400, 401: E401, 403: E403 };
const write = { 200: ok('O mesmo de antes (mesma chave, ou já liberado)'), 201: ok('Gravado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };

const schemas = {
  listReservations: { tags, security, summary: 'Reservas do estoque', description: 'Exige estoque: ver. Mais recentes primeiro (instante e id).', response: read },
  reserve: {
    tags, security, summary: 'Reserva manual (idempotente)',
    description: 'Corpo { idempotencyKey (16–128), productId, locationId, lotId? (obrigatório em produto com lote), qtyMilli, expiresAt? (ISO com fuso, no futuro), reason }. '
      + 'Disponível = em mãos − reservado − bloqueado. Exige estoque: criar. FIX-O13B (R2-M-02, contagem cega): para quem não aprova inventário, o 409 INVENTORY_INSUFFICIENT_STOCK/INVENTORY_LOT_EXPIRED de produto em contagem cega vem com mensagem genérica e details sem availableQtyMilli/expiredQtyMilli, com blindCount: true. FIX-O14B (R3-B-03, Ruling R-O14B-01): com contagem cega ativa (aberta, contando ou em revisão) do produto no depósito, quem não aprova inventário recebe 409 INVENTORY_COUNT_IN_PROGRESS ANTES de gravar (mensagem pt-BR: a operação fica parada até a contagem terminar; esperar ou pedir a quem aprova o inventário; details { locationId, productIds, blindCount: true }, sem número nenhum). Quem aprova inventário e o dono seguem normalmente. FIX-O15B (R4-B-01): a repetição com uma chave já usada é conferida ANTES da recusa (mesma chave e corpo: 200 replayed com o gravado, sem saldo para quem conta; outro corpo: 409 de chave reusada); só a chave nova passa pela recusa.',
    response: { ...write, 409: E409_BLIND_WRITE },
  },
  releaseReservation: {
    tags, security, params, summary: 'Libera reserva manual',
    description: 'Corpo { reason }. Repetir devolve a mesma (200), sem devolver em dobro: a liberação é idempotente pelo estado da reserva. Reserva de venda ou OS → 409 (o documento libera). Exige estoque: excluir.',
    response: write,
  },
  listBlocks: { tags, security, summary: 'Bloqueios do estoque', description: 'Exige estoque: ver. Cada bloqueio com a liberação (se houver).', response: read },
  block: {
    tags, security, summary: 'Bloqueia quantidade (idempotente)',
    description: 'Corpo { idempotencyKey, productId, locationId, lotId?, qtyMilli, reason }. Bloqueado não sai por venda. Exige estoque: editar. FIX-O13B (R2-M-02, contagem cega): para quem não aprova inventário, o 409 INVENTORY_INSUFFICIENT_STOCK/INVENTORY_LOT_EXPIRED de produto em contagem cega vem com mensagem genérica e details sem availableQtyMilli/expiredQtyMilli, com blindCount: true. FIX-O14B (R3-B-03, Ruling R-O14B-01): com contagem cega ativa (aberta, contando ou em revisão) do produto no depósito, quem não aprova inventário recebe 409 INVENTORY_COUNT_IN_PROGRESS ANTES de gravar (mensagem pt-BR: a operação fica parada até a contagem terminar; esperar ou pedir a quem aprova o inventário; details { locationId, productIds, blindCount: true }, sem número nenhum). Quem aprova inventário e o dono seguem normalmente. FIX-O15B (R4-B-01): a repetição com uma chave já usada é conferida ANTES da recusa (mesma chave e corpo: 200 replayed com o gravado, sem saldo para quem conta; outro corpo: 409 de chave reusada); só a chave nova passa pela recusa.',
    response: { ...write, 409: E409_BLIND_WRITE },
  },
  releaseBlock: {
    tags, security, params, summary: 'Libera bloqueio (linha nova, uma vez só)',
    description: 'Corpo { idempotencyKey, reason }. Mesma chave devolve a mesma liberação; já liberado com outra chave → 409. Exige estoque: aprovar.',
    response: write,
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

// FIX-F5-O3b (B4): sessão (`sessionOf`), barreiras antes do corpo (`accessFirst`), marca do DONO (vê todas as unidades,
// FIX-F5-O3 M5) e filtro de unidade (`unitAllowed`) vêm do helper compartilhado dos plugins de estoque
// (`inventory-route-access.ts`).

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerInventoryReservationRoutes(app: FastifyInstance, dependencies: InventoryReservationPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresHoldBackend(app.database) as InventoryHoldBackend<unknown>);
  const now = () => (backend.now ? backend.now() : new Date());
  const reservations = new InventoryReservationService<unknown>(backend.repository, { now });
  const blocks = new InventoryBlockService<unknown>(backend.repository, { now });
  const sink = dependencies.audit ?? auditSinkOf(app);

  const auditOptions = (request: FastifyRequest): HoldOptions<unknown> => ({
    audit: async (event: AuditEvent, tx: unknown) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await auditHook(request, sink)([event], backend.auditTransaction(tx));
    },
  });

  /** Depósitos que a pessoa enxerga (os da empresa e os das unidades dela). */
  const visibleLocations = async (request: FastifyRequest, session: Session, permission: Permission, tx: unknown): Promise<LedgerLocationRow[]> =>
    (await backend.repository.allLocations(tx, session.scope)).filter((location) => unitAllowed(request, session, permission, location.businessUnitId));
  const visibility = async (request: FastifyRequest, session: Session, permission: Permission, tx: unknown) => {
    const ids = new Set((await visibleLocations(request, session, permission, tx)).map((location) => location.id));
    return (locationId: string) => ids.has(locationId.toLowerCase());
  };
  /**
   * FIX-O13B (R2-M-02): o recorte da contagem cega de quem pede (todos os depósitos da empresa), lido numa transação nova
   * quando a reserva ou o bloqueio falha por falta de estoque — o 409 de quem não aprova vem sem o disponível.
   */
  const blindOf = (request: FastifyRequest, session: Session) => backend.transaction(session.scope, async (tx) =>
    blindScopeFor(request, backend.blindCounts, tx, session.scope, (await backend.repository.allLocations(tx, session.scope)).map((location) => location.id)));

  app.get('/api/inventory/v2/reservations', { schema: { ...schemas.listReservations, ...documentQuery(reservationsQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = reservationsQuery.parse(request.query ?? {});
    const result = await backend.transaction(session.scope, async (tx) => {
      const locations = (await visibleLocations(request, session, 'workspace:data:read', tx)).filter((location) => !query.locationId || location.id === query.locationId.toLowerCase());
      return backend.repository.listReservations(tx, session.scope, {
        locationIds: locations.map((location) => location.id), ...(query.productId ? { productId: query.productId } : {}), ...(query.status ? { status: query.status } : {}),
        ...(query.ownerKind ? { ownerKind: query.ownerKind } : {}), ...(query.ownerId ? { ownerId: query.ownerId } : {}),
        limit: query.pageSize, offset: (query.page - 1) * query.pageSize,
      });
    });
    return successResponse({ items: result.rows.map(toInventoryReservation), page: query.page, pageSize: query.pageSize, total: result.total }, request.id);
  });

  app.post('/api/inventory/v2/reservations', { schema: schemas.reserve, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = reserveBody.parse(request.body ?? {});
    const owner = manualReservationOwner(session.actorId, body.idempotencyKey);
    const result = await withBlindShortage(() => backend.transaction(session.scope, async (tx) => {
      const visible = await visibility(request, session, 'workspace:data:write', tx);
      if (!visible(body.locationId)) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND');
      // Repetição da mesma chave, inclusive depois de liberada: a mesma reserva (outro corpo → 409).
      // FIX-O15B (R4-B-01): a repetição é decidida ANTES da recusa da contagem cega — a reserva feita antes da contagem e
      // repetida durante ela (resposta perdida, mesma chave) devolve a gravada (200 `replayed`), sem tentar nada de novo. A
      // reserva não traz saldo nenhum (só o que a pessoa pediu), então a repetição não revela a contagem.
      const earlier = await reservations.findManual(tx, session.scope, owner);
      if (earlier) {
        const same = earlier.productId === body.productId.toLowerCase() && earlier.locationId === body.locationId.toLowerCase()
          && earlier.lotId === (body.lotId?.toLowerCase() ?? null) && earlier.qtyMilli === body.qtyMilli;
        if (!same) throw new InventoryLedgerError('INVENTORY_IDEMPOTENCY_CONFLICT');
        return { reservation: earlier, replayed: true };
      }
      // FIX-O14B (R3-B-03, Ruling R-O14B-01): produto em contagem cega no depósito → quem não aprova não reserva (409 antes de
      // tentar: reservas sucessivas decrescentes não acham mais o disponível). Vale para toda chave NOVA.
      refuseDuringBlindCount(await blindScopeFor(request, backend.blindCounts, tx, session.scope, [body.locationId.toLowerCase()]), body.locationId, [body.productId]);
      const reserved = await reservations.reserve(tx, session.scope, session.actorId, {
        owner, productId: body.productId, locationId: body.locationId, lotId: body.lotId ?? null, qtyMilli: body.qtyMilli, expiresAt: body.expiresAt ?? null, reason: body.reason,
      }, auditOptions(request));
      const stored = (await reservations.findManual(tx, session.scope, owner))!;
      return { reservation: stored, replayed: reserved.replayed };
    }), () => blindOf(request, session));
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ reservation: result.reservation, replayed: result.replayed }, request.id));
  });

  app.post('/api/inventory/v2/reservations/:id/release', { schema: schemas.releaseReservation, preValidation: accessFirst('delete') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = releaseReservationBody.parse(request.body ?? {});
    const result = await backend.transaction(session.scope, async (tx) => {
      const visible = await visibility(request, session, 'workspace:data:write', tx);
      return reservations.releaseById(tx, session.scope, session.actorId, id, body.reason, visible, auditOptions(request));
    });
    return reply.status(result.released ? 201 : 200).send(successResponse({ reservation: result.reservation, replayed: !result.released }, request.id));
  });

  app.get('/api/inventory/v2/blocks', { schema: { ...schemas.listBlocks, ...documentQuery(blocksQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = blocksQuery.parse(request.query ?? {});
    const result = await backend.transaction(session.scope, async (tx) => {
      const locations = (await visibleLocations(request, session, 'workspace:data:read', tx)).filter((location) => !query.locationId || location.id === query.locationId.toLowerCase());
      return backend.repository.listBlocks(tx, session.scope, {
        locationIds: locations.map((location) => location.id), ...(query.productId ? { productId: query.productId } : {}), openOnly: query.open === 'true',
        limit: query.pageSize, offset: (query.page - 1) * query.pageSize,
      });
    });
    return successResponse({ items: result.rows.map((row) => toInventoryBlock(row, row.release)), page: query.page, pageSize: query.pageSize, total: result.total }, request.id);
  });

  app.post('/api/inventory/v2/blocks', { schema: schemas.block, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = blockBody.parse(request.body ?? {});
    const result = await withBlindShortage(() => backend.transaction(session.scope, async (tx) => {
      const visible = await visibility(request, session, 'workspace:data:write', tx);
      // FIX-O14B: idem no bloqueio (depósito fora do alcance segue para o 404 do serviço, sem dizer nada da contagem).
      // FIX-O15B (R4-B-01): chave já usada não passa pela recusa — o serviço devolve o bloqueio gravado (mesmo corpo → 200
      // `replayed`) ou o 409 INVENTORY_IDEMPOTENCY_CONFLICT (outro corpo); nenhum dos dois tenta bloquear nem traz saldo.
      if (visible(body.locationId) && !await backend.repository.findBlockByKey(tx, session.scope, body.idempotencyKey)) {
        refuseDuringBlindCount(await blindScopeFor(request, backend.blindCounts, tx, session.scope, [body.locationId.toLowerCase()]), body.locationId, [body.productId]);
      }
      return blocks.block(tx, session.scope, session.actorId, {
        productId: body.productId, locationId: body.locationId, lotId: body.lotId ?? null, qtyMilli: body.qtyMilli, reason: body.reason,
      }, body.idempotencyKey, visible, auditOptions(request));
    }), () => blindOf(request, session));
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ block: result.block, replayed: result.replayed }, request.id));
  });

  app.post('/api/inventory/v2/blocks/:id/release', { schema: schemas.releaseBlock, preValidation: accessFirst('approve') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = releaseBlockBody.parse(request.body ?? {});
    const result = await backend.transaction(session.scope, async (tx) => {
      const visible = await visibility(request, session, 'workspace:data:write', tx);
      return blocks.release(tx, session.scope, session.actorId, id, { reason: body.reason, idempotencyKey: body.idempotencyKey }, visible, auditOptions(request));
    });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ block: result.block, replayed: result.replayed }, request.id));
  });
}
