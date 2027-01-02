import { z } from 'zod';

import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { InMemoryStockLedgerRepository, PostgresStockLedgerRepository } from '../inventory/ledger/index.js';
import { EXPIRY_ALERTS_BELL_LIMIT, INVENTORY_LOT_ERROR_CODES, InMemoryLotRepository, LotService, PostgresLotRepository, inventoryLotErrorStatus } from '../inventory/lots/index.js';
import { blindScopeFor, postgresBlindCounts, withoutFields } from './inventory-blind-count.js';
import {
  inventoryAccessFirst as accessFirst, inventorySessionOf as sessionOf, inventoryUnitAllowed as unitAllowed, isInventoryOwnerRequest,
} from './inventory-route-access.js';
import { partyReach } from '../parties/party-reach.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { LedgerLocationRow, LedgerSqlClient } from '../inventory/ledger/index.js';
import type { InventoryScope, LotRepository } from '../inventory/lots/index.js';
import type { BlindCountsReader } from './inventory-blind-count.js';

/**
 * F5-B3: lotes e validade (ADR-0007 §2.7). Lote não se cria aqui: nasce pelo razão (`newLot` na entrada, B2).
 *
 *   GET   /api/inventory/v2/lots                  estoque: ver     lotes com saldo por depósito, em ordem de validade (paginado)
 *   GET   /api/inventory/v2/lots/expiry-alerts    estoque: ver     fonte do sino: { count, alerts } (alerta mais urgente de cada lote
 *                                                                  ainda com saldo nos depósitos que a pessoa enxerga)
 *   PATCH /api/inventory/v2/lots/:id              estoque: editar  corrige fabricação e fornecedor; validade só antes do 1º movimento
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa da sessão → RBAC → perfil (403 ACCESS_*, antes do corpo, no
 * `preValidation`) → zod (400) → unidade do usuário (depósito de unidade fora do acesso some da lista e do sino) → serviço
 * numa transação da empresa, com a trilha na MESMA transação. Lote não tem custo: nenhum valor nestas respostas.
 * FIX-O11A (REQ-F5-025): contagem cega ativa do depósito → quem não aprova inventário recebe a linha do lote SEM as quantidades
 * (em mãos, reservado, bloqueado, disponível; `blindCount: true`) e o alerta sem `onHandMilli` (recorte de inventory-blind-count.ts).
 * Junção: `app.ts` chama `registerInventoryLotsRoutes(app, …)` depois de `registerAccessControl` e de `registerAuditTrailRoutes`.
 */
export type InventoryLotsBackend<Tx> = {
  repository: LotRepository<Tx>;
  /** Todos os depósitos da empresa (a rota filtra pela unidade da pessoa). */
  allLocations(tx: Tx, scope: InventoryScope): Promise<LedgerLocationRow[]>;
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  /**
   * FIX-O11A (REQ-F5-025): contagens cegas ativas dos depósitos. FIX-O12B (T-O11-08): obrigatória — a memória declara "nenhuma"
   * de propósito; se faltar mesmo assim (composição que burle o tipo), o recorte esconde tudo de quem não aprova.
   */
  blindCounts: BlindCountsReader<Tx>;
};

export function postgresInventoryLotsBackend(database: DatabaseService): InventoryLotsBackend<LedgerSqlClient> {
  const ledger = new PostgresStockLedgerRepository();
  return {
    repository: new PostgresLotRepository(),
    allLocations: (tx, scope) => ledger.allLocations(tx, scope),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx as DatabaseTransaction,
    blindCounts: postgresBlindCounts,
  };
}

export type InMemoryInventoryLotsBackend = InventoryLotsBackend<unknown> & { memory: InMemoryLotRepository };

export function inMemoryInventoryLotsBackend(repository = new InMemoryLotRepository(new InMemoryStockLedgerRepository())): InMemoryInventoryLotsBackend {
  return {
    repository,
    allLocations: (tx, scope) => repository.ledger.allLocations(tx, scope),
    transaction: (_scope, work) => repository.transaction(work),
    auditTransaction: () => undefined,
    // Em memória não há contagem cega (o teste que precisa dela injeta a sua): declarado, não omitido (FIX-O12B, T-O11-08).
    blindCounts: async () => [],
    memory: repository,
  };
}

