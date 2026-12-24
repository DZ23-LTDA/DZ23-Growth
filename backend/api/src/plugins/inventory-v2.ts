import { createHash, hkdfSync } from 'node:crypto';

import { z } from 'zod';

import { averageUnitCostDisplay } from '../../../shared/src/inventory-math.js';
import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { shareScreenHandlers } from '../public-api/v1/screen-handlers.js';
import {
  INVENTORY_LEDGER_ERROR_CODES, InMemoryInventoryReconciliationSource, InMemoryStockLedgerRepository, InventoryLedgerError, PostgresInventoryReconciliationSource,
  PostgresStockLedgerRepository, StockLedgerService, canViewInventoryCost, inventoryLedgerErrorStatus, reconcileCompanyInventory, stockRequestFingerprint,
} from '../inventory/ledger/index.js';
import { blindScopeFor as sharedBlindScopeFor, postgresBlindCounts, refuseDuringBlindCount, withBlindShortage, withoutFields } from './inventory-blind-count.js';
import { inventoryAccessFirst as accessFirst, inventorySessionOf as sessionOf, inventoryUnitAllowed as unitAllowed } from './inventory-route-access.js';
import { documentQuery, semFiltros, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type {
  InventoryReconciliationSource, InventoryScope, LedgerLocationRow, LedgerSqlClient, PostedMovement, StockLedgerRepository, StockMovementRequest, StoredMovementRow,
} from '../inventory/ledger/index.js';
import type { BlindScope } from './inventory-blind-count.js';

/**
 * F5-B2: API v2 do estoque sobre o razão (ADR-0007; contrato `inventory-ledger:v1`).
 *
 *   GET  /api/inventory/v2/balances                         estoque: ver      saldos por depósito × lote (paginado)
 *   GET  /api/inventory/v2/movements                        estoque: ver      extrato (kardex) com custo, cursor
 *   POST /api/inventory/v2/movements                        estoque: criar    entrada (custo obrigatório), saída, ajuste (motivo)
 *   GET  /api/inventory/v2/movements/:id/reverse-preview    estoque: aprovar  prévia do estorno (valor ESTIMADO, fora do hash)
 *   POST /api/inventory/v2/movements/:id/reverse            estoque: aprovar  estorno manual com previewHash (ADR-0007 §2.5 (4))
 *   POST /api/inventory/v2/reconciliation                   estoque: aprovar  conferência da empresa (função/rota interna até a B3)
 *
 * Ordem (padrão de rota da F4): sessão (401) → empresa da sessão → RBAC → perfil (403 ACCESS_*, antes do corpo, no
 * `preValidation`) → zod (400) → unidade do usuário (depósito de unidade fora do acesso some da lista e dá 404, igual ao
 * inexistente) → serviço numa transação da empresa, com a trilha na MESMA transação.
 * Custo (R-F5-08): valor, custo médio e valor de movimento só para quem pode ver custo (`canViewInventoryCost`); os outros
 * recebem só quantidade (o servidor omite os campos) e `costVisible: false`.
 * Junção: `app.ts` chama `registerInventoryV2Routes(app, …)` depois de `registerAccessControl` e de `registerAuditTrailRoutes`.
 */
export type InventoryV2Backend<Tx> = {
  repository: StockLedgerRepository<Tx>;
  service: StockLedgerService<Tx>;
  transaction<T>(scope: InventoryScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
  reconciliation: InventoryReconciliationSource;
  /**
   * FIX-O10C (1B-B-04): contagens CEGAS ativas (aberta, contando, em revisão) dos depósitos — o depósito e os produtos do
   * recorte (`null` = o depósito inteiro). Enquanto houver uma, quem não aprova inventário não lê a quantidade daquele saldo
   * pelas rotas de saldo e extrato. FIX-O12B (T-O11-08): obrigatória — a memória declara "nenhuma"; se faltar mesmo assim
   * (composição que burle o tipo), o recorte compartilhado esconde tudo de quem não aprova (falha fechada).
   */
  blindCounts(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<Array<{ locationId: string; productIds: string[] | null }>>;
};

export function postgresInventoryV2Backend(database: DatabaseService): InventoryV2Backend<LedgerSqlClient> {
  const repository = new PostgresStockLedgerRepository();
  return {
    repository,
    service: new StockLedgerService<LedgerSqlClient>(repository),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx as DatabaseTransaction,
    reconciliation: new PostgresInventoryReconciliationSource(database),
    blindCounts: postgresBlindCounts,
  };
}

/** FIX-O10C (1B-B-04): contagens cegas ativas dos depósitos — FIX-O11A: o recorte foi para inventory-blind-count.ts (lotes, análises, rota antiga). */
export { postgresBlindCounts };

export type InMemoryInventoryV2Backend = InventoryV2Backend<unknown> & { memory: InMemoryStockLedgerRepository };

export function inMemoryInventoryV2Backend(repository = new InMemoryStockLedgerRepository(), today = () => '2026-12-13'): InMemoryInventoryV2Backend {
  return {
    repository,
    service: new StockLedgerService<unknown>(repository, { today }),
    transaction: (_scope, work) => repository.transaction(work),
    auditTransaction: () => undefined,
    reconciliation: new InMemoryInventoryReconciliationSource(repository),
    // Em memória não há contagem cega (o teste que precisa dela injeta a sua): declarado, não omitido (FIX-O12B, T-O11-08).
    blindCounts: async () => [],
    memory: repository,
  };
}

export type InventoryV2PluginDependencies = {
  /** Padrão: Postgres (`app.database`). App de teste: `inMemoryInventoryV2Backend()`. */
  backend?: InventoryV2Backend<unknown>;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
};

type Session = { scope: InventoryScope; actorId: string };
type Permission = 'workspace:data:read' | 'workspace:data:write';

/* ------------------------------------------------------------------------------------------------
 * Validação (zod estrito: campo desconhecido → 400)
 * ---------------------------------------------------------------------------------------------- */

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const idParams = z.object({ id: UUID }).strict();
const balancesQuery = z.object({
  locationId: UUID.optional(),
  businessUnitId: UUID.optional(),
  productId: UUID.optional(),
  lotId: UUID.optional(),
  belowMinimum: z.enum(['true', 'false']).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
const movementsQuery = z.object({
  productId: UUID.optional(),
  locationId: UUID.optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
const createBody = z.object({
  idempotencyKey: z.string().trim().min(16).max(128),
  kind: z.enum(['entry', 'output', 'adjustment']),
  productId: UUID,
  locationId: UUID,
  lotId: UUID.nullable().optional(),
  newLot: z.object({ code: z.string().min(1).max(60), expiresOn: DATE.optional(), manufacturedOn: DATE.optional() }).strict().optional(),
  qtyMilli: z.number().int().positive().max(999_999_999_999_999),
  valueCents: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  direction: z.enum(['in', 'out']).optional(),
  reason: z.string().trim().min(1).max(500),
}).strict();
const reverseBody = z.object({
  idempotencyKey: z.string().trim().min(16).max(128),
  previewHash: z.string().regex(/^[0-9a-f]{64}$/u, 'previewHash: use o valor da prévia.'),
  reason: z.string().trim().min(1).max(500),
}).strict();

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

const codesWith = (status: number) => INVENTORY_LEDGER_ERROR_CODES.filter((code) => inventoryLedgerErrorStatus(code) === status);
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'],
  'O perfil de acesso não permite a ação (código ACCESS_ACTION_DENIED ou ACCESS_OWN_ONLY), ou a unidade está fora do seu acesso');
const E404 = errorEnvelope(404, codesWith(404), 'Produto, depósito ou movimento não encontrado nesta empresa (ou de unidade fora do seu acesso)');
const E409 = errorEnvelope(409, codesWith(409), 'Conflito com o estoque gravado (saldo insuficiente, chave reusada, prévia velha, estorno repetido, concorrência)');
// JUNÇÃO O14 (FIX-O14B, Ruling R-O14B-01): a escrita manual de quem não aprova inventário é recusada antes de gravar durante a contagem cega.
const E409_BLIND_WRITE = errorEnvelope(409, [...codesWith(409), 'INVENTORY_COUNT_IN_PROGRESS'],
  'Conflito com o estoque gravado (saldo insuficiente, chave reusada, prévia velha, estorno repetido, concorrência); ou INVENTORY_COUNT_IN_PROGRESS (contagem cega do produto no depósito, para quem não aprova inventário: nada é gravado; details { locationId, productIds, blindCount: true }, sem número)');
const E422 = errorEnvelope(422, codesWith(422), 'Regra do movimento (lote, valor, quantidade, origem)');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Estoque'];
const params = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } } as const;
const read = { 200: ok('Leitura do estoque'), 400: E400, 401: E401, 403: E403 };
const write = { 200: ok('Gravado (ou o mesmo de antes, com a mesma chave)'), 201: ok('Gravado'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };

const schemas = {
  balances: { tags, security, summary: 'Saldos por depósito e lote', description: 'Exige estoque: ver. Quantidade em milésimos; custo só para quem pode ver custo (R-F5-08).', response: read },
  movements: { tags, security, summary: 'Extrato do estoque (kardex)', description: 'Exige estoque: ver. Mais recente primeiro (instante e id); custo só para quem pode ver custo.', response: read },
  create: {
    tags, security, summary: 'Movimento manual (idempotente)',
    description: 'Corpo { idempotencyKey (16–128), kind (entry | output | adjustment), productId, locationId, lotId?, newLot?, qtyMilli, valueCents (obrigatório na entrada), '
      + 'direction (obrigatório no ajuste: in | out), reason }. Exige estoque: criar. FIX-O13B (R2-M-02): com contagem cega ativa, quem não aprova inventário recebe o 201 sem os saldos resultantes '
      + '(resultingLocationOnHandMilli se em contagem no depósito; resultingCompanyQtyMilli, lowStock e resultingValueCents se em contagem em algum depósito), com blindCount: true no movimento e blindCountActive: true. FIX-O13B (R2-M-02, contagem cega): para quem não aprova inventário, o 409 INVENTORY_INSUFFICIENT_STOCK/INVENTORY_LOT_EXPIRED de produto em contagem cega vem com mensagem genérica e details sem availableQtyMilli/expiredQtyMilli, com blindCount: true. FIX-O14B (R3-B-03, Ruling R-O14B-01): com contagem cega ativa (aberta, contando ou em revisão) do produto no depósito, quem não aprova inventário recebe 409 INVENTORY_COUNT_IN_PROGRESS ANTES de gravar (mensagem pt-BR: a operação fica parada até a contagem terminar; esperar ou pedir a quem aprova o inventário; details { locationId, productIds, blindCount: true }, sem número nenhum). Quem aprova inventário e o dono seguem normalmente. FIX-O15B (R4-B-01): a repetição com uma chave já usada é conferida ANTES da recusa (mesma chave e corpo: 200 replayed com o gravado, sem saldo para quem conta; outro corpo: 409 de chave reusada); só a chave nova passa pela recusa.',
    response: { ...write, 409: E409_BLIND_WRITE },
  },
  preview: { tags, security, params, summary: 'Prévia do estorno de movimento manual', description: 'Exige estoque: aprovar. O valor é ESTIMADO e fica fora do previewHash.', response: { ...read, 404: E404, 409: E409 } },
  reverse: {
    tags, security, params, summary: 'Estorna movimento manual (entrada, saída ou ajuste)',
    description: 'Corpo { idempotencyKey, previewHash, reason }. Exige estoque: aprovar. Saída volta pelo valor exato; entrada sai pelo valor da entrada limitado ao valor em estoque.',
    response: write,
  },
  reconciliation: { tags, security, summary: 'Confere os saldos do estoque com o razão', description: 'Exige estoque: aprovar. Não corrige nada; divergência vai para a trilha.', response: { ...read, 503: E503 } },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso, sessão e custo
 * ---------------------------------------------------------------------------------------------- */

// FIX-F5-O3b (B4): sessão (`sessionOf`), barreiras antes do corpo (`accessFirst`), marca do DONO (vê todas as unidades,
// FIX-F5-O3 M5) e filtro de unidade (`unitAllowed`) vêm do helper compartilhado dos plugins de estoque
// (`inventory-route-access.ts`).

async function costVisible(request: FastifyRequest, action: Extract<AccessAction, 'view' | 'create' | 'approve'>): Promise<boolean> {
  return canViewInventoryCost(await requireCompanyWideAccess(request, { resource: 'inventory', action }));
}

function encodeCursor(row: { createdAtCursor: string; id: string }): string {
  return Buffer.from(JSON.stringify({ c: row.createdAtCursor, i: row.id }), 'utf8').toString('base64url');
}

const CURSOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** `created_at::text` do Postgres: "AAAA-MM-DD HH:MM:SS[.ffffff]±HH[:MM]" (ou ISO com "T"/"Z"). */
const CURSOR_INSTANT = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/u;

/**
 * Junção O3 (auditoria F5-O2): o cursor só passa se o instante for uma data/hora de calendário válida e o id um UUID; antes,
 * texto qualquer chegava ao `::timestamptz`/`::uuid` do banco (500) ou o id inválido era ignorado (voltava à 1ª página).
 */
function validCursorInstant(value: string): boolean {
  const match = CURSOR_INSTANT.exec(value);
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day && hour < 24 && minute < 60 && second < 60;
}

function decodeCursor(cursor: string | undefined): { createdAt: string; id: string } | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { c?: unknown; i?: unknown };
    if (typeof parsed.c === 'string' && typeof parsed.i === 'string' && parsed.c.length <= 64 && validCursorInstant(parsed.c) && CURSOR_ID.test(parsed.i)) {
      return { createdAt: parsed.c, id: parsed.i };
    }
  } catch {
    // cursor fora do formato: cai no 422 abaixo
  }
  throw new InventoryLedgerError('INVENTORY_REQUEST_INVALID', 'Cursor do extrato fora do formato. Recarregue a lista do começo.');
}

/** Hash da prévia do estorno: o movimento e a sua "versão" (já estornado/devolvido). O valor estimado fica de fora. */
export function reversePreviewHash(movement: StoredMovementRow, totals: { qtyMilli: number; valueCents: number; reversed: boolean }): string {
  return createHash('sha256').update(JSON.stringify([
    'inventory-reverse:v1', movement.id, movement.kind, movement.productId, movement.locationId, movement.lotId, movement.qtyMilli, movement.valueCents,
    totals.reversed, totals.qtyMilli, totals.valueCents,
  ])).digest('hex');
}

function movementView(movement: PostedMovement, canCost: boolean) {
  return {
    id: movement.id, kind: movement.kind, productId: movement.productId, locationId: movement.locationId, lotId: movement.lotId, qtyMilli: movement.qtyMilli,
    replayed: movement.replayed, lowStock: movement.lowStock, resultingCompanyQtyMilli: movement.resulting.companyQtyMilli,
    resultingLocationOnHandMilli: movement.resulting.locationOnHandMilli,
    ...(canCost ? { valueCents: movement.valueCents, costDifferenceCents: movement.costDifferenceCents, resultingValueCents: movement.resulting.companyValueCents } : {}),
  };
}

const MANUALLY_REVERSIBLE = new Set(['entry', 'output', 'adjustment']);

/** FIX-O10C (1B-B-04): saldo em contagem cega para quem não aprova: sem quantidade (nem valor, que deixaria deduzi-la). */
function blindBalance<T extends Record<string, unknown>>(hideLocation: boolean, hideCompany: boolean, item: T): T | (Partial<T> & { blindCount: true }) {
  if (!hideLocation && !hideCompany) return item;
  const hidden = new Set([
    ...(hideLocation ? ['onHandMilli', 'reservedMilli', 'blockedMilli', 'availableMilli'] : []),
    ...(hideCompany ? ['companyQtyMilli', 'belowMinimum', 'stockValueCents', 'averageUnitCost', 'costUnknown'] : []),
  ]);
  return { ...Object.fromEntries(Object.entries(item).filter(([field]) => !hidden.has(field))) as Partial<T>, blindCount: true };
}

/** FIX-O10C (1B-B-04): no extrato, o saldo da empresa depois do movimento (e o valor que deixaria deduzi-lo) some. */
function blindMovement<T extends Record<string, unknown>>(hide: boolean, item: T): T | (Partial<T> & { blindCount: true }) {
  if (!hide) return item;
  // FIX-O11A (triagem O10, I1-a): somar entradas e saídas devolveria o saldo — a quantidade e o valor do movimento somem também.
  const hidden = new Set(['inQtyMilli', 'outQtyMilli', 'valueCents', 'resultingCompanyQtyMilli', 'resultingValueCents', 'averageUnitCost']);
  return { ...Object.fromEntries(Object.entries(item).filter(([field]) => !hidden.has(field))) as Partial<T>, blindCount: true };
}

/**
 * FIX-O13B (R2-M-02, c): no 201 do movimento manual, o saldo resultante do depósito (`resultingLocationOnHandMilli`) some se o
 * produto está em contagem cega nele; o da empresa (quantidade, "abaixo do mínimo" e valor em estoque) some se está em
 * contagem em algum depósito. A quantidade e o valor do próprio movimento ficam: são o que a pessoa lançou.
 */
function blindPosted<T extends Record<string, unknown>>(blind: BlindScope, movement: PostedMovement, view: T): T | (Partial<T> & { blindCount: true }) {
  const location = blind.hides(movement.locationId, movement.productId);
  const company = blind.hidesCompany(movement.productId);
  if (!location && !company) return view;
  return withoutFields(view, [...(location ? ['resultingLocationOnHandMilli'] : []), ...(company ? ['resultingCompanyQtyMilli', 'lowStock', 'resultingValueCents'] : [])]);
}

/* ------------------------------------------------------------------------------------------------
 * Plugin
 * ---------------------------------------------------------------------------------------------- */

export async function registerInventoryV2Routes(app: FastifyInstance, dependencies: InventoryV2PluginDependencies = {}): Promise<void> {
  const backend = dependencies.backend ?? (postgresInventoryV2Backend(app.database) as InventoryV2Backend<unknown>);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const writeAudit = async (request: FastifyRequest, events: AuditEvent[], tx: unknown) => {
    if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
    await auditHook(request, sink)(events, backend.auditTransaction(tx));
  };

  /** Depósitos que a pessoa enxerga (os da empresa e os das unidades dela). */
  const visibleLocations = async (request: FastifyRequest, session: Session, permission: Permission, tx: unknown): Promise<LedgerLocationRow[]> =>
    (await backend.repository.allLocations(tx, session.scope)).filter((location) => unitAllowed(request, session, permission, location.businessUnitId));

  /**
   * FIX-O10C (1B-B-04): o recorte da contagem cega para quem NÃO aprova inventário — FIX-O11A: o mesmo recorte compartilhado
   * (inventory-blind-count.ts) das rotas de lotes, análises e da rota antiga. Quem aprova (e o dono) vê tudo.
   */
  // FIX-O11A (triagem O10, I1-b): as contagens de TODOS os depósitos da empresa (`hides` só pesa nas linhas dos visíveis).
  const blindScopeFor = async (request: FastifyRequest, session: Session, tx: unknown, visibleLocationIds: readonly string[]) => {
    if (visibleLocationIds.length === 0) return sharedBlindScopeFor(request, backend.blindCounts, tx, session.scope, []);
    const all = (await backend.repository.allLocations(tx, session.scope)).map((location) => location.id);
    return sharedBlindScopeFor(request, backend.blindCounts, tx, session.scope, all);
  };

  const balances = async (request: FastifyRequest) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = balancesQuery.parse(request.query ?? {});
    const canCost = await costVisible(request, 'view');
    const result = await backend.transaction(session.scope, async (tx) => {
      const locations = (await visibleLocations(request, session, 'workspace:data:read', tx))
        .filter((location) => (!query.locationId || location.id === query.locationId.toLowerCase()) && (!query.businessUnitId || location.businessUnitId === query.businessUnitId.toLowerCase()));
      const blind = await blindScopeFor(request, session, tx, locations.map((location) => location.id));
      const page = await backend.repository.listBalances(tx, session.scope, {
        locationIds: locations.map((location) => location.id), ...(query.productId ? { productId: query.productId } : {}), ...(query.lotId ? { lotId: query.lotId } : {}),
        belowMinimum: query.belowMinimum === 'true', limit: query.pageSize, offset: (query.page - 1) * query.pageSize,
        // FIX-O11A (triagem O10, I1-c): o filtro por quantidade não decide a presença do produto em contagem cega.
        ...(blind.active ? { belowMinimumExempt: blind.companyHiddenProducts } : {}),
      });
      return { ...page, blind };
    });
    const { blind } = result;
    const items = result.rows.map((row) => blindBalance(blind.hides(row.locationId, row.productId), blind.hidesCompany(row.productId), {
      locationId: row.locationId, locationCode: row.locationCode, businessUnitId: row.businessUnitId, productId: row.productId, productName: row.productName,
      lotId: row.lotId, lotCode: row.lotCode, expiresOn: row.expiresOn, onHandMilli: row.onHandMilli, reservedMilli: row.reservedMilli, blockedMilli: row.blockedMilli,
      availableMilli: Math.max(0, row.onHandMilli - row.reservedMilli - row.blockedMilli), companyQtyMilli: row.companyQtyMilli,
      belowMinimum: row.minStockMilli !== null && row.companyQtyMilli <= row.minStockMilli,
      ...(canCost ? {
        stockValueCents: row.companyValueCents, costUnknown: row.costUnknown,
        averageUnitCost: averageUnitCostDisplay({ qtyMilli: row.companyQtyMilli, valueCents: row.companyValueCents }),
      } : {}),
    }));
    return successResponse({ items, page: query.page, pageSize: query.pageSize, total: result.total, costVisible: canCost, ...(blind.active ? { blindCountActive: true } : {}) }, request.id);
  };
  app.get('/api/inventory/v2/balances', { schema: { ...schemas.balances, ...documentQuery(balancesQuery) }, preValidation: accessFirst('view') }, balances);
  shareScreenHandlers(app, { inventory: { balances } });

  app.get('/api/inventory/v2/movements', { schema: { ...schemas.movements, ...documentQuery(movementsQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = movementsQuery.parse(request.query ?? {});
    const before = decodeCursor(query.cursor);
    const canCost = await costVisible(request, 'view');
    const rows = await backend.transaction(session.scope, async (tx) => {
      const locations = (await visibleLocations(request, session, 'workspace:data:read', tx)).filter((location) => !query.locationId || location.id === query.locationId.toLowerCase());
      const blindScope = await blindScopeFor(request, session, tx, locations.map((location) => location.id));
      const page = await backend.repository.listMovementsPage(tx, session.scope, {
        locationIds: locations.map((location) => location.id), ...(query.productId ? { productId: query.productId } : {}), ...(before ? { before } : {}), limit: query.limit,
      });
      return Object.assign(page, { blindScope });
    });
    const { blindScope } = rows;
    const items = rows.map((row) => blindMovement(blindScope.hidesCompany(row.productId), {
      id: row.id, createdAt: row.createdAt, kind: row.kind, origin: { kind: row.originKind, id: row.originId, lineId: row.originLineId }, productId: row.productId,
      locationId: row.locationId, lotId: row.lotId, inQtyMilli: row.qtyMilli > 0 ? row.qtyMilli : 0, outQtyMilli: row.qtyMilli < 0 ? -row.qtyMilli : 0,
      resultingCompanyQtyMilli: row.resultingStockMilli, reversesMovementId: row.reversesMovementId, returnedMovementId: row.returnedMovementId, reason: row.reason,
      ...(canCost ? {
        valueCents: row.valueCents, resultingValueCents: row.resultingValueCents ?? 0,
        averageUnitCost: averageUnitCostDisplay({ qtyMilli: row.resultingStockMilli, valueCents: row.resultingValueCents ?? 0 }),
      } : {}),
    }));
    const last = rows[rows.length - 1];
    return successResponse({ items, nextCursor: rows.length === query.limit && last ? encodeCursor(last) : null, costVisible: canCost, ...(blindScope.active ? { blindCountActive: true } : {}) }, request.id);
  });

  app.post('/api/inventory/v2/movements', { schema: schemas.create, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = createBody.parse(request.body ?? {});
    if (body.kind === 'entry' && body.valueCents === undefined) {
      throw new InventoryLedgerError('INVENTORY_REQUEST_INVALID', 'Entrada manual exige o custo total (valueCents, em centavos). Informe o custo da mercadoria que entrou.');
    }
    if (body.kind !== 'entry' && body.valueCents !== undefined) throw new InventoryLedgerError('INVENTORY_VALUE_NOT_ALLOWED');
    const canCost = await costVisible(request, 'create');
    // HKDF-SHA256 (não é hash de senha; CodeQL js/insufficient-password-hash): rótulo estável do ator na chave de efeito.
    const actorHash = Buffer.from(hkdfSync('sha256', session.actorId, 'dz23:estoque-manual:v1', '', 8)).toString('hex');
    // FIX-O13B (R2-M-02): falta de estoque de produto em contagem cega → o 409 de quem não aprova vem sem o disponível.
    const { posted, blind } = await withBlindShortage(() => backend.transaction(session.scope, async (tx) => {
      const locations = await visibleLocations(request, session, 'workspace:data:write', tx);
      if (!locations.some((location) => location.id === body.locationId.toLowerCase())) throw new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND');
      const effectKey = `manual-v2:${actorHash}:${body.idempotencyKey}`;
      // FIX-O14B (R3-B-03, Ruling R-O14B-01): produto em contagem cega NESTE depósito → quem não aprova não lança (409 antes
      // de tentar: sem "coube/não coube" e sem o rateio por lote na resposta).
      // FIX-O15B (R4-B-01): a chave de efeito já gravada (movimento feito antes da contagem, repetido com a mesma chave) não
      // passa pela recusa: o razão devolve o gravado (`replayed`) ou o 409 de chave reusada com outro corpo, sem gravar nada.
      // A resposta repetida passa pelo mesmo `blindPosted` (sem os saldos resultantes).
      if ((await backend.repository.findMovementsByEffectKeys(tx, session.scope, [effectKey])).length === 0) {
        refuseDuringBlindCount(await blindScopeFor(request, session, tx, [body.locationId.toLowerCase()]), body.locationId, [body.productId]);
      }
      const requestBody: StockMovementRequest = {
        kind: body.kind, productId: body.productId, locationId: body.locationId, lotId: body.lotId ?? null,
        ...(body.newLot ? { newLot: { code: body.newLot.code, ...(body.newLot.expiresOn ? { expiresOn: body.newLot.expiresOn } : {}), ...(body.newLot.manufacturedOn ? { manufacturedOn: body.newLot.manufacturedOn } : {}) } } : {}),
        qtyMilli: body.qtyMilli, ...(body.valueCents !== undefined ? { valueCents: body.valueCents } : {}), ...(body.direction ? { direction: body.direction } : {}),
        origin: { kind: 'estoque_manual', id: body.idempotencyKey, lineId: body.productId.toLowerCase() },
        effectKey, reason: body.reason,
      };
      const movements = await backend.service.post(tx, session.scope, session.actorId, [requestBody]);
      if (movements.some((movement) => !movement.replayed)) {
        await writeAudit(request, movements.map((movement) => ({
          action: 'inventory.movement.create', resource: 'inventory_stock_movements', recordId: movement.id,
          summary: `Movimento manual ${movement.kind} de ${movement.qtyMilli} milésimos no estoque.`,
          after: { kind: movement.kind, productId: movement.productId, locationId: movement.locationId, lotId: movement.lotId, qtyMilli: movement.qtyMilli, valueCents: movement.valueCents, reason: body.reason },
        })), tx);
      }
      // FIX-O13B (R2-M-02, c): o recorte lido na MESMA transação, depois de gravar (a contagem aberta até aqui conta).
      const blind = await blindScopeFor(request, session, tx, locations.map((location) => location.id));
      // FIX-O14B: contagem aberta no meio deste pedido (depois da conferência acima) → recusa e desfaz (nada gravado, nada lido).
      // FIX-O15B (R4-B-01): só o que foi gravado AGORA; a repetição não grava nada e sai sem os saldos (`blindPosted`).
      for (const row of movements) if (!row.replayed) refuseDuringBlindCount(blind, row.locationId, [row.productId]);
      return { posted: movements, blind };
    }), () => backend.transaction(session.scope, (tx) => blindScopeFor(request, session, tx, [body.locationId.toLowerCase()])));
    const replayed = posted.every((movement) => movement.replayed);
    const views = posted.map((movement) => blindPosted(blind, movement, movementView(movement, canCost)));
    return reply.status(replayed ? 200 : 201).send(successResponse({ movements: views, replayed, costVisible: canCost, ...(blind.active ? { blindCountActive: true } : {}) }, request.id));
  });

  /** O movimento manual, visível (depósito da empresa ou de unidade do usuário) e estornável; senão 404/409. */
  const reversible = async (request: FastifyRequest, session: Session, tx: unknown, id: string) => {
    const movement = (await backend.repository.loadMovements(tx, session.scope, [id])).get(id.toLowerCase());
    const locations = await visibleLocations(request, session, 'workspace:data:write', tx);
    if (!movement || !movement.locationId || !locations.some((location) => location.id === movement.locationId)) throw new InventoryLedgerError('INVENTORY_MOVEMENT_NOT_FOUND');
    if (!MANUALLY_REVERSIBLE.has(movement.kind) || movement.reversesMovementId || movement.returnedMovementId) throw new InventoryLedgerError('INVENTORY_MOVEMENT_NOT_REVERSIBLE');
    const totals = (await backend.repository.returnedTotals(tx, session.scope, [movement.id])).get(movement.id) ?? { qtyMilli: 0, valueCents: 0, reversed: false };
    return { movement, totals };
  };

  app.get('/api/inventory/v2/movements/:id/reverse-preview', { schema: { ...schemas.preview, ...semFiltros(), ...documentParams(idParams) }, preValidation: accessFirst('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const canCost = await costVisible(request, 'approve');
    const preview = await backend.transaction(session.scope, async (tx) => {
      const { movement, totals } = await reversible(request, session, tx, id);
      if (totals.reversed) throw new InventoryLedgerError('INVENTORY_MOVEMENT_ALREADY_REVERSED');
      const position = await backend.service.position(tx, session.scope, movement.productId);
      const outOfStock = movement.qtyMilli > 0;
      const estimated = outOfStock
        ? (Math.abs(movement.qtyMilli) >= position.qtyMilli ? position.valueCents : Math.min(Math.abs(movement.valueCents), position.valueCents))
        : Math.abs(movement.valueCents);
      return {
        movementId: movement.id, kind: movement.kind, productId: movement.productId, locationId: movement.locationId, lotId: movement.lotId,
        qtyMilli: Math.abs(movement.qtyMilli), direction: outOfStock ? 'out' : 'in', previewHash: reversePreviewHash(movement, totals),
        ...(canCost ? { estimatedValueCents: estimated, estimated: true, originalValueCents: Math.abs(movement.valueCents) } : { cost: 'custo: sem permissão' }),
      };
    });
    return successResponse(preview, request.id);
  });

  app.post('/api/inventory/v2/movements/:id/reverse', { schema: schemas.reverse, preValidation: accessFirst('approve') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id } = idParams.parse(request.params ?? {});
    const body = reverseBody.parse(request.body ?? {});
    const canCost = await costVisible(request, 'approve');
    const effectKey = `reverse-v2:${id.toLowerCase()}`;
    const posted = await backend.transaction(session.scope, async (tx) => {
      const { movement, totals } = await reversible(request, session, tx, id);
      // Junção O3 (auditoria F5-O2): a chave do pedido entra na linha da origem (logo, na impressão do movimento). O mesmo
      // estorno repetido com a MESMA chave devolve o gravado; já estornado com OUTRA chave → 409 (nunca "repetido").
      const reversal: StockMovementRequest = {
        kind: 'adjustment', productId: movement.productId, locationId: movement.locationId!, lotId: movement.lotId, qtyMilli: Math.abs(movement.qtyMilli),
        reversesMovementId: movement.id, origin: { kind: 'estorno_manual', id: movement.id, lineId: createHash('sha256').update(body.idempotencyKey).digest('hex').slice(0, 32) },
        effectKey, reason: body.reason,
      };
      const already = await backend.repository.findMovementsByEffectKeys(tx, session.scope, [effectKey]);
      if (already.length > 0 && already.some((row) => row.fingerprint !== stockRequestFingerprint(reversal))) throw new InventoryLedgerError('INVENTORY_MOVEMENT_ALREADY_REVERSED');
      if (already.length === 0 && reversePreviewHash(movement, totals) !== body.previewHash) throw new InventoryLedgerError('INVENTORY_PREVIEW_STALE');
      const movements = await backend.service.post(tx, session.scope, session.actorId, [reversal]);
      if (movements.some((item) => !item.replayed)) {
        await writeAudit(request, movements.map((item) => ({
          action: 'inventory.movement.reverse', resource: 'inventory_stock_movements', recordId: item.id,
          summary: `Estorno do movimento ${movement.id} (${movement.kind}) pelo valor da original.`,
          before: { movementId: movement.id, kind: movement.kind, qtyMilli: movement.qtyMilli, valueCents: movement.valueCents },
          after: { qtyMilli: item.qtyMilli, valueCents: item.valueCents, costDifferenceCents: item.costDifferenceCents, idempotencyKey: body.idempotencyKey, reason: body.reason },
        })), tx);
      }
      return movements;
    });
    const replayed = posted.every((movement) => movement.replayed);
    return reply.status(replayed ? 200 : 201).send(successResponse({ movements: posted.map((movement) => movementView(movement, canCost)), replayed, costVisible: canCost }, request.id));
  });

  app.post('/api/inventory/v2/reconciliation', { schema: schemas.reconciliation, preValidation: accessFirst('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const report = await reconcileCompanyInventory(backend.reconciliation, async (_scope, event) => {
      await writeAudit(request, [event], undefined);
    }, session.scope);
    return successResponse({ divergences: report.divergences, corrected: false }, request.id);
  });
}
