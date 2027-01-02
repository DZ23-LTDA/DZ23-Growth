import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { createSaleOriginReader, postgresFiscalOriginSources } from '../api/src/fiscal/origins/index.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { InventoryCountService, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences } from '../api/src/inventory/ledger/index.js';
import { PendingSaleOutputsService, postgresPendingSaleOutputsBackend } from '../api/src/inventory/pending-sale-outputs.service.js';
import { PendingSaleReturnsService, postgresPendingSaleReturnsBackend } from '../api/src/inventory/pending-sale-returns.service.js';
import { createSalesInventoryWithReservations } from '../api/src/inventory/sales-inventory.wiring.js';
import { postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { kpisReport } from '../api/src/reports/library/kpis.report.js';
import { salesReport } from '../api/src/reports/library/sales.report.js';
import { REPORT_CHECKS } from '../api/src/reports/reconciliation/index.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { UncollectedTaxesService, postgresUncollectedTaxesBackend } from '../api/src/sales/uncollected-taxes.service.js';
import { documentosDaEmpresa } from './helpers/documentos-da-empresa.js';
import { validEnv } from './helpers/env.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createKitComponent, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { FastifyRequest } from 'fastify';
import type { AnyLibraryReport } from '../api/src/reports/engine/index.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { PendingSaleOutput } from '../api/src/inventory/pending-sale-outputs.service.js';
import type { PendingSaleReturn } from '../api/src/inventory/pending-sale-returns.service.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * PEND-278 no Postgres real (dz23_app com RLS): quais vendas entram na lista, a baixa de uma por vez na data de hoje, a escolha por produto quando
 * houve contagem, acerto manual ou devolução depois da venda, lote, falta de saldo, a corrida de duas pessoas na mesma venda, o cancelamento, a
 * venda com nota e a empresa vizinha. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const ACTOR = 'estoquista-278';
const auditRequest = { id: 'req-278', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

describeWithDatabase('PEND-278: vendas sem a baixa de estoque (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-26' });
  const inventory = createSalesInventoryWithReservations({ audit: async () => undefined });
  let database: DatabaseService;
  let audits: AuditTrailService;
  let sales: SalesService<DatabaseTransaction>;
  let pending: PendingSaleOutputsService<DatabaseTransaction>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let main = '';
  let party = '';

  const salesCtx = (): SalesContext => ({ scope: A, actorId: 'vendedor-278', canApprove: true, audit: async () => undefined, authorize: () => undefined });
  const context = (actorId = ACTOR, scope = A) => ({ scope, actorId, audit: (event: AuditEvent, transaction: DatabaseTransaction | undefined) =>
    audits.recordInTransaction(auditRequest, { ...event, scope, actorKind: 'user', actorId }, transaction!) });
  const rows = async <T>(text: string, params: unknown[]): Promise<T[]> => {
    await adminCompanyScope(admin, A);
    return (await admin.query(text, params)).rows as T[];
  };
  const stockOf = async (productId: string) => (await rows<{ stock: string }>('SELECT stock::text AS stock FROM public.inventory_item_stock WHERE product_id = $1', [productId]))[0]!.stock;
  const movementsOf = (saleId: string) => rows<{ kind: string; quantity: string; reason: string; today: boolean }>(
    `SELECT movement_type AS kind, quantity::text AS quantity, reason, created_at > now() - interval '1 hour' AS today
       FROM public.inventory_stock_movements WHERE origin_id = $1 ORDER BY created_at, id`, [saleId]);
  /** Produto novo com 10 unidades no depósito de venda. */
  async function produto(name: string): Promise<string> {
    const productId = await createCatalogProduct(admin, A, { name, salePrice: '5.00' });
    const key = `entrada-278:${randomUUID()}`;
    await database.withTenantScope(A, (tx) => ledger.post(tx, A, ACTOR, [{ kind: 'purchase_receipt', productId, locationId: main, lotId: null, qtyMilli: 10_000, valueCents: 10_000,
      origin: { kind: 'teste', id: key }, effectKey: key, reason: 'Compra SINTETICO' } satisfies StockMovementRequest]));
    return productId;
  }
  /** Como a conversão gravava antes: a venda herdava a origem "caixa" do orçamento e o estoque não saía. */
  async function vendaAntiga(items: Array<[string, string]>, issueDate = '2026-12-10') {
    const lines = items.map(([itemId, quantity]) => ({ itemId, quantity }));
    const quote = await sales.create(salesCtx(), { kind: 'orcamento', idempotencyKey: `orc-278-${randomUUID()}`, partyId: party, issueDate, items: lines });
    return database.withTenantScope(A, (tx) => sales.createConfirmedSaleInTransaction(tx, salesCtx(),
      { kind: 'venda', idempotencyKey: `venda-278-${randomUUID()}`, partyId: party, issueDate, items: lines, origin: 'pdv', sourceDocumentId: quote.id }));
  }

  const itemOf = async (saleId: string) => (await pending.preview(A, null)).items.find((entry) => entry.saleId === saleId)!;
  /** A escolha padrão da tela, com o que a pessoa mudou. */
  const choices = (item: PendingSaleOutput, changed: Record<string, boolean> = {}) => item.lines.map((line) => ({ productId: line.productId, takeFromStock: changed[line.productId] ?? line.takesByDefault }));
  const complete = (item: PendingSaleOutput, changed?: Record<string, boolean>, ctx = context()) => pending.complete(ctx, item.saleId, item.previewHash, choices(item, changed));
  const eventsOf = async (saleId: string) => (await rows<{ reason: string }>("SELECT reason FROM public.sales_document_events WHERE document_id = $1 AND from_status = 'confirmada' AND to_status = 'confirmada'", [saleId]))
    .map((row) => row.reason);
  const post = (request: Omit<StockMovementRequest, 'locationId' | 'origin' | 'effectKey' | 'reason'>) => {
    const key = `mov-278:${randomUUID()}`;
    return database.withTenantScope(A, (tx) => ledger.post(tx, A, ACTOR, [{ ...request, locationId: main, origin: { kind: 'teste', id: key }, effectKey: key, reason: 'Acerto SINTETICO' } as StockMovementRequest]));
  };
  async function untriggered(table: string, statement: string, values: unknown[]): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query(statement, values);
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  /** Notas e devoluções de mentira, com o emissor falso; uma por arquivo (a empresa tem uma matriz só). */
  const openNotes = async () => {
    const establishmentId = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    const provider = new FakeFiscalProvider();
    let seq = 0;
    provider.issueScript = (_reference, type) => authorizedOutcome(type, ++seq);
    const composer = fakeComposer();
    const issuance = new FiscalIssuanceService({ backend: postgresFiscalIssuanceBackend(database), origins: fakeOrigins(), composer, calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider),
      quota: fakeQuota(), clock: { now: () => new Date('2026-12-12T15:00:00.000Z') } });
    const note = async () => (await issuance.issue({ ...A, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, { origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId,
      previewHash: composer.previewHash(), idempotencyKey: `nota-278-${randomUUID()}` })).document;
    /** Nota da venda, ligada pelo vínculo, como a emitida por outra tela. */
    const noteOf = async (saleId: string) => {
      const document = await note();
      await admin.query(`INSERT INTO public.fiscal_document_origins (tenant_id, company_id, fiscal_document_id, origin_kind, origin_id, sales_document_id, total_cents, created_by) VALUES ($1, $2, $3, 'venda', $4::uuid::text, $4::uuid, 1000, 'teste')`,
        [A.tenantId, A.companyId, document.id, saleId]);
      return document;
    };
    const giveBack = async (sale: { id: string; items: ReadonlyArray<{ id: string }> }, quantity: string, line = 0) => {
      const [original, back, requestId] = [await noteOf(sale.id), await note(), randomUUID()];
      await untriggered('fiscal_return_requests', `INSERT INTO public.fiscal_return_requests (id, tenant_id, company_id, kind, source, original_document_id, original_access_key, establishment_id, fact_date, operation_rule_id, owner_user_id,
          original, lines, idempotency_key_hash, request_hash, created_by)
        VALUES ($1, $2, $3, 'devolucao', 'emitida', $4, $5, $6, '2026-12-15', $7, 'dono-1', '{}', $8, $9, $9, 'teste')`,
      [requestId, A.tenantId, A.companyId, original.id, original.accessKey, establishmentId, randomUUID(), JSON.stringify([{ itemId: sale.items[line]!.id, quantity }]), requestId.replaceAll('-', '').repeat(2)]);
      await untriggered('fiscal_documents', "UPDATE public.fiscal_documents SET origin_kind = 'devolucao', origin_id = $2 WHERE id = $1", [back.id, requestId]);
      return { requestId, noteId: back.id };
    };
    return { noteOf, giveBack };
  };
  let notes: ReturnType<typeof openNotes> | undefined;
  const fiscalNotes = () => (notes ??= openNotes());

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    audits = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const store = postgresSalesStore(database);
    sales = new SalesService<DatabaseTransaction>({ store, lookups: postgresSalesLookups(database), receivables: createLedgerReceivablesAdapter(database),
      commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory, today: () => '2026-12-26' });
    pending = new PendingSaleOutputsService(postgresPendingSaleOutputsBackend(database, store), inventory);
    const created = await createTenantWithCompanies(admin, 'pend-278', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    party = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente 278 SINTETICO', 'dono', 'dono', 'dono')`, [party, A.tenantId, A.companyId]);
    main = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, ACTOR, null))).id;
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      const fiscal = ['fiscal_return_requests', 'fiscal_document_events', 'fiscal_document_origins', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events'];
      await admin.query('BEGIN');
      for (const table of fiscal) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of fiscal) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
      for (const table of fiscal) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      await admin.query('BEGIN');
      try {
        await adminCompanyScope(admin, A, true);
        for (const table of ['inventory_count_items', 'inventory_counts']) {
          await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
          await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [A.tenantId, A.companyId]);
          await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        }
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 120_000);

  it('lista só a venda que ficou sem a baixa; completa uma, hoje, citando a data dela, e grava a trilha', async () => {
    const caneta = await produto('Caneta 278');
    const nova = await sales.create(salesCtx(), { kind: 'venda', idempotencyKey: `nova-278-${randomUUID()}`, partyId: party, items: [{ itemId: caneta, quantity: '1' }] });
    const primeira = await vendaAntiga([[caneta, '2']]);
    const segunda = await vendaAntiga([[caneta, '3']], '2026-12-11');
    expect(await stockOf(caneta)).toBe('9.000');

    const { items, next } = await pending.preview(A, null);
    expect(next).toBeNull();
    expect(items.map((item) => item.saleId)).toEqual([primeira.id, segunda.id]);
    expect(items.map((item) => item.saleId)).not.toContain(nova.id);
    expect(items[0]).toMatchObject({ number: primeira.number, issueDate: '2026-12-10', customerName: 'Cliente 278 SINTETICO', problem: null });
    // A compra deste teste é entrada, não acerto: o padrão é tirar.
    expect(items[0]!.lines).toEqual([{ productId: caneta, productName: 'Caneta 278 SINTETICO', qtyMilli: 2_000, correction: null, returned: null, takesByDefault: true, onHandMilli: 9_000 }]);
    expect(await pending.preview(A, primeira.id)).toMatchObject({ items: [{ saleId: segunda.id }] });

    // A empresa vizinha não vê nem completa.
    expect(await pending.preview(B, null)).toEqual({ items: [], next: null });
    await expect(complete(items[0]!, {}, context(ACTOR, B))).rejects.toMatchObject({ code: 'INVENTORY_PREVIEW_STALE' });

    // Duas pessoas ao mesmo tempo: uma completa, a outra é avisada, e a mercadoria sai uma vez. Só o estoque muda: nenhuma venda, nota ou cobrança nova.
    const documentos = await documentosDaEmpresa(admin, A);
    expect(documentos).toMatchObject({ sales_documents: 5, fiscal_documents: 0, fin_charges: 0 });
    const race = await Promise.allSettled([complete(items[0]!, {}, context('ana-278')), complete(items[0]!, {}, context('bia-278'))]);
    expect(race.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    expect(race.find((entry) => entry.status === 'rejected')).toMatchObject({ reason: { code: 'INVENTORY_PREVIEW_STALE', statusCode: 409 } });
    expect(await documentosDaEmpresa(admin, A)).toEqual(documentos);
    expect(await stockOf(caneta)).toBe('7.000');
    expect(await movementsOf(primeira.id)).toEqual([{ kind: 'sale_output', quantity: '-2.000', reason: `Venda nº ${primeira.number} de 10/12/2026: baixa de estoque completada depois`, today: true }]);
    expect(await eventsOf(primeira.id)).toEqual(['Estoque completado depois da venda: 1 produto(s) com baixa e 0 sem mexer no saldo.']);
    expect(await movementsOf(segunda.id)).toEqual([]);
    expect(await rows("SELECT action FROM public.audit_trail WHERE action = 'inventory.pending_sale_output.complete' AND tenant_id = $1", [tenantId])).toHaveLength(1);
    expect((await pending.preview(A, null)).items.map((item) => item.saleId)).toEqual([segunda.id]);

    // Cancelar a venda completada devolve a mercadoria; cancelar a que nunca baixou não mexe no estoque, e ela sai da lista.
    const antes = await itemOf(segunda.id);
    await sales.cancel(salesCtx(), primeira.id, { reason: 'Desistência SINTETICO' });
    expect(await stockOf(caneta)).toBe('9.000');
    await sales.cancel(salesCtx(), segunda.id, { reason: 'Desistência SINTETICO' });
    expect(await stockOf(caneta)).toBe('9.000');
    expect((await pending.preview(A, null)).items).toEqual([]);
    await expect(complete(antes)).rejects.toMatchObject({ code: 'INVENTORY_PREVIEW_STALE' });
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
  }, 60_000);

  it('contado depois da venda: espera a contagem acabar, sugere não mexer, e dois cliques completam uma vez', async () => {
    const [contado, livre] = [await produto('Contado 278'), await produto('Livre 278')];
    const mista = await vendaAntiga([[contado, '2'], [livre, '1']]);
    const toda = await vendaAntiga([[contado, '1']], '2026-12-11');
    const seen = await itemOf(mista.id);
    const counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    const ctx = (actorId: string) => ({ scope: A, actorId, audit: async () => undefined });
    const { count } = await counts.open(ctx('contador-278'), { locationId: main, blind: true, productIds: [contado] }, `abre-278-${randomUUID()}`, TODA_A_EMPRESA);
    await counts.recordCount(ctx('contador-278'), count.id, [{ productId: contado, lotId: null, qtyMilli: 7_000 }], TODA_A_EMPRESA);
    // Contado e ainda não aprovado: uma baixa agora seria descontada de novo na aprovação.
    expect(await itemOf(mista.id)).toMatchObject({ lines: [], problem: 'Há uma contagem de estoque em andamento com: Contado 278 SINTETICO. Aprove ou cancele a contagem antes de completar esta venda.' });
    await expect(complete(seen)).rejects.toMatchObject({ code: 'INVENTORY_PREVIEW_STALE' });
    await counts.close(ctx('contador-278'), count.id, TODA_A_EMPRESA);
    const { previewHash } = await counts.review(A, count.id, TODA_A_EMPRESA);
    await counts.approve(ctx('gerente-278'), count.id, { previewHash, idempotencyKey: `aprova-278-${randomUUID()}`, approverCount: 2 }, TODA_A_EMPRESA);
    expect(await stockOf(contado)).toBe('7.000');

    // A lista que a pessoa tinha visto antes da contagem não vale mais.
    await expect(complete(seen)).rejects.toMatchObject({ code: 'INVENTORY_PREVIEW_STALE' });
    const fresh = await itemOf(mista.id);
    expect(fresh.lines).toEqual([expect.objectContaining({ productId: contado, correction: { kind: 'contagem', on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/u) }, takesByDefault: false, onHandMilli: 7_000 }),
      expect.objectContaining({ productId: livre, correction: null, takesByDefault: true })]);
    await expect(complete(fresh)).resolves.toEqual({ saleId: mista.id, taken: 1, kept: 1 });
    expect([await stockOf(contado), await stockOf(livre)]).toEqual(['7.000', '9.000']);

    // Venda em que nada sai: fica completada, e o segundo clique não repete.
    const item = await itemOf(toda.id);
    const clicks = await Promise.allSettled([complete(item), complete(item)]);
    expect(clicks.map((entry) => entry.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect([await stockOf(contado), await movementsOf(toda.id), (await eventsOf(toda.id)).length]).toEqual(['7.000', [], 1]);
    expect((await pending.preview(A, null)).items).toEqual([]);
  }, 60_000);

  it('acerto manual depois da venda: sugere não mexer; a pessoa pode tirar mesmo assim; acerto desfeito não conta', async () => {
    const acertado = await produto('Acertado 278');
    const [primeira, segunda] = [await vendaAntiga([[acertado, '2']]), await vendaAntiga([[acertado, '3']], '2026-12-11')];
    // Venda de amanhã em diante: o acerto de hoje é anterior a ela.
    const futura = await vendaAntiga([[acertado, '1']], '2099-01-05');
    const [ajuste] = await post({ kind: 'adjustment', direction: 'out', productId: acertado, lotId: null, qtyMilli: 2_000 });
    expect((await itemOf(primeira.id)).lines[0]).toMatchObject({ correction: { kind: 'ajuste' }, takesByDefault: false, onHandMilli: 8_000 });
    expect((await itemOf(futura.id)).lines[0]).toMatchObject({ correction: null, takesByDefault: true });
    await complete(await itemOf(primeira.id), { [acertado]: true });
    expect(await stockOf(acertado)).toBe('6.000');

    await post({ kind: 'adjustment', productId: acertado, lotId: null, qtyMilli: 2_000, reversesMovementId: ajuste!.id });
    expect((await itemOf(segunda.id)).lines[0]).toMatchObject({ correction: null, takesByDefault: true, onHandMilli: 8_000 });
    await sales.cancel(salesCtx(), segunda.id, { reason: 'Fim SINTETICO' });
    await sales.cancel(salesCtx(), futura.id, { reason: 'Fim SINTETICO' });
  }, 60_000);

  it('sem saldo: recusa e nada é gravado; lote já usado: sai do que resta e recusa o que falta; sem mexer, completa', async () => {
    const pouco = await produto('Pouco 278');
    const grande = await vendaAntiga([[pouco, '11']]);
    const item = await itemOf(grande.id);
    expect(item.lines[0]).toMatchObject({ takesByDefault: true, qtyMilli: 11_000, onHandMilli: 10_000 });
    await expect(complete(item)).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    expect([await stockOf(pouco), await movementsOf(grande.id), await eventsOf(grande.id)]).toEqual(['10.000', [], []]);
    await complete(item, { [pouco]: false });
    expect(await stockOf(pouco)).toBe('10.000');

    const comLote = await createCatalogProduct(admin, A, { name: 'Com lote 278', salePrice: '5.00', tracksLots: true });
    for (const [code, qtyMilli] of [['L1', 3_000], ['L2', 2_000]] as const) await post({ kind: 'purchase_receipt', productId: comLote, lotId: null, newLot: { code }, qtyMilli, valueCents: 3_000 });
    const lotes = () => rows<{ code: string; qty: string }>(`SELECT l.code, b.on_hand::text AS qty FROM public.inventory_location_balances b JOIN public.inventory_lots l ON l.id = b.lot_id WHERE b.product_id = $1 ORDER BY l.code`, [comLote]);
    const [cabe, naoCabe] = [await vendaAntiga([[comLote, '4']]), await vendaAntiga([[comLote, '2']], '2026-12-11')];
    // Uma venda nova já usou parte do primeiro lote: sai o resto dele, e o que falta sai do seguinte.
    await sales.create(salesCtx(), { kind: 'venda', idempotencyKey: `nova-278-${randomUUID()}`, partyId: party, items: [{ itemId: comLote, quantity: '1' }] });
    expect((await itemOf(cabe.id)).lines[0]).toMatchObject({ onHandMilli: 4_000 });
    await complete(await itemOf(cabe.id));
    expect((await lotes()).map((lote) => lote.qty)).toEqual(['0.000', '0.000']);
    await expect(complete(await itemOf(naoCabe.id))).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    await complete(await itemOf(naoCabe.id), { [comLote]: false });
    expect((await pending.preview(A, null)).items).toEqual([]);
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
  }, 60_000);

  it('PEND-328: devolução em partes volta ao estoque pelo valor exato da saída, no lote de onde saiu, uma vez por nota; a decisão é da pessoa', async () => {
    const returns = new PendingSaleReturnsService(postgresPendingSaleReturnsBackend(database, postgresSalesStore(database)), inventory);
    const { giveBack } = await fiscalNotes();
    const returnsOf = async (saleId: string, scope = A) => (await returns.preview(scope, null)).items.filter((entry) => entry.saleId === saleId);
    const decide = (item: PendingSaleReturn, changed: Record<string, boolean> = {}) => returns.complete(context(), item, item.previewHash,
      item.lines.map((line) => ({ productId: line.productId, putBack: changed[line.productId] ?? line.returnsByDefault })));
    const valuesOf = (saleId: string, productId: string) => rows<{ kind: string; quantity: string; cents: string; lot: string | null }>(`SELECT movement_type AS kind, quantity::text AS quantity, value_cents::text AS cents, lot_id::text AS lot
      FROM public.inventory_stock_movements WHERE origin_id = $1 AND product_id = $2 ORDER BY created_at, id`, [saleId, productId]);
    const [caneta, lapis] = [await createCatalogProduct(admin, A, { name: 'Volta 328', salePrice: '5.00' }), await createCatalogProduct(admin, A, { name: 'Volta lote 328', salePrice: '5.00', tracksLots: true })];
    const kit = await createCatalogProduct(admin, A, { name: 'Kit volta 328', type: 'kit' });
    await createKitComponent(admin, A, kit, caneta, '1.0000');
    // 7 unidades por R$ 10,00: o custo não divide certo.
    await post({ kind: 'purchase_receipt', productId: caneta, lotId: null, qtyMilli: 7_000, valueCents: 1_000 });
    await post({ kind: 'purchase_receipt', productId: lapis, lotId: null, newLot: { code: 'L-VOLTA' }, qtyMilli: 4_000, valueCents: 400 });
    const sale = await sales.create(salesCtx(), { kind: 'venda', idempotencyKey: `volta-328-${randomUUID()}`, partyId: party, issueDate: '2026-12-20',
      items: [{ itemId: caneta, quantity: '3' }, { itemId: lapis, quantity: '2' }, { itemId: kit, quantity: '1' }] });
    const [out] = (await valuesOf(sale.id, caneta)).filter((row) => row.quantity === '-3.000');
    expect(await returnsOf(sale.id), 'sem nota de devolução, nada a decidir').toEqual([]);

    const first = await giveBack(sale, '1');
    // O custo médio muda depois da venda; a volta usa o valor da saída.
    await post({ kind: 'purchase_receipt', productId: caneta, lotId: null, qtyMilli: 10_000, valueCents: 90_000 });
    const [item] = await returnsOf(sale.id);
    expect(item).toMatchObject({ returnId: first.requestId, number: sale.number, returnedOn: '2026-12-15', problem: null, lines: [{ productId: caneta, qtyMilli: 1_000, correction: null, returnsByDefault: true, onHandMilli: 13_000 }] });
    expect(await returnsOf(sale.id, B)).toEqual([]);
    const race = await Promise.allSettled([decide(item!), decide(item!)]);
    expect(race.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(race.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'INVENTORY_PREVIEW_STALE' } });
    expect(await stockOf(caneta)).toBe('14.000');
    expect(await returnsOf(sale.id)).toEqual([]);

    await giveBack(sale, '2');
    const [rest] = await returnsOf(sale.id);
    await decide(rest!);
    const whole = (await valuesOf(sale.id, caneta)).filter((row) => row.kind === 'sale_reversal');
    expect(whole.map((row) => row.quantity)).toEqual(['1.000', '2.000']);
    expect(whole.reduce((sum, row) => sum + Number(row.cents), 0)).toBe(-Number(out!.cents));

    // Outra linha, com lote: volta no mesmo lote.
    await giveBack(sale, '1', 1);
    await decide((await returnsOf(sale.id))[0]!);
    const lots = await valuesOf(sale.id, lapis);
    expect(lots.map((row) => [row.kind, row.quantity, row.cents])).toEqual([['sale_output', '-2.000', '-200'], ['sale_reversal', '1.000', '100']]);
    expect(lots[1]!.lot).toBe(lots[0]!.lot);

    // Com defeito: a pessoa desmarca, nada volta, e a devolução sai da lista.
    await giveBack(sale, '1', 1);
    await expect(decide((await returnsOf(sale.id))[0]!, { [lapis]: false })).resolves.toMatchObject({ returned: 0, kept: 1 });
    expect([await stockOf(lapis), (await returnsOf(sale.id)).length]).toEqual(['3.000', 0]);

    // Kit: volta o componente. Entrada lançada à mão depois da devolução: a sugestão é não mexer.
    await giveBack(sale, '1', 2);
    expect((await returnsOf(sale.id))[0]!.lines).toMatchObject([{ productId: caneta, qtyMilli: 1_000, returnsByDefault: true }]);
    await post({ kind: 'entry', productId: caneta, lotId: null, qtyMilli: 1_000, valueCents: 100 });
    const [late] = await returnsOf(sale.id);
    expect(late!.lines[0]).toMatchObject({ correction: { kind: 'entrada' }, returnsByDefault: false });
    // Cancelada antes da decisão, a nota de devolução não traz nada.
    await untriggered('fiscal_documents', "UPDATE public.fiscal_documents SET canonical_status = 'cancelada' WHERE origin_id = $1", [late!.returnId]);
    await expect(decide(late!, { [caneta]: true })).rejects.toMatchObject({ code: 'INVENTORY_PREVIEW_STALE' });
    expect(await returnsOf(sale.id)).toEqual([]);
    expect((await eventsOf(sale.id)).sort()).toEqual([...Array<string>(3).fill('Devolução do cliente: 1 produto(s) voltaram ao estoque e 0 sem mexer no saldo.'),
      'Devolução do cliente: 0 produto(s) voltaram ao estoque e 1 sem mexer no saldo.'].sort());
    expect(await rows("SELECT action FROM public.audit_trail WHERE action = 'inventory.pending_sale_return.complete' AND tenant_id = $1", [tenantId])).toHaveLength(4);
  }, 120_000);

  it('venda com nota já emitida completa sem tocar na nota; devolvida com nota: tudo sugere não mexer, parte sugere tirar', async () => {
    const { noteOf, giveBack } = await fiscalNotes();
    const caneta = await produto('Com nota 278');
    const [comNota, toda, parte] = [await vendaAntiga([[caneta, '1']]), await vendaAntiga([[caneta, '2']], '2026-12-11'), await vendaAntiga([[caneta, '3']], '2026-12-12')];
    const { id: noteId } = await noteOf(comNota.id);
    const snapshot = async () => [await rows('SELECT * FROM public.fiscal_documents WHERE id = $1', [noteId]), await rows('SELECT * FROM public.sales_documents WHERE id = $1', [comNota.id])];
    const before = await snapshot();
    await complete(await itemOf(comNota.id));
    expect(await stockOf(caneta)).toBe('9.000');
    expect(await snapshot()).toEqual(before);

    await giveBack(toda, '2');
    await giveBack(parte, '1');
    expect((await itemOf(toda.id)).lines[0]).toMatchObject({ returned: 'tudo', takesByDefault: false });
    expect((await itemOf(parte.id)).lines[0]).toMatchObject({ returned: 'parte', takesByDefault: true });
    await complete(await itemOf(toda.id));
    await complete(await itemOf(parte.id));
    expect(await stockOf(caneta)).toBe('6.000');
  }, 60_000);

  it('PEND-218: pelo caminho real, a venda e o custo ficam no dia da venda: baixa completada depois, venda lançada com data anterior e cancelada; a conferência refaz os mesmos números', async () => {
    const zone = 'America/Sao_Paulo';
    const open = (report: AnyLibraryReport, from: string, to: string) => runReport(report, reportScopeOf({ ...A, actorId: 'dono', memberBusinessUnitIds: [], timeZone: zone, now: new Date(),
      access: { profileId: 'teste', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } }), { preset: 'personalizado', from, to }, { executor: postgresReportReadExecutor(database), now: () => new Date() });
    const margins = async (day: string) => {
      const { totals, limitations } = await open(kpisReport as unknown as AnyLibraryReport, day, day);
      const shown = [totals.margem_mercadoria_bp, totals.margem_bruta_gerencial_bp];
      const check = await database.withTenantScope(A, (tx) => REPORT_CHECKS.find((entry) => entry.reportKey === 'indicadores')!.variants[0]!.read(tx, { ...A, timeZone: zone, today: '2099-12-31', now: new Date().toISOString(), from: day, to: day }));
      expect([check.margem_mercadoria_bp, check.margem_bruta_gerencial_bp], `conferência de ${day}`).toEqual(shown);
      return { shown, notice: limitations.some((text) => /falta o custo de 1 item/u.test(text)) };
    };
    // Vendido a R$ 25,00, com custo de R$ 10,00: margem de 60 %.
    const productId = await createCatalogProduct(admin, A, { name: 'Margem 218', salePrice: '25.00' });
    await post({ kind: 'purchase_receipt', productId, lotId: null, qtyMilli: 10_000, valueCents: 10_000 });
    const todayInCompany = new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date());
    const today = await margins(todayInCompany);

    const waiting = await vendaAntiga([[productId, '4']], '2026-11-05');
    expect(await margins('2026-11-05')).toEqual({ shown: [null, null], notice: true });
    await complete(await itemOf(waiting.id));
    expect(await movementsOf(waiting.id)).toMatchObject([{ kind: 'sale_output', quantity: '-4.000', today: true }]);
    expect(await margins('2026-11-05')).toEqual({ shown: [6_000, 6_000], notice: false });
    // A venda nascida de orçamento do caixa conta uma vez no canal Vendas.
    expect((await open(salesReport as unknown as AnyLibraryReport, '2026-11-05', '2026-11-05')).totals).toMatchObject({ faturamentoCents: 10_000, faturamentoVendasCents: 10_000, faturamentoPdvCents: 0, vendas: 1 });

    const earlier = await sales.create(salesCtx(), { kind: 'venda', idempotencyKey: `anterior-218-${randomUUID()}`, partyId: party, issueDate: '2026-11-06', items: [{ itemId: productId, quantity: '2' }] });
    expect(await movementsOf(earlier.id)).toMatchObject([{ kind: 'sale_output', today: true }]);
    expect(await margins('2026-11-06')).toEqual({ shown: [6_000, 6_000], notice: false });
    expect(await margins(todayInCompany), 'o dia da baixa não recebe o custo de outra venda').toEqual(today);

    await sales.cancel(salesCtx(), waiting.id, { reason: 'Desistência SINTETICO' });
    expect(await margins('2026-11-05')).toEqual({ shown: [null, null], notice: false });
    expect(await margins(todayInCompany)).toEqual(today);
  }, 90_000);

  it('o relatório de vendas e os indicadores avisam só no mês em que a venda nascida de orçamento do caixa mudou o faturamento, e quanto', async () => {
    const productId = await createCatalogProduct(admin, A, { name: 'Aviso REV4', salePrice: '12.50' });
    await post({ kind: 'purchase_receipt', productId, lotId: null, qtyMilli: 100_000, valueCents: 10_000 });
    for (const [day, quantity] of [['2026-08-03', '1'], ['2026-08-31', '2'], ['2026-09-01', '4']] as const) await vendaAntiga([[productId, quantity]], day);
    await sales.create(salesCtx(), { kind: 'venda', idempotencyKey: `comum-rev4-${randomUUID()}`, partyId: party, issueDate: '2026-07-10', items: [{ itemId: productId, quantity: '1' }] });
    const cancelled = await vendaAntiga([[productId, '1']], '2026-06-05');
    await sales.cancel(salesCtx(), cancelled.id, { reason: 'Desistência SINTETICO' });
    const open = (report: unknown, from: string, to: string, ownOnly = false) => runReport(report as AnyLibraryReport, reportScopeOf({ ...A, actorId: 'outro-vendedor', memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: new Date(),
      access: { profileId: 'teste', profileName: 'Teste SINTETICO', isOwner: !ownOnly, grants: ownOnly ? [{ resource: 'sales', actions: ['view'], ownOnly: true }] : [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } }),
    { preset: 'personalizado', from, to }, { executor: postgresReportReadExecutor(database) });
    for (const report of [salesReport, kpisReport]) {
      const { notices } = await open(report, '2026-06-01', '2026-09-30');
      expect(notices?.[0]).toEqual(expect.stringMatching(/orçamento do caixa agora contam no canal Vendas.*R\$\s37,50 em agosto de 2026 \(2 vendas\); R\$\s50,00 em setembro de 2026 \(1 venda\).*maior do que em relatórios já baixados/u));
      // PEND-330: os indicadores também dizem o que ficou fora da margem (as vendas sem baixa).
      expect(notices?.slice(1)).toEqual(report === kpisReport ? [expect.stringMatching(/R\$\s87,50 vendidos \(87,50\s?% do faturamento líquido\) ficaram de fora/u)] : []);
      for (const [from, to] of [['2026-07-01', '2026-07-31'], ['2026-06-01', '2026-06-30']] as const) expect(await open(report, from, to), from).not.toHaveProperty('notices');
    }
    expect((await open(salesReport, '2026-08-01', '2026-08-31')).totals).toMatchObject({ faturamentoVendasCents: 3_750 });
    expect(await open(salesReport, '2026-08-01', '2026-08-31', true), 'venda de outra pessoa não aparece nem no aviso').not.toHaveProperty('notices');
  }, 60_000);

  it('a nota sai pela própria venda, uma vez, sem mexer no estoque nem nos títulos; e a venda entra na lista de impostos não cobrados', async () => {
    const productId = await produto('Nota REV4');
    const old = await vendaAntiga([[productId, '2']], '2026-12-15');
    const taxes = new UncollectedTaxesService<DatabaseTransaction>(postgresUncollectedTaxesBackend(database, postgresSalesStore(database), createLedgerReceivablesAdapter(database)),
      { price: async () => ({ taxesOnTopCents: 100, taxes: { cbsCents: 0, ibsCents: 0, otherOnTopCents: 100 }, block: null }) });
    const waiting = await taxes.preview(A, null);
    expect(waiting.items.find((item) => item.saleId === old.id)).toMatchObject({ chargedCents: 1_000, differenceCents: 100, noteIssued: false });

    const found = await admin.query<{ id: string }>('SELECT id::text AS id FROM public.company_establishments WHERE company_id = $1 LIMIT 1', [A.companyId]);
    const establishmentId = found.rows[0]?.id ?? (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type, 9_001);
    const composer = fakeComposer();
    const issuance = new FiscalIssuanceService({ backend: postgresFiscalIssuanceBackend(database), origins: createSaleOriginReader(postgresFiscalOriginSources(database)), composer,
      calculations: new PostgresTaxCalculationRepository(), providers: fakeResolver(provider), quota: fakeQuota(), clock: { now: () => new Date('2026-12-16T15:00:00.000Z') } });
    const issue = (type: 'nfe' | 'nfce') => issuance.issue({ ...A, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined }, { origin: { kind: 'venda', id: old.id }, type, establishmentId,
      previewHash: composer.previewHash(), idempotencyKey: `nota-rev4-${randomUUID()}` });
    const titles = () => rows('SELECT to_jsonb(d) AS row FROM public.fin_documents AS d WHERE d.company_id = $1 ORDER BY d.id', [A.companyId]);
    const before = [await stockOf(productId), await movementsOf(old.id), await titles()];
    const results = await Promise.allSettled([issue('nfe'), issue('nfce')]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: expect.stringMatching(/^FISCAL_(?:DOCUMENT_ALREADY_ISSUED|RETRY_SUPERSEDED)$/u) });
    await expect(issue('nfe')).rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED' });
    expect([await stockOf(productId), await movementsOf(old.id), await titles()]).toEqual(before);
    await complete(await itemOf(old.id));
    expect(await stockOf(productId), 'a baixa continua sendo uma só').toBe('8.000');

    await taxes.charge(salesCtx(), { previewHash: waiting.previewHash, after: null, saleIds: [old.id], dueDate: '2027-01-15' });
    expect((await taxes.preview(A, null)).items.map((item) => item.saleId)).not.toContain(old.id);
  }, 60_000);
});