export type InventoryLotsPluginDependencies = {
  /** Padrão: Postgres (`app.database`). App de teste: `inMemoryInventoryLotsBackend()`. */
  backend?: InventoryLotsBackend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, a correção do lote é recusada (503). */
  audit?: AuditSink;
  /** Dia fixo (AAAA-MM-DD), para teste. Padrão: o dia de agora no fuso da empresa. */
  today?: () => string;
};

type Session = { scope: InventoryScope; actorId: string };

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const idParams = z.object({ id: UUID }).strict();
const listQuery = z.object({
  productId: UUID.optional(),
  locationId: UUID.optional(),
  expiringBefore: DATE.optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
const alertsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(EXPIRY_ALERTS_BELL_LIMIT.max).default(EXPIRY_ALERTS_BELL_LIMIT.default),
}).strict();
const patchBody = z.object({
  manufacturedOn: DATE.nullable().optional(),
  supplierPartyId: UUID.nullable().optional(),
  expiresOn: DATE.nullable().optional(),
}).strict().refine((body) => body.manufacturedOn !== undefined || body.supplierPartyId !== undefined || body.expiresOn !== undefined, {
  message: 'Informe ao menos um campo: manufacturedOn, supplierPartyId ou expiresOn.',
});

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

const codesWith = (status: number) => INVENTORY_LOT_ERROR_CODES.filter((code) => inventoryLotErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY)');
const E404 = errorEnvelope(404, codesWith(404), 'Lote não encontrado nesta empresa');
const E409 = errorEnvelope(409, codesWith(409), 'Validade travada depois do 1º movimento, ou o lote mudou ao mesmo tempo');
const E422 = errorEnvelope(422, [...codesWith(422)], 'Datas, validade obrigatória ou fornecedor fora das regras');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Estoque'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const read = { 200: ok('Leitura dos lotes'), 400: E400, 401: E401, 403: E403, 422: E422 };

