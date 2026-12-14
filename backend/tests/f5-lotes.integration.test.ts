import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import {
  EXPIRY_ALERTS_JOB, LotService, PostgresLotRepository, expiryAlertId, expiryAlertsOperationsJob, runExpiryAlerts,
} from '../api/src/inventory/lots/index.js';
import { resetFinanceWorkerHealth } from '../api/src/scheduler/finance-worker.runtime.js';
import { OPERATIONS_JOBS } from '../api/src/scheduler/operations-jobs.js';
import { OperationsWorkerRuntime, workerAuditRequest } from '../api/src/scheduler/operations-worker.runtime.js';
import { cleanupOrphanPhotos, postgresOrphanPhotoSource, serviceOrderPrefix } from '../api/src/service-orders/attachments/orphan-photos.job.js';
import { serviceOrderAttachmentId } from '../api/src/service-orders/attachments/attachment-id.js';
import { PostgresSchedulerLeaseStore, SchedulerLeaseCoordinator } from '../api/src/scheduling/index.js';
import { validEnv } from './helpers/env.js';
import {
  adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies,
} from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { MemoryServiceOrderStorage } from './helpers/service-order-sintetico.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { ExpiryAlertsRuntime } from '../api/src/inventory/lots/index.js';
import type { FinanceJobContext, FinanceWorkerLogger } from '../api/src/scheduler/finance-worker.runtime.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B3 — lotes, validade, alertas de vencimento e o worker de operações no Postgres real (papel dz23_app, RLS forçado):
 *   - lote (e alerta) da empresa A invisível para a B; UNIQUE (produto, código) do lote;
 *   - lista em ordem de validade, determinística; correção do lote com a trilha na mesma transação; validade travada;
 *   - rotina alertas-validade: uma vez por faixa, duas rodadas simultâneas = um alerta (UNIQUE + ON CONFLICT), trilha de sistema;
 *   - o worker de operações `--once --job=alertas-validade` (lease e marca no Postgres) e as rotinas conferencia-estoque (B2) e
 *     reconsulta-tef (D4) ligadas;
 *   - a fonte Postgres da limpeza de fotos da OS: só apaga objeto sem linha em service_order_attachments.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const TODAY = '2027-01-11';
const silent: FinanceWorkerLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

type PgError = { code?: string };

