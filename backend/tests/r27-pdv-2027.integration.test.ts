import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PosFinanceLedgerService } from '../api/src/finance/pos-finance-ledger.service.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { createSalePricePort, postgresFiscalOriginSources, postgresOriginDraftDependencies } from '../api/src/fiscal/origins/index.js';
import { PostgresPriceCompositionRepository } from '../api/src/fiscal/price-composition/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { createPostgresPosSalesBridge } from '../api/src/pos/pos-sales.bridge.js';
import { DrizzlePricingRepository } from '../api/src/pricing/index.js';
import { SaleV2Service, legacyPosSaleOf, postgresSaleV2Backend } from '../api/src/pos/sales-v2/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { MATRIZ, catalogRepository, fakePreviewContext, officialCodeLookup, operationFor, profileFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { revenueEverywhere } from './helpers/r27-faturamento.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { PosSalesBridge } from '../api/src/pos/pos-sales.bridge.js';
import type { PosSale } from '../api/src/pos/pos.types.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * R27-B6 (C4) no Postgres real (dz23_app, RLS forçado): a venda do caixa com e sem internet, o espelho em Vendas, a composição e os títulos
 * já pagos, aceitos pelas conferências do banco. As regras e o perfil fiscal são SINTETICOS; o resto é o de produção. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const COMPOSITIONS = ['fiscal_price_compositions', 'fiscal_price_composition_lines'] as const;
const NFCE = '0c5a0000-0000-4000-8000-00000000b002';

