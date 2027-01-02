import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { FiscalAccountingRecorder, postgresEstablishmentTimeZones } from '../api/src/accounting-events/index.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DreService, postgresDreBackend } from '../api/src/finance/dre/dre.service.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultBankAccountId, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { FiscalCancellationService } from '../api/src/fiscal/events/index.js';
import { FiscalReturnService, postgresFiscalReturnBackend, returnFinanceEffects, withFiscalReturns } from '../api/src/fiscal/events/returns/index.js';
import { FiscalIssuanceService, postgresFiscalIssuanceBackend } from '../api/src/fiscal/issuance/index.js';
import { CancelledReturnsService, postgresCancelledReturnsBackend, postgresFiscalFinanceContract, withSettlementEffects } from '../api/src/fiscal/settlement/index.js';
import { PostgresPriceCompositionRepository } from '../api/src/fiscal/price-composition/composition.repository.js';
import { PostgresTaxCalculationRepository } from '../api/src/fiscal/tax-engine/calculation.repository.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { businessToday } from '../shared/src/business-date.js';
import { PendingSaleOutputsService, postgresPendingSaleOutputsBackend } from '../api/src/inventory/pending-sale-outputs.service.js';
import { PendingSaleReturnsService, postgresPendingSaleReturnsBackend } from '../api/src/inventory/pending-sale-returns.service.js';
import { createSalesInventoryWithReservations } from '../api/src/inventory/sales-inventory.wiring.js';
import { postgresPurchaseReturnFinance } from '../api/src/purchases/returns/return.finance.js';
import { VENDAS_ITENS_DATASET } from '../api/src/reports/builder/datasets/vendas-itens.dataset.js';
import { runDefinition } from '../api/src/reports/builder/run-definition.js';
import { postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { cmvBySaleDay } from '../api/src/reports/library/cmv.reader.js';
import { cmvReport } from '../api/src/reports/library/cmv.report.js';
import { dreReport } from '../api/src/reports/library/dre.report.js';
import { postgresGoodsMargin } from '../api/src/reports/library/goods-margin.reader.js';
import { createKpisReport, kpiSourceFailure, kpisReport, postgresKpiSources } from '../api/src/reports/library/kpis.report.js';
import { salesReport } from '../api/src/reports/library/sales.report.js';
import { postgresSalesTaxes } from '../api/src/reports/library/sales-taxes.reader.js';
import { REPORT_CHECKS } from '../api/src/reports/reconciliation/index.js';
import { documentosDaEmpresa } from './helpers/documentos-da-empresa.js';
import { postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createKitComponent, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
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
  let cancelNote: (documentId: string, on?: string) => Promise<string>;
  /** Cancela a nota sem mexer no financeiro: como ficaram as canceladas antes de o cancelamento desfazer o efeito. */
  let cancelOnlyNote: (documentId: string) => Promise<string>;
  let routine: CancelledReturnsService<DatabaseTransaction>;
  /** Um lançamento feito à mão no financeiro; devolve o id. */
  let post: (direction: 'pagar' | 'receber', category: string, cents: number, on: string, split?: readonly [string, number]) => Promise<string>;
  /** Uma compra de 1.000,00 confirmada, com a conta lançada no dia; devolve o recebimento, a conta, o custo e o cobrado. */
  let buy: (day: string, kind: 'por_fora' | 'sem_credito' | 'dentro_do_preco') => Promise<Purchase>;
  /** Devolução de parte da compra: abate a conta em aberto ou, com ela paga, vira crédito do fornecedor. */
  let returnPurchase: (bought: Purchase, half: boolean, day: string, how: 'abatimento' | 'credito_fornecedor') => Promise<void>;
  let olderReturn = '';
  /** Venda, nota e devolução avulsas, para os casos de um dia só. */
  let lab: { venda: (id: string, number: number, day: string, cents: number, owner: string) => VendaVendas; caixa: (day: string, cents: number) => VendaCaixa; note: (link: { kind: 'venda'; sale: string }) => Promise<string>; giveBack: (original: string, on: string) => Promise<string> };
  /** R27-B6: venda com imposto somado por fora, a nota dela e a devolução inteira; devolve a nota de devolução. */
  let soldWithTaxesAndReturned: () => Promise<string>;
  /** PEND-218: um dia com mercadoria, serviço, frete, peça vendida em ordem de serviço, ordem ainda não faturada, item sem custo e devolução com frete na nota. */
  let mixedDay: (day: string) => Promise<void>;
  /** Receita líquida: um dia de 2027 com ICMS, PIS e Cofins na nota de Vendas, de Vendas com frete e do caixa, e uma devolução pela metade. */
  let taxedDay: (day: string) => Promise<{ back: string }>;
  const party = { ana: randomUUID(), bia: randomUUID() };
  const seller = randomUUID();
  const sold: Record<'aberta' | 'novembro' | 'cancelada', string> = { aberta: randomUUID(), novembro: randomUUID(), cancelada: randomUUID() };

  const open = <R extends AnyLibraryReport>(report: R, period: { from: string; to: string }, query: Record<string, string> = {}, viewer: { access?: EffectiveAccess; actorId?: string; units?: string[]; company?: EstoqueScope; now?: Date } = {}) =>
    runReport(report, reportScopeOf({ ...(viewer.company ?? A), actorId: viewer.actorId ?? 'u-dono', access: viewer.access ?? OWNER, memberBusinessUnitIds: viewer.units ?? [], timeZone: TZ, now: viewer.now ?? NOW }),
      { preset: 'personalizado', ...period, ...query }, { executor: postgresReportReadExecutor(database), now: () => viewer.now ?? NOW });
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
    let cancelDay = '2026-12-15';
    let seq = 0;
    const clock = { now: () => new Date(`${day}T15:00:00.000Z`) };
    const provider = new FakeFiscalProvider();
    provider.issueScript = (_reference, type) => authorizedOutcome(type, ++seq, { authorizedAt: `${day}T15:00:01.000Z` });
    provider.cancelScript = (_reference, type) => cancelRegistered(type, 1, { registeredAt: `${cancelDay}T16:00:00.000Z` });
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
      returnEffects: returnFinanceEffects(contract.returns as never, backend.requests as never), accounting });
    const actor: FiscalActorContext = { ...A, actorId: 'dono-1', actorKind: 'pessoa', ownOnly: false, audit: async () => undefined };
    // O cancelamento com as mesmas peças do app: evento contábil estornado e efeitos no financeiro, na transação da nota.
    const cancellation = new FiscalCancellationService({ backend: documents, providers, clock: { now: () => new Date(`${cancelDay}T15:30:00.000Z`) }, accounting: withSettlementEffects(accounting, contract.settlement) });
    const cancelWith = (service: FiscalCancellationService) => async (documentId: string) => {
      const { previewHash } = await service.preview(actor, documentId);
      return (await service.cancel(actor, documentId, { justification: 'Devolução SINTETICO emitida por engano', previewHash, idempotencyKey: `cancelamento-${randomUUID()}` })).status;
    };
    cancelNote = async (documentId, on = '2026-12-15') => {
      cancelDay = on;
      return cancelWith(cancellation)(documentId);
    };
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
      preview: { preview: async () => ({ previewHash: composer.previewHash(), input: { emitter }, result: { items: [], totals: { documentCents: NOTE } } }) as unknown as FiscalPreview } });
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
    lab = { venda, caixa, note, giveBack };
    soldWithTaxesAndReturned = async () => {
      const id = randomUUID();
      const sale = venda(id, 40, '2026-12-11', 9_500, 'u-ana');
      await gravarVendas(admin, A, { vendas: [sale] }, [unit]);
      await untriggered('sales_documents', "UPDATE public.sales_documents SET price_tax_mode = 'sem', taxes_on_top_cents = 1361, total = total + 13.61 WHERE id = $1", [id]);
      // A conta gravada junto da venda, como a venda real grava: 95,00 sem imposto, 8,61 de CBS e IBS e 5,00 de IPI.
      await database.withTenantScope(A, (tx) => new PostgresPriceCompositionRepository().record(tx, A, { kind: 'venda', id }, { mode: 'sem', factDate: '2027-03-11', knownAt: NOW, establishmentId, compositionHash: 'a'.repeat(64),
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
    post = async (direction, category, cents, on, split) => (await database.withTenantScope(A, (tx) => ledger.createDocument(tx, { actorId: 'dono-1', access: OWNER, via: 'api' }, A, { direction, description: 'Lancamento SINTETICO', competenceDate: on,
      origin: 'manual', ownerId: 'dono-1', allocations: [{ categoryId: defaultCategoryId(A, category as never), amountCents: cents - (split?.[1] ?? 0) }, ...(split ? [{ categoryId: defaultCategoryId(A, split[0] as never), amountCents: split[1] }] : [])],
      installments: [{ dueDate: on, amountCents: cents }], idempotencyKey: `lancamento-${randomUUID()}` }))).document.id;
    // por_fora: ICMS 180,00 no preço, mais CBS 85,24 e IBS 0,86 por fora; o fornecedor cobra 1.086,10 e a empresa toma o crédito.
    // sem_credito: a mesma nota, de quem não toma o crédito. dentro_do_preco: fornecedor do Simples, com 30,00 de CBS e IBS dentro dos 1.000,00.
    buy = async (day, kind) => {
      const good = await createCatalogProduct(admin, A, { name: 'Estante com CBS' });
      const [cost, charged, external, treatment, added, credits, status] = ({
        por_fora: [82_000, 108_610, [8_524, 86], 'credito_a_confirmar', 0, [8_524, 86], 'a_confirmar'],
        sem_credito: [108_610, 108_610, [8_524, 86], 'soma_ao_custo', 8_610, [0, 0], 'sem_credito'],
        dentro_do_preco: [100_000, 100_000, [0, 0], 'credito_a_confirmar', 0, [2_970, 30], 'a_confirmar'],
      } as const)[kind];
      const account = await post('pagar', 'custo_mercadorias', charged, day, ['fornecedores_insumos', 33_335]);
      const [receipt, line] = [randomUUID(), randomUUID()];
      await untriggered('purchase_receipts', `INSERT INTO public.purchase_receipts (id, tenant_id, company_id, supplier_party_id, location_id, business_unit_id, status, goods_cents, total_cost_cents, payable_document_id, idempotency_key, request_fingerprint,
          confirm_idempotency_key, confirm_fingerprint, confirmed_at, confirmed_by, created_by)
        SELECT $1, $2, $3, $4, l.id, l.business_unit_id, 'confirmado', 100000, $9, $6, $7, $8, $7, $8, now(), 'teste', 'teste' FROM public.inventory_locations AS l WHERE l.id = $5`,
        [receipt, A.tenantId, A.companyId, party.ana, location, account, `compra-cbs-${receipt}`, 'a'.repeat(64), cost]);
      await untriggered('purchase_receipt_lines', `INSERT INTO public.purchase_receipt_lines (id, tenant_id, company_id, receipt_id, line_no, product_id, qty, purchase_unit, conversion_factor, stock_qty, unit_price_cents, product_cents, cost_cents,
          xml_item_number, created_by) VALUES ($1, $2, $3, $4, 1, $5, 1, 'UN', 1, 1, 100000, 100000, $6, 1, 'teste')`, [line, A.tenantId, A.companyId, receipt, good, cost]);
      await untriggered('purchase_receipt_line_reform_taxes', `INSERT INTO public.purchase_receipt_line_reform_taxes (tenant_id, company_id, receipt_id, receipt_line_id, issued_on, treatment, cbs_cents, ibs_cents, mono_cbs_cents, mono_ibs_cents, selective_cents,
          added_to_cost_cents, cbs_credit_cents, ibs_credit_cents, credit_status, payable_cents, amount_due_source, created_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, 0, 0, $9, $10, $11, $12, $13, 'vnftot', 'teste')`,
        [A.tenantId, A.companyId, receipt, line, day, treatment, ...external, added, ...credits, status, charged]);
      return { receipt, account, cost, charged };
    };
    returnPurchase = async (bought, half, day, how) => {
      const id = randomUUID();
      const [cost, charged] = [bought.cost, bought.charged].map((cents) => (half ? cents / 2 : cents)) as [number, number];
      if (how === 'credito_fornecedor') {
        const { rows } = await admin.query<{ id: string }>('SELECT id::text AS id FROM public.fin_installments WHERE document_id = $1', [bought.account]);
        await database.withTenantScope(A, (tx) => ledger.settle(tx, { actorId: 'dono-1', access: OWNER, via: 'api' }, A, { installmentId: rows[0]!.id, paidOn: day, bankAccountId: defaultBankAccountId(A), method: 'pix', principalCents: bought.charged,
          fineCents: 0, interestCents: 0, discountCents: 0, source: 'manual', idempotencyKey: `paga-compra-${id}` }));
      }
      const finance = postgresPurchaseReturnFinance({ now: () => new Date(`${day}T15:00:00Z`) });
      const done = await database.withTenantScope(A, (tx) => finance.record(tx, { scope: A, actorId: 'dono-1', access: OWNER, businessUnitIds: [], audit: async () => undefined }, { returnId: id, receiptId: bought.receipt, payableDocumentId: bought.account,
        supplierPartyId: party.ana, amountCents: charged }));
      expect(done.outcome).toBe(how);
      await untriggered('purchase_returns', `INSERT INTO public.purchase_returns (id, tenant_id, company_id, receipt_id, supplier_party_id, location_id, status, value_cents, payable_value_cents, payable_document_id, finance_outcome, abated_cents, supplier_credit_cents, credit_document_id,
          idempotency_key, request_fingerprint, confirmed_at, created_by) SELECT $1, $2, $3, r.id, r.supplier_party_id, r.location_id, 'confirmada', $5, $6, $7, $8, $9, $10, $11, $12, $13, now(), 'teste' FROM public.purchase_receipts AS r WHERE r.id = $4`,
        [id, A.tenantId, A.companyId, bought.receipt, cost, charged, bought.account, done.outcome, done.abatedCents, done.supplierCreditCents, done.creditDocumentId, `devolve-compra-${id}`, 'b'.repeat(64)]);
    };
    taxedDay = async (on) => {
      const line = (item: string, cents: number) => ({ id: randomUUID(), item_id: item, description: 'Item SINTETICO', line_cents: cents, allocated_cents: 0 });
      const chair = await createCatalogProduct(admin, A, { name: 'Banco' });
      const taxed = { ...venda(randomUUID(), 60, on, 0, 'u-ana'), lines: [line(product, 150_000)] };
      const freight = { ...venda(randomUUID(), 61, on, 0, 'u-ana'), freight_cents: 25_000, lines: [line(product, 100_000)] };
      const costless = { ...venda(randomUUID(), 62, on, 0, 'u-ana'), lines: [line(chair, 5_000)] };
      const pending = { ...venda(randomUUID(), 63, on, 0, 'u-ana'), lines: [line(product, 7_000)] };
      const till = caixa(on, 20_000);
      const mirror = espelhoDe(A, till, { id: randomUUID(), number: 64, party: party.bia, item: product });
      await gravarVendas(admin, A, { caixa: [till], vendas: [taxed, freight, costless, pending, mirror] }, [unit]);
      await move(on, { kind: 'sale_output', qtyMilli: 10_000 });
      await move(on, { kind: 'pos_sale', qtyMilli: 1_000, posSaleId: till.id });
      const tax = (taxKind: string, amountCents: number, informative = false) => ({ taxKind, amountCents, informative });
      const calculated = async (link: Parameters<typeof note>[0], itemId: string, taxes: unknown[], freightCents = 0): Promise<string> => {
        const id = await note(link);
        await untriggered('fiscal_tax_calculations', `UPDATE public.fiscal_tax_calculations SET result = result || $2::jsonb WHERE id = (SELECT calculation_id FROM public.fiscal_documents WHERE id = $1)`,
          [id, JSON.stringify({ items: [{ itemId, allocated: { freightCents, insuranceCents: 0, otherCents: 0, discountCents: 0 }, taxes }] })]);
        return id;
      };
      // ICMS 270,00, PIS 20,30 e Cofins 93,48; CBS e a linha só informativa não são imposto da empresa dentro do preço.
      const original = await calculated({ kind: 'venda', sale: taxed.id }, taxed.lines[0]!.id, [tax('icms', 27_000), tax('pis', 2_030), tax('cofins', 9_348), tax('cbs', 1_350), tax('icms', 999, true)]);
      // ICMS de 225,00 sobre 1.000,00 de mercadoria e 250,00 de frete: 180,00 são da mercadoria.
      await calculated({ kind: 'venda', sale: freight.id }, freight.lines[0]!.id, [tax('icms', 22_500)], 25_000);
      await calculated({ kind: 'venda', sale: costless.id }, costless.lines[0]!.id, [tax('icms', 900)]);
      await calculated({ kind: 'pdv', sale: mirror.id, pos: till.id }, mirror.lines[0]!.id, [tax('icms', 3_600)]);
      // Nota de homologação não vale: esta venda continua sem imposto calculado.
      const trial = await calculated({ kind: 'venda', sale: pending.id }, pending.lines[0]!.id, [tax('icms', 1_260)]);
      await untriggered('fiscal_documents', "UPDATE public.fiscal_documents SET environment = 'homologacao', authority = 'sefaz' WHERE id = $1", [trial]);
      const back = await giveBack(original, on);
      await untriggered('fiscal_return_requests', 'UPDATE public.fiscal_return_requests SET lines = $2::jsonb WHERE id::text = (SELECT origin_id FROM public.fiscal_documents WHERE id = $1)',
        [back, JSON.stringify([{ itemId: taxed.lines[0]!.id, quantity: '0.5' }])]);
      return { back };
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
      const tables = ['purchase_returns', 'purchase_receipt_line_reform_taxes', 'purchase_receipt_lines', 'purchase_receipts', 'fiscal_price_composition_lines', 'fiscal_price_compositions', 'fin_late_facts', 'accounting_events', 'fiscal_return_requests', 'fiscal_document_events', 'fiscal_document_origins', 'fiscal_documents', 'fiscal_tax_calculations', 'fiscal_audit_events', 'service_order_part_movements', 'service_order_items'];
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
    // Novembro: os 400,00 vendidos sem baixa de estoque ficam fora (PEND-330); os 80,00 do caixa custaram 100,00.
    expect((await open(kpisReport, NOVEMBER)).totals).toMatchObject({ ticket_medio: 24_000, margem_bruta_gerencial_bp: -2_500 });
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

    const documentos = await documentosDaEmpresa(admin, A);
    expect(Math.min(documentos.sales_documents, documentos.fiscal_documents, documentos.fin_documents)).toBeGreaterThan(0);
    const both = await Promise.allSettled([confirm(preview.previewHash), confirm(preview.previewHash)]);
    // O acerto estorna dentro do título que já existe: nenhuma venda, nota, título ou cobrança nova.
    expect(await documentosDaEmpresa(admin, A)).toEqual(documentos);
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
  }, 120_000);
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
    // Gerencial: 1.400,00 + 140,00 + 1.000,00 − 100,00 = 2.440,00, sem os 200,00 da cadeira (PEND-330); custo do que foi vendido = 1.100,00 (a ordem não faturada espera a venda).
    const { totals, limitations, notices } = await open(kpisReport, day);
    expect(totals).toMatchObject({ margem_mercadoria_bp: 4_251, margem_bruta_gerencial_bp: 5_492 });
    expect(notices?.join(' ')).toMatch(/R\$\s200,00 vendidos \(7,58\s?% do faturamento líquido\) ficaram de fora/u);
    expect(limitations.join(' ')).toMatch(/falta o custo de 1 item\. .*: Cadeira SINTETICO\./u);
    expect(await raw('indicadores', day)).toMatchObject({ margem_mercadoria_bp: 4_251, margem_bruta_gerencial_bp: 5_492 });
    const { revenueCents, costCents, uncostedCents, missing } = await database.withTenantScope({ ...A, businessUnitIds: [unit] }, (tx) => postgresGoodsMargin(tx, { scope: A, period: day, start: new Date(`${on}T03:00:00Z`), end: new Date('2027-01-03T03:00:00Z'), businessUnitIds: [unit] }));
    expect({ revenueCents, costCents, uncostedCents, missing }).toEqual({ revenueCents: 191_333, costCents: 110_000, uncostedCents: 20_000, missing: ['Cadeira SINTETICO'] });
    // Dezembro já tem venda com imposto por fora, nota cancelada e crédito usado em parte: os dois caminhos continuam iguais.
    expect((await raw('indicadores', DECEMBER)).margem_mercadoria_bp).toBe((await open(kpisReport, DECEMBER)).totals.margem_mercadoria_bp);
  });

  /** Venda só de produtos em Vendas, sem mexer no estoque. */
  const goodsSale = async (number: number, day: string, items: ReadonlyArray<readonly [string, number]>): Promise<string> => {
    const id = randomUUID();
    await gravarVendas(admin, A, { caixa: [], vendas: [{ ...lab.venda(id, number, day, 0, 'u-ana'), lines: items.map(([item, cents]) => ({ id: randomUUID(), item_id: item, description: 'Item SINTETICO', line_cents: cents, allocated_cents: 0 })) }] }, [unit]);
    return id;
  };
  const margins = async (day: string, now = NOW) => {
    const { totals, limitations } = await open(kpisReport, { from: day, to: day }, {}, { now });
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

  it('margem de 2027 com custo lançado: o destaque de teste de janeiro e fevereiro não entra na conta; desde 01/03 a CBS e o IBS ficam fora da receita, por fora ou por dentro do preço', async () => {
    const shelf = await createCatalogProduct(admin, A, { name: 'Estante 2027' });
    await move('2026-11-01', { kind: 'purchase_receipt', qtyMilli: 10_000, valueCents: 600_000, productId: shelf });
    let number = 93_000;
    /** Venda de 1.000,00 com custo de 600,00 e, quando há cobrança, a conta que a venda grava junto. */
    const sell = async (day: string, mode: 'sem' | 'inclui', charged?: { net: number; cbs: number; ibsUf: number; ibsMun: number }) => {
      const sale = await goodsSale(number += 1, day, [[shelf, 100_000]]);
      const onTop = charged && mode === 'sem' ? charged.cbs + charged.ibsUf + charged.ibsMun : 0;
      if (mode === 'sem') await untriggered('sales_documents', `UPDATE public.sales_documents SET price_tax_mode = 'sem', taxes_on_top_cents = ${onTop}, total = total + ${onTop} / 100.0 WHERE id = $1`, [sale]);
      if (charged) {
        const { rows } = await admin.query<{ id: string }>('SELECT id::text AS id FROM public.sales_document_items WHERE document_id = $1', [sale]);
        await database.withTenantScope(A, (tx) => new PostgresPriceCompositionRepository().record(tx, A, { kind: 'venda', id: sale }, { mode, factDate: day, knownAt: NOW, establishmentId, compositionHash: 'b'.repeat(64), engineVersion: 'fiscal-engine:v2',
          rules: [{ id: 'nacional.cbs.SINTETICO', version: 1 }], input: { SINTETICO: true }, createdBy: 'teste', lines: [{ lineIndex: 0, itemId: rows[0]!.id, documentModel: 'nfe', agreedCents: 100_000,
            net: { productCents: charged.net, discountCents: 0, freightCents: 0, insuranceCents: 0, otherCents: 0, totalCents: charged.net }, taxes: { cbsCents: charged.cbs, ibsUfCents: charged.ibsUf, ibsMunCents: charged.ibsMun }, adjusted: [],
            payableCents: 100_000 + onTop, unadjustedCents: 0 }] }));
      }
      await move(day, { kind: 'sale_output', qtyMilli: 1_000, productId: shelf, origin: { kind: 'venda', id: sale } });
      return (await margins(day, new Date('2027-04-10T15:00:00.000Z')));
    };
    const quarenta = { shown: [4_000, 4_000], notice: false };
    expect(await sell('2027-01-15', 'sem')).toEqual(quarenta);
    expect(await sell('2027-02-28', 'sem')).toEqual(quarenta);
    expect(await sell('2027-03-01', 'sem', { net: 100_000, cbs: 8_528, ibsUf: 41, ibsMun: 41 })).toEqual(quarenta);
    // 1.000,00 com 79,28 de imposto dentro: receita de 920,72, lucro de 320,72.
    expect(await sell('2027-03-02', 'inclui', { net: 92_072, cbs: 7_855, ibsUf: 37, ibsMun: 36 })).toEqual({ shown: [3_483, 3_483], notice: false });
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
    // O vaso devolvido não abate as duas margens: a venda dele também não entrou (PEND-330).
    expect(await margins('2026-12-29')).toMatchObject({ shown: [5_000, 5_000], notice: false });
    expect((await open(kpisReport, { from: '2026-12-29', to: '2026-12-29' })).notices?.join(' ')).toMatch(/Ficaram de fora R\$\s100,00 devolvidos de itens sem custo/u);
  });

  /** Uma venda de um item, com a saída do estoque ligada à linha dela (em kit, ao componente). */
  const soldWithOutput = async (number: number, day: string, item: string, cents: number, components: readonly string[] = []) => {
    const sale = lab.venda(randomUUID(), number, day, cents, 'u-ana');
    const line = { ...sale.lines[0]!, item_id: item };
    await gravarVendas(admin, A, { vendas: [{ ...sale, lines: [line] }] }, [unit]);
    for (const part of components.length > 0 ? components : [item]) {
      await move(day, { kind: 'sale_output', qtyMilli: 1_000, productId: part, origin: { kind: 'venda', id: sale.id, lineId: components.length > 0 ? `${line.id}:${part}` : line.id } });
    }
    return { id: sale.id, line: line.id };
  };
  /** A nota de devolução da linha (cada nota vale R$ 100,00) e, separada dela, a decisão de pôr a mercadoria de volta, na lista "Devoluções de clientes". */
  const returnedOn = async (day: string, sale: { id: string; line: string }, quantity = '1') => {
    const original = await lab.note({ kind: 'venda', sale: sale.id });
    await untriggered('fiscal_tax_calculations', "UPDATE public.fiscal_tax_calculations SET result = jsonb_set(result, '{items,0,itemId}', to_jsonb($2::text)) WHERE id = (SELECT calculation_id FROM public.fiscal_documents WHERE id = $1)", [original, sale.line]);
    const noteId = await lab.giveBack(original, day);
    await untriggered('fiscal_return_requests', 'UPDATE public.fiscal_return_requests SET lines = $2 WHERE id::text = (SELECT origin_id FROM public.fiscal_documents WHERE id = $1)', [noteId, JSON.stringify([{ itemId: sale.line, quantity }])]);
    const putBack = async () => {
      const list = new PendingSaleReturnsService(postgresPendingSaleReturnsBackend(database, postgresSalesStore(database)), createSalesInventoryWithReservations({ audit: async () => undefined }));
      const item = (await list.preview(A, null)).items.find((row) => row.saleId === sale.id)!;
      await list.complete({ scope: A, actorId: 'dono-1', audit: async () => undefined }, item, item.previewHash, item.lines.map((line) => ({ productId: line.productId, putBack: true })));
    };
    return Object.assign(putBack, { noteId });
  };

  it('PEND-328: o custo do que o cliente devolveu sai no dia em que o financeiro lançou a devolução, com a receita dela: mesmo mês, outro mês, outro ano e parcial, com a decisão tomada depois', async () => {
    const stool = await createCatalogProduct(admin, A, { name: 'Banco' });
    await move('2026-10-01', { kind: 'purchase_receipt', qtyMilli: 50_000, valueCents: 300_000, productId: stool });
    let number = 930;
    const sell = (day: string, cents = 10_000) => soldWithOutput(number += 1, day, stool, cents);
    // Desde 2027 a devolução também devolve o ICMS da nota (18,00): (118,00 - 120,00) ÷ 118,00 antes e (118,00 - 60,00) ÷ 118,00 depois.
    for (const [soldOn, noteOn, before, after] of [['2026-12-13', '2026-12-24', -2_000, 4_000], ['2026-10-06', '2026-12-25', -2_000, 4_000], ['2026-10-07', '2027-01-01', -169, 4_915]] as const) {
      const sale = await sell(soldOn);
      await sell(noteOn);
      await sell(noteOn);
      const putBack = await returnedOn(noteOn, sale);
      // A nota tira R$ 100,00; enquanto ninguém diz que a mercadoria voltou, o custo dela continua valendo.
      expect([await margins(soldOn), await margins(noteOn)], `${noteOn} antes`).toMatchObject([{ shown: [4_000, 4_000] }, { shown: [before, before] }]);
      await putBack();
      expect([await margins(soldOn), await margins(noteOn)], `${noteOn} depois`).toMatchObject([{ shown: [4_000, 4_000] }, { shown: [after, after] }]);
    }
    // Parcial: venda de R$ 200,00 com custo de R$ 60,00, metade devolvida. No dia da nota, 200,00 - 100,00 de receita e 120,00 - 30,00 de custo.
    const half = await sell('2026-10-08', 20_000);
    await sell('2026-12-26');
    await sell('2026-12-26');
    await (await returnedOn('2026-12-26', half, '0.5'))();
    expect([await margins('2026-10-08'), await margins('2026-12-26')]).toMatchObject([{ shown: [7_000, 7_000] }, { shown: [1_000, 1_000] }]);
    // O mês da venda inteiro: 400,00 vendidos com custo de 180,00, sem nada das devoluções de dezembro e de janeiro.
    const october = { from: '2026-10-01', to: '2026-10-31' };
    expect((await open(kpisReport, october)).totals.margem_bruta_gerencial_bp).toBe(5_500);
    expect((await raw('indicadores', october)).margem_bruta_gerencial_bp).toBe(5_500);
  }, 180_000);

  it('PEND-328: a conferência acusa quem tira o custo do devolvido no dia da venda, e não lê a data do mesmo lugar que o relatório', async () => {
    const lamp = await createCatalogProduct(admin, A, { name: 'Luminária' });
    await move('2026-10-01', { kind: 'purchase_receipt', qtyMilli: 10_000, valueCents: 60_000, productId: lamp });
    const [soldOn, noteOn] = ['2026-10-12', '2026-12-27'];
    const sale = await soldWithOutput(950, soldOn, lamp, 10_000);
    await soldWithOutput(951, noteOn, lamp, 10_000);
    await soldWithOutput(952, noteOn, lamp, 20_000);
    const putBack = await returnedOn(noteOn, sale);
    await putBack();
    const bySaleDay = createKpisReport({ sources: { ...postgresKpiSources(), cmv: async (ctx, period) => {
      const { rows } = await ctx.tx.execute(sql`SELECT COALESCE(-SUM(m.value_cents), 0)::int AS cents FROM public.sales_documents AS s JOIN public.inventory_stock_movements AS m ON m.origin_kind = 'venda' AND m.origin_id = s.id::text
        WHERE s.company_id = ${A.companyId} AND s.issue_date BETWEEN ${period.from}::date AND ${period.to}::date`);
      return { partial: false, restricted: [], totals: { cmvCents: Number((rows as Array<{ cents: number }>)[0]!.cents) } };
    } } });
    const gerencial = async (report: AnyLibraryReport, day: string) => (await open(report, { from: day, to: day })).totals.margem_bruta_gerencial_bp;
    const checked = async (day: string) => (await raw('indicadores', { from: day, to: day })).margem_bruta_gerencial_bp;
    expect([await gerencial(bySaleDay, soldOn), await gerencial(bySaleDay, noteOn)]).toEqual([10_000, 4_000]);
    expect([await checked(soldOn), await checked(noteOn)]).toEqual([4_000, 7_000]);
    // O relatório lê as linhas do razão financeiro; a conferência, o evento contábil e a competência do crédito. Data trocada num dos dois aparece.
    const redate = (day: string) => untriggered('fin_ledger_entries', `UPDATE public.fin_ledger_entries SET entry_date = $2::date WHERE basis = 'competencia' AND document_id IN (SELECT id FROM public.fin_documents WHERE origin_ref = $1)`, [putBack.noteId, day]);
    await redate('2026-11-20');
    expect([await gerencial(kpisReport, noteOn), await checked(noteOn)]).toEqual([6_000, 7_000]);
    await redate(noteOn);
    expect(await margins(noteOn)).toMatchObject({ shown: [7_000, 7_000] });
    // Venda cancelada depois de devolvida: a venda, a nota e o custo saem da conta nos dois dias.
    await untriggered('sales_documents', "UPDATE public.sales_documents SET status = 'cancelada' WHERE id = $1", [sale.id]);
    expect([await margins(soldOn), await margins(noteOn)]).toMatchObject([{ shown: [null, null] }, { shown: [6_000, 6_000] }]);
  }, 180_000);

  it('PEND-330: kit com um componente sem custo sai inteiro da margem, na venda e no custo, em Vendas, no caixa e na devolução, com o aviso', async () => {
    const [foot, cushion] = [await createCatalogProduct(admin, A, { name: 'Pé' }), await createCatalogProduct(admin, A, { name: 'Almofada' })];
    const kit = await createCatalogProduct(admin, A, { name: 'Kit Poltrona', type: 'kit' });
    await createKitComponent(admin, A, kit, foot, '1.0000');
    await createKitComponent(admin, A, kit, cushion, '1.0000', 1);
    await move('2026-10-01', { kind: 'purchase_receipt', qtyMilli: 20_000, valueCents: 200_000, productId: foot });
    // A almofada entrou sem custo: sai do estoque, mas sem valor.
    await move('2026-10-01', { kind: 'purchase_receipt', qtyMilli: 20_000, valueCents: 0, productId: cushion });
    const notices = async (day: string) => (await open(kpisReport, { from: day, to: day })).notices?.join(' ') ?? '';

    // Vendas: o kit de 250,00 e, na mesma venda, o pé avulso de 200,00; cada pé custou 100,00.
    const day = '2026-10-15';
    const sale = lab.venda(randomUUID(), 960, day, 25_000, 'u-ana');
    const [kitLine, footLine] = [{ ...sale.lines[0]!, item_id: kit }, { ...sale.lines[0]!, id: randomUUID(), item_id: foot, line_cents: 20_000 }];
    await gravarVendas(admin, A, { vendas: [{ ...sale, lines: [kitLine, footLine] }] }, [unit]);
    for (const [lineId, part] of [[`${kitLine.id}:${foot}`, foot], [`${kitLine.id}:${cushion}`, cushion], [footLine.id, foot]] as const) await move(day, { kind: 'sale_output', qtyMilli: 1_000, productId: part, origin: { kind: 'venda', id: sale.id, lineId } });
    expect(await margins(day)).toEqual({ shown: [5_000, 5_000], notice: true });
    expect(await notices(day)).toMatch(/R\$\s250,00/u);
    expect((await open(kpisReport, { from: day, to: day })).limitations.join(' ')).toContain('Almofada SINTETICO (no kit Kit Poltrona SINTETICO)');

    // Só o kit: não há margem, há aviso.
    const alone = await soldWithOutput(961, '2026-10-16', kit, 25_000, [foot, cushion]);
    expect(await margins('2026-10-16')).toEqual({ shown: [null, null], notice: true });

    // Devolvido e de volta ao estoque em outro dia: nem a receita nem o custo do kit entram na conta desse dia.
    await soldWithOutput(962, '2026-12-18', foot, 20_000);
    await (await returnedOn('2026-12-18', alone))();
    expect(await margins('2026-12-18')).toMatchObject({ shown: [5_000, 5_000] });

    // Caixa: a saída é uma só por produto. Kit e dois pés avulsos de 200,00: um terço do custo de 300,00 é do kit.
    const till = lab.caixa('2026-10-17', 65_000);
    const [first] = till.lines;
    await gravarVendas(admin, A, { caixa: [{ ...till, lines: [{ ...first!, product_id: kit, unit_price_cents: 25_000 }, { ...first!, id: randomUUID(), product_id: foot, quantity: '2.000', unit_price_cents: 20_000 }] }] }, [unit]);
    await move('2026-10-17', { kind: 'pos_sale', qtyMilli: 3_000, productId: foot, posSaleId: till.id });
    await move('2026-10-17', { kind: 'pos_sale', qtyMilli: 1_000, productId: cushion, posSaleId: till.id });
    expect(await margins('2026-10-17')).toEqual({ shown: [5_000, 5_000], notice: true });
  }, 180_000);

  const onHand = async (item: string) => Number((await admin.query('SELECT COALESCE(SUM(quantity), 0)::text AS qty FROM public.inventory_stock_movements WHERE product_id = $1 AND location_id IS NOT NULL', [item])).rows[0].qty);
  const received = async (name: string, units: number, unitCents: number, options: Partial<Parameters<typeof createCatalogProduct>[2]> = {}, more: Partial<StockMovementRequest> = {}) => {
    const id = await createCatalogProduct(admin, A, { name, ...options });
    await move('2026-09-01', { kind: 'purchase_receipt', qtyMilli: units * 1_000, valueCents: units * unitCents, productId: id, ...more });
    return id;
  };
  const undoTasks = async (noteId: string) => (await admin.query<{ data: { title: string; description: string; priority: string; status: string; ownerId: string; lines: Array<{ productId: string; neededMilli: number; availableMilli: number }> } }>(
    `SELECT data FROM public.workspace_records WHERE tenant_id = $1 AND resource = 'tasks' AND data->>'kind' = 'devolucao_cancelada' AND data->>'fiscalDocumentId' = $2`, [tenantId, noteId])).rows.map((row) => row.data);

  it('PEND-328: cancelar a nota de devolução tira a mercadoria do estoque de novo, uma vez só, e a margem acompanha: inteira, parcial, kit, lote e dois cancelamentos ao mesmo tempo', async () => {
    const day = '2026-12-14';
    const vase = await received('Jarro', 30, 4_000);
    // No dia: 200,00 e 100,00 de venda com custo de 40,00 cada = 73,33 %.
    await soldWithOutput(970, day, vase, 20_000);
    await soldWithOutput(971, day, vase, 10_000);
    const untouched = { shown: [7_333, 7_333] };
    expect(await margins(day)).toMatchObject(untouched);
    let number = 971;
    const scenario = async (label: string, item: string, parts: readonly string[], quantity: string, returnedMargin: number, cancel: (noteId: string, putBack: () => Promise<unknown>) => Promise<unknown>, decided = true) => {
      const sale = await soldWithOutput(number += 1, '2026-10-20', item, 10_000, parts);
      const pieces = parts.length > 0 ? parts : [item];
      const stock = async () => Promise.all(pieces.map(onHand));
      const sold = await stock();
      const putBack = await returnedOn(day, sale, quantity);
      if (decided) {
        await putBack();
        expect(await stock(), label).toEqual(sold.map((units) => units + Number(quantity)));
        expect(await margins(day), `${label}: devolvida`).toMatchObject({ shown: [returnedMargin, returnedMargin] });
      }
      await cancel(putBack.noteId, putBack);
      expect(await stock(), `${label}: o cliente ficou com a mercadoria`).toEqual(sold);
      expect(await margins(day), `${label}: cancelada`).toMatchObject(untouched);
      expect(await undoTasks(putBack.noteId), label).toEqual([]);
      const undone = await admin.query(`SELECT b.value_cents::int + u.value_cents::int AS rest FROM public.inventory_stock_movements AS b JOIN public.inventory_stock_movements AS u ON u.reverses_movement_id = b.id WHERE b.origin_id = $1`, [sale.id]);
      expect(undone.rows.every((row) => row.rest === 0), `${label}: pelo valor exato`).toBe(true);
      return { sale, undone: undone.rows.length };
    };
    const once = async (noteId: string) => expect(await cancelNote(noteId, day)).toBe('cancelada');
    // 300,00 - 100,00 de venda e 80,00 - 40,00 de custo = 80 %; metade: 60,00 de custo = 70 %.
    const whole = await scenario('inteira', vase, [], '1', 8_000, once);
    expect(whole.undone).toBe(1);
    await scenario('parcial', vase, [], '0.5', 7_000, once);

    const [base, shade] = [await received('Base', 10, 1_000), await received('Cúpula', 10, 3_000)];
    const kit = await createCatalogProduct(admin, A, { name: 'Kit Abajur', type: 'kit' });
    await createKitComponent(admin, A, kit, base, '1.0000');
    await createKitComponent(admin, A, kit, shade, '1.0000', 1);
    expect((await scenario('kit', kit, [base, shade], '1', 8_000, once)).undone).toBe(2);

    const both = await scenario('dois cancelamentos ao mesmo tempo', vase, [], '1', 8_000, async (noteId) => {
      const answers = await Promise.allSettled([cancelNote(noteId, day), cancelNote(noteId, day)]);
      expect(answers.some((answer) => answer.status === 'fulfilled' && answer.value === 'cancelada')).toBe(true);
    });
    expect(both.undone).toBe(1);
    // A pessoa decide que voltou no mesmo instante em que a nota é cancelada: quem chega depois vê o que o outro fez.
    for (let round = 0; round < 3; round += 1) {
      await scenario('decisão e cancelamento ao mesmo tempo', vase, [], '1', 8_000, async (noteId, putBack) => { await Promise.allSettled([putBack(), cancelNote(noteId, day)]); }, false);
    }

    // A nota refeita devolve a mesma mercadoria de novo.
    const again = await returnedOn(day, whole.sale);
    const sold = await onHand(vase);
    await again();
    expect([await onHand(vase), (await margins(day)).shown]).toEqual([sold + 1, [8_000, 8_000]]);
    await once(again.noteId);
    expect([await onHand(vase), (await margins(day)).shown]).toEqual([sold, [7_333, 7_333]]);
  }, 300_000);

  it('PEND-328: nota de devolução cancelada com a mercadoria já vendida de novo: nada fica negativo, a margem acompanha e uma tarefa pede a decisão; o que ainda está lá sai, no lote dele', async () => {
    const day = '2026-12-16';
    const other = await received('Cesto', 10, 4_000);
    await soldWithOutput(980, day, other, 20_000);
    await soldWithOutput(981, day, other, 10_000);
    const [milk, mug] = [await received('Leite', 1, 1_000, { tracksLots: true, tracksExpiry: true }, { newLot: { code: 'L-970', expiresOn: '2027-06-30' } }), await received('Caneca', 1, 3_000)];
    const kit = await createCatalogProduct(admin, A, { name: 'Kit Café', type: 'kit' });
    await createKitComponent(admin, A, kit, milk, '1.0000');
    await createKitComponent(admin, A, kit, mug, '1.0000', 1);
    const lot = (await admin.query<{ id: string }>('SELECT id::text AS id FROM public.inventory_lots WHERE product_id = $1', [milk])).rows[0]!.id;
    const sale = lab.venda(randomUUID(), 982, '2026-10-21', 10_000, 'u-ana');
    const line = { ...sale.lines[0]!, item_id: kit };
    await gravarVendas(admin, A, { vendas: [{ ...sale, lines: [line] }] }, [unit]);
    await move('2026-10-21', { kind: 'sale_output', qtyMilli: 1_000, productId: milk, lotId: lot, origin: { kind: 'venda', id: sale.id, lineId: `${line.id}:${milk}` } });
    await move('2026-10-21', { kind: 'sale_output', qtyMilli: 1_000, productId: mug, origin: { kind: 'venda', id: sale.id, lineId: `${line.id}:${mug}` } });
    const putBack = await returnedOn(day, { id: sale.id, line: line.id });
    await putBack();
    expect([await onHand(milk), await onHand(mug), (await margins(day)).shown]).toEqual([1, 1, [8_000, 8_000]]);
    await soldWithOutput(983, '2026-10-22', mug, 10_000);

    expect(await cancelNote(putBack.noteId, day)).toBe('cancelada');
    expect([await onHand(milk), await onHand(mug)]).toEqual([0, 0]);
    expect((await admin.query('SELECT lot_id::text AS lot, quantity::text AS qty FROM public.inventory_stock_movements WHERE origin_id = $1 AND reverses_movement_id IS NOT NULL', [sale.id])).rows).toEqual([{ lot, qty: '-1.000' }]);
    expect((await admin.query('SELECT count(*)::int AS n FROM public.inventory_location_balances WHERE tenant_id = $1 AND on_hand < 0', [tenantId])).rows).toEqual([{ n: 0 }]);
    // A venda volta a valer inteira, com o custo dela, qualquer que seja a decisão sobre o saldo.
    expect(await margins(day)).toMatchObject({ shown: [7_333, 7_333] });
    const tasks = await undoTasks(putBack.noteId);
    expect(tasks).toMatchObject([{ status: 'open', priority: 'alta', ownerId: 'dono-1', title: 'Devolução cancelada sem baixa de estoque: venda nº 982', lines: [{ productId: mug, neededMilli: 1_000, availableMilli: 0 }] }]);
    expect(tasks[0]!.description).toContain('Caneca SINTETICO: precisa sair 1, há 0 no depósito e lote em que entrou');
    expect((await admin.query("SELECT count(*)::int AS n FROM public.audit_trail WHERE tenant_id = $1 AND action = 'inventory.sale_return.undo_pending'", [tenantId])).rows).toEqual([{ n: 1 }]);
  }, 180_000);

  it('PEND-330: mudar o kit no cadastro não muda a margem de um mês passado: em Vendas, no caixa e no que a pessoa escolheu não mexer; venda antiga do caixa usa a composição de hoje e diz que é aproximada', async () => {
    const foot = await received('Pé de mesa', 30, 10_000);
    const [cloth, newFoot] = [await createCatalogProduct(admin, A, { name: 'Pano' }), await createCatalogProduct(admin, A, { name: 'Pé novo' })];
    const kit = await createCatalogProduct(admin, A, { name: 'Kit Mesa', type: 'kit' });
    await createKitComponent(admin, A, kit, foot, '1.0000');
    const days = { vendas: '2026-10-25', caixa: '2026-10-26', antiga: '2026-10-27', escolha: '2026-10-28' } as const;
    // 250,00 do kit e 200,00 do pé avulso, com custo de 100,00 cada: 55,56 %.
    await soldWithOutput(990, days.vendas, kit, 25_000, [foot]);
    await soldWithOutput(991, days.vendas, foot, 20_000);
    for (const day of [days.caixa, days.antiga]) {
      const till = lab.caixa(day, 45_000);
      const [first] = till.lines;
      const kitLine = { ...first!, product_id: kit, unit_price_cents: 25_000 };
      await gravarVendas(admin, A, { caixa: [{ ...till, lines: [kitLine, { ...first!, id: randomUUID(), product_id: foot, unit_price_cents: 20_000 }] }] }, [unit]);
      if (day === days.caixa) await untriggered('pos_sale_items', 'UPDATE public.pos_sale_items SET kit_components = $2 WHERE id = $1', [kitLine.id, JSON.stringify([{ productId: foot, factor4: 10_000 }])]);
      await move(day, { kind: 'pos_sale', qtyMilli: 2_000, productId: foot, posSaleId: till.id });
    }
    // O estoque foi completado depois da venda: o pé saiu e a pessoa escolheu não mexer no pano, que não tem custo. O kit fica fora, e fica fora sempre.
    const chosen = await createCatalogProduct(admin, A, { name: 'Kit Escolha', type: 'kit' });
    await createKitComponent(admin, A, chosen, foot, '1.0000');
    await createKitComponent(admin, A, chosen, cloth, '1.0000', 1);
    const completed = lab.venda(randomUUID(), 992, days.escolha, 25_000, 'u-ana');
    await gravarVendas(admin, A, { vendas: [{ ...completed, lines: [{ ...completed.lines[0]!, item_id: chosen }] }] }, [unit]);
    await untriggered('sales_documents', "UPDATE public.sales_documents SET origin = 'contrato' WHERE id = $1", [completed.id]);
    await soldWithOutput(993, days.escolha, foot, 20_000);
    const outputs = new PendingSaleOutputsService(postgresPendingSaleOutputsBackend(database, postgresSalesStore(database)), createSalesInventoryWithReservations({ audit: async () => undefined }));
    const item = (await outputs.preview(A, null)).items.find((row) => row.saleId === completed.id)!;
    await outputs.complete({ scope: A, actorId: 'dono-1', audit: async () => undefined }, completed.id, item.previewHash, item.lines.map((row) => ({ productId: row.productId, takeFromStock: row.productId === foot })));

    const notice = async (day: string) => (await open(kpisReport, { from: day, to: day })).notices?.join(' ') ?? '';
    const now = async () => Object.fromEntries(await Promise.all(Object.entries(days).map(async ([name, day]) => [name, (await margins(day)).shown[1]] as const)));
    const start = { vendas: 5_556, caixa: 5_556, antiga: 5_556, escolha: 5_000 };
    expect(await now()).toEqual(start);
    const first = await Promise.all(Object.values(days).map(notice));

    // Entra um componente sem custo: só a venda antiga do caixa muda (o kit sai inteiro: 200,00 com custo de 100,00).
    await createKitComponent(admin, A, kit, cloth, '1.0000', 1);
    expect(await now()).toEqual({ ...start, antiga: 5_000 });
    const second = await Promise.all(Object.values(days).map(notice));
    // O pé é trocado por outro, e o pano sai dos dois kits: nada muda em Vendas, no caixa com composição nem no que a pessoa escolheu.
    await untriggered('catalog_kit_components', 'UPDATE public.catalog_kit_components SET component_item_id = $3 WHERE kit_item_id = $1 AND component_item_id = $2', [kit, foot, newFoot]);
    await untriggered('catalog_kit_components', 'DELETE FROM public.catalog_kit_components WHERE component_item_id = $1', [cloth]);
    const { antiga: _antiga, ...kept } = await now();
    expect(kept).toEqual({ vendas: 5_556, caixa: 5_556, escolha: 5_000 });
    for (const shown of [first, second]) {
      expect(shown.map((text) => text.includes('Margem aproximada: o kit Kit Mesa SINTETICO foi vendido no caixa antes de o sistema guardar a composição'))).toEqual([false, false, true, false]);
      expect(shown.filter((text) => text.includes('aproximada'))).toHaveLength(1);
    }

    // A migração não volta por cima do que já foi gravado, mesmo para quem não enxerga a empresa.
    await admin.query('BEGIN');
    try {
      const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20261228000360_r27_composicao_do_kit_na_venda.sql', import.meta.url), 'utf8');
      await expect(admin.query(down)).rejects.toThrow(/DZ23_R27_KIT_NA_VENDA_DOWN_COM_DADOS:\d+/u);
    } finally {
      await admin.query('ROLLBACK');
    }
  }, 240_000);

  it('PEND-328: com o mês da nota fechado, a venda e o custo devolvidos saem juntos no dia em que o financeiro lançou, no relatório e na conferência', async () => {
    const jar = await received('Pote', 20, 4_000);
    // Com o mês da nota fechado, o financeiro lança hoje.
    const [noteOn, postedOn] = ['2026-12-19', businessToday()];
    const sale = await soldWithOutput(995, '2026-10-30', jar, 10_000);
    for (const [number, day, cents] of [[996, noteOn, 20_000], [997, noteOn, 10_000], [998, postedOn, 20_000], [999, postedOn, 20_000]] as const) await soldWithOutput(number, day, jar, cents);
    const before = [await margins(noteOn), await margins(postedOn)];
    const lock = (through: string | null) => through === null ? untriggered('fin_period_locks', 'DELETE FROM public.fin_period_locks WHERE tenant_id = $1', [tenantId])
      : untriggered('fin_period_locks', "INSERT INTO public.fin_period_locks (tenant_id, company_id, closed_through, updated_by) VALUES ($1, $2, $3, 'teste')", [tenantId, A.companyId, through]);
    const costOf = (day: string) => database.withTenantScope({ ...A, businessUnitIds: [unit] }, (tx) => cmvBySaleDay(tx, { ...A, from: day, to: day, start: new Date(`${day}T03:00:00Z`), end: new Date(Date.parse(`${day}T03:00:00Z`) + 86_400_000) }));
    const cost = [await costOf(noteOn), await costOf(postedOn)];
    await lock('2026-12-31');
    try {
      const putBack = await returnedOn(noteOn, sale);
      expect((await admin.query(`SELECT DISTINCT e.entry_date::text AS day FROM public.fin_ledger_entries AS e JOIN public.fin_documents AS d ON d.id = e.document_id WHERE d.origin_ref = $1`, [putBack.noteId])).rows).toEqual([{ day: postedOn }]);
      await putBack();
      expect([await costOf(noteOn), await costOf(postedOn)]).toEqual([cost[0], cost[1]! - 4_000]);
      // `margins` confere cada dia com a conferência: dezembro não mudou e janeiro leva a venda e o custo.
      expect(await margins(noteOn)).toEqual(before[0]);
      expect((await margins(postedOn)).shown).not.toEqual(before[1]!.shown);
      // Cancelada no dia da nota, ainda com dezembro fechado: as duas coisas se desfazem no mesmo dia aberto.
      expect(await cancelNote(putBack.noteId, noteOn)).toBe('cancelada');
      expect([await costOf(noteOn), await costOf(postedOn)]).toEqual(cost);
      expect([await margins(noteOn), await margins(postedOn)]).toEqual(before);
    } finally {
      await lock(null);
    }
  }, 180_000);

  /** Lucro Real, o exemplo da margem: compra de 1.000,00 com 255,85 de crédito (estoque 744,15) e venda de 1.500,00 com 383,78 de imposto na nota. */
  const buyForResale = async (good: string, day: string) => {
    await move(day, { kind: 'purchase_receipt', qtyMilli: 1_000, valueCents: 74_415, productId: good });
    const account = await post('pagar', 'custo_mercadorias', 100_000, day);
    const [receipt, line] = [randomUUID(), randomUUID()];
    await untriggered('purchase_receipts', `INSERT INTO public.purchase_receipts (id, tenant_id, company_id, supplier_party_id, location_id, business_unit_id, status, goods_cents, total_cost_cents, payable_document_id, idempotency_key, request_fingerprint,
        confirm_idempotency_key, confirm_fingerprint, confirmed_at, confirmed_by, created_by)
      SELECT $1, $2, $3, $4, l.id, l.business_unit_id, 'confirmado', 100000, 74415, $6, $7, $8, $7, $8, now(), 'teste', 'teste' FROM public.inventory_locations AS l WHERE l.id = $5`,
      [receipt, A.tenantId, A.companyId, party.ana, location, account, `margem-dre-${receipt}`, 'a'.repeat(64)]);
    await untriggered('purchase_receipt_lines', `INSERT INTO public.purchase_receipt_lines (id, tenant_id, company_id, receipt_id, line_no, product_id, qty, purchase_unit, conversion_factor, stock_qty, unit_price_cents, product_cents, cost_cents,
        invoice_issued_on, invoice_supplier_regime, invoice_icms_cents, invoice_pis_cofins_taxed, invoice_own_use, credit_icms_cents, credit_pis_cents, credit_cofins_cents, created_by)
      VALUES ($1, $2, $3, $4, 1, $5, 1, 'UN', 1, 1, 100000, 100000, 74415, $6, 'normal', 18000, true, false, 18000, 1353, 6232, 'teste')`, [line, A.tenantId, A.companyId, receipt, good, day]);
  };
  const sellWithNote = async (number: number, good: string, day: string) => {
    const sale = { ...lab.venda(randomUUID(), number, day, 0, 'u-ana'), lines: [{ id: randomUUID(), item_id: good, description: 'Estante SINTETICO', line_cents: 150_000, allocated_cents: 0 }] };
    await gravarVendas(admin, A, { caixa: [], vendas: [sale] }, [unit]);
    await move(day, { kind: 'sale_output', qtyMilli: 1_000, productId: good, origin: { kind: 'venda', id: sale.id } });
    const noteId = await lab.note({ kind: 'venda', sale: sale.id });
    await untriggered('fiscal_tax_calculations', `UPDATE public.fiscal_tax_calculations SET result = result || $2::jsonb WHERE id = (SELECT calculation_id FROM public.fiscal_documents WHERE id = $1)`,
      [noteId, JSON.stringify({ items: [{ itemId: sale.lines[0]!.id, allocated: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
        taxes: [['icms', 27_000], ['pis', 2_030], ['cofins', 9_348]].map(([taxKind, amountCents]) => ({ taxKind, amountCents, informative: false })) }] })]);
    await post('receber', 'vendas_produtos', 150_000, day);
  };

  it('margem e DRE do Lucro Real: compra de 1.000,00 e venda de 1.500,00 dão 372,07 nas duas, com a guia lançada ou não, no mês ou no seguinte', async () => {
    const [february, march] = [{ from: '2028-02-01', to: '2028-02-29' }, { from: '2028-03-01', to: '2028-03-31' }];
    const now = new Date('2028-04-10T15:00:00Z');
    const good = await createCatalogProduct(admin, A, { name: 'Estante' });
    await buyForResale(good, '2028-02-03');
    await sellWithNote(97_000, good, '2028-02-10');
    const results = async () => {
      const both = [];
      for (const period of [february, march, { from: february.from, to: march.to }]) {
        const report = await open(dreReport, period, { basis: 'competencia' }, { now });
        expect(report.reconciliation.every((item) => item.differenceCents === 0)).toBe(true);
        expect(await raw('dre_gerencial', period)).toMatchObject({ dre_resultado: report.totals.dre_resultado });
        both.push(report.totals.dre_resultado);
      }
      return both;
    };
    // Margem: (1.500,00 − 383,78 − 744,15) ÷ 1.116,22 = 372,07 ÷ 1.116,22 = 33,33 %.
    expect((await open(kpisReport, february, {}, { now })).totals).toMatchObject({ margem_bruta_gerencial_bp: 3_333, margem_mercadoria_bp: 3_333 });
    expect(await raw('indicadores', february)).toMatchObject({ margem_bruta_gerencial_bp: 3_333, margem_mercadoria_bp: 3_333 });
    expect(await results(), 'sem guia').toEqual([37_207, 0, 37_207]);
    await post('pagar', 'impostos_vendas', 2_793, '2028-02-28');
    expect(await results(), 'parte da guia no mês da venda').toEqual([37_207, 0, 37_207]);
    await post('pagar', 'impostos_vendas', 10_000, '2028-03-20');
    expect(await results(), 'o resto no mês seguinte').toEqual([37_207, 0, 37_207]);
    const screen = await new DreService(postgresDreBackend(database)).report(A, { costCenterIds: 'all', bankAccountIds: 'all', businessUnitIds: 'all' }, { from: '2028-02', to: '2028-03', basis: 'competencia' });
    expect(screen.saleTaxes).toEqual({ included: true, addedCents: 0, months: { '2028-02': 10_000, '2028-03': -10_000 }, notesCents: 38_378, purchaseCreditCents: 25_585, postedCents: 12_793, salesWithoutNote: 0 });
  }, 120_000);

  it('guia paga num mês em que o crédito das compras passa do imposto das vendas: o lucro é o mesmo com e sem ela, e a conferência diária refaz a conta', async () => {
    const now = new Date('2029-04-10T15:00:00Z');
    const good = await createCatalogProduct(admin, A, { name: 'Estante do trimestre' });
    await buyForResale(good, '2029-01-03');
    await sellWithNote(97_001, good, '2029-01-10');
    await buyForResale(good, '2029-02-03');
    await sellWithNote(97_002, good, '2029-03-10');
    const results = async () => {
      const shown = [];
      for (const period of [{ from: '2029-01-01', to: '2029-01-31' }, { from: '2029-02-01', to: '2029-02-28' }, { from: '2029-03-01', to: '2029-03-31' }, { from: '2029-01-01', to: '2029-03-31' }]) {
        const report = await open(dreReport, period, { basis: 'competencia' }, { now });
        expect(await raw('dre_gerencial', period)).toMatchObject({ dre_resultado: report.totals.dre_resultado });
        shown.push(report.totals.dre_resultado);
      }
      return shown;
    };
    // Janeiro 1.500,00 − 383,78 − 744,15; fevereiro só a compra, 744,15; março só a venda, 1.116,22.
    const expected = [37_207, -74_415, 111_622, 74_414];
    expect(await results(), 'sem guia').toEqual(expected);
    await post('pagar', 'impostos_vendas', 12_793, '2029-02-20');
    expect(await results(), 'guia de janeiro paga em fevereiro').toEqual(expected);
  }, 120_000);

  it('CBS e IBS a recuperar na compra saem da despesa de quem toma o crédito, voltam na devolução e ficam para quem não toma: a DRE é o custo do estoque', async () => {
    const now = new Date('2030-06-10T15:00:00Z');
    const bought = await buy('2030-03-05', 'por_fora');
    await returnPurchase(bought, true, '2030-04-08', 'credito_fornecedor');
    await buy('2030-05-06', 'sem_credito');
    const shown = [];
    for (const period of [{ from: '2030-03-01', to: '2030-03-31' }, { from: '2030-04-01', to: '2030-04-30' }, { from: '2030-05-01', to: '2030-05-31' }, { from: '2030-03-01', to: '2030-05-31' }]) {
      const report = await open(dreReport, period, { basis: 'competencia' }, { now });
      expect(report.reconciliation.every((item) => item.differenceCents === 0)).toBe(true);
      expect(await raw('dre_gerencial', period)).toMatchObject({ dre_resultado: report.totals.dre_resultado });
      shown.push(report.totals.dre_resultado);
    }
    expect(shown).toEqual([-82_000, 41_000, -108_610, -149_610]);
    const screen = await new DreService(postgresDreBackend(database)).report(A, { costCenterIds: 'all', bankAccountIds: 'all', businessUnitIds: 'all' }, { from: '2030-03', to: '2030-05', basis: 'competencia' });
    expect([screen.saleTaxes?.reformCreditCents, screen.ledgerCheck.differenceCents]).toEqual([4_305, 0]);
  }, 120_000);

  it('compra de fornecedor do Simples: o crédito dentro do preço não mexe na despesa, e a devolução total zera a DRE, com a conta aberta ou paga', async () => {
    const now = new Date('2031-10-10T15:00:00Z');
    const open1 = await buy('2031-03-05', 'dentro_do_preco');
    await returnPurchase(open1, true, '2031-04-08', 'abatimento');
    await returnPurchase(open1, true, '2031-05-08', 'abatimento');
    await returnPurchase(await buy('2031-06-05', 'por_fora'), true, '2031-07-08', 'abatimento');
    await returnPurchase(await buy('2031-08-05', 'dentro_do_preco'), false, '2031-09-08', 'credito_fornecedor');
    const shown = [];
    const checked = [];
    const months = (from: number, to: number) => ({ from: `2031-0${from}-01`, to: new Date(Date.UTC(2031, to, 0)).toISOString().slice(0, 10) });
    for (const period of [months(3, 3), months(4, 4), months(5, 5), months(3, 5), months(6, 6), months(7, 7), months(8, 8), months(9, 9), months(8, 9)]) {
      const { totals } = await open(dreReport, period, { basis: 'competencia' }, { now });
      shown.push(totals.dre_resultado);
      checked.push((await raw('dre_gerencial', period)).dre_resultado);
    }
    expect({ shown, checked }).toEqual({ shown: [-100_000, 50_000, 50_000, 0, -82_000, 41_000, -100_000, 100_000, 0], checked: [-100_000, 50_000, 50_000, 0, -82_000, 41_000, -100_000, 100_000, 0] });
  }, 120_000);

  it('receita líquida: o ICMS, o PIS e a Cofins das notas saem da margem e da DRE uma vez só, e a conferência diária refaz os mesmos números', async () => {
    const [day, february] = [{ from: '2027-02-10', to: '2027-02-10' }, { from: '2027-02-01', to: '2027-02-28' }];
    const now = new Date('2027-03-10T15:00:00Z');
    const dre = async () => open(dreReport, february, { basis: 'competencia' }, { now });
    const cash = async () => (await open(dreReport, february, { basis: 'caixa' }, { now })).totals.dre_resultado;
    const [before, cashBefore] = [(await dre()).totals.dre_resultado as number, await cash()];
    // Devoluções dos outros testes deste arquivo podem estar no mesmo mês: o imposto parte do que já havia.
    const earlier = await database.withTenantScope(A, (tx) => postgresSalesTaxes(tx, A, february));
    await taxedDay(day.from);
    // Vendido 1.500 + 1.250 + 50 + 70 + 200 = 3.070,00, devolvidos 100,00. Imposto 383,78 + 225,00 + 9,00 + 36,00, menos metade de 383,78 = 461,89.
    expect((await open(salesReport, day, {}, { now })).totals).toMatchObject({ faturamentoCents: 307_000, devolucoesCents: NOTE, faturamentoLiquidoCents: 297_000 });
    const facts = await database.withTenantScope(A, (tx) => postgresSalesTaxes(tx, A, day));
    expect(facts).toEqual({ months: [{ month: '2027-02', cents: 46_189 }], cents: 46_189, salesWithoutNote: 1 });
    // A transação do financeiro não escolhe unidade: a venda do caixa conta do mesmo jeito, e as unidades de antes voltam.
    expect(await database.withTenantScope({ ...A, businessUnitIds: [unit] }, async (tx) => [await postgresSalesTaxes(tx, A, day), (await tx.execute(sql`SELECT current_setting('dz23.business_unit_ids', true) AS units`)).rows[0]]))
      .toEqual([facts, { units: unit }]);
    // Receita líquida 2.508,11, menos o banco sem custo (50,00 − 9,00 de imposto), e custo de 11 mesas: 1.367,11 ÷ 2.467,11. Mercadoria com custo: 2.670,00 − 407,89 de imposto = 2.262,11.
    const kpis = await open(kpisReport, day, {}, { now });
    expect(kpis.totals).toMatchObject({ margem_bruta_gerencial_bp: 5_541, margem_mercadoria_bp: 5_137 });
    expect(kpis.limitations.join(' ')).toContain('1 venda do período está sem nota autorizada');
    expect(await raw('indicadores', day)).toMatchObject({ margem_bruta_gerencial_bp: 5_541, margem_mercadoria_bp: 5_137 });
    // DRE: as vendas daqui não têm título; entram a devolução e o imposto das notas.
    const after = await dre();
    expect(after.totals.dre_resultado).toBe(before - NOTE - 46_189);
    expect(after.reconciliation.every((line) => line.differenceCents === 0)).toBe(true);
    const screen = await new DreService(postgresDreBackend(database)).report(A, { costCenterIds: 'all', bankAccountIds: 'all', businessUnitIds: 'all' }, { from: '2027-02', to: '2027-02', basis: 'competencia' });
    expect([screen.ledgerCheck.reportResultCents, screen.saleTaxes]).toEqual([after.totals.dre_resultado, { included: true, addedCents: earlier.cents + 46_189, months: { '2027-02': earlier.cents + 46_189 }, notesCents: earlier.cents + 46_189, purchaseCreditCents: 0, postedCents: 0, salesWithoutNote: earlier.salesWithoutNote + 1 }]);
    expect(await raw('dre_gerencial', february)).toMatchObject({ dre_resultado: after.totals.dre_resultado });
    expect(await cash()).toBe(cashBefore);
    // A empresa lança 200,00 de imposto sobre vendas: o resultado não muda, porque as notas completam só o que falta.
    await post('pagar', 'impostos_vendas', 20_000, '2027-02-11');
    expect((await dre()).totals.dre_resultado).toBe(after.totals.dre_resultado);
    expect(await raw('dre_gerencial', february)).toMatchObject({ dre_resultado: after.totals.dre_resultado });
    // Com a guia maior que o imposto, vale a guia; o imposto devolvido em janeiro já tinha entrado no resultado de janeiro.
    const carried = (await database.withTenantScope(A, (tx) => postgresSalesTaxes(tx, A, { from: '2027-01-01', to: '2027-01-31' }))).cents;
    expect(carried).toBeLessThan(0);
    await post('pagar', 'impostos_vendas', 40_000, '2027-02-11');
    expect((await dre()).totals.dre_resultado).toBe(before + carried - NOTE - 60_000);
    expect(await raw('dre_gerencial', february)).toMatchObject({ dre_resultado: before + carried - NOTE - 60_000 });
    // A outra empresa do grupo não vê nada disto.
    expect(await database.withTenantScope(B, (tx) => postgresSalesTaxes(tx, B, february))).toEqual({ months: [], cents: 0, salesWithoutNote: 0 });
    expect(await database.withTenantScope(B, (tx) => postgresSalesTaxes(tx, A, february))).toEqual({ months: [], cents: 0, salesWithoutNote: 0 });
  });

});

interface Purchase { receipt: string; account: string; cost: number; charged: number }