const schemas = {
  list: {
    tags, security, summary: 'Lotes com saldo por depósito (ordem de validade)',
    description: 'Filtros: productId, locationId, expiringBefore (validade até a data, inclusive; AAAA-MM-DD), page, pageSize (1–200). Exige estoque: ver. '
      + 'Uma linha por lote × depósito com saldo: { id, productId, productName, code, manufacturedOn, expiresOn, supplierPartyId, locationId, locationCode, '
      + 'businessUnitId, onHandMilli, reservedMilli, blockedMilli, availableMilli, expired }. Vencido = validade antes de hoje (vence hoje ainda sai).',
    response: read,
  },
  alerts: {
    tags, security, summary: 'Alertas de validade de lotes (aviso do sino)',
    description: `Alertas gravados pela rotina alertas-validade (faixas: antecedência da empresa, 7 e 0 dias; uma vez por lote e faixa). Só os acionáveis: o mais `
      + 'urgente de cada lote que ainda tem saldo nos depósitos que a pessoa enxerga, mais urgente primeiro. Filtro: limit (1 a '
      + `${EXPIRY_ALERTS_BELL_LIMIT.max}, padrão ${EXPIRY_ALERTS_BELL_LIMIT.default}). Devolve { count, alerts [{ id, lotId, lotCode, productId, productName, thresholdDays, `
      + 'expiresOn, daysLeft, onHandMilli, createdAt, title }] }. Exige estoque: ver.',
    response: read,
  },
  patch: {
    tags, security, params, summary: 'Corrige o lote (fabricação, fornecedor)',
    description: 'Corpo { manufacturedOn?, supplierPartyId?, expiresOn? } (nulo limpa). A validade não muda depois do 1º movimento (409 INVENTORY_LOT_EXPIRY_LOCKED); '
      + 'produto que controla validade não fica sem validade (422). Exige estoque: editar. Trilha inventory.lot.update na mesma transação.',
    response: { 200: ok('Lote corrigido (ou igual, sem mudança)'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso e sessão
 * ---------------------------------------------------------------------------------------------- */

// FIX-F5-O3b (B4): sessão (`sessionOf`), barreiras antes do corpo (`accessFirst`), marca do DONO (vê todas as unidades,
// FIX-F5-O3 M5) e filtro de unidade (`unitAllowed`, aqui sempre com a leitura) vêm do helper compartilhado dos plugins de
// estoque (`inventory-route-access.ts`).

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerInventoryLotsRoutes(app: FastifyInstance, dependencies: InventoryLotsPluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresInventoryLotsBackend(app.database) as InventoryLotsBackend<unknown>);
  const sink = dependencies.audit ?? auditSinkOf(app);
  const service = new LotService<unknown>({
    repository: backend.repository,
    transaction: (scope, work) => backend.transaction(scope, work),
    auditTransaction: (tx) => backend.auditTransaction(tx),
    ...(dependencies.today ? { today: dependencies.today } : {}),
  });

  /** Depósitos que a pessoa enxerga (os da empresa e os das unidades dela; o dono, todos): leitura antes do serviço. */
  const visibleLocationIds = async (request: FastifyRequest, session: Session): Promise<string[]> => {
    const locations = await backend.transaction(session.scope, (tx) => backend.allLocations(tx, session.scope));
    return locations.filter((location) => unitAllowed(request, session, 'workspace:data:read', location.businessUnitId)).map((location) => location.id);
  };

  /** FIX-O11A (REQ-F5-025): o recorte da contagem cega dos depósitos que a pessoa vê (quem aprova e o dono: nada some). */
  // As contagens de TODOS os depósitos da empresa (triagem O10, I1-b): a linha só aparece se o depósito for visível.
  // FIX-O12B (T-O11-08): o parâmetro só diz SE a pessoa vê algum depósito (a lista lida é sempre a da empresa inteira).
  const blindOf = (request: FastifyRequest, session: Session, hasVisibleLocations: boolean) => backend.transaction(session.scope, async (tx) => (
    !hasVisibleLocations ? blindScopeFor(request, backend.blindCounts, tx, session.scope, [])
      : blindScopeFor(request, backend.blindCounts, tx, session.scope, (await backend.allLocations(tx, session.scope)).map((location) => location.id))));

  app.get('/api/inventory/v2/lots', { schema: schemas.list, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const locationIds = await visibleLocationIds(request, session);
    const result = await service.list(session.scope, {
      locationIds, page: query.page, pageSize: query.pageSize,
      ...(query.productId ? { productId: query.productId.toLowerCase() } : {}), ...(query.locationId ? { locationId: query.locationId.toLowerCase() } : {}),
      ...(query.expiringBefore ? { expiringBefore: query.expiringBefore } : {}),
    });
    const blind = await blindOf(request, session, locationIds.length > 0);
    const items = result.items.map((item) => (blind.hides(item.locationId, item.productId)
      ? withoutFields(item, ['onHandMilli', 'reservedMilli', 'blockedMilli', 'availableMilli']) : item));
    return successResponse({ items, page: query.page, pageSize: query.pageSize, total: result.total, ...(blind.active ? { blindCountActive: true } : {}) }, request.id);
  });

  app.get('/api/inventory/v2/lots/expiry-alerts', { schema: schemas.alerts, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = alertsQuery.parse(request.query ?? {});
    const locationIds = await visibleLocationIds(request, session);
    const result = await service.expiryAlerts(session.scope, { locationIds, limit: query.limit });
    const blind = await blindOf(request, session, locationIds.length > 0);
    if (!blind.active) return successResponse(result, request.id);
    // O saldo do alerta soma os depósitos que a pessoa vê: some quando o produto está em contagem cega em algum deles.
    return successResponse({ ...result, alerts: result.alerts.map((alert) => (blind.hidesCompany(alert.productId) ? withoutFields(alert, ['onHandMilli']) : alert)),
      blindCountActive: true }, request.id);
  });

  app.patch('/api/inventory/v2/lots/:id', { schema: schemas.patch, preValidation: accessFirst('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = patchBody.parse(request.body ?? {});
    // FIX-F5-O3 (M4): o lote com saldo só em depósito de unidade fora do acesso some (404 igual ao inexistente, sem trilha).
    const visible = isInventoryOwnerRequest(request) ? null : await visibleLocationIds(request, session);
    const lot = await service.update({
      scope: session.scope, actorId: session.actorId, visibleLocationIds: visible,
      reachesParty: partyReach(session.actorId, await request.server.access.forRequest(request), session.scope),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await auditHook(request, sink)([event], transaction);
      },
    }, id.toLowerCase(), {
      ...(body.manufacturedOn !== undefined ? { manufacturedOn: body.manufacturedOn } : {}),
      ...(body.supplierPartyId !== undefined ? { supplierPartyId: body.supplierPartyId } : {}),
      ...(body.expiresOn !== undefined ? { expiresOn: body.expiresOn } : {}),
    });
    return successResponse({ lot }, request.id);
  });
}