describeWithDatabase('R27-B6: o caixa em 2027 no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let caneca = '';
  let vaso = '';
  let terminal = '';
  let shiftId = '';
  let bridge: PosSalesBridge<DatabaseTransaction>;
  let vendas: SaleV2Service<DatabaseTransaction>;
  let offline: OfflineSyncService<DatabaseTransaction>;
  let falhas = 0;
  const agora = () => new Date('2027-01-04T15:00:00.000Z');
  const scope = () => ({ ...A, businessUnitIds: [] as string[] });
  const ctx = (): SaleV2ActorContext => ({ scope: scope(), actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined });
  const audit = async () => undefined;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl!, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'r27b6p', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    await admin.query("UPDATE public.fin_bank_accounts SET opening_date = '2026-01-01' WHERE tenant_id = $1", [tenantId]);
    const produto = async (name: string, sku: string, salePriceCents: number) => (await database.withTenantScope(A, (tx) => new DrizzleCatalogRepository(database).create(tx, A, { type: 'produto', format: 'simples',
      name, sku, unit: 'UN', salePriceCents, fiscal: { ncm: '69120000', origin: 0 } }, 'dono-1'))).id;
    caneca = await produto('Caneca SINTETICO', 'CAN-R27', 8_995);
    vaso = await produto('Vaso SINTETICO', 'VAS-R27', 19_990);
    const ledger = new StockLedgerService<DatabaseTransaction>(new PostgresStockLedgerRepository());
    await database.withTenantScope(scope(), async (tx) => {
      const location = await ledger.resolveDefaultSalesLocation(tx, scope(), 'estoquista-1', null);
      for (const productId of [caneca, vaso]) {
        await ledger.post(tx, scope(), 'estoquista-1', [{ kind: 'entry', productId, locationId: location.id, lotId: null, qtyMilli: 100_000, valueCents: 100_000,
          origin: { kind: 'teste_r27', id: randomUUID(), lineId: productId }, effectKey: `r27-entrada:${randomUUID()}`, reason: 'Entrada SINTETICO' }]);
      }
    });
    const matriz = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code, municipal_registration)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:r27b6', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000', '12345') RETURNING id::text AS id`, [tenantId, A.companyId])).rows[0]!.id;
    await adminCompanyScope(admin, A);
    terminal = randomUUID();
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Caixa SINTETICO', $4, 'teste:r27', 'teste:r27')`, [terminal, tenantId, A.companyId, `R27-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query("INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by) VALUES ($1, $2, true, 'teste:r27')", [tenantId, A.companyId]);
    // A empresa vende com o imposto por fora nos orçamentos; no caixa isso não vale.
    await database.withTenantScope(A, (tx) => postgresSalesStore(database).repository.saveSettings(tx, A, { priceTaxMode: 'sem' }, 'dono-1'));

    const clock = { now: agora };
    const rules = catalogRepository();
    recordScenarioRules(rules, [
      { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
      { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
        etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
    ], A);
    const context = fakePreviewContext({}, A.companyId);
    context.state.establishments.set(matriz, { ...context.state.establishments.get(MATRIZ)!, id: matriz });
    context.state.profiles.set(matriz, profileFor(matriz));
    const regra = operationFor({ id: NFCE, name: 'Venda ao consumidor SINTETICO', documentType: 'nfce', ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } });
    context.state.operations.set(NFCE, regra);
    const preview = new FiscalPreviewService({ context, resolver: resolverOf(rules, '2027-01-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
    const price = createSalePricePort<DatabaseTransaction>({
      sources: postgresFiscalOriginSources(database), drafts: { ...postgresOriginDraftDependencies(database, clock), operationRules: async () => [regra] }, preview, profiles: context,
      compositions: new PostgresPriceCompositionRepository(), read: (target, work) => database.withTenantScope(target, work), clock, gates: { ...productionReleaseGates, screen: () => ({ open: true }) },
    });
    bridge = createPostgresPosSalesBridge(database, { finance: new PosFinanceLedgerService<DatabaseTransaction>(), price: { ...price,
      price: async (...args) => { if (falhas > 0) { falhas -= 1; throw new Error('leitura caiu SINTETICO'); } return price.price(...args); } } });
    const taxes = (actor: SaleV2ActorContext, sale: PosSale) => bridge.taxesOf({ scope: scope(), sale, actorId: actor.actorId, audit });
    vendas = new SaleV2Service(postgresSaleV2Backend(database), { now: agora, taxes });
    offline = new OfflineSyncService(postgresOfflineSyncBackend(database), { now: agora, taxes });
    shiftId = (await new ShiftService(postgresShiftBackend(database)).open({ ...ctx(), audit: null } as never, { terminalId: terminal, initialAmountCents: 10_000, operator: 'Caixa SINTETICO' }, `chave-${randomUUID()}`)).shift.id;
    // O turno é da véspera da virada, para o teste valer em qualquer dia do calendário.
    await adminCompanyScope(admin, A);
    await admin.query("UPDATE public.pos_cash_registers SET opened_at = '2026-12-30T12:00:00Z' WHERE id = $1", [shiftId]);
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      for (const table of ['sales_settings', 'price_lists']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      await admin.query('BEGIN');
      for (const table of COMPOSITIONS) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query('DELETE FROM public.fiscal_price_composition_lines WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.fiscal_price_compositions WHERE tenant_id = $1', [tenantId]);
      for (const table of COMPOSITIONS) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const corpo = (deviceId: string = randomUUID()) => ({ deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId, discountCents: 0,
    items: [{ productId: caneca, qtyMilli: 1_000, unitPriceCents: 8_995, discountCents: 0 }, { productId: vaso, qtyMilli: 1_000, unitPriceCents: 19_990, discountCents: 0 }],
    payments: [{ method: 'dinheiro' as const, amountCents: 15_000 }, { method: 'pix' as const, amountCents: 15_000 }], changeCents: 1_015 });
  /** A venda como a rotina a lê, com o dia de 2027 (o banco grava o dia real em que o teste roda). */
  const de2027 = (sale: PosSale): PosSale => ({ ...sale, businessDate: '2027-01-04' });
  const espelhar = (sale: PosSale) => bridge.recordSale({ scope: scope(), sale, actorId: 'caixa-1', audit });
  const razao = async (saleId: string) => {
    await adminCompanyScope(admin, A);
    const { rows } = await admin.query<{ basis: string; categoria: string; total: number }>(`SELECT e.basis, c.system_key AS categoria, sum(e.amount_cents)::int AS total
      FROM public.fin_ledger_entries e JOIN public.fin_categories c ON c.tenant_id = e.tenant_id AND c.id = e.category_id JOIN public.fin_documents d ON d.tenant_id = e.tenant_id AND d.id = e.document_id
      WHERE d.tenant_id = $1 AND d.origin = 'pdv' AND d.origin_ref LIKE $2 GROUP BY 1, 2 ORDER BY 1, 2`, [tenantId, `${saleId}:%`]);
    return Object.fromEntries(rows.map((row) => [`${row.basis} ${row.categoria}`, row.total]));
  };
  const contas = async (saleId: string) => {
    await adminCompanyScope(admin, A);
    return (await admin.query(`SELECT c.payable_cents::int AS total, c.version::int AS versao, d.taxes_on_top_cents::int AS por_fora, (d.total * 100)::int AS venda, d.price_tax_mode AS modo
      FROM public.fiscal_price_compositions c JOIN public.sales_documents d ON d.tenant_id = c.tenant_id AND d.origin = 'pdv' AND d.internal_notes::jsonb ->> 'pdvSaleId' = c.pos_sale_id::text WHERE c.origin_kind = 'pdv' AND c.origin_id = $1`, [saleId])).rows;
  };
  const SEPARADO = { 'caixa cbs_ibs_cobrados': 2_298, 'caixa vendas_produtos': 26_687, 'competencia cbs_ibs_cobrados': 2_298, 'competencia vendas_produtos': 26_687 };
  const INTEIRO = { 'caixa vendas_produtos': 28_985, 'competencia vendas_produtos': 28_985 };

  it('a venda paga 289,85, os títulos nascem separados e a composição fica no nome da venda do caixa', async () => {
    const venda = await vendas.finalize(ctx(), corpo());
    expect(venda).toMatchObject({ totalCents: 28_985, changeCents: 1_015 });
    expect(await razao(venda.id)).toEqual(SEPARADO);
    expect(await espelhar(de2027(legacyPosSaleOf(venda)))).toMatchObject({ created: true });
    expect(await contas(venda.id)).toEqual([{ total: 28_985, versao: 1, por_fora: 0, venda: 28_985, modo: 'inclui' }]);
    expect(await razao(venda.id)).toEqual(SEPARADO);
  });

  it('relatórios: o faturamento é a receita sem CBS e IBS, igual em todo caminho e por item; o cobrado é o que o cliente pagou', async () => {
    // O dia da venda é gravado pelo banco, no dia real em que o teste roda.
    const dia = (dias: number) => new Date(Date.now() + dias * 86_400_000).toISOString();
    const result = await revenueEverywhere(database, A, { from: dia(-30).slice(0, 10), to: dia(30).slice(0, 10) }, new Date(dia(31)));
    const esperado = { faturamento: 26_687, cobrado: 28_985, vendas: 1 };
    expect(result).toMatchObject({ report: esperado, reference: esperado, raw: esperado, built: { faturamento: 26_687, vendas: 1 },
      items: { 'Caneca SINTETICO': 8_283, 'Vaso SINTETICO': 18_404 }, groups: { dia: 26_687, mes: 26_687, vendedor: 26_687, cliente: 26_687, item: 26_687 } });
    expect(result.differences.every((cents) => cents === 0)).toBe(true);
  });

  it('conta que caiu na hora: a venda conclui, e duas sincronizações juntas acertam os títulos já pagos uma vez só; o cancelamento zera', async () => {
    falhas = 1;
    const venda = await vendas.finalize(ctx(), corpo());
    expect(await razao(venda.id)).toEqual(INTEIRO);
    const sale = de2027(legacyPosSaleOf(venda));
    const tentativas = await Promise.allSettled([espelhar(sale), espelhar(sale)]);
    expect(tentativas.map((row) => (row.status === 'fulfilled' ? row.value.salesDocumentId : String(row.reason)))).toEqual([expect.any(String), expect.any(String)]);
    expect(await contas(venda.id)).toHaveLength(1);
    expect(await razao(venda.id)).toEqual(SEPARADO);
    const previa = await vendas.cancelPreview(ctx(), venda.id);
    await vendas.cancel(ctx(), venda.id, { previewHash: previa.previewHash, reason: 'Desistência SINTETICO', idempotencyKey: `chave-${randomUUID()}` });
    expect(Object.values(await razao(venda.id))).toEqual([0, 0, 0, 0]);
  });

  it('comissão sem CBS e IBS: sai da parte líquida de cada item da venda do caixa, e o lançamento guarda a escolha', async () => {
    const pricing = new DrizzlePricingRepository(database);
    await database.withTenantScope(A, async (tx) => {
      const pessoa = await pricing.createSalesperson(tx, A, { name: 'Vendedora SINTETICO', active: true }, 'dono-1');
      await pricing.createCommissionRule(tx, A, { salespersonId: pessoa.id, scope: 'geral', percentBp: 500, base: 'faturamento', active: true }, 'dono-1');
      await postgresSalesStore(database).repository.saveSettings(tx, A, { commissionTaxBase: 'sem_cbs_ibs' }, 'dono-1');
    });
    const venda = await vendas.finalize(ctx(), { ...corpo(), vendor: 'Vendedora SINTETICO' });
    const { salesDocumentId } = await espelhar(de2027(legacyPosSaleOf(venda)));
    await adminCompanyScope(admin, A);
    const { rows } = await admin.query('SELECT (base * 100)::int AS base, (amount * 100)::int AS valor, tax_base FROM public.commission_entries WHERE sale_id = $1 ORDER BY base', [salesDocumentId]);
    // 82,83 e 184,04 sem imposto (89,95 e 199,90 com ele), a 5 %.
    expect(rows).toEqual([{ base: 8_283, valor: 414, tax_base: 'sem_cbs_ibs' }, { base: 18_404, valor: 920, tax_base: 'sem_cbs_ibs' }]);
  });

  it('venda sem internet de 31/12/2026 que chega em 2027: nada separado, sem composição, e o espelho guarda o dia em que ela foi feita', async () => {
    const deviceId = randomUUID();
    await offline.registerDevice(ctx(), { deviceId, terminalId: terminal });
    const envio = corpo(deviceId);
    const resposta = await offline.submit(ctx(), deviceId, { ...envio, items: envio.items.map((item) => ({ ...item, name: 'Item SINTETICO' })), payments: [{ method: 'dinheiro', amountCents: 30_000 }],
      offline: { soldAt: '2026-12-31T22:30:00.000Z' } } as never);
    const sale = await vendas.get(ctx(), resposta.saleId!);
    expect(sale).toMatchObject({ totalCents: 28_985 });
    expect(await razao(sale.id)).toEqual(INTEIRO);
    const { salesDocumentId } = await espelhar(de2027(legacyPosSaleOf(sale)));
    expect(await contas(sale.id)).toEqual([]);
    expect(await razao(sale.id)).toEqual(INTEIRO);
    const espelho = await postgresSalesStore(database).repository.get(A, salesDocumentId!);
    expect(espelho).toMatchObject({ issueDate: '2027-01-04' });
    expect(JSON.parse(espelho!.internalNotes!)).toEqual({ pdvSaleId: sale.id, soldOn: '2026-12-31' });
    expect(await postgresSalesStore(database).repository.get(B, salesDocumentId!)).toBeNull();
  });
});