describeWithDatabase('F5-B3: lotes, validade, alertas e worker de operações (Postgres real, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let productA = '';
  let productB = '';
  const locations = new Map<string, string>();
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => TODAY });
  const lots = new PostgresLotRepository();
  let key = 0;

  const inScope = <T>(scope: EstoqueScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);
  const entry = (scope: EstoqueScope, product: string, code: string, expiresOn: string, qtyMilli: number) => inScope(scope, (tx) => ledger.post(tx, scope, 'teste', [{
    kind: 'entry', productId: product, locationId: locations.get(scope.companyId)!, lotId: null, newLot: { code, expiresOn }, qtyMilli, valueCents: qtyMilli,
    origin: { kind: 'estoque_manual', id: `b3-${key += 1}` }, effectKey: `teste-b3-int:${randomUUID()}`, reason: 'Entrada SINTETICO',
  }]));
  const lotIdOf = async (scope: EstoqueScope, product: string, code: string) => inScope(scope, async (tx) => {
    const result = await tx.execute(sql`SELECT id::text AS id FROM public.inventory_lots WHERE product_id = ${product}::uuid AND code = ${code}`);
    return String((result.rows[0] as { id: unknown }).id);
  });
  const alertRows = async (scope: EstoqueScope) => {
    await adminCompanyScope(admin, scope);
    return (await admin.query<{ id: string; lot_id: string; threshold_days: number; on_hand: string; created_by: string }>(
      'SELECT id::text AS id, lot_id::text AS lot_id, threshold_days, on_hand::text AS on_hand, created_by FROM public.inventory_lot_expiry_alerts WHERE tenant_id = $1 AND company_id = $2 ORDER BY lot_id, threshold_days',
      [scope.tenantId, scope.companyId])).rows;
  };
  const asApp = async <T>(scope: EstoqueScope, work: () => Promise<T>): Promise<T> => {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  };
  const errorOf = async (promise: Promise<unknown>): Promise<PgError & { domain?: string }> => {
    try {
      await promise;
    } catch (error) {
      const domain = (error as { code?: unknown }).code;
      if (typeof domain === 'string' && /^INVENTORY_/u.test(domain)) return { domain };
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  };
  const pgRuntime = (events: AuditEvent[]): ExpiryAlertsRuntime<DatabaseTransaction> => ({
    repository: lots, transaction: (scope, work) => database.withTenantScope(scope, work),
    audit: async (scope, event) => { events.push({ ...event, scope }); },
  });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'b3-lotes', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    productA = await createCatalogProduct(admin, A, { name: 'Iogurte natural', tracksLots: true, tracksExpiry: true });
    productB = await createCatalogProduct(admin, B, { name: 'Iogurte natural', tracksLots: true, tracksExpiry: true });
    for (const scope of [A, B]) {
      await adminCompanyScope(admin, scope);
      locations.set(scope.companyId, (await admin.query<{ id: string }>(
        `INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, is_default_for_sales, created_by)
         VALUES ($1, $2, 'PRINCIPAL', 'Depósito principal', true, 'teste:fixture') RETURNING id::text AS id`, [scope.tenantId, scope.companyId])).rows[0]!.id);
    }
  });

  afterAll(async () => {
    resetFinanceWorkerHealth();
    vi.unstubAllEnvs();
    await app.query('ROLLBACK').catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    if (tenantId) {
      // Os alertas são só-inserção (gatilho até para o dono) e apontam o lote: saem antes da limpeza do estoque, numa transação
      // do migrador com o gatilho desligado SÓ nela.
      await admin.query('BEGIN');
      try {
        await admin.query('ALTER TABLE public.inventory_lot_expiry_alerts DISABLE TRIGGER trg_inventory_lot_expiry_alerts_append_only');
        await admin.query('DELETE FROM public.inventory_lot_expiry_alerts WHERE tenant_id = $1', [tenantId]);
        await admin.query('ALTER TABLE public.inventory_lot_expiry_alerts ENABLE TRIGGER trg_inventory_lot_expiry_alerts_append_only');
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await admin.query('DELETE FROM public.scheduler_leases WHERE lease_key LIKE $1', [`%:${tenantId}:%`]);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
    }
    await app.end();
    await admin.end();
  });

  it('lote e alerta da empresa A são invisíveis para a B (dz23_app); correção do lote da A pela B → 404', async () => {
    await entry(A, productA, 'L-RLS', '2027-01-20', 1_000);
    const lotA = await lotIdOf(A, productA, 'L-RLS');
    await runExpiryAlerts(pgRuntime([]), A, TODAY);
    expect(await asApp(B, async () => (await app.query('SELECT id FROM public.inventory_lots WHERE id = $1', [lotA])).rowCount)).toBe(0);
    expect(await asApp(B, async () => (await app.query('SELECT id FROM public.inventory_lot_expiry_alerts WHERE lot_id = $1', [lotA])).rowCount)).toBe(0);
    expect(await asApp(A, async () => (await app.query('SELECT id FROM public.inventory_lot_expiry_alerts WHERE lot_id = $1', [lotA])).rowCount)).toBe(1);
    const service = new LotService<DatabaseTransaction>({ repository: lots, transaction: (scope, work) => database.withTenantScope(scope, work), auditTransaction: (tx) => tx, today: () => TODAY });
    expect((await service.list(B, { locationIds: [locations.get(A.companyId)!, locations.get(B.companyId)!] })).total).toBe(0);
    expect(await errorOf(service.update({ scope: B, actorId: 'gerente-b', audit: async () => undefined }, lotA, { manufacturedOn: '2026-12-01' })))
      .toEqual({ domain: 'INVENTORY_LOT_NOT_FOUND' });
    // A B não grava alerta apontando lote da A (RLS no INSERT e FK composta).
    const forged = await errorOf(asApp(B, () => app.query(
      `INSERT INTO public.inventory_lot_expiry_alerts (id, tenant_id, company_id, lot_id, product_id, threshold_days, expires_on, on_hand, business_date, created_by)
       VALUES ($1, $2, $3, $4, $5, 30, '2027-01-20', 1, '2027-01-11', 'intruso')`, [randomUUID(), A.tenantId, A.companyId, lotA, productA])));
    expect(forged.code).toBe('42501');
  });

  it('UNIQUE (produto, código): a mesma etiqueta numa 2ª entrada usa o mesmo lote; INSERT direto repetido → 23505', async () => {
    await entry(A, productA, 'L-UNICO', '2027-03-01', 1_000);
    await entry(A, productA, 'l-unico ', '2027-03-01', 2_000);
    const lotId = await lotIdOf(A, productA, 'L-UNICO');
    const service = new LotService<DatabaseTransaction>({ repository: lots, transaction: (scope, work) => database.withTenantScope(scope, work), auditTransaction: (tx) => tx, today: () => TODAY });
    const items = (await service.list(A, { locationIds: [locations.get(A.companyId)!] })).items.filter((item) => item.id === lotId);
    expect(items).toEqual([expect.objectContaining({ code: 'L-UNICO', onHandMilli: 3_000, expiresOn: '2027-03-01' })]);
    const duplicate = await errorOf(asApp(A, () => app.query(
      `INSERT INTO public.inventory_lots (tenant_id, company_id, product_id, code, expires_on, created_by) VALUES ($1, $2, $3, 'L-UNICO', '2027-03-01', 'teste')`,
      [A.tenantId, A.companyId, productA])));
    expect(duplicate.code).toBe('23505');
    // O mesmo código com outra validade é conflito do razão (409), nada gravado.
    expect(await errorOf(entry(A, productA, 'L-UNICO', '2027-04-01', 1_000))).toEqual({ domain: 'INVENTORY_LOT_CONFLICT' });
  });

  it('lista em ordem de validade (sem validade por último não se aplica: o produto exige validade); mesma validade → código, id, sempre igual', async () => {
    await entry(B, productB, 'L-B2', '2027-05-01', 1_000);
    await entry(B, productB, 'L-B1', '2027-05-01', 1_000);
    await entry(B, productB, 'L-B0', '2027-04-01', 1_000);
    const service = new LotService<DatabaseTransaction>({ repository: lots, transaction: (scope, work) => database.withTenantScope(scope, work), auditTransaction: (tx) => tx, today: () => TODAY });
    const first = (await service.list(B, { locationIds: [locations.get(B.companyId)!] })).items.map((item) => item.code);
    expect(first).toEqual(['L-B0', 'L-B1', 'L-B2']);
    expect((await service.list(B, { locationIds: [locations.get(B.companyId)!] })).items.map((item) => item.code)).toEqual(first);
    expect((await service.list(B, { locationIds: [locations.get(B.companyId)!], expiringBefore: '2027-04-30' })).items.map((item) => item.code)).toEqual(['L-B0']);
  });

  it('correção do lote grava a trilha na MESMA transação; validade travada depois do movimento; lote sem movimento: validade obrigatória pelo banco', async () => {
    await entry(A, productA, 'L-CORR', '2027-06-01', 1_000);
    const lotId = await lotIdOf(A, productA, 'L-CORR');
    const trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), ipSalt: 'b'.repeat(64), nodeEnv: 'test' });
    const request = workerAuditRequest('teste:b3');
    const service = new LotService<DatabaseTransaction>({ repository: lots, transaction: (scope, work) => database.withTenantScope(scope, work), auditTransaction: (tx) => tx, today: () => TODAY });
    const audit = async (event: AuditEvent, tx: DatabaseTransaction | undefined) => trail.recordInTransaction(request, { ...event, scope: A, actorId: 'gerente-a', actorKind: 'user' }, tx!);
    expect(await service.update({ scope: A, actorId: 'gerente-a', audit }, lotId, { manufacturedOn: '2026-11-30' })).toMatchObject({ manufacturedOn: '2026-11-30' });
    await adminCompanyScope(admin, A);
    const trailRows = await admin.query<{ action: string }>("SELECT action FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND record_id = $3", [A.tenantId, A.companyId, lotId]);
    expect(trailRows.rows.map((row) => row.action)).toEqual(['inventory.lot.update']);
    expect(await errorOf(service.update({ scope: A, actorId: 'gerente-a', audit }, lotId, { expiresOn: '2027-07-01' }))).toEqual({ domain: 'INVENTORY_LOT_EXPIRY_LOCKED' });
    // Trilha que falha desfaz a correção (mesma transação).
    await expect(service.update({ scope: A, actorId: 'gerente-a', audit: async () => { throw new Error('trilha SINTETICA fora'); } }, lotId, { manufacturedOn: '2026-11-01' })).rejects.toThrow(/trilha/u);
    expect((await service.list(A, { locationIds: [locations.get(A.companyId)!] })).items.find((item) => item.id === lotId)).toMatchObject({ manufacturedOn: '2026-11-30' });
    // Lote cadastrado sem movimento (só o migrador cria assim): a validade muda, mas não some (gatilho do banco, produto com validade).
    await adminCompanyScope(admin, A);
    const bare = (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_lots (tenant_id, company_id, product_id, code, expires_on, created_by) VALUES ($1, $2, $3, 'L-SEM-MOV', '2027-08-01', 'teste') RETURNING id::text AS id",
      [A.tenantId, A.companyId, productA])).rows[0]!.id;
    expect(await service.update({ scope: A, actorId: 'gerente-a', audit }, bare, { expiresOn: '2027-09-01' })).toMatchObject({ expiresOn: '2027-09-01' });
    expect(await errorOf(service.update({ scope: A, actorId: 'gerente-a', audit }, bare, { expiresOn: null }))).toEqual({ domain: 'INVENTORY_LOT_EXPIRY_REQUIRED' });
    // Direto no repositório (sem a conferência do serviço): o gatilho do banco recusa e o erro vira o código do domínio.
    expect(await errorOf(inScope(A, (tx) => lots.updateLot(tx, A, 'teste', bare, { manufacturedOn: null, supplierPartyId: null, expiresOn: null }))))
      .toEqual({ domain: 'INVENTORY_LOT_EXPIRY_REQUIRED' });
    expect(await errorOf(inScope(A, (tx) => lots.updateLot(tx, A, 'teste', bare, { manufacturedOn: '2027-12-01', supplierPartyId: null, expiresOn: '2027-09-01' }))))
      .toEqual({ domain: 'INVENTORY_LOT_DATES_INVALID' });
    expect(await errorOf(inScope(A, (tx) => lots.updateLot(tx, A, 'teste', bare, { manufacturedOn: null, supplierPartyId: randomUUID(), expiresOn: '2027-09-01' }))))
      .toEqual({ domain: 'INVENTORY_LOT_SUPPLIER_NOT_FOUND' });
  });

  it('alertas-validade: uma vez por faixa; duas rodadas simultâneas = um alerta; numeric(15,3) ↔ milésimos; só-inserção recusa UPDATE/DELETE', async () => {
    await entry(B, productB, 'L-ALERTA', '2027-01-15', 12_345);
    const lotId = await lotIdOf(B, productB, 'L-ALERTA');
    const events: AuditEvent[] = [];
    const [first, second] = await Promise.all([runExpiryAlerts(pgRuntime(events), B, TODAY), runExpiryAlerts(pgRuntime(events), B, TODAY)]);
    expect(first.created + second.created).toBe(1);
    const rows = (await alertRows(B)).filter((row) => row.lot_id === lotId);
    expect(rows).toEqual([{ id: expiryAlertId(B, lotId, 7), lot_id: lotId, threshold_days: 7, on_hand: '12.345', created_by: 'sistema:alertas-validade' }]);
    expect(events.filter((event) => event.recordId === expiryAlertId(B, lotId, 7))).toHaveLength(1);
    // Rodada seguinte, mesma faixa: nada novo. Faixa 0 no dia da validade: um alerta novo.
    expect((await runExpiryAlerts(pgRuntime(events), B, '2027-01-12')).created).toBe(0);
    expect((await runExpiryAlerts(pgRuntime(events), B, '2027-01-15')).created).toBeGreaterThanOrEqual(1);
    expect((await alertRows(B)).filter((row) => row.lot_id === lotId).map((row) => row.threshold_days)).toEqual([0, 7]);
    for (const statement of ['UPDATE public.inventory_lot_expiry_alerts SET threshold_days = 1 WHERE lot_id = $1', 'DELETE FROM public.inventory_lot_expiry_alerts WHERE lot_id = $1']) {
      expect((await errorOf(asApp(B, () => app.query(statement, [lotId])))).code, statement).toBe('42501');
    }
    // O dono da tabela também não muda (gatilho de só-inserção).
    await adminCompanyScope(admin, B);
    expect((await errorOf(admin.query('UPDATE public.inventory_lot_expiry_alerts SET threshold_days = 1 WHERE lot_id = $1', [lotId]))).code).toBe('42501');
  });

  it('worker de operações --once --job=alertas-validade (lease e marca no Postgres): só essa rotina; a rotina real grava o alerta com a trilha do sistema', async () => {
    for (const [name, value] of Object.entries(validEnv({ DATABASE_URL: appUrl! }))) vi.stubEnv(name, value);
    await entry(A, productA, 'L-WORKER', '2027-01-20', 2_000);
    const lotId = await lotIdOf(A, productA, 'L-WORKER');
    const store = new PostgresSchedulerLeaseStore(database);
    const runtime = new OperationsWorkerRuntime({
      jobs: OPERATIONS_JOBS, lease: new SchedulerLeaseCoordinator(store, 60_000), slots: store, database,
      listCompanies: async () => [{ ...A, timeZone: 'America/Sao_Paulo' }], logger: silent, clock: () => new Date(`${TODAY}T12:00:00.000Z`),
      filter: { job: EXPIRY_ALERTS_JOB, tenantId: A.tenantId, companyId: A.companyId },
    });
    const report = await runtime.tick();
    expect(report.ran).toEqual([expect.objectContaining({ job: 'alertas-validade', companyId: A.companyId })]);
    expect(report.ran[0]!.error).toBeUndefined();
    expect((await alertRows(A)).filter((row) => row.lot_id === lotId)).toEqual([expect.objectContaining({ threshold_days: 30, on_hand: '2.000' })]);
    await adminCompanyScope(admin, A);
    const trail = await admin.query<{ actor_id: string; actor_kind: string; action: string }>(
      'SELECT actor_id, actor_kind, action FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND record_id = $3',
      [A.tenantId, A.companyId, expiryAlertId(A, lotId, 30)]);
    expect(trail.rows).toEqual([{ actor_id: 'sistema:alertas-validade', actor_kind: 'system', action: 'inventory.lot.expiry_alerted' }]);
    // A marca de frequência vale entre rodadas (uma vez por dia de negócio): a 2ª rodada não roda.
    expect((await runtime.tick()).skipped).toEqual([expect.objectContaining({ job: 'alertas-validade', reason: 'not_due' })]);
    // A rotina sozinha (sem worker) também: o alerta não se repete.
    const ctx: FinanceJobContext = { now: new Date(`${TODAY}T12:00:00.000Z`), scope: A, timeZone: 'America/Sao_Paulo', today: TODAY, database, logger: silent, checkpoint: async () => undefined };
    expect(await expiryAlertsOperationsJob.run(ctx)).toEqual({ processed: 0, failed: 0 });
  });

  it('conferencia-estoque (B2) e reconsulta-tef (D4) ligadas no worker: rodam pela rotina real e terminam sem falha', async () => {
    for (const [name, value] of Object.entries(validEnv({ DATABASE_URL: appUrl! }))) vi.stubEnv(name, value);
    const store = new PostgresSchedulerLeaseStore(database);
    for (const job of ['conferencia-estoque', 'reconsulta-tef']) {
      const runtime = new OperationsWorkerRuntime({
        jobs: OPERATIONS_JOBS, lease: new SchedulerLeaseCoordinator(store, 60_000), slots: store, database,
        listCompanies: async () => [{ ...A, timeZone: 'America/Sao_Paulo' }, { ...B, timeZone: 'America/Sao_Paulo' }], logger: silent,
        clock: () => new Date(`${TODAY}T12:00:00.000Z`), filter: { job }, force: true,
      });
      const report = await runtime.tick();
      expect(report.ran.map((item) => [item.job, item.companyId, item.error ?? null]), job)
        .toEqual([[job, A.companyId, null], [job, B.companyId, null]]);
      if (job === 'conferencia-estoque') expect(report.ran.every((item) => item.processed === 1)).toBe(true);
    }
  });

  it('limpeza-fotos-os pela fonte Postgres: só apaga o objeto velho SEM linha em service_order_attachments', async () => {
    // OS e anexo SINTETICOS gravados pelo migrador (o domínio da OS é da E1; aqui só a fonte de leitura da limpeza).
    const os = { tenantId: randomUUID(), companyId: randomUUID() };
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F5-B3', 'active')", [os.tenantId, `tenant-f5b3-${os.tenantId}`]);
    await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa SINTETICO F5-B3', 'active')", [os.companyId, os.tenantId, `empresa-f5b3-${os.companyId}`]);
    try {
      await adminCompanyScope(admin, os);
      const party = randomUUID();
      await admin.query("INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente SINTETICO F5-B3', 'dono-1', 'dono-1', 'dono-1')",
        [party, os.tenantId, os.companyId]);
      const order = randomUUID();
      await admin.query(
        "INSERT INTO public.service_orders (id, tenant_id, company_id, number, sequence_number, customer_party_id, reported_issue, created_by) VALUES ($1, $2, $3, 'OS-000001', 1, $4, 'Não liga SINTETICO', 'dono-1')",
        [order, os.tenantId, os.companyId, party]);
      const now = new Date('2026-12-20T12:00:00.000Z');
      const old = new Date(now.getTime() - 30 * 3_600_000);
      const attachedId = serviceOrderAttachmentId(old.toISOString());
      const attachedKey = `${serviceOrderPrefix(os, order)}${attachedId}-0123456789abcdef.jpg`;
      await admin.query(
        `INSERT INTO public.service_order_attachments (id, tenant_id, company_id, service_order_id, kind, mime_type, sha256, size_bytes, object_key, created_by)
         VALUES ($1, $2, $3, $4, 'foto', 'image/jpeg', $5, 10, $6, 'dono-1')`, [attachedId, os.tenantId, os.companyId, order, 'a'.repeat(64), attachedKey]);
      const orphanKey = `${serviceOrderPrefix(os, order)}${serviceOrderAttachmentId(old.toISOString())}-fedcba9876543210.jpg`;
      const storage = new MemoryServiceOrderStorage();
      for (const objectKey of [attachedKey, orphanKey]) await storage.putObject({ key: objectKey, body: Buffer.from('x'), contentType: 'image/jpeg' });
      const source = postgresOrphanPhotoSource(database);
      expect(await source.candidateOrders(os, { updatedSince: now.toISOString(), limit: 10 })).toEqual([order]);
      expect([...(await source.attachedObjectKeys(os, [attachedKey, orphanKey]))]).toEqual([attachedKey]);
      // Outra empresa não enxerga a OS nem o anexo (RLS).
      expect(await source.candidateOrders(A, { updatedSince: now.toISOString(), limit: 10 })).not.toContain(order);
      expect((await source.attachedObjectKeys(A, [attachedKey])).size).toBe(0);
      const events: AuditEvent[] = [];
      const report = await cleanupOrphanPhotos({
        source, storage: { listObjects: async ({ prefix }) => [...storage.objects.keys()].filter((objectKey) => objectKey.startsWith(prefix)), deleteObject: (objectKey) => storage.deleteObject(objectKey) },
        audit: async (_scope, event) => { events.push(event); },
      }, os, now);
      expect(report).toMatchObject({ orders: 1, attached: 1, deleted: 1, failed: 0 });
      expect(storage.deleted).toEqual([orphanKey]);
      expect(storage.objects.has(attachedKey)).toBe(true);
      // FIX-F5-O3 (B6): trilha de intenção antes de apagar; o cursor da fonte Postgres (depois de / até o id).
      expect(events).toEqual([
        expect.objectContaining({ action: 'service_orders.photo.orphan_removal_started', recordId: order }),
        expect.objectContaining({ action: 'service_orders.photo.orphan_removed', recordId: order }),
      ]);
      expect(await source.candidateOrders(os, { updatedSince: now.toISOString(), limit: 10, afterId: order })).toEqual([]);
      expect(await source.candidateOrders(os, { updatedSince: now.toISOString(), limit: 10, upToId: order })).toEqual([order]);
    } finally {
      // FIX-F5-O3 (B8): o inquilino extra deste teste sai no fim.
      await removeExtraTenant(os);
    }
  });

  /** O inquilino extra do teste da limpeza de fotos (a OS e o anexo são sob guarda: gatilhos fora só nesta transação). */
  async function removeExtraTenant(os: { tenantId: string; companyId: string }): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, os, true);
      for (const table of ['service_order_attachments', 'service_order_events', 'service_orders']) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of ['service_order_attachments', 'service_order_events', 'service_orders', 'parties']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [os.tenantId, os.companyId]);
      }
      for (const table of ['service_order_attachments', 'service_order_events', 'service_orders']) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [os.tenantId]);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [os.tenantId]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }
});
