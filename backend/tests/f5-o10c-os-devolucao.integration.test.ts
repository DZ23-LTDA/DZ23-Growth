import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AppointmentError, createAppointmentService, postgresAppointmentBackend } from '../api/src/appointments/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresFiscalOriginSources } from '../api/src/fiscal/origins/origin-sources.js';
import { createSaleOriginReader } from '../api/src/fiscal/origins/sale-origin.reader.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { createPostgresSalesInventoryAdapter } from '../api/src/inventory/sales-inventory.adapter.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { ServiceOrderBillingError, createServiceOrderBillingService, salesServiceBillingPort } from '../api/src/service-orders/billing/index.js';
import {
  ServiceOrderError, createPostgresServiceOrderExecution, createServiceOrderExecutionModule, createServiceOrderModule, postgresServiceOrderBackend,
  postgresServiceOrderExecutionDeps,
} from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';

/*
 * FIX-O10C no Postgres real (banco descartável dz23_o10c, como dz23_app com RLS forçado), com a OS, a execução (E3), o razão
 * (B2), a venda REAL da F2 e o leitor de origem `venda` da F4 (de onde a nota sai):
 *   1B-M-01 — peça devolvida ao estoque depois da conclusão: a venda e a nota saem com a quantidade LÍQUIDA (2 − 1 = 1),
 *             o total faturado desconta a peça devolvida e a conta a receber nasce com ele; o razão fica com a saída líquida.
 *   1B-B-01 — peça de OS da unidade A não reserva nem baixa no depósito da unidade B (nem para o dono).
 *   1B-B-03 — o agendamento da OS agendada não se desmarca nem se remarca pela Agenda (409); pela OS, sim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const MEMBERS = ['dono-1', 'tecnico-1', 'financeiro-1'];

type Scope = { tenantId: string; companyId: string };

describeWithDatabase('FIX-O10C: devolução de peça × faturamento e depósito de outra unidade (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const clock = { at: new Date('2026-12-14T13:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  let scope: Scope;
  const customer = randomUUID();
  let location = '';
  let unitA = '';
  let unitB = '';
  let locationB = '';
  let piece = '';
  let service = '';
  let module: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;
  let execution: ReturnType<typeof createServiceOrderExecutionModule<DatabaseTransaction>>;
  let billing: ReturnType<typeof createServiceOrderBillingService<DatabaseTransaction>>;
  let receivables: ReturnType<typeof createLedgerReceivablesAdapter>;
  let seq = 0;
  const key = (label: string) => `chave-o10c-${label}-${++seq}-${randomUUID().slice(0, 8)}`;
  const ctx = (actor = 'dono-1', extra: { unitIds?: string[] | null } = {}) => serviceOrderContext(scope, actor, extra);
  const ledger = new StockLedgerService<DatabaseTransaction>(new PostgresStockLedgerRepository());

  async function entry(productId: string, locationId: string, qtyMilli: number, valueCents: number) {
    await database.withTenantScope(scope, (tx) => ledger.post(tx, scope, 'teste:o10c', [{
      kind: 'entry', productId, locationId, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: randomUUID() }, effectKey: `teste:o10c:${randomUUID()}`, reason: 'Estoque SINTETICO',
    }]));
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'o10c-os', 1);
    [scope] = created.scopes as [Scope];
    for (const member of MEMBERS) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
        [randomUUID(), scope.tenantId, scope.companyId, member]);
    }
    await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    await database.withTenantScope(scope, (tx) => tx.execute(sql`
      INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES (${customer}::uuid, ${scope.tenantId}, ${scope.companyId}, 'pj', ARRAY['customer'], 'Cliente SINTETICO O10C', 'dono-1', 'dono-1', 'dono-1')`));
    const unit = (code: string) => createBusinessUnit(admin, scope, code);
    unitA = await unit(`UA${String(Date.now() % 10_000).padStart(4, '0')}`);
    unitB = await unit(`UB${String(Date.now() % 10_000).padStart(4, '0')}`);
    const newLocation = async (code: string, businessUnitId: string | null) => (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, business_unit_id, created_by) VALUES ($1, $2, $3, 'Depósito SINTETICO O10C', $4::uuid, 'teste:o10c') RETURNING id::text AS id",
      [scope.tenantId, scope.companyId, code, businessUnitId])).rows[0]!.id;
    location = await newLocation(`O10C-${randomUUID().slice(0, 6).toUpperCase()}`, null);
    locationB = await newLocation(`O10CB-${randomUUID().slice(0, 5).toUpperCase()}`, unitB);
    piece = await createCatalogProduct(admin, scope, { name: 'Rolamento SINTETICO O10C', type: 'produto', salePrice: '25.00' });
    service = await createCatalogProduct(admin, scope, { name: 'Revisão SINTETICO O10C', type: 'servico', salePrice: '150.00' });
    await entry(piece, location, 10_000, 10_000);
    await entry(piece, locationB, 10_000, 10_000);
    const now = () => clock.now();
    module = createServiceOrderModule<DatabaseTransaction>({
      backend: postgresServiceOrderBackend(database, { execution: createPostgresServiceOrderExecution({ now }) }), storage: new MemoryServiceOrderStorage(), clock,
    });
    execution = createServiceOrderExecutionModule(module, postgresServiceOrderExecutionDeps({ now }));
    receivables = createLedgerReceivablesAdapter(database, { now });
    const sales = new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables,
      commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: createPostgresSalesInventoryAdapter({ now }), today: () => '2026-12-14',
    });
    billing = createServiceOrderBillingService<DatabaseTransaction>({ module, sales: salesServiceBillingPort<DatabaseTransaction>(sales), clock });
    await module.orders.updateSettings(ctx(), { acceptanceRequired: false });
  }, 120_000);

  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  const items = (): ServiceOrderItemInput[] => [
    { kind: 'peca', productId: piece, description: 'Rolamento SINTETICO', qtyMilli: 2000, unitPriceCents: 2500, discountCents: 500, locationId: location },
    { kind: 'servico', productId: service, description: 'Revisão SINTETICO', qtyMilli: 1000, unitPriceCents: 15_000 },
  ];

  async function rows<T>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scope);
    return (await admin.query(text, params)).rows as T[];
  }

  it('1B-M-01: consumiu 2, devolveu 1 → venda, conta a receber e nota com 1 un. (R$ 172,50), não 2 (R$ 195,00)', async () => {
    const { order } = await module.orders.open(ctx(), { customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO', items: items() }, key('abrir'));
    for (const to of ['em_execucao', 'aguardando_aceite', 'concluida'] as const) await module.orders.transition(ctx(), order.id, to);
    const pieceItem = order.items.find((item) => item.kind === 'peca')!;
    const returned = await execution.parts.returnPart(ctx(), order.id, { itemId: pieceItem.id, qtyMilli: 1000, reason: 'Sobrou na caixa SINTETICO', idempotencyKey: key('devolver') }, true);
    expect(returned.movement).toMatchObject({ kind: 'devolucao', qtyMilli: 1000 });

    const preview = await billing.preview(ctx('financeiro-1'), order.id);
    expect(preview).toMatchObject({ totalCents: 17_250, serviceOrderTotalCents: 19_500 });
    expect(preview.lines.map((line) => [line.kind, line.quantity, line.returnedQtyMilli, line.discountCents, line.totalCents]))
      .toEqual([['peca', '1', 1000, 250, 2250], ['servico', '1', 0, 0, 15_000]]);
    const result = await billing.bill(ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar') });
    expect(result).toMatchObject({ replayed: false, order: { status: 'faturada' }, sale: { totalCents: 17_250 } });

    const [saleRow] = await rows<{ total: string }>('SELECT total::text AS total FROM public.sales_documents WHERE id = $1::uuid', [result.sale.id]);
    expect(saleRow).toEqual({ total: '172.50' });
    const statuses = await receivables.statusForSale(scope, result.sale.id);
    expect(statuses.map((status) => [status.installment, status.amountCents])).toEqual([[1, 17_250]]);
    // A nota sai da venda: o leitor de origem `venda` da F4 lê 1 un. da peça e o total líquido.
    const snapshot = await database.withTenantScope(scope, (tx) => createSaleOriginReader(postgresFiscalOriginSources(database))
      .read(tx, scope, { kind: 'venda', id: result.sale.id }, { actorId: 'financeiro-1' }));
    const origin = (snapshot.payload as { origin: { totalCents: number; items: Array<{ quantity: string }> } }).origin;
    expect(origin.totalCents).toBe(17_250);
    expect(origin.items.map((item) => item.quantity)).toEqual(['1', '1']);
    // O razão: saída líquida da peça = 2 − 1 = 1 (o mesmo que foi cobrado).
    const net = await rows<{ qty: string }>(
      "SELECT (-sum(quantity))::text AS qty FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_id = $3 AND product_id = $4::uuid",
      [scope.tenantId, scope.companyId, order.id, piece]);
    expect(Number(net[0]!.qty)).toBe(1);
  });

  it('1B-B-01: peça de OS da unidade A no depósito da unidade B → 422 SERVICE_ORDER_LOCATION_NOT_FOUND (dono e pessoa com A e B); nada reservado', async () => {
    const bodyOf = () => ({
      customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'SINTETICO', businessUnitId: unitA,
      items: [{ kind: 'peca' as const, productId: piece, description: 'Rolamento SINTETICO', qtyMilli: 1000, unitPriceCents: 2500, locationId: locationB }],
    });
    for (const actor of [ctx('dono-1', { unitIds: null }), ctx('dono-1', { unitIds: [unitA, unitB] })]) {
      const { order } = await module.orders.open(actor, bodyOf(), key('abrir-b'));
      const failure = await module.orders.transition(actor, order.id, 'em_execucao').then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(ServiceOrderError);
      expect(failure).toMatchObject({ code: 'SERVICE_ORDER_LOCATION_NOT_FOUND', statusCode: 422 });
      const reserved = await rows<{ n: number }>(
        "SELECT count(*)::int AS n FROM public.inventory_reservations WHERE tenant_id = $1 AND company_id = $2 AND owner_id = $3", [scope.tenantId, scope.companyId, order.id]);
      expect(reserved[0]!.n).toBe(0);
      expect((await module.orders.get(actor, order.id)).status).toBe('aberta');
    }
    // O depósito da própria unidade (ou da empresa, sem unidade) continua valendo.
    const { order } = await module.orders.open(ctx(), { ...bodyOf(), items: [{ ...bodyOf().items[0]!, locationId: location }] }, key('abrir-ok'));
    expect((await module.orders.transition(ctx(), order.id, 'em_execucao')).order.status).toBe('em_execucao');
  });

  it('prévia velha (antes da devolução) → 409 SERVICE_ORDER_PREVIEW_STALE no Postgres', async () => {
    const { order } = await module.orders.open(ctx(), { customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'SINTETICO', items: items() }, key('abrir-v'));
    for (const to of ['em_execucao', 'aguardando_aceite', 'concluida'] as const) await module.orders.transition(ctx(), order.id, to);
    const before = await billing.preview(ctx('financeiro-1'), order.id);
    await execution.parts.returnPart(ctx(), order.id, { itemId: order.items.find((item) => item.kind === 'peca')!.id, qtyMilli: 500, reason: 'Sobra SINTETICO', idempotencyKey: key('dev') }, true);
    const failure = await billing.bill(ctx('financeiro-1'), order.id, { previewHash: before.previewHash, idempotencyKey: key('fat') }).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ServiceOrderBillingError);
    expect(failure).toMatchObject({ code: 'SERVICE_ORDER_PREVIEW_STALE' });
    expect((await module.orders.get(ctx(), order.id)).status).toBe('concluida');
  });

  it('FIX-F6-RISCO: devolver a peça × faturar ao mesmo tempo (8 rodadas) → a venda sai com o que ficou com o cliente, nunca com peça devolvida', async () => {
    const seen = new Set<string>();
    for (let round = 0; round < 8; round += 1) {
      await entry(piece, location, 2_000, 2_000);
      const { order } = await module.orders.open(ctx(), { customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'SINTETICO', items: items() }, key('abrir-corrida'));
      for (const to of ['em_execucao', 'aguardando_aceite', 'concluida'] as const) await module.orders.transition(ctx(), order.id, to);
      const preview = await billing.preview(ctx('financeiro-1'), order.id);
      const give = () => execution.parts.returnPart(ctx(), order.id, { itemId: order.items.find((item) => item.kind === 'peca')!.id, qtyMilli: 1000, reason: 'Sobra SINTETICO', idempotencyKey: key('dev-corrida') }, true);
      const bill = () => billing.bill(ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('fat-corrida') });
      const code = (promise: Promise<unknown>) => promise.then(() => 'ok', (error: { code?: string; message?: string }) => String(error.code ?? error.message));
      const pair = round % 2 === 0 ? await Promise.all([code(give()), code(bill())]) : (await Promise.all([code(bill()), code(give())])).reverse();
      seen.add(pair.join('|'));
      // Uma das duas perde: ou a devolução entra e a prévia do faturamento fica velha, ou a OS já faturada recusa a devolução.
      expect(pair.filter((value) => value === 'ok'), pair.join('|')).toHaveLength(1);
      const [net] = await rows<{ qty: string }>("SELECT (-sum(quantity))::text AS qty FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_id = $3 AND product_id = $4::uuid",
        [scope.tenantId, scope.companyId, order.id, piece]);
      expect(Number(net!.qty)).toBe(pair[0] === 'ok' ? 1 : 2);
    }
    expect([...seen].every((value) => /^(ok\|SERVICE_ORDER_PREVIEW_STALE|SERVICE_ORDER_[A-Z_]+\|ok)$/u.test(value)), [...seen].join(' ; ')).toBe(true);
  }, 120_000);

  it('FIX-F6-RISCO: faturar duas vezes ao mesmo tempo com chaves diferentes → uma venda só', async () => {
    await entry(piece, location, 2_000, 2_000);
    const { order } = await module.orders.open(ctx(), { customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'SINTETICO', items: items() }, key('abrir-duplo'));
    for (const to of ['em_execucao', 'aguardando_aceite', 'concluida'] as const) await module.orders.transition(ctx(), order.id, to);
    const preview = await billing.preview(ctx('financeiro-1'), order.id);
    const countSales = async () => (await rows<{ n: number }>("SELECT count(*)::int AS n FROM public.sales_documents WHERE company_id = $1 AND kind = 'venda'", [scope.companyId]))[0]!.n;
    const salesBefore = await countSales();
    const results = await Promise.allSettled([0, 1].map(() => billing.bill(ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('fat-duplo') })));
    const saleIds = new Set(results.flatMap((result) => (result.status === 'fulfilled' ? [result.value.sale.id] : [])));
    expect(saleIds.size).toBe(1);
    expect(await rows("SELECT count(*)::int AS n FROM public.fin_documents WHERE company_id = $1 AND origin = 'venda' AND origin_ref = $2", [scope.companyId, [...saleIds][0]])).toEqual([{ n: 1 }]);
    expect(await countSales()).toBe(salesBefore + 1);
  });

  it('1B-B-03: Agenda recusa cancelar/remarcar a visita da OS agendada (409); a OS remarca e o cancelamento da OS desmarca', async () => {
    const { order } = await module.orders.open(ctx(), { customerPartyId: customer, technicianMemberId: null, reportedIssue: 'Instalação SINTETICO' }, key('abrir-ag'));
    const agendaCtx = { ...ctx(), ownOnly: false, unitIds: null };
    const scheduled = await execution.scheduling.schedule(ctx(), agendaCtx, order.id, {
      professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T09:00:00-03:00', durationMin: 60, allowOutsideHours: true, idempotencyKey: key('agendar'),
    });
    expect(scheduled.order.status).toBe('agendada');
    const appointment = scheduled.appointment!;
    const agenda = createAppointmentService({ backend: postgresAppointmentBackend(database), clock });
    for (const attempt of [
      () => agenda.setStatus(agendaCtx, appointment.id, 'cancelado'),
      () => agenda.setStatus(agendaCtx, appointment.id, 'faltou'),
      () => agenda.reschedule(agendaCtx, appointment.id, { startsAt: '2026-12-15T14:00:00-03:00', durationMin: 60, allowOutsideHours: true }, appointment.version),
    ]) {
      const failure = await attempt().then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(AppointmentError);
      expect(failure).toMatchObject({ code: 'APPOINTMENT_MANAGED_BY_SERVICE_ORDER', statusCode: 409 });
    }
    expect(await agenda.get(agendaCtx, appointment.id)).toMatchObject({ status: 'agendado', version: appointment.version });
    // Pela OS: agendar de novo (mesmo profissional) remarca o MESMO agendamento; cancelar a OS desmarca.
    const moved = await execution.scheduling.schedule(ctx(), agendaCtx, order.id, {
      professionalMemberId: 'tecnico-1', startsAt: '2026-12-15T14:00:00-03:00', durationMin: 60, allowOutsideHours: true, idempotencyKey: key('remarcar'),
    });
    expect(moved.appointment).toMatchObject({ id: appointment.id, startsAt: '2026-12-15T17:00:00.000Z' });
    await module.orders.cancel(ctx(), order.id, { reason: 'Cliente desistiu SINTETICO' });
    expect((await agenda.get(agendaCtx, appointment.id)).status).toBe('cancelado');
  });
});