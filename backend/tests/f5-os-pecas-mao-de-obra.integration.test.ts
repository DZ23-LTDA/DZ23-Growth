import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AppointmentError } from '../api/src/appointments/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  InventoryLedgerError, PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences,
} from '../api/src/inventory/ledger/index.js';
import { serviceOrderAcceptanceAnonymizer } from '../api/src/service-orders/acceptance/party-anonymizer-link.js';
import {
  ANONYMIZED_SIGNER_NAME, ServiceOrderError, createPostgresServiceOrderExecution, createServiceOrderExecutionModule, createServiceOrderModule,
  postgresServiceOrderBackend, postgresServiceOrderExecutionDeps,
} from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { undoLaterF5Migrations } from './helpers/f5-downs-posteriores.js';
import { adminCompanyScope, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { MemoryServiceOrderStorage, serviceOrderContext, syntheticPng } from './helpers/service-order-sintetico.js';

import type { AppointmentContext } from '../api/src/appointments/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';
import type { CapturedAudit } from './helpers/service-order-sintetico.js';

/*
 * F5-E3 no Postgres real (migração 20261213000850_f5_os_pecas_mao_de_obra.sql), banco descartável dz23_f5_e3, como dz23_app
 * (RLS forçado), com o razão REAL da B2, as reservas REAIS da B4 e a agenda REAL da E2 (as portas `*Within`):
 *   - peça: reserva na execução (sem saldo → 409 com o produto, nada muda), consumo na conclusão pelo custo médio
 *     consumindo a reserva dentro do `post` (numeric(15,3) ↔ milésimos, bigint ↔ centavos), estorno pelo valor exato no
 *     cancelamento, devolução parcial proporcional, peça removida libera, lote por FEFO;
 *   - corridas de duas conexões: concluir duas vezes = um consumo; cancelar duas vezes = um estorno; dois agendamentos
 *     no mesmo horário = um passa (409 da agenda); dois apontamentos sobrepostos do mesmo técnico = um passa (exclusão);
 *   - mão de obra: 95 min a R$ 120,00/h = 19000 e o CHECK do total recusa outro valor; OS fechada não aceita apontamento;
 *   - unidade fora do alcance = o mesmo erro do inexistente; empresa B não lê nem grava linha da A; só-inserção;
 *   - trilha na transação; anonimização LGPD do aceite continua; conferência do estoque (7 fórmulas) sem divergência;
 *   - down recusa com dado e comando a comando; ciclo up → down → up numa transação desfeita no fim; nenhuma transação
 *     parada no servidor.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000850_f5_os_pecas_mao_de_obra.sql', scriptsDir));
const downSql = read(new URL('down/20261213000850_f5_os_pecas_mao_de_obra.sql', scriptsDir));
const MEMBERS = ['dono-1', 'tecnico-1', 'tecnico-2', 'tecnico-3'];

type Scope = { tenantId: string; companyId: string };
type PgError = { code?: string; message?: string; hint?: string; constraint?: string };

describeWithDatabase('F5-E3: OS → agenda, peças e mão de obra no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const clock = { at: new Date('2026-12-14T13:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const audits: CapturedAudit[] = [];
  let scopeA: Scope;
  let scopeB: Scope;
  let tenantId = '';
  const customerA = randomUUID();
  const customerB = randomUUID();
  let location = '';
  let unitLocation = '';
  let service = '';
  let module: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;
  let execution: ReturnType<typeof createServiceOrderExecutionModule<DatabaseTransaction>>;
  let seq = 0;
  const key = (label: string) => `chave-f5e3-${label}-${++seq}-${randomUUID().slice(0, 8)}`;
  const ctx = (actor = 'dono-1', options: { scope?: Scope; unitIds?: string[] | null; ownOnly?: boolean } = {}) =>
    serviceOrderContext(options.scope ?? scopeA, actor, { ownOnly: options.ownOnly ?? false, unitIds: options.unitIds ?? null, audits });
  const agenda = (actor = 'dono-1'): AppointmentContext => ({ ...ctx(actor), ownOnly: false, unitIds: null });
  const ledger = new StockLedgerService<DatabaseTransaction>(new PostgresStockLedgerRepository());

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'f5e3', 2);
    tenantId = created.tenantId;
    [scopeA, scopeB] = created.scopes as [Scope, Scope];
    for (const scope of [scopeA, scopeB]) {
      for (const member of MEMBERS) {
        await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
          [randomUUID(), scope.tenantId, scope.companyId, member]);
      }
    }
    for (const [scope, party] of [[scopeA, customerA], [scopeB, customerB]] as const) {
      await database.withTenantScope(scope, (tx) => tx.execute(sql`
        INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
        VALUES (${party}::uuid, ${scope.tenantId}, ${scope.companyId}, 'pf', ARRAY['customer'], 'Cliente SINTETICO F5-E3', 'dono-1', 'dono-1', 'dono-1')`));
    }
    const unit = await createBusinessUnit(admin, scopeA, `UN-E3-${randomUUID().slice(0, 6).toUpperCase()}`);
    const newLocation = async (code: string, unitId: string | null) => (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, business_unit_id, created_by) VALUES ($1, $2, $3, $4, $5, 'teste:f5e3') RETURNING id::text AS id",
      [scopeA.tenantId, scopeA.companyId, code, `Depósito ${code} SINTETICO`, unitId])).rows[0]!.id;
    location = await newLocation(`E3-${randomUUID().slice(0, 6).toUpperCase()}`, null);
    unitLocation = await newLocation(`E3U-${randomUUID().slice(0, 6).toUpperCase()}`, unit);
    service = await createCatalogProduct(admin, scopeA, { name: 'Hora técnica', type: 'servico', salePrice: '120.00' });
    const now = () => clock.now();
    module = createServiceOrderModule<DatabaseTransaction>({
      backend: postgresServiceOrderBackend(database, { execution: createPostgresServiceOrderExecution({ now }) }), storage: new MemoryServiceOrderStorage(), clock,
    });
    execution = createServiceOrderExecutionModule(module, postgresServiceOrderExecutionDeps({ now }));
    await module.orders.updateSettings(ctx(), { acceptanceRequired: false });
  }, 120_000);

  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  async function errorOf(promise: Promise<unknown>): Promise<PgError & { domain?: string; status?: number; details?: Record<string, unknown> }> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof ServiceOrderError || error instanceof InventoryLedgerError || error instanceof AppointmentError) {
        return { domain: error.code, status: error.statusCode, details: error.details };
      }
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Produto com entrada de estoque (com custo) pelo razão, como dz23_app. */
  async function product(options: { qtyMilli: number; valueCents: number; tracksLots?: boolean; lots?: Array<{ code: string; expiresOn: string; qtyMilli: number; valueCents: number }> }) {
    const id = await createCatalogProduct(admin, scopeA, { name: 'Peça', costPrice: null, tracksLots: options.tracksLots ?? false, tracksExpiry: options.tracksLots ?? false });
    await database.withTenantScope(scopeA, async (tx) => {
      const entries = options.lots ?? [{ code: '', expiresOn: '', qtyMilli: options.qtyMilli, valueCents: options.valueCents }];
      await ledger.post(tx, scopeA, 'teste:f5e3', entries.map((entry) => ({
        kind: 'entry' as const, productId: id, locationId: location, lotId: null, ...(options.tracksLots ? { newLot: { code: entry.code, expiresOn: entry.expiresOn } } : {}),
        qtyMilli: entry.qtyMilli, valueCents: entry.valueCents, origin: { kind: 'teste', id: randomUUID() }, effectKey: `teste:f5e3:${randomUUID()}`, reason: 'Estoque SINTETICO',
      })));
    });
    return id;
  }

  const piece = (productId: string, qtyMilli: number, locationId = location): ServiceOrderItemInput =>
    ({ kind: 'peca', productId, description: 'Peça SINTETICO', qtyMilli, unitPriceCents: 3000, locationId });
  const open = async (items: ServiceOrderItemInput[] = [], technicianMemberId: string | null = 'tecnico-1', scope = scopeA, customer = customerA) =>
    (await module.orders.open(ctx('dono-1', { scope }), { customerPartyId: customer, technicianMemberId, reportedIssue: 'Defeito SINTETICO', items }, key('abrir'))).order;
  const run = async (id: string) => module.orders.transition(ctx(), id, 'em_execucao');
  const wait = async (id: string) => module.orders.transition(ctx(), id, 'aguardando_aceite');

  async function rows<T>(query: ReturnType<typeof sql>, scope = scopeA): Promise<T[]> {
    return database.withTenantScope(scope, async (tx) => (await tx.execute(query)).rows as T[]);
  }
  const balance = async (productId: string) => (await rows<{ on_hand: string; reserved: string }>(sql`
    SELECT on_hand::text AS on_hand, reserved::text AS reserved FROM public.inventory_location_balances
     WHERE location_id = ${location}::uuid AND product_id = ${productId}::uuid AND lot_id IS NULL`))[0];
  const company = async (productId: string) => (await rows<{ stock: string; value: string }>(sql`
    SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE product_id = ${productId}::uuid`))[0];
  const movements = async (orderId: string) => rows<{ id: string; movement_type: string; quantity: string; value_cents: string; lot_id: string | null; reverses_movement_id: string | null }>(sql`
    SELECT id::text AS id, movement_type, quantity::text AS quantity, value_cents::text AS value_cents, lot_id::text AS lot_id, reverses_movement_id::text AS reverses_movement_id
      FROM public.inventory_stock_movements WHERE origin_kind = 'ordem_servico' AND origin_id = ${orderId} ORDER BY created_at, id`);

  async function appError(scope: Scope, text: string, params: unknown[]): Promise<PgError> {
    const client = new Client({ connectionString: appUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      await client.query(text, params);
      await client.query('ROLLBACK');
      return { code: 'NO_ERROR' };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      return error as PgError;
    } finally {
      await client.end();
    }
  }

  it('execução reserva (sem saldo → 409 com o produto, nada muda); conclusão consome pelo custo médio com 3 casas e liga o movimento', async () => {
    const id = await product({ qtyMilli: 10_000, valueCents: 22_000 });
    const greedy = await open([piece(id, 10_001)]);
    const refused = await errorOf(run(greedy.id));
    expect(refused).toMatchObject({ domain: 'INVENTORY_INSUFFICIENT_STOCK', status: 409 });
    expect(refused.details).toMatchObject({ productId: id });
    expect((await module.orders.get(ctx(), greedy.id)).status).toBe('aberta');

    const order = await open([piece(id, 1500)]);
    await run(order.id);
    expect(await balance(id)).toEqual({ on_hand: '10.000', reserved: '1.500' });
    await wait(order.id);
    const done = await module.orders.transition(ctx(), order.id, 'concluida');
    expect(done.order.status).toBe('concluida');
    // 22000 × 1,5 / 10 = 3300 (exato), quantidade com sinal no razão.
    expect((await movements(order.id)).map((row) => [row.movement_type, row.quantity, row.value_cents])).toEqual([['service_order_consume', '-1.500', '-3300']]);
    expect(await balance(id)).toEqual({ on_hand: '8.500', reserved: '0.000' });
    expect(await company(id)).toEqual({ stock: '8.500', value: '18700' });
    const reservation = await rows<{ status: string }>(sql`SELECT status FROM public.inventory_reservations WHERE owner_kind = 'ordem_servico' AND owner_id = ${order.id}`);
    expect(reservation.map((row) => row.status)).toEqual(['consumida']);
    const links = await rows<{ kind: string; qty: string; value_cents: string; item_id: string }>(sql`
      SELECT kind, qty::text AS qty, value_cents::text AS value_cents, item_id::text AS item_id FROM public.service_order_part_movements WHERE service_order_id = ${order.id}::uuid`);
    expect(links).toEqual([{ kind: 'consumo', qty: '1.500', value_cents: '3300', item_id: order.items[0]!.id }]);
  });

  it('corrida: concluir duas vezes ao mesmo tempo (duas conexões) consome UMA vez', async () => {
    const id = await product({ qtyMilli: 5_000, valueCents: 5_000 });
    const order = await open([piece(id, 2_000)]);
    await run(order.id);
    await wait(order.id);
    const results = await Promise.allSettled([0, 1].map(() => module.orders.transition(ctx(), order.id, 'concluida')));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const loser = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).toBeInstanceOf(ServiceOrderError);
    expect((loser.reason as ServiceOrderError).code).toBe('SERVICE_ORDER_INVALID_TRANSITION');
    expect((await movements(order.id)).map((row) => row.movement_type)).toEqual(['service_order_consume']);
    expect(await company(id)).toEqual({ stock: '3.000', value: '3000' });
  });

  it('corrida: cancelar duas vezes depois de concluir estorna UMA vez, pelo valor exato da saída', async () => {
    const id = await product({ qtyMilli: 3_000, valueCents: 1_000 });
    const order = await open([piece(id, 1_000)]);
    await run(order.id);
    await wait(order.id);
    await module.orders.transition(ctx(), order.id, 'concluida');
    const results = await Promise.allSettled([0, 1].map(() => module.orders.cancel(ctx(), order.id, { reason: 'Cliente desistiu SINTETICO' })));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const list = await movements(order.id);
    expect(list.map((row) => [row.movement_type, row.quantity, row.value_cents])).toEqual([['service_order_consume', '-1.000', '-333'], ['service_order_reversal', '1.000', '333']]);
    expect(list[1]!.reverses_movement_id).toBe(list[0]!.id);
    expect(await company(id)).toEqual({ stock: '3.000', value: '1000' });
  });

  it('devolução parcial volta pelo valor proporcional da saída; remover a peça e cancelar antes de concluir liberam a reserva', async () => {
    const id = await product({ qtyMilli: 3_000, valueCents: 1_000 });
    const order = await open([piece(id, 3_000)]);
    await run(order.id);
    await wait(order.id);
    await module.orders.transition(ctx(), order.id, 'concluida');
    const values: number[] = [];
    for (const label of ['a', 'b', 'c']) {
      const result = await execution.parts.returnPart(ctx(), order.id, { itemId: order.items[0]!.id, qtyMilli: 1_000, reason: 'Não usada SINTETICO', idempotencyKey: key(`dev-${label}`) }, true);
      values.push(result.movement.valueCents!);
    }
    expect(values).toEqual([333, 333, 334]);
    expect(await company(id)).toEqual({ stock: '3.000', value: '1000' });

    const other = await product({ qtyMilli: 4_000, valueCents: 4_000 });
    const editing = await open([piece(other, 1_000), piece(id, 500)]);
    const running = await run(editing.id);
    expect((await balance(other))!.reserved).toBe('1.000');
    await module.orders.update(ctx(), editing.id, { items: [{ ...piece(id, 500), id: editing.items[1]!.id }] }, running.order.version);
    expect((await balance(other))!.reserved).toBe('0.000');
    expect((await balance(id))!.reserved).toBe('0.500');
    await module.orders.cancel(ctx(), editing.id, { reason: 'Desistiu SINTETICO' });
    expect((await balance(id))!.reserved).toBe('0.000');
    expect(await movements(editing.id)).toEqual([]);
  });

  it('peça com lote: reserva pelo FEFO (vence primeiro) e consome o lote reservado', async () => {
    const id = await product({ qtyMilli: 0, valueCents: 0, tracksLots: true, lots: [
      { code: `TARDE-${randomUUID().slice(0, 4)}`, expiresOn: '2027-09-30', qtyMilli: 2_000, valueCents: 2_000 },
      { code: `CEDO-${randomUUID().slice(0, 4)}`, expiresOn: '2027-01-31', qtyMilli: 1_000, valueCents: 1_000 },
    ] });
    const order = await open([piece(id, 1_500)]);
    await run(order.id);
    const reserved = await rows<{ code: string; quantity: string }>(sql`
      SELECT l.code, r.quantity::text AS quantity FROM public.inventory_reservations AS r JOIN public.inventory_lots AS l ON l.id = r.lot_id
       WHERE r.owner_kind = 'ordem_servico' AND r.owner_id = ${order.id} AND r.status = 'ativa' ORDER BY l.expires_on`);
    expect(reserved.map((row) => [row.code.split('-')[0], row.quantity])).toEqual([['CEDO', '1.000'], ['TARDE', '0.500']]);
    await wait(order.id);
    await module.orders.transition(ctx(), order.id, 'concluida');
    const consumed = await rows<{ code: string; quantity: string }>(sql`
      SELECT l.code, m.quantity::text AS quantity FROM public.inventory_stock_movements AS m JOIN public.inventory_lots AS l ON l.id = m.lot_id
       WHERE m.origin_kind = 'ordem_servico' AND m.origin_id = ${order.id} ORDER BY l.expires_on`);
    expect(consumed.map((row) => [row.code.split('-')[0], row.quantity])).toEqual([['CEDO', '-1.000'], ['TARDE', '-0.500']]);
  });

  it('mão de obra: 95 min a R$ 120,00/h = 19000 (o CHECK do banco recusa outro total); OS fechada não aceita apontamento', async () => {
    const order = await open();
    await run(order.id);
    const entry = (await execution.labor.manual(ctx('tecnico-1'), order.id, {
      serviceProductId: service, startedAt: '2026-12-14T08:00:00-03:00', endedAt: '2026-12-14T09:35:00-03:00', idempotencyKey: key('manual'),
    })).entry;
    expect(entry).toMatchObject({ minutes: 95, hourlyRateCents: 12_000, totalCents: 19_000, status: 'lancado' });
    const item = (await module.orders.get(ctx(), order.id)).items.find((candidate) => candidate.id === entry.itemId);
    expect(item).toMatchObject({ kind: 'mao_de_obra', totalCents: 19_000 });
    const wrong = await appError(scopeA, `
      INSERT INTO public.service_order_labor_entries (tenant_id, company_id, service_order_id, technician_member_id, service_product_id, price_source, source, status,
        started_at, ended_at, minutes, hourly_rate_cents, total_cents, item_id, created_by)
      VALUES ($1, $2, $3, 'tecnico-3', $4, 'item', 'manual', 'lancado', '2026-12-10T10:00:00Z', '2026-12-10T11:35:00Z', 95, 12000, 19001, $5, 'dono-1')`,
    [scopeA.tenantId, scopeA.companyId, order.id, service, entry.itemId]);
    expect(wrong).toMatchObject({ code: '23514', constraint: 'service_order_labor_entries_total_check' });
    await wait(order.id);
    expect((await errorOf(execution.labor.start(ctx('tecnico-1'), order.id, { serviceProductId: service, idempotencyKey: key('fechada') }))).domain).toBe('SERVICE_ORDER_LABOR_NOT_IN_EXECUTION');
    const closed = await appError(scopeA, `
      INSERT INTO public.service_order_labor_entries (tenant_id, company_id, service_order_id, technician_member_id, service_product_id, price_source, source, status,
        started_at, hourly_rate_cents, created_by)
      VALUES ($1, $2, $3, 'tecnico-3', $4, 'item', 'cronometro', 'em_andamento', '2026-12-10T13:00:00Z', 12000, 'dono-1')`, [scopeA.tenantId, scopeA.companyId, order.id, service]);
    expect(closed.hint).toBe('DZ23_SERVICE_ORDER_LABOR_NOT_IN_EXECUTION');
  });

  it('corrida: dois apontamentos sobrepostos do mesmo técnico (duas OS, duas conexões) → um passa, o outro 409 pela exclusão do banco', async () => {
    const first = await open();
    const second = await open();
    await run(first.id);
    await run(second.id);
    const body = (label: string) => ({ technicianMemberId: 'tecnico-2', serviceProductId: service, startedAt: '2026-12-13T10:00:00Z', endedAt: '2026-12-13T11:00:00Z', idempotencyKey: key(label) });
    const results = await Promise.allSettled([execution.labor.manual(ctx(), first.id, body('x')), execution.labor.manual(ctx(), second.id, body('y'))]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const loser = (results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason as ServiceOrderError;
    expect(loser.code).toBe('SERVICE_ORDER_LABOR_OVERLAP');
    // Dois cronômetros do mesmo técnico na mesma OS: o banco recusa o segundo (o em andamento ocupa [início, ∞)).
    await execution.labor.start(ctx(), first.id, { technicianMemberId: 'tecnico-3', serviceProductId: service, idempotencyKey: key('crono-1') });
    expect((await errorOf(execution.labor.start(ctx(), first.id, { technicianMemberId: 'tecnico-3', serviceProductId: service, idempotencyKey: key('crono-2') }))).domain)
      .toBe('SERVICE_ORDER_LABOR_OVERLAP');
    const entries = await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM public.service_order_labor_entries WHERE technician_member_id = 'tecnico-2'`);
    expect(entries[0]!.n).toBe(1);
  });

  it('corrida: agendar duas OS do mesmo profissional no mesmo horário (duas conexões) → uma passa, a outra recebe o 409 da agenda', async () => {
    const first = await open([], null);
    const second = await open([], null);
    const body = (label: string) => ({ professionalMemberId: 'tecnico-1', startsAt: '2026-12-20T09:00:00-03:00', durationMin: 60, idempotencyKey: key(label) });
    const results = await Promise.allSettled([execution.scheduling.schedule(ctx(), agenda(), first.id, body('a')), execution.scheduling.schedule(ctx(), agenda(), second.id, body('b'))]);
    const won = results.filter((result) => result.status === 'fulfilled') as Array<PromiseFulfilledResult<Awaited<ReturnType<typeof execution.scheduling.schedule>>>>;
    expect(won).toHaveLength(1);
    expect(won[0]!.value.order).toMatchObject({ status: 'agendada', technicianMemberId: 'tecnico-1' });
    expect(won[0]!.value.appointment).toMatchObject({ professionalMemberId: 'tecnico-1', status: 'agendado' });
    const loser = (results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason as AppointmentError;
    expect(loser).toBeInstanceOf(AppointmentError);
    expect(loser.code).toBe('APPOINTMENT_PROFESSIONAL_CONFLICT');
    const losingOrder = won[0]!.value.order.id === first.id ? second : first;
    expect((await module.orders.get(ctx(), losingOrder.id)).status).toBe('aberta');
    const appointments = await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM public.appointments WHERE service_order_id IN (${first.id}::uuid, ${second.id}::uuid)`);
    expect(appointments[0]!.n).toBe(1);
    // Cancelar a OS agendada cancela o agendamento.
    await module.orders.cancel(ctx(), won[0]!.value.order.id, { reason: 'Cancelada SINTETICO' });
    const status = await rows<{ status: string }>(sql`SELECT status FROM public.appointments WHERE id = ${won[0]!.value.appointment!.id}::uuid`);
    expect(status[0]!.status).toBe('cancelado');
  });

  it('repetir o agendar (mesma chave) devolve o agendamento ativo da OS e, sem ativo, o último criado; a leitura filtra inquilino e empresa (E-01)', async () => {
    const order = await open([], null);
    const body = { professionalMemberId: 'tecnico-3', startsAt: '2026-12-23T09:00:00-03:00', durationMin: 90, idempotencyKey: key('repete') };
    const first = await execution.scheduling.schedule(ctx(), agenda(), order.id, body);
    expect(first).toMatchObject({ replayed: false, appointment: { startsAt: '2026-12-23T12:00:00.000Z', endsAt: '2026-12-23T13:30:00.000Z', durationMin: 90 } });
    const again = await execution.scheduling.schedule(ctx(), agenda(), order.id, body);
    expect(again.replayed).toBe(true);
    expect(again.appointment).toMatchObject({ id: first.appointment!.id, startsAt: first.appointment!.startsAt, endsAt: first.appointment!.endsAt, durationMin: 90,
      professionalMemberId: 'tecnico-3', serviceOrderId: order.id, status: 'agendado', version: first.appointment!.version });

    // Outro profissional (outra chave): o antigo é cancelado e nasce outro; a repetição da 1ª chave devolve o ATIVO (o novo).
    // A troca acontece um minuto depois: com o relógio parado os dois nasceriam no mesmo instante e "o último criado"
    // ficaria decidido pelo UUID aleatório (teste intermitente). O relógio volta logo depois da troca.
    const before = clock.at;
    clock.at = new Date(before.getTime() + 60_000);
    const swapped = await execution.scheduling.schedule(ctx(), agenda(), order.id, { ...body, professionalMemberId: 'tecnico-2', idempotencyKey: key('troca') })
      .finally(() => { clock.at = before; });
    expect(swapped.appointment!.id).not.toBe(first.appointment!.id);
    expect((await execution.scheduling.schedule(ctx(), agenda(), order.id, body)).appointment).toMatchObject({ id: swapped.appointment!.id, status: 'agendado',
      professionalMemberId: 'tecnico-2' });

    // OS cancelada: nenhum ativo; a repetição devolve o ÚLTIMO criado (o novo, agora cancelado), não o primeiro.
    await module.orders.cancel(ctx(), order.id, { reason: 'Cancelada SINTETICO' });
    const statuses = await rows<{ id: string; status: string }>(sql`SELECT id::text AS id, status FROM public.appointments WHERE service_order_id = ${order.id}::uuid ORDER BY created_at, id`);
    expect(statuses).toEqual([{ id: first.appointment!.id, status: 'cancelado' }, { id: swapped.appointment!.id, status: 'cancelado' }]);
    expect((await execution.scheduling.schedule(ctx(), agenda(), order.id, body)).appointment).toMatchObject({ id: swapped.appointment!.id, status: 'cancelado' });

    // A leitura filtra inquilino e empresa de forma explícita (além da RLS): na sessão da A pedindo pela B, e na sessão da B, nada.
    const repository = postgresServiceOrderExecutionDeps().repository;
    expect(await database.withTenantScope(scopeA, (tx) => repository.appointmentOf(tx, scopeA, order.id))).toMatchObject({ id: swapped.appointment!.id });
    expect(await database.withTenantScope(scopeA, (tx) => repository.appointmentOf(tx, { tenantId: scopeA.tenantId, companyId: scopeB.companyId }, order.id))).toBeNull();
    expect(await database.withTenantScope(scopeA, (tx) => repository.appointmentOf(tx, { tenantId: `${scopeA.tenantId}-outro`, companyId: scopeA.companyId }, order.id))).toBeNull();
    expect(await database.withTenantScope(scopeB, (tx) => repository.appointmentOf(tx, scopeB, order.id))).toBeNull();
    // OS que nunca teve agendamento: null.
    const never = await open([], null);
    expect(await database.withTenantScope(scopeA, (tx) => repository.appointmentOf(tx, scopeA, never.id))).toBeNull();
  });

  it('depósito de unidade fora do alcance = o mesmo erro do inexistente; empresa B não lê nem grava linha da A', async () => {
    const id = await product({ qtyMilli: 1_000, valueCents: 1_000 });
    const order = await open([piece(id, 500, unitLocation)]);
    expect((await errorOf(module.orders.transition(ctx('dono-1', { unitIds: [] }), order.id, 'em_execucao'))).domain).toBe('SERVICE_ORDER_LOCATION_NOT_FOUND');
    expect((await errorOf(module.orders.transition(ctx('dono-1', { unitIds: [] }), order.id, 'em_execucao'))).status).toBe(422);
    const parts = await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM public.service_order_part_movements`, scopeB);
    const labor = await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM public.service_order_labor_entries`, scopeB);
    expect([parts[0]!.n, labor[0]!.n]).toEqual([0, 0]);
    expect((await rows<{ n: number }>(sql`SELECT count(*)::int AS n FROM public.service_order_part_movements`))[0]!.n).toBeGreaterThan(0);
    const foreign = await appError(scopeB, `
      INSERT INTO public.service_order_labor_entries (tenant_id, company_id, service_order_id, technician_member_id, service_product_id, price_source, source, status,
        started_at, hourly_rate_cents, created_by)
      VALUES ($1, $2, $3, 'tecnico-1', $4, 'item', 'cronometro', 'em_andamento', '2026-12-10T13:00:00Z', 1, 'dono-1')`, [scopeA.tenantId, scopeA.companyId, order.id, service]);
    // A empresa B não enxerga a OS da A: o gatilho (que lê a OS com o papel de quem grava) recusa antes da política de escrita.
    expect(foreign).toMatchObject({ code: '23514', hint: 'DZ23_SERVICE_ORDER_LABOR_NOT_IN_EXECUTION' });
  });

  it('só-inserção: a ligação de peça e o apontamento não se apagam (dz23_app sem privilégio; o gatilho recusa até o migrador)', async () => {
    const [link] = await rows<{ id: string }>(sql`SELECT id::text AS id FROM public.service_order_part_movements LIMIT 1`);
    const [labor] = await rows<{ id: string }>(sql`SELECT id::text AS id FROM public.service_order_labor_entries LIMIT 1`);
    expect((await appError(scopeA, 'UPDATE public.service_order_part_movements SET reason = $1 WHERE id = $2', ['x', link!.id])).code).toBe('42501');
    expect((await appError(scopeA, 'DELETE FROM public.service_order_part_movements WHERE id = $1', [link!.id])).code).toBe('42501');
    expect((await appError(scopeA, 'DELETE FROM public.service_order_labor_entries WHERE id = $1', [labor!.id])).code).toBe('42501');
    expect((await appError(scopeA, 'UPDATE public.service_order_labor_entries SET hourly_rate_cents = 1 WHERE id = $1', [labor!.id])).code).toBe('42501');
    for (const statement of ['UPDATE public.service_order_part_movements SET reason = NULL WHERE id = $1', 'DELETE FROM public.service_order_part_movements WHERE id = $1']) {
      await admin.query('BEGIN');
      try {
        await adminCompanyScope(admin, scopeA, true);
        const error = await admin.query(statement, [link!.id]).then(() => ({ hint: 'NO_ERROR' }), (failure: PgError) => failure);
        expect(error.hint, statement).toBe('DZ23_SERVICE_ORDER_APPEND_ONLY');
      } finally {
        await admin.query('ROLLBACK');
      }
    }
  });

  it('trilha na transação; a anonimização LGPD do aceite continua funcionando na OS com peças', async () => {
    await module.orders.updateSettings(ctx(), { acceptanceRequired: true });
    try {
      const id = await product({ qtyMilli: 1_000, valueCents: 1_000 });
      const order = await open([piece(id, 1_000)]);
      audits.length = 0;
      await run(order.id);
      await wait(order.id);
      const preview = await module.acceptance.preview(ctx(), order.id);
      await module.acceptance.accept(ctx(), order.id, { signerName: 'Cliente SINTETICO', signerDocument: '52998224725', signaturePng: syntheticPng(order.id), contentSha256: preview.contentSha256 });
      expect(audits.filter((audit) => audit.inTransaction).map((audit) => audit.event.action)).toEqual(expect.arrayContaining([
        'inventory.reservation.create', 'service_orders.status_changed', 'service_orders.accepted',
      ]));
      expect((await movements(order.id)).map((row) => row.movement_type)).toEqual(['service_order_consume']);
      const anonymize = serviceOrderAcceptanceAnonymizer(postgresServiceOrderBackend(database), clock);
      const result = await database.withTenantScope(scopeA, (tx) => anonymize(tx, {
        scope: scopeA, partyId: customerA, actorId: 'dono-1', requestId: randomUUID(), audit: async () => undefined,
      } as Parameters<typeof anonymize>[1]));
      expect(result.anonymized).toBeGreaterThanOrEqual(1);
      const detail = await module.orders.get(ctx(), order.id);
      expect(detail.acceptance).toMatchObject({ signerName: ANONYMIZED_SIGNER_NAME, signerDocument: null, anonymized: true });
      expect(detail.status).toBe('concluida');
      expect((await movements(order.id)).map((row) => row.movement_type)).toEqual(['service_order_consume']);
    } finally {
      await module.orders.updateSettings(ctx(), { acceptanceRequired: false });
    }
  });

  it('conferência do estoque (7 fórmulas) sem divergência depois de tudo; nenhuma transação parada no servidor', async () => {
    const snapshot = await new PostgresInventoryReconciliationSource(database).snapshot(scopeA);
    expect(findDivergences(snapshot)).toEqual([]);
    const idle = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'");
    expect(idle.rows[0]!.n).toBe(0);
  });

  it('down/: comando a comando (com dado) recusa e nada muda; numa transação com dado recusa', async () => {
    const refused = await runDownStatementByStatement(admin, downSql);
    expect(refused.message).toMatch(/DZ23_F5_OS_EXECUCAO_DOWN_NOT_IN_TRANSACTION/u);
    const tables = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relname IN ('service_order_part_movements', 'service_order_labor_entries')");
    expect(tables.rows[0]!.n).toBe(2);
    await admin.query('BEGIN');
    try {
      const withRows = await admin.query(downSql).then(() => null, (error: PgError) => error);
      expect(withRows?.message).toMatch(/DZ23_F5_OS_EXECUCAO_DOWN_HAS_ROWS/u);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('ciclo up → down → up numa transação desfeita no fim (o dado da execução sai antes, só nela)', async () => {
    await admin.query('BEGIN');
    try {
      // Junção O6: a venda de origem OS (E4) sai antes ('bill' no CHECK de operation da chave de repetição da OS).
      expect(await undoLaterF5Migrations(admin, '000850')).toEqual(['20261213001050_f5_venda_origem_os.sql']);
      for (const table of ['service_order_part_movements', 'service_order_labor_entries', 'service_order_requests']) {
        await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      }
      await admin.query('DELETE FROM public.service_order_part_movements');
      await admin.query('DELETE FROM public.service_order_labor_entries');
      await admin.query("DELETE FROM public.service_order_requests WHERE operation IN ('schedule', 'labor_start', 'labor_stop', 'labor_manual', 'labor_cancel', 'part_return')");
      await admin.query(downSql);
      const gone = await admin.query<{ t: string | null; c: string | null }>(
        "SELECT to_regclass('public.service_order_labor_entries')::text AS t, (SELECT conname FROM pg_catalog.pg_constraint WHERE conname = 'service_order_items_order_id_key') AS c");
      expect(gone.rows[0]).toEqual({ t: null, c: null });
      const check = await admin.query<{ d: string }>("SELECT pg_get_constraintdef(oid) AS d FROM pg_catalog.pg_constraint WHERE conname = 'service_order_requests_operation_check'");
      expect(check.rows[0]!.d).not.toContain('part_return');
      await admin.query(upSql);
      const back = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_catalog.pg_class WHERE relnamespace = 'public'::regnamespace AND relname IN ('service_order_part_movements', 'service_order_labor_entries') AND relforcerowsecurity");
      expect(back.rows[0]!.n).toBe(2);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(tenantId).not.toBe('');
  });
});
