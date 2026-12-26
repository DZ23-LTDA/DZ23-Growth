import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import {
  InventoryAccountingRecorder,
  PostgresAccountingEventRepository,
  accountingPayloadSha256,
  buildAccountingEvent,
  eventConsumerState,
  eventScopeKey,
  readAccountingEventWatermark,
  safeEventCursorBound,
} from '../api/src/accounting-events/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { validEnv } from './helpers/env.js';
import { runRoundsUntil } from './helpers/event-rounds.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AccountingEventPayload } from '../api/src/accounting-events/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-H1 no Postgres real (banco descartável dz23_f5_h1, todas as migrações da pasta, com a 20261213001100):
 *   - compra, venda do PDV, estorno, devolução parcial e devolução de compra gravam o AccountingEvent do domínio `inventory`
 *     NA MESMA transação do movimento (o CHECK aceita `inventory`; total = Σ linhas = Σ value_cents do razão; SHA-256 conferido
 *     pelo banco); falha no evento desfaz o movimento;
 *   - dois estornos em partes do mesmo evento do estoque são aceitos (o índice "um estorno por evento" continua no financeiro);
 *   - empresa B não lê nem grava evento da A (RLS); o log continua só-inserção (UPDATE/DELETE recusados);
 *   - o gatilho recusa o que o contrato recusa, mesmo por SQL direto;
 *   - abertura não grava evento e `openingBalanceSummary` soma o valor de abertura;
 *   - o consumidor por cursor (`safeEventCursorBound`) lê o evento novo sem quebrar;
 *   - down/ recusa com evento do estoque e fora de transação; ciclo up → down → up numa transação desfeita no fim.
 * Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213001100_f5_evento_contabil_estoque.sql';
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = readSql(new URL(name, scriptsDir));
const downSql = readSql(new URL(`down/${name}`, scriptsDir));

type PgError = Error & { code?: string; hint?: string; constraint?: string };
type EventRow = { id: string; event_type: string; total_cents: string; sum_lines: string; reversal_of: string | null; actor_id: string; payload: AccountingEventPayload;
  payload_sha256: string; seq: string };

