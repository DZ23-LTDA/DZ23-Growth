import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { FiscalAccountingRecorder, postgresEstablishmentTimeZones } from '../api/src/accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalReturnService, postgresFiscalReturnBackend, returnFinanceEffects, withFiscalReturns } from '../api/src/fiscal/events/returns/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { CancelledReturnsService, postgresCancelledReturnsBackend, postgresFiscalFinanceContract, withSettlementEffects } from '../api/src/fiscal/settlement/index.js';
import { PostgresPriceCompositionRepository } from '../api/src/fiscal/price-composition/composition.repository.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { VENDAS_ITENS_DATASET } from '../api/src/reports/builder/datasets/vendas-itens.dataset.js';
import { runDefinition } from '../api/src/reports/builder/run-definition.js';
import { postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { cmvBySaleDay } from '../api/src/reports/library/cmv.reader.js';
import { cmvReport } from '../api/src/reports/library/cmv.report.js';
import { postgresGoodsMargin } from '../api/src/reports/library/goods-margin.reader.js';
import { createKpisReport, kpiSourceFailure, kpisReport, postgresKpiSources } from '../api/src/reports/library/kpis.report.js';
import { salesReport } from '../api/src/reports/library/sales.report.js';
import { REPORT_CHECKS } from '../api/src/reports/reconciliation/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { legacyCmvBySaleDay, legacySoldItemRows } from './helpers/f6-fix-perf-2-legado.js';
import { abrirTurno, apagarClientes, espelhoDe, gravarClientes, gravarVendas } from './helpers/f6-vendas-em-massa.js';
import { cancelRegistered } from './helpers/fiscal-cancellation-fakes.js';
import { operationFor, profileFor } from './helpers/fiscal-cenarios.js';
import { FakeFiscalProvider, authorizedOutcome, fakeComposer, fakeOrigins, fakeQuota, fakeResolver } from './helpers/fiscal-issuance-fakes.js';
import { NFE_MODEL_CAPABILITIES } from './helpers/fiscal-return-harness.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteSalesDocumentsOfTenant } from './helpers/sales-documents-cleanup.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { EmittedReturnOriginals } from '../api/src/fiscal/events/returns/index.js';
import type { FiscalActorContext } from '../api/src/fiscal/issuance/index.js';
import type { FiscalPreview } from '../api/src/fiscal/tax-engine/preview.service.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { AnyLibraryReport } from '../api/src/reports/engine/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';
import type { VendaCaixa, VendaVendas } from './helpers/f6-vendas-em-massa.js';

/*
 * FIX-REV-A (achados M3, B2, B6 e a parte "indicador não some" do A2), no Postgres real. A devolução sai pelo código de produção: nota
 * original → nota de devolução autorizada → lançamento no financeiro (abatimento do título aberto; o que passa vira crédito do cliente).
 * O provedor e o cálculo do imposto são dublês (cada nota vale R$ 100,00). Dados SINTETICO, apagados no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const TZ = 'America/Sao_Paulo';
const NOW = new Date('2027-01-04T15:00:00.000Z');
const DECEMBER = { from: '2026-12-01', to: '2026-12-31' } as const;
const NOVEMBER = { from: '2026-11-01', to: '2026-11-30' } as const;
const NOTE = 10_000;
const access = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({ profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
const OWNER = access([], true);
const FULL = access([{ resource: 'sales', actions: ['view'], ownOnly: false }, { resource: 'pos', actions: ['view'], ownOnly: false }]);
const OWN = access([{ resource: 'sales', actions: ['view'], ownOnly: true }, { resource: 'pos', actions: ['view'], ownOnly: true }]);
const SALES_ONLY = access([{ resource: 'sales', actions: ['view'], ownOnly: false }]);

describeWithDatabase('FIX-REV-A: devolução de venda no faturamento líquido, no ticket e na margem', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const stock = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-31' });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let establishmentId = '';
  let unit = '';
  let product = '';
  let location = '';
  let keys = 0;
  let outflow = '';
  let returned = '';
  let credited = '';
  let payCredit: (noteId: string, cents: number) => Promise<void>;
  let cancelNote: (documentId: string) => Promise<string>;
  /** Cancela a nota sem mexer no financeiro: como ficaram as canceladas antes de o cancelamento desfazer o efeito. */
  let cancelOnlyNote: (documentId: string) => Promise<string>;
  let routine: CancelledReturnsService<DatabaseTransaction>;
  let olderReturn = '';
  /** Venda, nota e devolução avulsas, para os casos de um dia só. */
  let lab: { venda: (id: string, number: number, day: string, cents: number, owner: string) => VendaVendas; note: (link: { kind: 'venda'; sale: string }) => Promise<string>; giveBack: (original: string, on: string) => Promise<string> };
  /** R27-B6: venda com imposto somado por fora, a nota dela e a devolução inteira; devolve a nota de devolução. */
  let soldWithTaxesAndReturned: () => Promise<string>;
  /** PEND-218: um dia com mercadoria, serviço, frete, peça vendida em ordem de serviço, ordem ainda não faturada, item sem custo e devolução com frete na nota. */
  let mixedDay: (day: string) => Promise<void>;
  const party = { ana: randomUUID(), bia: randomUUID() };
  const seller = randomUUID();
  const sold: Record<'aberta' | 'novembro' | 'cancelada', string> = { aberta: randomUUID(), novembro: randomUUID(), cancelada: randomUUID() };

  const open = <R extends AnyLibraryReport>(report: R, period: { from: string; to: string }, query: Record<string, string> = {}, viewer: { access?: EffectiveAccess; actorId?: string; units?: string[]; company?: EstoqueScope } = {}) =>
    runReport(report, reportScopeOf({ ...(viewer.company ?? A), actorId: viewer.actorId ?? 'u-dono', access: viewer.access ?? OWNER, memberBusinessUnitIds: viewer.units ?? [], timeZone: TZ, now: NOW }),
      { preset: 'personalizado', ...period, ...query }, { executor: postgresReportReadExecutor(database), now: () => NOW });
  /** Os totais refeitos da fonte bruta pela conferência diária. */
  const raw = (key: string, period: { from: string; to: string }) => database.withTenantScope({ ...A, businessUnitIds: [unit] }, (tx) =>
    REPORT_CHECKS.find((check) => check.reportKey === key)!.variants[0]!.read(tx, { ...A, timeZone: TZ, today: '2027-01-04', ...period }));

  async function untriggered(table: string, statement: string, values: unknown[]): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      await admin.query("SELECT set_config('dz23.business_unit_ids', $1, true)", [unit]);
      await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query(statement, values);
      await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  /** Movimento de estoque pelo razão real, com o evento contábil, os dois datados no dia pedido. */
  async function move(day: string, request: Pick<StockMovementRequest, 'kind' | 'qtyMilli'> & Partial<StockMovementRequest>): Promise<string> {
    const [movement] = await database.withTenantScope(A, (tx) => stock.post(tx, A, 'teste', [{ productId: product, locationId: location, lotId: null, origin: { kind: 'venda', id: randomUUID() },
      effectKey: `fix-rev-a:${keys += 1}`, reason: 'SINTETICO', ...request } as StockMovementRequest]));
    const at = `${day}T15:00:00Z`;
    await untriggered('inventory_stock_movements', 'UPDATE public.inventory_stock_movements SET created_at = $2 WHERE id = $1', [movement!.id, at]);
    await untriggered('accounting_events', `UPDATE public.accounting_events SET occurred_on = $2::text::date, competence = left($2::text, 7), recorded_at = $3
      WHERE tenant_id = $4 AND source_domain = 'inventory' AND payload::text LIKE '%' || $1 || '%'`, [movement!.id, day, at, tenantId]);
    return movement!.id;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'reva-dev', 2);
    ({ tenantId } = created);
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    unit = await createBusinessUnit(admin, A, 'U1');
    establishmentId = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '12345678000195', $3, 'teste') RETURNING id::text AS id`, [tenantId, A.companyId, TZ])).rows[0]!.id;
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    await gravarClientes(admin, A, [party.ana, party.bia]);
    await adminCompanyScope(admin, A);
    await admin.query("INSERT INTO public.salespeople (id, tenant_id, company_id, name, active, created_by) VALUES ($1, $2, $3, 'Vendedora SINTETICO', true, 'teste')", [seller, tenantId, A.companyId]);
    product = await createCatalogProduct(admin, A, { name: 'Mesa' });
    location = (await database.withTenantScope(A, (tx) => stock.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;

    // Vendas: R$ 500,00 e R$ 300,00 (cancelada depois) em dezembro, R$ 400,00 em novembro. Caixa: R$ 250,00 em 06/12 e R$ 80,00 sem internet em 30/11.
    const turno = { terminal: randomUUID(), register: randomUUID() };
    await abrirTurno(admin, A, turno, { unit, owner: 'u-bruno', operator: 'Bruno SINTETICO' });
    const venda = (id: string, number: number, day: string, cents: number, owner: string, status = 'confirmada'): VendaVendas => ({ id, number, status, party_id: party.ana, salesperson_id: seller, issue_date: day, origin: 'manual', owner_id: owner,
      lines: [{ id: randomUUID(), item_id: product, description: 'Mesa SINTETICO', line_cents: cents, allocated_cents: 0 }] });
    const caixa = (day: string, cents: number): VendaCaixa => ({ id: randomUUID(), register_id: turno.register, terminal_id: turno.terminal, business_unit_id: unit, client_id: party.bia, status: 'concluida', discount_cents: 0, total_cents: cents,
      created_at: `${day}T15:00:00Z`, business_date: day, lines: [{ id: randomUUID(), product_id: product, name: 'Mesa SINTETICO', quantity: '1.000', unit_price_cents: cents, discount_cents: 0, created_at: `${day}T15:00:00Z` }] });
    const pos = { dezembro: caixa('2026-12-06', 25_000), semInternet: caixa('2026-11-30', 8_000) };
    const mirrors = [pos.dezembro, pos.semInternet].map((sale, index) => espelhoDe(A, sale, { id: randomUUID(), number: 10 + index, party: party.bia, item: product }));
    await gravarVendas(admin, A, { caixa: [pos.dezembro, pos.semInternet], vendas: [venda(sold.aberta, 1, '2026-12-05', 50_000, 'u-ana'), venda(sold.cancelada, 2, '2026-12-07', 30_000, 'u-ana', 'cancelada'),
      venda(sold.novembro, 3, '2026-11-10', 40_000, 'u-bruno'), ...mirrors] }, [unit]);

    // Custo: R$ 100,00 por mesa. A venda sem internet de 30/11 só chega ao estoque em 02/12.
    await move('2026-11-01', { kind: 'purchase_receipt', qtyMilli: 100_000, valueCents: 1_000_000 });
    outflow = await move('2026-12-05', { kind: 'sale_output', qtyMilli: 2_000 });
    await move('2026-12-06', { kind: 'pos_sale', qtyMilli: 1_000, posSaleId: pos.dezembro.id });
    await move('2026-12-02', { kind: 'pos_sale', qtyMilli: 1_000, posSaleId: pos.semInternet.id });

    // Títulos: o da venda de dezembro está aberto; os outros não têm título aberto (a devolução vira crédito do cliente).
    const audit = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const record = (event: Parameters<AuditTrailService['recordInTransaction']>[1], tx: DatabaseTransaction, actor: FinanceActor) =>
      audit.recordInTransaction({ id: 'req-fix-rev-a', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest, { ...event, actorId: actor.actorId }, tx);
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: record }));
    await database.withTenantScope(A, (tx) => ledger.createDocument(tx, { actorId: 'sistema:venda', access: 'system', via: 'venda' }, A, { direction: 'receber', description: 'Venda SINTETICO', competenceDate: '2026-12-05', origin: 'venda',
      originRef: sold.aberta, ownerId: 'u-ana', allocations: [{ categoryId: defaultCategoryId(A, 'servicos'), amountCents: 50_000 }], installments: [{ dueDate: '2027-01-10', amountCents: 50_000 }], idempotencyKey: `venda-${sold.aberta}` }));

    // Notas: a original de cada venda e as devoluções, pelo código de produção.
    const contract = postgresFiscalFinanceContract({ audit: record, calculations: { get: async () => null } });
    let day = '2026-12-10';
    let seq = 0;
    const clock = { now: () => new Date(`${day}T15:00:00.000Z`) };
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type, ++seq, { authorizedAt: `${day}T15:00:01.000Z` });
    provider.cancelScript = (_reference, type) => cancelRegistered(type, 1, { registeredAt: '2026-12-15T16:00:00.000Z' });
    const base = provider.capabilities();
    provider.capabilities = () => ({ ...base, byModel: { ...base.byModel, nfe: NFE_MODEL_CAPABILITIES } });
    // JUNCAO-F6-R27: a trava da Reforma lê o regime no insumo do cálculo, que a prévia e o compositor reais sempre devolvem. A devolução de
    // 03/01/2027 é de nota de 2026: sai pela liberação publicada (R-27-35), sem trocar a trava.
    const emitter = { profile: profileFor(establishmentId) };
    const plain = fakeComposer();
    // Nota de 100,00 (IPI de 5,00 dentro) mais 8,61 de CBS e IBS: o cliente paga 108,61.
    let taxed = false;
    const withTaxes = (row: Awaited<ReturnType<typeof plain.compose>>): typeof row => {
      const line = (taxKind: string, amountCents: number) => ({ taxKind, cst: '00', baseCents: 9_500, ratePpm: 1_000, amountCents, ruleId: 'regra-sintetico', ruleVersion: 1, informative: false, withheld: false });
      return { ...row, totals: { documentCents: NOTE, withheldCents: 0, expectedNetCents: NOTE + 861, payableCents: NOTE + 861 }, calculation: { ...row.calculation, totalCents: 1_361,
        result: { items: [{ itemId: '1', taxes: [line('ipi', 500), line('cbs', 852), line('ibs_uf', 9)] }], totals: { ipi: { amountCents: 500 }, cbs: { amountCents: 852 }, ibs_uf: { amountCents: 9 } } } } } as typeof row;
    };
    const composer: typeof plain = { ...plain, compose: async (tx, input) => {
      const plainly = await plain.compose(tx, input);
      const composed = taxed ? withTaxes(plainly) : plainly;
      return { ...composed, calculation: { ...composed.calculation, input: { ...(composed.calculation.input as object), emitter } } };
    } };
    const documents = postgresFiscalIssuanceBackend(database);
    const backend = postgresFiscalReturnBackend(database);
    const providers = fakeResolver(provider);
    const routing = withFiscalReturns({ origins: fakeOrigins(), composer }, backend, { establishment: async () => null });
    const calculations = new PostgresTaxCalculationRepository();
    const accounting = new FiscalAccountingRecorder({ calculations, timeZones: postgresEstablishmentTimeZones });
    const issuance = new FiscalIssuanceService({ backend: documents, origins: routing.origins, composer: routing.composer, calculations, providers, quota: fakeQuota(), clock,
      returnEffects: returnFinanceEffects(contract.returns), accounting });
    const actor: FiscalActorContext = { ...A, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    // O cancelamento com as mesmas peças do app: evento contábil estornado e efeitos no financeiro, na transação da nota.
    const cancellation = new FiscalCancellationService({ backend: documents, providers, clock: { now: () => new Date('2026-12-15T15:30:00.000Z') }, accounting: withSettlementEffects(accounting, contract.settlement) });
    const cancelWith = (service: FiscalCancellationService) => async (documentId: string) => {
      const { previewHash } = await service.preview(actor, documentId);
      return (await service.cancel(actor, documentId, { justification: 'Devolução SINTETICO emitida por engano', previewHash, idempotencyKey: `cancelamento-${randomUUID()}` })).status;
    };
    cancelNote = cancelWith(cancellation);
    cancelOnlyNote = cancelWith(new FiscalCancellationService({ backend: documents, providers, clock: { now: () => new Date('2026-12-15T15:30:00.000Z') }, accounting }));
    routine = new CancelledReturnsService(postgresCancelledReturnsBackend(database, contract.cancellations));
    const originals: EmittedReturnOriginals = {
      async load(tx, asked, documentId) {
        const row = (await documents.repository.findById(tx, asked, documentId))!;
        return { row, original: { source: 'emitida', documentId: row.id, receivedId: null, model: 'nfe', accessKey: row.accessKey!, establishmentId, factDate: '2026-12-10', ownerUserId: 'dono-1', recipientPartyId: null,
          recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false }, counterpart: null, header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
          items: [{ itemId: '1', description: 'Mesa SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: '000001', indOp: null, quantity: '5', unitCents: 2_000, discountCents: 0, grossCents: 10_000 }] } };
      },
    };
    const drafts = {
      establishment: async () => ({ id: establishmentId, timeZone: TZ, uf: 'SP', cityIbge: '3550308' }),
      operationRules: async () => [operationFor({ id: randomUUID(), name: 'Devolução SINTETICO', purpose: 'devolucao', cfopInternal: '1202', cfopInterstate: '2202', cfopExport: null })],
    } as unknown as ConstructorParameters<typeof FiscalReturnService>[0]['drafts'];
    const returns = new FiscalReturnService({ backend, documents, originals, drafts, issuance, providers, clock,
      preview: { preview: async () => ({ previewHash: composer.previewHash(), input: { emitter }, result: { items: [] } }) as unknown as FiscalPreview } });
    const note = async (link: { kind: 'venda' | 'pdv'; sale: string; pos?: string } | null): Promise<string> => {
      const { document } = await issuance.issue(actor, { origin: { kind: 'manual', id: randomUUID() }, type: 'nfe', establishmentId, previewHash: composer.previewHash(), idempotencyKey: `original-${randomUUID()}` });
      if (link) await admin.query(`INSERT INTO public.fiscal_document_origins (tenant_id, company_id, fiscal_document_id, origin_kind, origin_id, sales_document_id, pos_sale_id, total_cents, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'teste')`, [tenantId, A.companyId, document.id, link.kind, link.pos ?? link.sale, link.sale, link.pos ?? null, NOTE]);
      return document.id;
    };
    const giveBack = async (original: string, on: string, quantity = '1') => {
      day = on;
      const { document } = await returns.issue(actor, { source: 'emitida', documentId: original }, { lines: [{ itemId: '1', quantity }], previewHash: composer.previewHash(), idempotencyKey: `devolucao-${randomUUID()}` });
      day = '2026-12-10';
      return document.id;
    };
    lab = { venda, note, giveBack };
    soldWithTaxesAndReturned = async () => {
      const id = randomUUID();
      const sale = venda(id, 40, '2026-12-11', 9_500, 'u-ana');
      await gravarVendas(admin, A, { vendas: [sale] }, [unit]);
      await untriggered('sales_documents', "UPDATE public.sales_documents SET price_tax_mode = 'sem', taxes_on_top_cents = 1361, total = total + 13.61 WHERE id = $1", [id]);
      // A conta gravada junto da venda, como a venda real grava: 95,00 sem imposto, 8,61 de CBS e IBS e 5,00 de IPI.
      await database.withTenantScope(A, (tx) => new PostgresPriceCompositionRepository().record(tx, A, { kind: 'venda', id }, { mode: 'sem', factDate: '2026-12-11', knownAt: NOW, establishmentId, compositionHash: 'a'.repeat(64),
        engineVersion: 'fiscal-engine:v2', rules: [{ id: 'nacional.cbs.SINTETICO', version: 1 }], input: { SINTETICO: true }, createdBy: 'teste', lines: [{ lineIndex: 0, itemId: sale.lines[0]!.id, documentModel: 'nfe', agreedCents: 9_500,
          net: { productCents: 9_500, discountCents: 0, freightCents: 0, insuranceCents: 0, otherCents: 0, totalCents: 9_500 }, taxes: { cbsCents: 853, ibsUfCents: 4, ibsMunCents: 4 }, adjusted: [], payableCents: 10_861, unadjustedCents: 0,
          otherOnTop: [{ taxKind: 'ipi', amountCents: 500 }] }] }));
      const parts = await database.withTenantScope(A, async (tx) => {
        const setup = new DrizzleFinanceSetupRepository();
        return [{ categoryId: defaultCategoryId(A, 'servicos'), amountCents: 9_500 }, { categoryId: (await setup.ensureSystemCategory(tx, A, 'cbs_ibs_cobrados')).id, amountCents: 861 },
          { categoryId: (await setup.ensureSystemCategory(tx, A, 'ipi_st_cobrados')).id, amountCents: 500 }];
      });
      await database.withTenantScope(A, (tx) => ledger.createDocument(tx, { actorId: 'sistema:venda', access: 'system', via: 'venda' }, A, { direction: 'receber', description: 'Venda com imposto SINTETICO', competenceDate: '2026-12-11', origin: 'venda',
        originRef: id, ownerId: 'u-ana', allocations: parts, installments: [{ dueDate: '2027-01-20', amountCents: NOTE + 861 }], idempotencyKey: `venda-${id}` }));
      taxed = true;
      try {
        return await giveBack(await note({ kind: 'venda', sale: id }), '2026-12-15', '5');
      } finally {
        taxed = false;
      }
    };
    mixedDay = async (on) => {
      const service = await createCatalogProduct(admin, A, { name: 'Montagem', type: 'servico' });
      const id = randomUUID();
      const line = (item: string, cents: number, allocated: number) => ({ id: randomUUID(), item_id: item, description: 'Item SINTETICO', line_cents: cents, allocated_cents: allocated });
      // Vendas: 1.000,00 de produto e 500,00 de serviço, com 150,00 de desconto, 30,00 de frete e 20,00 de outros custos.
      const mixed = { ...venda(id, 50, on, 0, 'u-ana'), freight_cents: 3_000, other_cents: 2_000, lines: [line(product, 100_000, 10_000), line(service, 50_000, 5_000)] };
      // Caixa: 100,00 de produto e 50,00 de serviço, com 10,00 de desconto na venda (6,67 e 3,33).
      const till = { ...caixa(on, 14_000), discount_cents: 1_000, lines: [[product, 10_000], [service, 5_000]].map(([item, cents]) => ({ id: randomUUID(), product_id: String(item), name: 'Item SINTETICO', quantity: '1.000',
        unit_price_cents: Number(cents), discount_cents: 0, created_at: `${on}T15:00:00Z` })) };
      await gravarVendas(admin, A, { caixa: [till], vendas: [mixed] }, [unit]);
      await move(on, { kind: 'sale_output', qtyMilli: 5_000 });
      // Ordem de serviço faturada: uma peça de 1.000,00 com custo de 600,00. Outra ordem, ainda não faturada, usou 100,00. A cadeira de 200,00 não tem custo lançado.
      const [billed, open, sale] = [randomUUID(), randomUUID(), randomUUID()];
      await adminCompanyScope(admin, A);
      for (const [index, order] of [billed, open].entries()) {
        await admin.query(`INSERT INTO public.service_orders (id, tenant_id, company_id, number, sequence_number, customer_party_id, reported_issue, created_by) VALUES ($1, $2, $3, $4, $5, $6, 'Defeito SINTETICO', 'teste')`,
          [order, A.tenantId, A.companyId, `OS-00005${index}`, 50 + index, party.ana]);
      }
      const chair = await createCatalogProduct(admin, A, { name: 'Cadeira' });
      await gravarVendas(admin, A, { caixa: [], vendas: [{ ...venda(sale, 51, on, 0, 'u-ana'), lines: [line(product, 100_000, 0)] }, { ...venda(randomUUID(), 52, on, 0, 'u-ana'), lines: [line(chair, 20_000, 0)] }] }, [unit]);
      await untriggered('sales_documents', "UPDATE public.sales_documents SET origin = 'ordem_servico', service_order_id = $2 WHERE id = $1", [sale, billed]);
      for (const [order, qty, cost] of [[billed, 6, 60_000], [open, 1, 10_000]] as const) {
        const movement = await move(on, { kind: 'service_order_consume', qtyMilli: qty * 1_000, origin: { kind: 'ordem_servico', id: order } as never });
        const item = randomUUID();
        await untriggered('service_order_items', `INSERT INTO public.service_order_items (id, tenant_id, company_id, service_order_id, position, kind, product_id, description, qty, unit_price_cents, total_cents, location_id, created_by)
          VALUES ($1, $2, $3, $4, 0, 'peca', $5, 'Mesa SINTETICO', $6, 0, 0, $7, 'teste')`, [item, A.tenantId, A.companyId, order, product, qty, location]);
        await untriggered('service_order_part_movements', `INSERT INTO public.service_order_part_movements (tenant_id, company_id, service_order_id, item_id, movement_id, product_id, kind, qty, value_cents, created_by)
          VALUES ($1, $2, $3, $4, $5, $6, 'consumo', $7, $8, 'teste')`, [A.tenantId, A.companyId, order, item, movement, product, qty, cost]);
      }
      const back = await giveBack(await note({ kind: 'venda', sale: id }), on);
      await untriggered('fiscal_tax_calculations', `UPDATE public.fiscal_tax_calculations SET result = result || '{"items":[{"itemId":"1","allocated":{"freightCents":1500,"insuranceCents":0,"otherCents":500,"discountCents":0},"taxes":[]}]}'::jsonb
        WHERE id = (SELECT calculation_id FROM public.fiscal_documents WHERE id = $1)`, [back]);
    };
    const aberta = await note({ kind: 'venda', sale: sold.aberta });
    returned = await giveBack(aberta, '2026-12-15');
    olderReturn = await giveBack(aberta, '2026-12-20');
    await giveBack(aberta, '2027-01-03');
    credited = await giveBack(await note({ kind: 'venda', sale: sold.novembro }), '2026-12-20');
    payCredit = async (noteId, cents) => {
      // A conta padrão abre no dia em que o banco de teste foi criado; aqui o pagamento é de 22/12/2026.
      await untriggered('fin_bank_accounts', "UPDATE public.fin_bank_accounts SET opening_date = '2026-01-01' WHERE tenant_id = $1", [tenantId]);
      const { rows } = await admin.query<{ id: string }>("SELECT i.id::text AS id FROM public.fin_installments AS i JOIN public.fin_documents AS d ON d.id = i.document_id WHERE d.origin = 'nota_fiscal' AND d.origin_ref = $1", [noteId]);
      await database.withTenantScope(A, (tx) => ledger.settle(tx, { actorId: 'dono-1', access: OWNER, via: 'api' }, A, { installmentId: rows[0]!.id, paidOn: '2026-12-22', bankAccountId: defaultBankAccountId(A), method: 'pix', principalCents: cents,
        fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `credito-${randomUUID()}` }));
    };
    await giveBack(await note({ kind: 'venda', sale: sold.cancelada }), '2026-12-21');
    await giveBack(await note({ kind: 'pdv', sale: mirrors[0]!.id, pos: pos.dezembro.id }), '2026-12-22');
    await giveBack(await note(null), '2026-12-23');
  }, 300_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    if (tenantId) {
      const tables = ['fiscal_price_composition_lines', 'fiscal_price_compositions', 'fin_late_facts', 'accounting_events', 'fiscal_return_requests', 'fiscal_document_events', 'fiscal_document_origins', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'service_order_part_movements', 'service_order_items'];
      await admin.query('BEGIN');
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of tables) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
      for (const table of tables) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      await adminCompanyScope(admin, A);
      await deleteSalesDocumentsOfTenant(admin, tenantId, { extraStatements: [['ALTER TABLE public.service_orders DISABLE TRIGGER USER', []], ['DELETE FROM public.service_orders WHERE tenant_id = $1', [tenantId]],
        ['ALTER TABLE public.service_orders ENABLE TRIGGER USER', []]] });
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      await apagarClientes(admin, A);
    }
    await database?.shutdown();
    await admin.end();
  }, 300_000);

  // Dezembro: bruto 50.000 + 25.000; devoluções 2 × 10.000 (venda aberta) + 10.000 (venda de novembro) + 10.000 (caixa) = 40.000.
  it('M3: bruto, devoluções no dia do lançamento e líquido; ticket pelo líquido; conferido com as notas', async () => {
    const result = await open(salesReport, DECEMBER);
    expect(result.totals).toMatchObject({ faturamentoCents: 75_000, vendas: 2, devolucoesCents: 40_000, faturamentoLiquidoCents: 35_000, ticketMedioCents: 17_500, faturamentoVendasCents: 50_000, faturamentoPdvCents: 25_000 });
    expect(result.rows).toEqual([
      { chave: 'vendas', rotulo: 'Vendas', canal: 'vendas', vendas: 1, faturamentoCents: 50_000, devolucoesCents: 30_000, faturamentoLiquidoCents: 20_000 },
      { chave: 'pdv', rotulo: 'PDV (caixa)', canal: 'pdv', vendas: 1, faturamentoCents: 25_000, devolucoesCents: 10_000, faturamentoLiquidoCents: 15_000 },
    ]);
    expect(result.reconciliation.find((line) => line.label.startsWith('Devoluções'))).toMatchObject({ reportCents: 40_000, sourceCents: 40_000, differenceCents: 0 });
    for (const line of result.reconciliation) expect(line.differenceCents, line.label).toBe(0);
    expect(result.limitations.join(' ')).toMatch(/ticket médio usa o líquido/u);
    expect((await open(salesReport, NOVEMBER)).totals).toMatchObject({ faturamentoCents: 48_000, devolucoesCents: 0, faturamentoLiquidoCents: 48_000 });
    expect((await open(salesReport, { from: '2027-01-01', to: '2027-01-03' })).totals).toMatchObject({ faturamentoCents: 0, vendas: 0, devolucoesCents: NOTE, faturamentoLiquidoCents: -NOTE, ticketMedioCents: null });
  });

  it('M3: a mesma base da DRE: as linhas do razão por competência das notas somam as devoluções, mais as de venda cancelada e as sem venda', async () => {
    const [row] = (await admin.query<{ cents: string }>(`SELECT (-SUM(e.amount_cents))::text AS cents FROM public.fin_ledger_entries AS e JOIN public.fin_documents AS d ON d.id = e.document_id
      LEFT JOIN public.fin_settlements AS s ON s.id = e.settlement_id
      WHERE e.tenant_id = $1 AND e.basis = 'competencia' AND e.entry_date BETWEEN '2026-12-01' AND '2026-12-31' AND (s.source = 'devolucao' OR d.origin = 'nota_fiscal')`, [tenantId])).rows;
    expect(Number(row!.cents)).toBe(60_000);
  });

  it('M3: por dia, mês, vendedor, cliente e item', async () => {
    const rows = async (agruparPor: string) => (await open(salesReport, DECEMBER, { agruparPor })).rows.map((row) => [row.chave, row.rotulo, row.vendas, row.faturamentoCents, row.devolucoesCents, row.faturamentoLiquidoCents]);
    expect(new Set(await rows('dia'))).toEqual(new Set([
      ['2026-12-05', '05/12/2026', 1, 50_000, 0, 50_000], ['2026-12-06', '06/12/2026', 1, 25_000, 0, 25_000], ['2026-12-15', '15/12/2026', 0, 0, 10_000, -10_000],
      ['2026-12-20', '20/12/2026', 0, 0, 20_000, -20_000], ['2026-12-22', '22/12/2026', 0, 0, 10_000, -10_000],
    ]));
    expect(await rows('mes')).toEqual([['2026-12', 'dezembro de 2026', 2, 75_000, 40_000, 35_000]]);
    expect(await rows('vendedor')).toEqual([[`vendas:${seller}`, 'Vendedora SINTETICO', 1, 50_000, 30_000, 20_000], ['pdv:u-bruno', 'Bruno SINTETICO', 1, 25_000, 10_000, 15_000]]);
    expect(await rows('cliente')).toEqual([[`vendas:${party.ana}`, 'Cliente A SINTETICO', 1, 50_000, 30_000, 20_000], [`pdv:${party.bia}`, 'Cliente B SINTETICO', 1, 25_000, 10_000, 15_000]]);
    const byItem = await open(salesReport, DECEMBER, { agruparPor: 'item' });
    expect(byItem.rows.every((row) => row.devolucoesCents === null && row.faturamentoLiquidoCents === null)).toBe(true);
    expect(byItem.totals).toMatchObject({ devolucoesCents: 40_000, faturamentoLiquidoCents: 35_000 });
    expect(byItem.limitations.join(' ')).toMatch(/Por item, as devoluções aparecem só no total/u);
  });

  it('M3: canal, unidade, "só os seus" e empresa recortam a devolução como recortam a venda', async () => {
    const totals = async (query: Record<string, string>, viewer: Parameters<typeof open>[3]) => {
      const { faturamentoCents, devolucoesCents } = (await open(salesReport, DECEMBER, query, viewer)).totals;
      return [faturamentoCents, devolucoesCents];
    };
    expect(await totals({ canal: 'vendas' }, {})).toEqual([50_000, 30_000]);
    expect(await totals({ canal: 'pdv' }, {})).toEqual([25_000, 10_000]);
    expect(await totals({}, { access: FULL, units: [unit] })).toEqual([75_000, 40_000]);
    // Sem a unidade do caixa, a venda e a devolução dela somem juntas (e a devolução não vira do canal Vendas).
    expect(await totals({}, { access: FULL, units: [] })).toEqual([50_000, 30_000]);
    expect(await totals({}, { access: SALES_ONLY })).toEqual([50_000, 30_000]);
    expect(await totals({}, { access: OWN, actorId: 'u-ana', units: [unit] })).toEqual([50_000, 20_000]);
    expect(await totals({}, { access: OWN, actorId: 'u-bruno', units: [unit] })).toEqual([25_000, 20_000]);
    expect(await totals({}, { company: B })).toEqual([0, 0]);
  });

  it('M3 e B2: margem pelo líquido, com o custo da venda do caixa no dia da venda', async () => {
    // Dezembro: líquido 35.000; custo 20.000 (2 mesas) + 10.000 (caixa de 06/12). A venda de 30/11 fica com o custo em novembro.
    expect((await open(kpisReport, DECEMBER)).totals).toMatchObject({ ticket_medio: 17_500, margem_bruta_gerencial_bp: 1_429 });
    expect((await open(kpisReport, NOVEMBER)).totals).toMatchObject({ ticket_medio: 24_000, margem_bruta_gerencial_bp: 7_917 });
    // O relatório de CMV continua pela data do movimento.
    expect((await open(cmvReport, DECEMBER)).totals.cmvCents).toBe(40_000);
  });

  it('M3: a nota não mexe no CMV; ele só cai quando a volta da mercadoria entra no estoque', async () => {
    await move('2026-12-28', { kind: 'sale_reversal', qtyMilli: 2_000, reversesMovementId: outflow });
    expect((await open(kpisReport, DECEMBER)).totals).toMatchObject({ margem_bruta_gerencial_bp: 7_143 });
  });

  it('B6: os indicadores não se conferem com eles mesmos; a conferência diária refaz ticket e margem de outra fonte', async () => {
    const result = await open(kpisReport, DECEMBER);
    expect(result.reconciliation.map((line) => line.label).filter((label) => /margem/iu.test(label))).toEqual([]);
    expect(result.reconciliation.find((line) => line.label.startsWith('Devoluções'))).toMatchObject({ reportCents: 40_000, sourceCents: 40_000 });
    for (const period of [NOVEMBER, DECEMBER]) {
      const kpis = (await open(kpisReport, period)).totals;
      expect(await raw('indicadores', period)).toMatchObject({ ticket_medio: kpis.ticket_medio, margem_bruta_gerencial_bp: kpis.margem_bruta_gerencial_bp, margem_mercadoria_bp: kpis.margem_mercadoria_bp });
      // Aqui tudo é mercadoria, sem frete: em dezembro as duas margens são o mesmo número. Em novembro a mesa de R$ 400,00 não teve saída de
      // estoque: fica fora da margem da mercadoria, e sobra a do caixa, de R$ 80,00 com custo de R$ 100,00.
      expect(kpis.margem_mercadoria_bp).toBe(period === NOVEMBER ? -2_500 : kpis.margem_bruta_gerencial_bp);
      const { ticketMedioCents: _ticket, ...sales } = (await open(salesReport, period)).totals;
      expect(await raw('vendas', period)).toEqual(sales);
    }
    // Contraprova: um valor trocado na nota é acusado pela conferência do próprio relatório.
    const { rows } = await admin.query<{ id: string }>("SELECT id FROM public.fiscal_documents WHERE tenant_id::text = $1 AND origin_kind = 'devolucao' AND fact_date = '2026-12-15'", [tenantId]);
    const plant = (delta: number) => untriggered('fiscal_documents', 'UPDATE public.fiscal_documents SET document_cents = document_cents + $2, expected_net_cents = expected_net_cents + $2 WHERE id = $1', [rows[0]!.id, delta]);
    await plant(1);
    try {
      expect((await open(salesReport, DECEMBER)).reconciliation.find((line) => line.label.startsWith('Devoluções'))?.differenceCents).toBe(-1);
    } finally {
      await plant(-1);
    }
  });

  it('A2: vendas ou CMV que falham (erro ou tempo-limite) deixam só ticket e margem sem valor, com o motivo; os outros indicadores ficam', async () => {
    const report = vi.spyOn(kpiSourceFailure, 'report').mockImplementation(() => undefined);
    const whole = (await open(kpisReport, DECEMBER)).totals;
    const others = ({ ticket_medio: _ticket, margem_bruta_gerencial_bp: _margin, margem_mercadoria_bp: _goods, ...rest }: typeof whole) => rest;
    const sources = postgresKpiSources();
    const broken = async (ctx: { tx: DatabaseTransaction }): Promise<never> => { await ctx.tx.execute(sql`SELECT 1 / 0`); throw new Error('inalcançável'); };
    const slow = async (ctx: { tx: DatabaseTransaction }): Promise<never> => {
      await ctx.tx.execute(sql`SELECT set_config('statement_timeout', '50', true)`);
      await ctx.tx.execute(sql`SELECT pg_sleep(5)`);
      throw new Error('inalcançável');
    };
    for (const [source, failure, message, ticket] of [['sales', broken, /soma das vendas falhou/u, null], ['sales', slow, /soma das vendas passou do tempo-limite\. Escolha um período menor/u, null],
      ['cmv', broken, /soma do CMV falhou/u, 17_500], ['cmv', slow, /soma do CMV passou do tempo-limite/u, 17_500]] as const) {
      const result = await open(createKpisReport({ sources: { ...sources, [source]: failure } }), DECEMBER);
      expect(result.totals, `${source} ${message}`).toEqual({ ...whole, ticket_medio: ticket, margem_bruta_gerencial_bp: null, margem_mercadoria_bp: ticket === null ? null : whole.margem_mercadoria_bp });
      expect(others(result.totals)).toEqual(others(whole));
      expect(result.rows.find((row) => row.indicador === 'margem_bruta_gerencial_bp')?.situacao).toBe('indisponivel');
      expect(result.limitations.join(' ')).toMatch(message);
    }
    expect(report).toHaveBeenCalledTimes(4);
    expect(report.mock.calls.map(([event]) => event.sqlState)).toEqual(['22012', '57014', '22012', '57014']);
  });

  // R27 DIN-1 (RETURN_CANCELLED em vendas.metrics.ts): cancelar a nota desfaz o abatimento no financeiro no dia do cancelamento; os dois lados seguem iguais.
  // O número de dezembro de 2026 muda aqui porque o mês está ABERTO e o cancelamento é nele. Com dezembro fechado, ele fica como estava e a
  // diferença entra no mês aberto (R-DIN-04): r27-din1-devolucao-cancelada.integration e r27-din1-revisao.integration.
  it('R27 DIN-1: nota de devolução cancelada deixa de descontar no relatório, na conferência e no razão, no dia do cancelamento', async () => {
    const ledger = async () => (await admin.query(`SELECT e.id::text AS id, e.amount_cents::text AS cents, e.entry_date::text AS day FROM public.fin_ledger_entries AS e
      WHERE e.tenant_id = $1 ORDER BY e.id`, [tenantId])).rows;
    const before = { sales: await open(salesReport, DECEMBER, { agruparPor: 'dia' }), ledger: await ledger() };
    expect(before.sales.totals).toMatchObject({ devolucoesCents: 40_000, faturamentoLiquidoCents: 35_000 });
    const agree = async (returnsCents: number) => {
      const after = await open(salesReport, DECEMBER, { agruparPor: 'dia' });
      expect(after.totals).toMatchObject({ devolucoesCents: returnsCents, faturamentoLiquidoCents: 75_000 - returnsCents });
      expect(after.reconciliation.find((line) => line.label.startsWith('Devoluções'))).toMatchObject({ reportCents: returnsCents, sourceCents: returnsCents, differenceCents: 0 });
      expect(await raw('vendas', DECEMBER)).toMatchObject({ devolucoesCents: returnsCents, faturamentoLiquidoCents: 75_000 - returnsCents });
      return after;
    };
    expect(await cancelNote(returned)).toBe('cancelada');
    expect((await admin.query('SELECT canonical_status, origin_kind FROM public.fiscal_documents WHERE id = $1', [returned])).rows).toEqual([{ canonical_status: 'cancelada', origin_kind: 'devolucao' }]);
    const after = await agree(40_000 - NOTE);
    expect(after.rows.find((row) => row.chave === '2026-12-15')?.devolucoesCents ?? 0).toBe(0);
    // Só acrescenta: nenhuma linha antiga do razão muda.
    const now = await ledger();
    expect(now).toEqual(expect.arrayContaining(before.ledger));
    expect(now.filter((row) => !before.ledger.some((old) => old.id === row.id))).toMatchObject([{ cents: String(NOTE), day: '2026-12-15' }]);

    // Crédito do cliente usado em parte (R$ 30,01): o resto deixa de descontar; o usado continua descontado dos dois lados e fica pendente.
    await payCredit(credited, 3_001);
    expect(await cancelNote(credited)).toBe('cancelada');
    await agree(20_000 + 3_001);
    expect((await admin.query("SELECT kind, amount_cents::int AS cents FROM public.fin_late_facts WHERE tenant_id = $1", [tenantId])).rows).toEqual([{ kind: 'credito_usado', cents: 3_001 }]);
  });

  it('R27 DIN-1: rotina das notas canceladas antes: prévia, prévia velha recusada, duas confirmações ao mesmo tempo e nada a repetir', async () => {
    const audits: string[] = [];
    const confirm = (hash: string, scope = A) => routine.fix({ scope, actorId: 'gestora', audit: async (event) => { audits.push(event.action); } }, hash);
    expect((await routine.preview(A)).items).toEqual([]);
    expect(await cancelOnlyNote(olderReturn)).toBe('cancelada');
    // Antes do acerto o relatório segue o financeiro: a nota ainda desconta, dos dois lados.
    const discounted = async () => (await open(salesReport, DECEMBER)).totals.devolucoesCents as number;
    const start = await discounted();
    expect(await raw('vendas', DECEMBER)).toMatchObject({ devolucoesCents: start });
    const preview = await routine.preview(A);
    expect(preview).toMatchObject({ more: false, totals: { reversedCents: NOTE, cancelledCreditCents: 0, usedCreditCents: 0, blockedCents: 0 }, items: [{ fiscalDocumentId: olderReturn, documentCents: NOTE, cancelledOn: '2026-12-15' }] });
    expect(await discounted()).toBe(start);
    await expect(confirm('0'.repeat(64))).rejects.toMatchObject({ code: 'FINANCE_CANCELLED_RETURNS_CHANGED', statusCode: 409 });
    expect(await discounted()).toBe(start);
    // Outra empresa não vê nem acerta.
    expect((await routine.preview(B)).items).toEqual([]);
    await expect(confirm(preview.previewHash, B)).rejects.toMatchObject({ statusCode: 409 });

    const both = await Promise.allSettled([confirm(preview.previewHash), confirm(preview.previewHash)]);
    expect(both.map((row) => row.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(both.find((row) => row.status === 'fulfilled')).toMatchObject({ value: { notes: 1, totals: { reversedCents: NOTE } } });
    expect(audits).toEqual(['finance.cancelled_returns.fix']);
    expect(await discounted()).toBe(start - NOTE);
    expect(await raw('vendas', DECEMBER)).toMatchObject({ devolucoesCents: start - NOTE });
    expect((await routine.preview(A)).items).toEqual([]);
    await expect(confirm(preview.previewHash)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('FIX-PERF-2: com devoluções gravadas, "Vendas por item" do construtor dá o mesmo que a consulta antiga (ele mostra o vendido, sem descontar a devolução)', async () => {
    const executor = postgresReportReadExecutor(database);
    const measures = ['faturamento_liquido', 'vendas_quantidade', 'quantidade_itens'] as const;
    for (const [period, expected] of [[DECEMBER, 75_000], [NOVEMBER, 48_000]] as const) {
      const now = await runDefinition({ dataset: VENDAS_ITENS_DATASET, title: 'Vendas por item SINTETICO', query: { page: 1, pageSize: 100 }, overrides: { period: { ...period } },
        scope: reportScopeOf({ ...A, actorId: 'u-dono', access: OWNER, memberBusinessUnitIds: [], timeZone: TZ, now: NOW }),
        definition: { dataset: 'vendas_itens', dimensions: ['produto', 'dia'], measures: [...measures], filters: [], sort: [], period: { preset: 'mes_atual' } } }, { executor, now: () => NOW });
      const before = await executor.run({ ...A, businessUnitIds: 'all', statementTimeoutMs: 20_000 }, ({ tx }) =>
        legacySoldItemRows(tx, { ...A, ...period, pos: true, units: 'all', salesOwnerId: null, posOwnerId: null }, { dimensions: ['produto', 'dia'], measures }));
      expect(now.rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value === null ? null : String(value)])))).toEqual(before);
      expect(now.totals.faturamento_liquido).toBe(expected);
      expect(now.reconciliation.every((line) => line.differenceCents === 0)).toBe(true);
    }
  });

  it('R27-B6: com imposto por fora, o faturamento e a devolução são o preço combinado; o cliente recebe de volta o que pagou; cancelar a nota devolve os dois', async () => {
    const month = async (agruparPor = 'canal') => {
      const result = await open(salesReport, DECEMBER, { agruparPor });
      for (const line of result.reconciliation) expect(line.differenceCents, line.label).toBe(0);
      return { sold: Number(result.totals.faturamentoCents), returned: Number(result.totals.devolucoesCents) };
    };
    const start = await month();
    const noteId = await soldWithTaxesAndReturned();
    const { rows } = await admin.query<{ key: string; cents: string }>(`SELECT c.system_key AS key, SUM(e.amount_cents)::text AS cents FROM public.fin_settlements AS s
      JOIN public.fin_ledger_entries AS e ON e.settlement_id = s.id JOIN public.fin_categories AS c ON c.id = e.category_id WHERE s.source_ref = $1 AND s.kind = 'baixa' GROUP BY 1`, [noteId]);
    expect(Object.fromEntries(rows.map((row) => [row.key, Number(row.cents)]))).toEqual({ devolucoes_notas: -9_500, cbs_ibs_cobrados: -861, ipi_st_cobrados: -500 });
    const sold = { sold: start.sold + 9_500, returned: start.returned + 9_500 };
    for (const agruparPor of ['canal', 'dia', 'mes', 'vendedor', 'cliente']) expect(await month(agruparPor), agruparPor).toEqual(sold);
    expect(await raw('vendas', DECEMBER)).toMatchObject({ faturamentoCents: sold.sold, devolucoesCents: sold.returned });
    expect(await cancelNote(noteId)).toBe('cancelada');
    expect(await month()).toEqual({ sold: sold.sold, returned: start.returned });
    expect(await raw('vendas', DECEMBER)).toMatchObject({ faturamentoCents: sold.sold, devolucoesCents: start.returned });
  });
  it('FIX-PERF-2: o CMV da margem é o mesmo da consulta antiga, com saída do caixa sem venda gravada, volta da mercadoria e venda que chegou depois', async () => {
    await move('2026-12-09', { kind: 'pos_sale', qtyMilli: 3_000 });
    const orphan = await move('2026-12-11', { kind: 'pos_sale', qtyMilli: 5_000 });
    await move('2026-12-12', { kind: 'pos_reversal', qtyMilli: 5_000, reversesMovementId: orphan });
    await move('2026-11-12', { kind: 'sale_output', qtyMilli: 7_000 });
    const seen = new Set<number>();
    for (const scope of [A, B]) for (const period of [DECEMBER, NOVEMBER, { from: '2026-11-12', to: '2026-12-09' }, { from: '2026-12-11', to: '2026-12-11' }, { from: '2025-01-01', to: '2025-12-31' }]) {
      const query = { ...scope, ...period, start: new Date(`${period.from}T03:00:00Z`), end: new Date(Date.parse(`${period.to}T03:00:00Z`) + 86_400_000) };
      const [now, before] = await postgresReportReadExecutor(database).run({ ...scope, businessUnitIds: 'all', statementTimeoutMs: 20_000 },
        async ({ tx }) => [await cmvBySaleDay(tx, query), await legacyCmvBySaleDay(tx, query)] as const);
      expect(now, `${period.from} a ${period.to}`).toBe(before);
      seen.add(now);
    }
    expect(seen.size).toBeGreaterThanOrEqual(5);
  });

  it('PEND-218: a margem da mercadoria tira serviço, frete e outros custos, leva o custo da peça vendida em ordem de serviço e deixa fora o item sem custo, com aviso; a conferência chega ao mesmo número', async () => {
    const on = '2027-01-02';
    await mixedDay(on);
    const day = { from: on, to: on };
    // Mercadoria: 900,00 + 93,33 − 80,00 devolvidos (100,00 da nota menos 20,00 de frete e despesas) = 913,33, mais a peça da ordem, 1.000,00; custo de
    // 5 mesas = 500,00, mais a peça = 600,00. A ordem não faturada e a cadeira sem custo ficam fora.
    // Gerencial: 1.400,00 + 140,00 + 1.000,00 + 200,00 − 100,00 = 2.640,00; custo do que foi vendido = 1.100,00 (a ordem não faturada espera a venda).
    const { totals, limitations } = await open(kpisReport, day);
    expect(totals).toMatchObject({ margem_mercadoria_bp: 4_251, margem_bruta_gerencial_bp: 5_833 });
    expect(limitations.join(' ')).toMatch(/falta o custo de 1 item\. .*: Cadeira SINTETICO\./u);
    expect(await raw('indicadores', day)).toMatchObject({ margem_mercadoria_bp: 4_251, margem_bruta_gerencial_bp: 5_833 });
    const { revenueCents, costCents, missing } = await database.withTenantScope({ ...A, businessUnitIds: [unit] }, (tx) => postgresGoodsMargin(tx, { scope: A, period: day, start: new Date(`${on}T03:00:00Z`), end: new Date('2027-01-03T03:00:00Z'), businessUnitIds: [unit] }));
    expect({ revenueCents, costCents, missing }).toEqual({ revenueCents: 191_333, costCents: 110_000, missing: ['Cadeira SINTETICO'] });
    // Dezembro já tem venda com imposto por fora, nota cancelada e crédito usado em parte: os dois caminhos continuam iguais.
    expect((await raw('indicadores', DECEMBER)).margem_mercadoria_bp).toBe((await open(kpisReport, DECEMBER)).totals.margem_mercadoria_bp);
  });

  /** Venda só de produtos em Vendas, sem mexer no estoque. */
  const goodsSale = async (number: number, day: string, items: ReadonlyArray<readonly [string, number]>): Promise<string> => {
    const id = randomUUID();
    await gravarVendas(admin, A, { caixa: [], vendas: [{ ...lab.venda(id, number, day, 0, 'u-ana'), lines: items.map(([item, cents]) => ({ id: randomUUID(), item_id: item, description: 'Item SINTETICO', line_cents: cents, allocated_cents: 0 })) }] }, [unit]);
    return id;
  };
  const margins = async (day: string) => {
    const { totals, limitations } = await open(kpisReport, { from: day, to: day });
    const shown = [totals.margem_mercadoria_bp, totals.margem_bruta_gerencial_bp];
    const check = await raw('indicadores', { from: day, to: day });
    expect([check.margem_mercadoria_bp, check.margem_bruta_gerencial_bp], `conferência de ${day}`).toEqual(shown);
    return { shown, notice: /falta o custo de|faltam custos de/u.test(limitations.join(' ')) };
  };

  it('PEND-218: o custo fica no dia da venda quando o estoque sai depois; antes da baixa não há margem, há aviso; a conferência acusa quem conta o custo no dia do movimento', async () => {
    const shelf = await createCatalogProduct(admin, A, { name: 'Estante' });
    await move('2026-11-01', { kind: 'purchase_receipt', qtyMilli: 10_000, valueCents: 600_000, productId: shelf });
    const sale = await goodsSale(910, '2026-12-31', [[shelf, 100_000]]);
    expect(await margins('2026-12-31')).toEqual({ shown: [null, null], notice: true });
    await move('2027-01-03', { kind: 'sale_output', qtyMilli: 1_000, productId: shelf, origin: { kind: 'venda', id: sale } });
    expect(await margins('2026-12-31')).toEqual({ shown: [4_000, 4_000], notice: false });
    const costOf = (day: string) => database.withTenantScope({ ...A, businessUnitIds: [unit] }, (tx) => cmvBySaleDay(tx, { ...A, from: day, to: day, start: new Date(`${day}T03:00:00Z`), end: new Date(Date.parse(`${day}T03:00:00Z`) + 86_400_000) }));
    expect([await costOf('2026-12-31'), await costOf('2027-01-03')]).toEqual([60_000, 0]);
    // O mesmo relatório com o custo pelo dia do movimento: 100 % em 31/12. A conferência tem regra própria e não concorda.
    const byMovement = createKpisReport({ sources: { ...postgresKpiSources(), cmv: async (ctx, period) => ({ partial: false, restricted: [], totals: { cmvCents: await legacyCmvBySaleDay(ctx.tx, { ...A, ...period,
      start: new Date(`${period.from}T03:00:00Z`), end: new Date(Date.parse(`${period.to}T03:00:00Z`) + 86_400_000) }) } }) } });
    const day = { from: '2026-12-31', to: '2026-12-31' };
    expect((await open(byMovement, day)).totals.margem_bruta_gerencial_bp).toBe(10_000);
    expect((await raw('indicadores', day)).margem_bruta_gerencial_bp).toBe(4_000);
  });

  it('PEND-218: serviço não tem estoque e não pede baixa: sozinho, a margem é calculada sem aviso; com mercadoria, quem decide é o custo dela', async () => {
    const [service, frame] = [await createCatalogProduct(admin, A, { name: 'Consultoria', type: 'servico' }), await createCatalogProduct(admin, A, { name: 'Quadro' })];
    await goodsSale(920, '2026-08-03', [[service, 50_000]]);
    expect(await margins('2026-08-03'), 'só serviço: não há mercadoria, e a gerencial é de 100 %').toEqual({ shown: [null, 10_000], notice: false });
    const both = await goodsSale(921, '2026-08-04', [[service, 50_000], [frame, 100_000]]);
    expect(await margins('2026-08-04'), 'a mercadoria ainda sem baixa').toEqual({ shown: [null, null], notice: true });
    await move('2026-08-01', { kind: 'purchase_receipt', qtyMilli: 10_000, valueCents: 600_000, productId: frame });
    await move('2026-08-04', { kind: 'sale_output', qtyMilli: 1_000, productId: frame, origin: { kind: 'venda', id: both } });
    expect(await margins('2026-08-04'), 'com a baixa, o serviço continua na conta').toEqual({ shown: [4_000, 6_000], notice: false });
  });

  it('PEND-218: a devolução do item sem custo lançado fica fora da margem, como a venda dele, também quando a venda é de outro dia', async () => {
    const vase = await createCatalogProduct(admin, A, { name: 'Vaso' });
    const uncosted = await goodsSale(911, '2026-12-30', [[vase, 20_000]]);
    const costed = await goodsSale(912, '2026-12-30', [[product, 20_000]]);
    await move('2026-12-30', { kind: 'sale_output', qtyMilli: 1_000, origin: { kind: 'venda', id: costed } });
    const original = await lab.note({ kind: 'venda', sale: uncosted });
    await lab.giveBack(original, '2026-12-30');
    expect(await margins('2026-12-30')).toMatchObject({ shown: [5_000, expect.any(Number) as number], notice: true });
    const next = await goodsSale(913, '2026-12-29', [[product, 20_000]]);
    await move('2026-12-29', { kind: 'sale_output', qtyMilli: 1_000, origin: { kind: 'venda', id: next } });
    await lab.giveBack(original, '2026-12-29');
    expect(await margins('2026-12-29')).toMatchObject({ shown: [5_000, 0], notice: false });
  });
});
