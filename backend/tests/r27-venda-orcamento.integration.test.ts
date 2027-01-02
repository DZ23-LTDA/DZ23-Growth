import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleCatalogRepository } from '../api/src/catalog/catalog.repository.js';
import { computeCommissionEntries, drizzleCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DreService, postgresDreBackend } from '../api/src/finance/dre/dre.service.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { createSalePricePort, postgresFiscalOriginSources, postgresOriginDraftDependencies } from '../api/src/fiscal/origins/index.js';
import { postgresPriceTaxCounts } from '../api/src/fiscal/readiness/price-tax-guide.js';
import { PostgresPriceCompositionRepository } from '../api/src/fiscal/price-composition/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { ChargesService, DrizzleChargesRepository } from '../api/src/payments/charges/index.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { UncollectedTaxesService, postgresUncollectedTaxesBackend } from '../api/src/sales/uncollected-taxes.service.js';
import { validEnv } from './helpers/env.js';
import { cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { catalogRepository, fakePreviewContext, MATRIZ, officialCodeLookup, OPERATION_ID, operationFor, profileFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { revenueEverywhere } from './helpers/r27-faturamento.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { CreateChargeInput, PaymentProvider } from '../api/src/payments/payment-provider.port.js';
import type { PaymentProviderRouter, ResolvedPaymentProvider } from '../api/src/payments/payment-router.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * R27-B6 (C2) no Postgres real (dz23_app, RLS forçado): orçamento, pedido e venda com imposto por fora. O total da venda, as parcelas, o
 * título no razão e a composição são o mesmo valor, gravados na mesma transação. As regras e o perfil fiscal são SINTETICOS; vendas,
 * razão, catálogo, estabelecimento e composição são os de produção. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const TABLES = ['fiscal_price_compositions', 'fiscal_price_composition_lines'] as const;

describeWithDatabase('R27-B6: orçamento, pedido e venda com imposto por fora no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const audits: AuditEvent[] = [];
  let database: DatabaseService;
  let tenantId: string;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let party: string;
  let mesa: string;
  let sales: SalesService<DatabaseTransaction>;
  let receivables: ReturnType<typeof createLedgerReceivablesAdapter>;
  let hoje = '2027-03-04';

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl!, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'r27b6v', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    party = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, taxpayer_indicator, buyer_type, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente SINTETICO', 'cnpj', '11444777000161', 'nao_contribuinte', 'particular', 'dono', 'dono', 'dono')`, [party, tenantId, A.companyId]);
    await admin.query(`INSERT INTO public.party_addresses (tenant_id, company_id, party_id, kind, street, number, district, city, city_ibge, state, postal_code, created_by, updated_by)
      VALUES ($1, $2, $3, 'principal', 'Rua SINTETICA', '10', 'Centro', 'São Paulo', '3550308', 'SP', '01001000', 'dono', 'dono')`, [tenantId, A.companyId, party]);
    mesa = (await database.withTenantScope(A, (tx) => new DrizzleCatalogRepository(database).create(tx, A, { type: 'produto', format: 'simples', name: 'Mesa SINTETICO', sku: 'MESA-R27',
      unit: 'UN', salePriceCents: 100_000, fiscal: { ncm: '94036000', origin: 0 } }, 'dono'))).id;
    const matriz = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by, uf, city_ibge, street, address_number, district, postal_code)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:r27b6', 'SP', '3550308', 'Rua SINTETICA', '100', 'Centro', '01001000') RETURNING id::text AS id`, [tenantId, A.companyId])).rows[0]!.id;
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");

    const clock = { now: () => new Date(`${hoje}T15:00:00.000Z`) };
    const rules = catalogRepository();
    recordScenarioRules(rules, [
      { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
      { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
        etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
    ], A);
    const context = fakePreviewContext({}, A.companyId);
    context.state.establishments.set(matriz, { ...context.state.establishments.get(MATRIZ)!, id: matriz });
    context.state.profiles.set(matriz, profileFor(matriz));
    const regra = operationFor({ ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' } });
    context.state.operations.set(OPERATION_ID, regra);
    const preview = new FiscalPreviewService({ context, resolver: resolverOf(rules, '2027-03-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
    receivables = createLedgerReceivablesAdapter(database, { now: () => clock.now() });
    sales = new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables, commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: new NoopInventoryPort(),
      today: () => hoje,
      price: createSalePricePort<DatabaseTransaction>({
        sources: postgresFiscalOriginSources(database), drafts: { ...postgresOriginDraftDependencies(database, clock), operationRules: async () => [regra] }, preview, profiles: context,
        compositions: new PostgresPriceCompositionRepository(), read: (scope, work) => database.withTenantScope(scope, work), clock, gates: { ...productionReleaseGates, screen: () => ({ open: true }) },
      }),
    });
    await database.withTenantScope(A, (tx) => postgresSalesStore(database).repository.saveSettings(tx, A, { priceTaxMode: 'sem' }, 'dono'));
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      for (const table of ['sales_settings', 'price_lists']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
      await admin.query('BEGIN');
      for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query('DELETE FROM public.fiscal_price_composition_lines WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.fiscal_price_compositions WHERE tenant_id = $1', [tenantId]);
      for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      await admin.query('DELETE FROM public.fin_charges WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const contexto = (): SalesContext => ({ scope: A, actorId: 'dono', canApprove: true, audit: async (event) => { audits.push(event); }, authorize: () => undefined });
  const corpo = (kind: 'venda' | 'orcamento', extra: object = {}) => ({ kind, idempotencyKey: `chave-${randomUUID()}`, partyId: party, items: [{ itemId: mesa, quantity: '1', unitPriceCents: 100_000 }], ...extra });
  const gravada = async (id: string) => (await admin.query(`SELECT d.total::text AS total, d.taxes_on_top_cents::int AS por_fora, d.price_tax_mode AS modo,
      (SELECT sum(i.amount)::text FROM public.sales_document_installments i WHERE i.document_id = d.id) AS parcelas,
      (SELECT c.payable_cents::int FROM public.fiscal_price_compositions c WHERE c.tenant_id = d.tenant_id AND c.origin_kind = 'venda' AND c.origin_id = d.id::text) AS composicao,
      (SELECT count(*)::int FROM public.fiscal_price_composition_lines l JOIN public.sales_document_items s ON s.id::text = l.item_id::text WHERE s.document_id = d.id) AS linhas
    FROM public.sales_documents d WHERE d.id = $1`, [id])).rows[0] as Record<string, unknown>;

  it('venda: total, parcelas, título no razão e composição com o mesmo valor; duplo clique grava uma vez', async () => {
    const pedido = corpo('venda', { expectedTotalCents: 108_610 });
    const [venda, repetida] = await Promise.all([sales.create(contexto(), pedido), sales.create(contexto(), pedido)]);
    expect(repetida.id).toBe(venda.id);
    expect(venda).toMatchObject({ priceTaxMode: 'sem', totals: { itemsCents: 100_000, taxesOnTopCents: 8_610, totalCents: 108_610 } });
    expect(await gravada(venda.id)).toEqual({ total: '1086.10', por_fora: 8_610, modo: 'sem', parcelas: '1086.10', composicao: 108_610, linhas: 1 });
    expect((await receivables.statusForSale(A, venda.id)).map((row) => [row.installment, row.amountCents])).toEqual([[1, 108_610]]);
    expect(await sales.get(B, venda.id)).toBeNull();
  });

  it('orçamento guarda o total com imposto sem composição; a venda dele cobra o mesmo', async () => {
    const orcamento = await sales.create(contexto(), corpo('orcamento'));
    expect(await gravada(orcamento.id)).toMatchObject({ total: '1086.10', por_fora: 8_610, composicao: null });
    const mudado = await sales.update(contexto(), orcamento.id, { version: orcamento.version, freightCents: 1_000 });
    expect(mudado.totals.totalCents).toBeGreaterThan(109_610);
    const venda = await sales.convert(contexto(), orcamento.id, { to: 'venda', idempotencyKey: `converte-${randomUUID()}` });
    expect(venda.totals).toEqual(mudado.totals);
    expect(await gravada(venda.id)).toMatchObject({ composicao: mudado.totals.totalCents, linhas: 1 });
  });

  it('sem conferir o total nada é gravado: nem venda, nem número, nem composição', async () => {
    const contar = async () => (await admin.query('SELECT (SELECT count(*)::int FROM public.sales_documents WHERE tenant_id = $1) AS vendas, (SELECT count(*)::int FROM public.fiscal_price_compositions WHERE tenant_id = $1) AS composicoes', [tenantId])).rows[0];
    const antes = await contar();
    await expect(sales.create(contexto(), corpo('venda'))).rejects.toMatchObject({ code: 'SALES_TOTAL_CHANGED', details: { totalCents: 108_610 } });
    expect(await contar()).toEqual(antes);
  });

  it('31/12/2026: a venda sai com o preço combinado, sem imposto por fora e sem composição', async () => {
    hoje = '2026-12-31';
    const venda = await sales.create(contexto(), corpo('venda'));
    hoje = '2027-03-04';
    expect(await gravada(venda.id)).toEqual({ total: '1000.00', por_fora: 0, modo: 'sem', parcelas: '1000.00', composicao: null, linhas: 0 });
  });

  it('orçamento de 2026 de cliente sem resposta: a conversão de 2027 pergunta e não muda nada; respondido, vira venda com o que já estava preenchido', async () => {
    const responder = (tipo: string | null) => admin.query('UPDATE public.parties SET buyer_type = $2 WHERE id = $1', [party, tipo]);
    await responder(null);
    try {
      hoje = '2026-12-31';
      const orcamento = await sales.create(contexto(), corpo('orcamento', { notes: 'Entregar pela manhã' }));
      hoje = '2027-03-04';
      const converter = () => sales.convert(contexto(), orcamento.id, { to: 'venda', idempotencyKey: 'converte-virada-SINTETICO', expectedTotalCents: 108_610 });
      await expect(converter()).rejects.toMatchObject({ code: 'PUBLIC_BUYER_UNCONFIRMED' });
      expect(await sales.get(A, orcamento.id)).toEqual(orcamento);
      await responder('particular');
      const venda = await converter();
      expect(venda).toMatchObject({ kind: 'venda', notes: 'Entregar pela manhã', totals: { itemsCents: 100_000, taxesOnTopCents: 8_610, totalCents: 108_610 } });
      expect((await converter()).id).toBe(venda.id);
      expect(await gravada(venda.id)).toMatchObject({ total: '1086.10', parcelas: '1086.10', composicao: 108_610 });
    } finally {
      hoje = '2027-03-04';
      await responder('particular');
    }
  });

  const rateio = async (documentKey: string) => Object.fromEntries((await admin.query<{ chave: string; centavos: number }>(`SELECT c.system_key AS chave, a.amount_cents::int AS centavos
      FROM public.fin_documents d JOIN public.fin_allocations a ON a.document_id = d.id JOIN public.fin_categories c ON c.id = a.category_id
     WHERE d.tenant_id = $1 AND d.idempotency_key = $2`, [tenantId, documentKey])).rows.map((row) => [row.chave, row.centavos]));

  it('P4: o título separa a receita do imposto', async () => {
    const venda = await sales.create(contexto(), corpo('venda', { expectedTotalCents: 108_610 }));
    expect(await rateio(`venda:${venda.id}`)).toEqual({ vendas_produtos: 100_000, cbs_ibs_cobrados: 8_610 });
  });

  it('P4: o DRE mostra 1.000,00 de receita por venda, com o imposto fora do resultado', async () => {
    const dre = new DreService<DatabaseTransaction>(postgresDreBackend(database));
    const janeiro = async () => {
      const report = await dre.report(A, { costCenterIds: 'all', bankAccountIds: 'all' }, { from: '2027-03', to: '2027-03', basis: 'competencia' });
      const linha = (key: string) => report.lines.find((row) => row.key === key)?.totalCents ?? 0;
      return { receita: linha('receita_bruta'), resultado: linha('lucro_liquido'), impostos: linha('tributos_cobrados'), semLinha: report.unclassified.totalCents, diferenca: report.ledgerCheck.differenceCents };
    };
    const antes = await janeiro();
    await sales.create(contexto(), corpo('venda', { expectedTotalCents: 108_610 }));
    const depois = await janeiro();
    expect(depois).toEqual({ receita: antes.receita + 100_000, resultado: antes.resultado + 100_000, impostos: antes.impostos + 8_610, semLinha: 0, diferenca: 0 });
  });

  it('P7: o faturamento é a receita do DRE nos dois modos: 1.000,00 com imposto por fora, 920,72 com ele dentro do preço', async () => {
    const janeiro = () => revenueEverywhere(database, A, { from: '2027-03-01', to: '2027-03-31' }, new Date('2027-04-01T15:00:00.000Z'));
    const modo = (priceTaxMode: 'inclui' | 'sem') => database.withTenantScope(A, (tx) => postgresSalesStore(database).repository.saveSettings(tx, A, { priceTaxMode }, 'dono'));
    const antes = await janeiro();
    await sales.create(contexto(), corpo('venda', { expectedTotalCents: 108_610 }));
    const porFora = await janeiro();
    await modo('inclui');
    try { await sales.create(contexto(), corpo('venda')); } finally { await modo('sem'); }
    const dentro = await janeiro();
    for (const caminho of ['report', 'reference', 'raw'] as const) {
      const soma = (de: typeof antes, faturamento: number, cobrado: number) => ({ faturamento: de[caminho].faturamento + faturamento, cobrado: de[caminho].cobrado + cobrado, vendas: de[caminho].vendas + 1 });
      expect(porFora[caminho], caminho).toEqual(soma(antes, 100_000, 108_610));
      expect(dentro[caminho], caminho).toEqual(soma(porFora, 92_072, 100_000));
    }
    expect(dentro.built.faturamento - antes.built.faturamento).toBe(192_072);
    expect([...antes.differences, ...dentro.differences].every((cents) => cents === 0)).toBe(true);
  });

  it('comissão: 50,00 pelo combinado e 46,04 sem CBS e IBS; com o imposto por fora, 50,00 nas duas; outra empresa não lê a conta', async () => {
    const salvar = (patch: { priceTaxMode?: 'inclui' | 'sem'; commissionTaxBase?: 'combinado' | 'sem_cbs_ibs' }) =>
      database.withTenantScope(A, (tx) => postgresSalesStore(database).repository.saveSettings(tx, A, patch, 'dono'));
    const { directory } = drizzleCommissionStore(database);
    const salesperson = { id: randomUUID(), name: 'Vendedora SINTETICO', active: true };
    const comissao = async (venda: Awaited<ReturnType<typeof sales.create>>, empresa: EstoqueScope = A) => {
      const taxes = await database.withTenantScope(empresa, (tx) => directory.saleTaxesOf(empresa, venda, tx));
      const drafts = computeCommissionEntries({ ...venda, salespersonId: salesperson.id }, { salesperson, categoriesByItem: new Map(), ...(taxes ? { taxes } : {}),
        rules: [{ id: randomUUID(), scope: 'geral', salespersonId: salesperson.id, percentBp: 500, base: 'faturamento', active: true }] });
      return drafts.reduce((sum, row) => sum + row.amountCents, 0);
    };
    const porFora = await sales.create(contexto(), corpo('venda', { expectedTotalCents: 108_610 }));
    await salvar({ priceTaxMode: 'inclui' });
    try {
      const dentro = await sales.create(contexto(), corpo('venda'));
      expect([await comissao(porFora), await comissao(dentro)]).toEqual([5_000, 5_000]);
      await salvar({ commissionTaxBase: 'sem_cbs_ibs' });
      expect([await comissao(porFora), await comissao(dentro)]).toEqual([5_000, 4_604]);
      expect(await comissao(dentro, B)).toBe(5_000);
    } finally { await salvar({ priceTaxMode: 'sem', commissionTaxBase: 'combinado' }); }
  });

  it('configuração do preço: conta os orçamentos abertos que não mudam, só da própria empresa', async () => {
    const contar = postgresPriceTaxCounts(database);
    const antes = await contar(A);
    await sales.create(contexto(), corpo('orcamento'));
    expect(await contar(A)).toEqual({ ...antes, openQuotes: antes.openQuotes + 1 });
    expect(await contar(B)).toEqual({ openQuotes: 0, contracts: 0, priceLists: 0 });
  });

  it('P4 (D5): Pix, boleto e link de cartão pedem ao provedor o total com imposto, nunca o preço sem ele', async () => {
    const pedidos: CreateChargeInput[] = [];
    const provider = { id: 'simulador', supports: ['pix', 'boleto_pix', 'cartao_link'], createCharge: async (input: CreateChargeInput) => {
      pedidos.push(input);
      return { providerChargeId: `sim_${input.chargeId}`, status: 'ativa' };
    } } as unknown as PaymentProvider;
    const resolved = async (): Promise<ResolvedPaymentProvider> => ({ key: 'parceiro_asaas', simulated: true, provider, release: async () => undefined });
    const router = { resolve: resolved, resolveByKey: resolved, forKind: async () => provider, byId: async () => provider } as unknown as PaymentProviderRouter;
    const repository = new DrizzleChargesRepository(database);
    const charges = new ChargesService<DatabaseTransaction>({ backend: { repository, publicScope: repository, transaction: (scope, work) => database.withTenantScope(scope, work) }, router,
      publicBaseUrl: 'https://app.dz23.test', tokenSecret: 'segredo-SINTETICO-de-teste-com-32-bytes', now: () => new Date('2027-03-04T15:00:00.000Z') });
    for (const kind of ['pix', 'boleto_pix', 'cartao_link'] as const) {
      const venda = await sales.create(contexto(), corpo('venda', { expectedTotalCents: 108_610 }));
      const parcela = (await admin.query<{ id: string }>('SELECT i.id::text AS id FROM public.fin_installments i JOIN public.fin_documents d ON d.id = i.document_id WHERE d.tenant_id = $1 AND d.idempotency_key = $2',
        [tenantId, `venda:${venda.id}`])).rows[0]!.id;
      const { charge } = await charges.create({ actorId: 'dono', audit: async () => undefined, authorize: () => undefined }, A, { installmentId: parcela, kind, idempotencyKey: `cobranca-${randomUUID()}` });
      expect(charge.amountCents, kind).toBe(108_610);
    }
    expect(pedidos.map((pedido) => [pedido.kind, pedido.amountCents])).toEqual([['pix', 108_610], ['boleto_pix', 108_610], ['cartao_link', 108_610]]);
  });

  it('P4 (PEND-146): venda de 2026 cobrada sem o IPI aparece na prévia; a diferença vira um título à parte e a venda não muda', async () => {
    hoje = '2026-12-31';
    const venda = await sales.create(contexto(), corpo('venda'));
    hoje = '2027-03-04';
    const antes = await gravada(venda.id);
    const price = { price: async () => ({ taxesOnTopCents: 5_000, taxes: { cbsCents: 0, ibsCents: 0, otherOnTopCents: 5_000 }, block: null }) };
    const service = new UncollectedTaxesService<DatabaseTransaction>(postgresUncollectedTaxesBackend(database, postgresSalesStore(database), receivables), price);
    const preview = await service.preview(A, null);
    expect(preview.items.find((item) => item.saleId === venda.id)).toMatchObject({ customerName: 'Cliente SINTETICO', chargedCents: 100_000, noteCents: 105_000, differenceCents: 5_000, receivedCents: 0, noteIssued: false });
    expect((await service.preview(B, null)).items).toEqual([]);

    const cobrar = () => service.charge(contexto(), { previewHash: preview.previewHash, after: null, saleIds: [venda.id], dueDate: '2027-03-15' });
    const resultados = await Promise.allSettled([cobrar(), cobrar()]);
    expect(resultados.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(await rateio(`venda-tributos:${venda.id}`)).toEqual({ ipi_st_cobrados: 5_000 });
    expect(await gravada(venda.id)).toEqual(antes);
    expect(await database.withTenantScope(A, (tx) => postgresFiscalOriginSources(database).taxSupplement!(tx, A, venda.id))).toEqual({ dueDate: '2027-03-15', amountCents: 5_000, method: expect.any(String) });
    expect((await service.preview(A, null)).items.map((item) => item.saleId)).not.toContain(venda.id);

    await sales.cancel(contexto(), venda.id, { reason: 'desistência SINTETICO' });
    expect(await database.withTenantScope(A, (tx) => postgresFiscalOriginSources(database).taxSupplement!(tx, A, venda.id))).toBeNull();
  });

  it('P4: o banco só cria a categoria do imposto para a empresa da transação, e a volta da migração recusa com o grupo em uso', async () => {
    await expect(database.withTenantScope(B, (tx) => tx.execute(sql`SELECT dz23_private.f4_finance_system_category(${tenantId}, ${A.companyId}, 'cbs_ibs_cobrados')`))).rejects.toThrow();
    const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20261228000300_r27_tributos_cobrados.sql', import.meta.url), 'utf8');
    await admin.query('BEGIN');
    try {
      await expect(admin.query(down)).rejects.toThrow('DZ23_R27_TRIBUTOS_COBRADOS_DOWN_COM_DADOS');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('o banco recusa a venda confirmada com imposto por fora e sem a conta gravada', async () => {
    const orcamento = await sales.create(contexto(), corpo('orcamento'));
    await expect(database.withTenantScope(A, async (tx) => {
      await tx.execute(sql`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total,
        taxes_on_top_cents, price_tax_mode, origin, owner_id, created_by)
      SELECT ${randomUUID()}::uuid, tenant_id, company_id, 'venda', 999999, 'confirmada', party_id, issue_date, items_total, total, taxes_on_top_cents, price_tax_mode, origin, owner_id, created_by
        FROM public.sales_documents WHERE id = ${orcamento.id}::uuid`);
      // Só esta conferência agora: a dos itens e parcelas, também do fim da transação, recusaria antes por outro motivo.
      await tx.execute(sql`SET CONSTRAINTS public.trg_sales_documents_taxes_on_top IMMEDIATE`);
    })).rejects.toSatisfy((error) => JSON.stringify([(error as Error).message, ((error as Error).cause as Error | undefined)?.message]).includes('SALES_TAXES_ON_TOP_WITHOUT_COMPOSITION'));
  });
});