describeWithDatabase('F5-H1: evento contábil do estoque no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const repository = new PostgresAccountingEventRepository();
  const recorder = new InventoryAccountingRecorder();
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-13', accounting: recorder });
  let tenantId = '';
  let scopeA: EstoqueScope;
  let scopeB: EstoqueScope;
  let productA = '';
  let productA2 = '';
  let productB = '';
  let productB2 = '';
  let mainA = '';
  let mainB = '';

  const post = (scope: EstoqueScope, requests: StockMovementRequest[]) => database.withTenantScope(scope, (tx) => ledger.post(tx, scope, 'teste-h1', requests));
  const key = (label: string) => `h1:${label}:${randomUUID()}`;
  const receipt = (productId: string, location: string, qtyMilli: number, valueCents: number, originId = randomUUID()): StockMovementRequest => ({
    kind: 'purchase_receipt', productId, locationId: location, lotId: null, qtyMilli, valueCents, origin: { kind: 'purchase_receipt', id: originId },
    effectKey: key('entrada'), reason: 'Compra SINTETICO',
  });

  const eventsOf = async (scope: EstoqueScope): Promise<EventRow[]> => (await admin.query<EventRow>(
    `SELECT e.id::text AS id, e.event_type, e.total_cents::text AS total_cents, e.reversal_of::text AS reversal_of, e.actor_id, e.payload, e.payload_sha256,
            e.seq::text AS seq,
            (SELECT COALESCE(sum((line ->> 'amountCents')::bigint), 0) FROM jsonb_array_elements(e.payload -> 'lines') AS line)::text AS sum_lines
       FROM accounting_events AS e WHERE e.tenant_id = $1 AND e.company_id = $2 AND e.source_domain = 'inventory' ORDER BY e.seq`,
    [scope.tenantId, scope.companyId])).rows;

  /** Σ value_cents dos movimentos citados pelo evento (o razão é a fonte do valor). */
  async function ledgerSum(scope: EstoqueScope, movementIds: readonly string[]): Promise<number> {
    await adminCompanyScope(admin, scope);
    const result = await admin.query<{ total: string }>(
      'SELECT COALESCE(sum(value_cents), 0)::text AS total FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND id = ANY($3::uuid[])',
      [scope.tenantId, scope.companyId, movementIds]);
    return Number(result.rows[0]!.total);
  }

  /** Insere pelo SQL direto (sem a validação do TypeScript), para provar que o gatilho do banco recusa sozinho. */
  async function rawInsert(payload: AccountingEventPayload): Promise<{ message?: string; hint?: string } | null> {
    return admin.query(
      `INSERT INTO accounting_events (id, tenant_id, company_id, establishment_id, event_type, type_version, schema_version, occurred_on, competence, timezone,
                                      source_domain, source_entity, source_entity_id, source_event_id, direction, currency, total_cents, payload, payload_sha256,
                                      reversal_of, correlation_id, causation_id, actor_id, actor_kind, created_by)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::date, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19, $20::uuid, $21, $22, $23, $24, $23)`,
      [payload.id, payload.tenantId, payload.companyId, payload.establishmentId, payload.type, payload.typeVersion, payload.schemaVersion, payload.occurredOn,
        payload.competence, payload.timezone, payload.source.domain, payload.source.entity, payload.source.entityId, payload.source.eventId, payload.direction,
        payload.currency, payload.totalCents, JSON.stringify(payload), accountingPayloadSha256(payload), payload.reversalOf, payload.correlation.correlationId,
        payload.correlation.causationId, payload.audit.actorId, payload.audit.actorKind],
    ).then(() => null, (error: PgError) => ({ message: error.message, hint: error.hint }));
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '3', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'h1-evento', 2);
    tenantId = created.tenantId;
    [scopeA, scopeB] = created.scopes as [EstoqueScope, EstoqueScope];
    productA = await createCatalogProduct(admin, scopeA, { name: 'Caneta H1' });
    productA2 = await createCatalogProduct(admin, scopeA, { name: 'Lápis H1' });
    productB = await createCatalogProduct(admin, scopeB, { name: 'Caneta H1 B' });
    productB2 = await createCatalogProduct(admin, scopeB, { name: 'Borracha H1 B' });
    mainA = (await database.withTenantScope(scopeA, (tx) => ledger.resolveDefaultSalesLocation(tx, scopeA, 'teste-h1', null))).id;
    mainB = (await database.withTenantScope(scopeB, (tx) => ledger.resolveDefaultSalesLocation(tx, scopeB, 'teste-h1', null))).id;
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      // O log é só-inserção: a limpeza do inquilino SINTETICO desliga o gatilho só nesta transação.
      await admin.query('BEGIN');
      try {
        await admin.query('ALTER TABLE public.accounting_events DISABLE TRIGGER USER');
        await admin.query('DELETE FROM public.accounting_events WHERE tenant_id = $1', [tenantId]);
        await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
        await admin.query('ALTER TABLE public.accounting_events ENABLE TRIGGER USER');
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await cleanupEstoqueTenant(admin, tenantId, [scopeA.companyId, scopeB.companyId]);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('compra, venda do PDV, estorno, devolução parcial e devolução de compra: evento na mesma transação, total = Σ linhas = Σ razão', async () => {
    const purchase = randomUUID();
    const [entrada] = await post(scopeA, [receipt(productA, mainA, 3_000, 1_000, purchase)]);
    const [venda] = await post(scopeA, [{ kind: 'pos_sale', productId: productA, locationId: mainA, lotId: null, qtyMilli: 1_000, origin: { kind: 'pdv_venda', id: randomUUID() },
      effectKey: key('pdv'), reason: 'Venda SINTETICO' }]);
    const [estorno] = await post(scopeA, [{ kind: 'pos_reversal', productId: productA, locationId: mainA, lotId: null, qtyMilli: 1_000, reversesMovementId: venda!.id,
      origin: { kind: 'pdv_cancelamento', id: randomUUID() }, effectKey: key('pdv-estorno'), reason: 'Cancelamento SINTETICO' }]);
    const [saida] = await post(scopeA, [{ kind: 'sale_output', productId: productA, locationId: mainA, lotId: null, qtyMilli: 2_000, origin: { kind: 'venda', id: randomUUID() },
      effectKey: key('venda'), reason: 'Venda SINTETICO' }]);
    const [volta] = await post(scopeA, [{ kind: 'sale_reversal', productId: productA, locationId: mainA, lotId: null, qtyMilli: 500, returnsMovementId: saida!.id,
      origin: { kind: 'venda_devolucao', id: randomUUID() }, effectKey: key('devolucao'), reason: 'Devolução SINTETICO' }]);
    const [devolvida] = await post(scopeA, [{ kind: 'purchase_return', productId: productA, locationId: mainA, lotId: null, qtyMilli: 500, returnsMovementId: entrada!.id,
      origin: { kind: 'devolucao_compra', id: randomUUID() }, effectKey: key('devolucao-compra'), reason: 'Devolução de compra SINTETICO' }]);

    const events = await eventsOf(scopeA);
    expect(events.map((event) => event.event_type)).toEqual(['inventory.receipt.posted', 'inventory.cogs.posted', 'inventory.movement.reversed', 'inventory.cogs.posted',
      'inventory.cogs.posted', 'inventory.purchase_return.posted']);
    for (const event of events) {
      expect(event.total_cents).toBe(event.sum_lines);
      expect(Number(event.total_cents)).toBe(await ledgerSum(scopeA, event.payload.refs.movementIds ?? []));
      expect(event.payload_sha256).toBe(accountingPayloadSha256(event.payload));
      expect(event.actor_id).toBe('teste-h1');
      expect(event.payload).toMatchObject({ establishmentId: null, direction: null, source: { domain: 'inventory', entity: 'inventory_stock_movements' } });
      for (const line of event.payload.lines) expect(line).toMatchObject({ role: 'valor_estoque', basis: null, ledgerEntryId: null, bankAccountId: null, categoryId: null, costCenterId: null });
    }
    const [receiptEvent, cogs, reversed, saleCogs, returned, purchaseReturn] = events;
    expect(receiptEvent!.payload.refs.movementIds).toEqual([entrada!.id]);
    expect(Number(cogs!.total_cents)).toBe(-venda!.valueCents);
    expect(reversed!.reversal_of).toBe(cogs!.id);
    expect(reversed!.payload.refs.movementIds).toEqual([estorno!.id]);
    expect(returned!.payload.refs).toMatchObject({ returnOf: saleCogs!.id, movementIds: [volta!.id] });
    expect(Number(returned!.total_cents)).toBe(volta!.valueCents);
    expect(purchaseReturn!.payload.refs).toMatchObject({ returnOf: receiptEvent!.id, costDifferenceCents: devolvida!.costDifferenceCents });
  });

  it('falha ao gravar o evento desfaz o movimento (mesma transação)', async () => {
    const failing = new InventoryAccountingRecorder({
      events: { record: async () => { throw new Error('falha SINTETICA do log contábil'); }, findBySource: async () => null },
    });
    const broken = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-13', accounting: failing });
    await adminCompanyScope(admin, scopeA);
    const count = async () => Number((await admin.query<{ n: string }>('SELECT count(*)::text AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2',
      [scopeA.tenantId, scopeA.companyId])).rows[0]!.n);
    const before = await count();
    const error = await database.withTenantScope(scopeA, (tx) => broken.post(tx, scopeA, 'teste-h1', [receipt(productA, mainA, 1_000, 100)]))
      .then(() => null, (failure: Error) => failure);
    expect(error).not.toBeNull();
    await adminCompanyScope(admin, scopeA);
    expect(await count()).toBe(before);
  });

  it('dois estornos em partes do mesmo evento do estoque; o índice continua um por evento fora do inventory', async () => {
    const origin = { kind: 'estoque_manual', id: randomUUID() };
    const outputs = await post(scopeA, [
      { kind: 'entry', productId: productA, locationId: mainA, lotId: null, qtyMilli: 1_000, valueCents: 400, origin, effectKey: key('manual'), reason: 'Entrada SINTETICO' },
      { kind: 'entry', productId: productA2, locationId: mainA, lotId: null, qtyMilli: 1_000, valueCents: 300, origin, effectKey: key('manual'), reason: 'Entrada SINTETICO' },
    ]);
    const original = (await eventsOf(scopeA)).find((event) => event.payload.refs.movementIds?.includes(outputs[0]!.id))!;
    for (const movement of outputs) {
      await post(scopeA, [{ kind: 'adjustment', productId: movement.productId, locationId: mainA, lotId: null, qtyMilli: movement.qtyMilli, reversesMovementId: movement.id,
        origin: { kind: 'estorno_manual', id: movement.id }, effectKey: key('estorno'), reason: 'Estorno SINTETICO' }]);
    }
    const reversals = (await eventsOf(scopeA)).filter((event) => event.reversal_of === original.id);
    expect(reversals.map((event) => Number(event.total_cents)).sort((a, b) => a - b)).toEqual([-400, -300]);
    const index = await admin.query<{ def: string }>("SELECT pg_get_indexdef('public.accounting_events_one_reversal_key'::regclass) AS def");
    expect(index.rows[0]!.def).toBe("CREATE UNIQUE INDEX accounting_events_one_reversal_key ON public.accounting_events USING btree (tenant_id, company_id, reversal_of) WHERE ((reversal_of IS NOT NULL) AND (source_domain <> 'inventory'::text))");
  });

  it('empresa B não lê nem grava evento da A (RLS); UPDATE e DELETE recusados (só-inserção)', async () => {
    await post(scopeB, [receipt(productB, mainB, 1_000, 100)]);
    const [eventA] = await eventsOf(scopeA);
    const seenByB = await database.withTenantScope(scopeB, (tx) => repository.list(tx, scopeB, { limit: 500 }));
    expect(seenByB.items.length).toBeGreaterThan(0);
    expect(seenByB.items.map((event) => event.id)).not.toContain(eventA!.id);
    expect(seenByB.items.every((event) => event.companyId === scopeB.companyId)).toBe(true);
    const movementId = randomUUID();
    const forA = buildAccountingEvent(scopeA, {
      type: 'inventory.receipt.posted', occurredOn: '2026-12-13', competence: '2026-12',
      source: { domain: 'inventory', entity: 'inventory_stock_movements', entityId: `intruso:${randomUUID()}`, eventId: `inventory.receipt.posted:${randomUUID()}` },
      lines: [{ role: 'valor_estoque', amountCents: 10, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null, productId: productA,
        locationId: mainA, movementId }],
      refs: { movementIds: [movementId] }, actor: { actorId: 'intruso', actorKind: 'user' }, auditAction: 'inventory.ledger.post',
    });
    const intrusion = await database.withTenantScope(scopeB, (tx) => repository.record(tx, forA))
      .then(() => null, (error: Error & { cause?: { message?: string } }) => error.cause?.message ?? error.message);
    expect(intrusion).toMatch(/row-level security/u);
    const update = await admin.query('UPDATE accounting_events SET total_cents = 1 WHERE id = $1', [eventA!.id]).then(() => null, (error: Error) => error.message);
    const remove = await admin.query('DELETE FROM accounting_events WHERE id = $1', [eventA!.id]).then(() => null, (error: Error) => error.message);
    expect(update).not.toBeNull();
    expect(remove).not.toBeNull();
  });

  it('gatilho do banco (SQL direto, sem o TypeScript): aceita o íntegro e recusa o que o contrato recusa', async () => {
    const movementId = randomUUID();
    const base = (over: Partial<Parameters<typeof buildAccountingEvent>[1]> = {}) => buildAccountingEvent(scopeA, {
      type: 'inventory.receipt.posted', occurredOn: '2026-12-13', competence: '2026-12',
      source: { domain: 'inventory', entity: 'inventory_stock_movements', entityId: `teste:${randomUUID()}`, eventId: `inventory.receipt.posted:${randomUUID()}` },
      lines: [{ role: 'valor_estoque', amountCents: 900, basis: null, categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: null, productId: productA,
        locationId: mainA, movementId }],
      refs: { origin: 'teste', movementIds: [movementId] }, actor: { actorId: 'teste-h1', actorKind: 'user' }, auditAction: 'inventory.ledger.post', ...over,
    });
    const good = base();
    expect(await rawInsert(good)).toBeNull();
    const fresh = () => base();
    const withoutList = fresh();
    expect(await rawInsert({ ...withoutList, refs: { origin: 'teste' } })).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_INVENTORY' });
    const otherMovement = fresh();
    expect(await rawInsert({ ...otherMovement, refs: { ...otherMovement.refs, movementIds: [randomUUID()] } })).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_INVENTORY' });
    const withDifference = fresh();
    expect(await rawInsert({ ...withDifference, refs: { ...withDifference.refs, costDifferenceCents: 10 } })).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_INVENTORY' });
    const badLot = fresh();
    expect(await rawInsert({ ...badLot, lines: [{ ...badLot.lines[0]!, lotId: 'lote-1' }] })).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_INVENTORY' });
    const withAccount = fresh();
    expect(await rawInsert({ ...withAccount, lines: [{ ...withAccount.lines[0]!, bankAccountId: randomUUID() }] })).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_INVENTORY' });
    const inFinance = fresh();
    expect(await rawInsert({ ...inFinance, source: { ...inFinance.source, domain: 'finance' } })).not.toBeNull();
    // Papel do estoque num evento do financeiro.
    const settlementId = randomUUID();
    const finance = buildAccountingEvent(scopeA, { type: 'finance.settlement.created', occurredOn: '2026-12-13', direction: 'receber',
      source: { domain: 'finance', entity: 'fin_settlements', entityId: settlementId, eventId: settlementId },
      lines: [{ role: 'principal', amountCents: 100, basis: 'caixa', categoryId: null, costCenterId: null, bankAccountId: null, ledgerEntryId: randomUUID() }],
      actor: { actorId: 'teste-h1', actorKind: 'user' }, auditAction: 'teste.h1' });
    expect(await rawInsert({ ...finance, lines: [{ ...finance.lines[0]!, role: 'valor_estoque' }] })).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_INVENTORY' });
    expect(await rawInsert(finance)).toBeNull();
    // Estorno do estoque só desfaz evento do estoque (alvos do catálogo).
    const wrongTarget = base({ type: 'inventory.movement.reversed', reversalOf: finance.id,
      source: { domain: 'inventory', entity: 'inventory_stock_movements', entityId: `teste:${randomUUID()}`, eventId: `inventory.movement.reversed:${randomUUID()}` } });
    expect(await rawInsert(wrongTarget)).toMatchObject({ hint: 'DZ23_ACCOUNTING_EVENT_REVERSAL_TYPE' });
    const rightTarget = base({ type: 'inventory.movement.reversed', reversalOf: good.id,
      source: { domain: 'inventory', entity: 'inventory_stock_movements', entityId: `teste:${randomUUID()}`, eventId: `inventory.movement.reversed:${randomUUID()}` } });
    expect(await rawInsert(rightTarget)).toBeNull();
  });

  it('abertura não grava evento e openingBalanceSummary soma o valor de abertura (Postgres)', async () => {
    const before = (await eventsOf(scopeB)).length;
    await post(scopeB, [
      { kind: 'opening_balance', productId: productB, locationId: mainB, lotId: null, qtyMilli: 2_000, valueCents: 500, origin: { kind: 'abertura_f5', id: 'abertura' },
        effectKey: key('abertura'), reason: 'Abertura SINTETICO' },
      { kind: 'opening_balance', productId: productB2, locationId: mainB, lotId: null, qtyMilli: 1_500, valueCents: 0, origin: { kind: 'abertura_f5', id: 'abertura' },
        effectKey: key('abertura'), reason: 'Abertura SINTETICO' },
    ]);
    expect((await eventsOf(scopeB)).length).toBe(before);
    const summary = await database.withTenantScope(scopeB, (tx) => recorder.openingBalanceSummary(tx, scopeB));
    expect(summary.products).toEqual([
      { productId: productB, qtyMilli: 2_000, valueCents: 500, costUnknown: false, openedOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u) },
      { productId: productB2, qtyMilli: 1_500, valueCents: 0, costUnknown: true, openedOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u) },
    ].sort((left, right) => (left.productId < right.productId ? -1 : 1)));
    expect(summary).toMatchObject({ totalValueCents: 500, costUnknownCount: 1 });
  });

  it('o consumidor por cursor (safeEventCursorBound) lê o evento novo do estoque sem quebrar', async () => {
    const events = await eventsOf(scopeA);
    const last = events[events.length - 1]!;
    const state = eventConsumerState({});
    // FIX-O21B (T-O20-04): o limite seguro lê o retrato do servidor inteiro; escrita em outro banco atrasa o cursor uma rodada. O MESMO
    // state entre as chamadas (senão a marca nunca é aproveitada); espera o limite alcançar o último evento do estoque.
    const { last: bound } = await runRoundsUntil(() => safeEventCursorBound({ state, key: eventScopeKey(scopeA), cursor: '0', nowMs: Date.now(),
      read: () => readAccountingEventWatermark((work) => database.withTenantScope(scopeA, work), scopeA, '0') }), (round) => BigInt(round.bound) >= BigInt(last.seq));
    expect(BigInt(bound.bound)).toBeGreaterThanOrEqual(BigInt(last.seq));
    const page = await database.withTenantScope(scopeA, (tx) => repository.list(tx, scopeA, { afterSeq: '0', limit: 500 }));
    const inventory = page.items.filter((event) => event.source.domain === 'inventory');
    expect(inventory.map((event) => event.id)).toEqual(expect.arrayContaining(events.map((event) => event.id)));
    for (const event of inventory) expect(BigInt(event.seq)).toBeLessThanOrEqual(BigInt(bound.bound));
    const cogsOnly = await database.withTenantScope(scopeA, (tx) => repository.list(tx, scopeA, { types: ['inventory.cogs.posted'], limit: 500 }));
    expect(cogsOnly.items.length).toBeGreaterThan(0);
    expect(cogsOnly.items.every((event) => event.type === 'inventory.cogs.posted')).toBe(true);
  }, 30_000);

  it('down/: fora de transação recusa; numa transação com evento do estoque recusa', async () => {
    const refused = await runDownStatementByStatement(admin, downSql);
    expect(refused.message).toMatch(/DZ23_F5_EVENTO_CONTABIL_ESTOQUE_DOWN_NOT_IN_TRANSACTION/u);
    await admin.query('BEGIN');
    try {
      const withEvents = await admin.query(downSql).then(() => null, (error: PgError) => error);
      expect(withEvents?.message).toMatch(/DZ23_F5_EVENTO_CONTABIL_ESTOQUE_DOWN_HAS_EVENTS/u);
    } finally {
      await admin.query('ROLLBACK');
    }
    const constraint = await admin.query<{ d: string }>("SELECT pg_get_constraintdef(oid) AS d FROM pg_catalog.pg_constraint WHERE conname = 'accounting_events_domain_check'");
    expect(constraint.rows[0]!.d).toContain("'inventory'::text");
  });

  it('ciclo up → down → up numa transação desfeita no fim (os eventos do estoque saem antes, só nela)', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER TABLE public.accounting_events DISABLE TRIGGER USER');
      await admin.query("DELETE FROM public.accounting_events WHERE source_domain = 'inventory'");
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      await admin.query('ALTER TABLE public.accounting_events ENABLE TRIGGER USER');
      await admin.query(downSql);
      const down = await admin.query<{ d: string; src: string; idx: string }>(
        `SELECT (SELECT pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint WHERE conname = 'accounting_events_domain_check') AS d,
                (SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = 'dz23_private.accounting_event_check()'::regprocedure) AS src,
                pg_get_indexdef('public.accounting_events_one_reversal_key'::regclass) AS idx`);
      expect(down.rows[0]!.d).not.toContain('inventory');
      expect(down.rows[0]!.src).not.toContain('DZ23_ACCOUNTING_EVENT_INVENTORY');
      expect(down.rows[0]!.src).toContain('DZ23_ACCOUNTING_EVENT_FISCAL');
      expect(down.rows[0]!.idx).toBe('CREATE UNIQUE INDEX accounting_events_one_reversal_key ON public.accounting_events USING btree (tenant_id, company_id, reversal_of) WHERE (reversal_of IS NOT NULL)');
      await admin.query(upSql);
      const up = await admin.query<{ d: string; src: string; idx: string }>(
        `SELECT (SELECT pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint WHERE conname = 'accounting_events_domain_check') AS d,
                (SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = 'dz23_private.accounting_event_check()'::regprocedure) AS src,
                pg_get_indexdef('public.accounting_events_one_reversal_key'::regclass) AS idx`);
      expect(up.rows[0]!.d).toContain("'inventory'::text");
      expect(up.rows[0]!.src).toContain('DZ23_ACCOUNTING_EVENT_INVENTORY');
      expect(up.rows[0]!.idx).toContain("source_domain <> 'inventory'::text");
    } finally {
      await admin.query('ROLLBACK');
    }
    const idle = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'");
    expect(idle.rows[0]!.n).toBe(0);
  });
});
