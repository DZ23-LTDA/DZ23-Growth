import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createTaxFiscalDocumentComposer } from '../api/src/fiscal/issuance/index.js';
import { originPayloadOf } from '../api/src/fiscal/origins/origin-composer.js';
import { postgresFiscalOriginSources } from '../api/src/fiscal/origins/origin-sources.js';
import { createSaleOriginReader } from '../api/src/fiscal/origins/sale-origin.reader.js';
import { PostgresPriceCompositionRepository, PriceCompositionService } from '../api/src/fiscal/price-composition/index.js';
import { CompanyTaxRulesService, PostgresTaxRuleRepository, createTaxRuleResolver, postgresCompanyTaxRulesBackend } from '../api/src/fiscal/tax-rules/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { validEnv } from './helpers/env.js';
import { cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { catalogRepository, fakePreviewContext, MATRIZ, officialCodeLookup, OPERATION_ID, operationFor, profileFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { CompositionRequest, PreparedComposition } from '../api/src/fiscal/price-composition/index.js';
import type { PriceTaxMode } from '../shared/src/price-tax.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * R27-B6 (C1) no Postgres real (dz23_app, RLS forçado): preparar, gravar a venda com a composição na mesma transação, ler pela origem e compor a nota.
 * O que o banco guardou, o que a venda cobra e o que a nota diz são o mesmo valor, em centavos. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const TABLES = ['fiscal_price_compositions', 'fiscal_price_composition_lines'] as const;

describeWithDatabase('R27-B6: serviço de composição no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const repository = new PostgresPriceCompositionRepository();
  let database: DatabaseService;
  let tenantId: string;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let party: string;
  let item: string;
  let matriz: string;
  let service: PriceCompositionService<DatabaseTransaction>;
  let preview: FiscalPreviewService;
  /** P257: a base do ICMS vem da escolha gravada no banco; o resto, do mesmo catálogo SINTETICO. */
  let chosen: { preview: FiscalPreviewService; service: PriceCompositionService<DatabaseTransaction> };
  let operacao: (ipi: boolean) => void;
  let sequence = 0;

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl!, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'r27b6', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    party = randomUUID();
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente SINTETICO', 'dono', 'dono', 'dono')`, [party, tenantId, A.companyId]);
    item = await createCatalogProduct(admin, A, { name: 'Item R27 SINTETICO' });
    matriz = (await admin.query<{ id: string }>(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, time_zone, created_by)
      VALUES ($1, $2, true, 'Matriz SINTETICO', '11222333000181', 'America/Sao_Paulo', 'teste:r27b6') RETURNING id::text AS id`, [tenantId, A.companyId])).rows[0]!.id;
    await admin.query("SELECT set_config('dz23.tenant_id', '', false), set_config('dz23.company_id', '', false)");

    const rules = catalogRepository();
    recordScenarioRules(rules, [
      { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
      { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
        etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
    ], A);
    const context = fakePreviewContext({}, A.companyId);
    const establishment = context.state.establishments.get(MATRIZ)!;
    context.state.establishments.set(matriz, { ...establishment, id: matriz });
    context.state.profiles.set(matriz, profileFor(matriz));
    operacao = (ipi) => context.state.operations.set(OPERATION_ID, operationFor({ ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' }, icms: { cst: '00', ratePpm: null },
      ...(ipi ? { ipi: { cst: '50', useTipi: true } } : {}) }));
    operacao(false);
    preview = new FiscalPreviewService({ context, resolver: resolverOf(rules, '2027-03-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock: { now: () => new Date('2027-03-20T12:00:00.000Z') } });
    service = new PriceCompositionService({ preview, repository });
    const [memory, stored] = [resolverOf(rules, '2027-03-31T00:00:00.000Z'), createTaxRuleResolver({ repository: new PostgresTaxRuleRepository(database), clock: { now: () => new Date(Date.now() + 1000) } })];
    const withChoice = new FiscalPreviewService({ context, codes: () => officialCodeLookup(), clock: { now: () => new Date() }, resolver: { resolve: (scope, query) => (query.match.operationId === 'base-do-icms:cbs-ibs'
      ? stored.resolve(scope, query) : memory.resolve(scope, { ...query, knownAt: new Date('2027-03-20T12:00:00.000Z') })) } });
    chosen = { preview: withChoice, service: new PriceCompositionService({ preview: withChoice, repository }) };
  });

  afterAll(async () => {
    if (tenantId) {
      await admin.query('BEGIN');
      await admin.query('ALTER TABLE public.fiscal_company_tax_rules DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.fiscal_company_tax_rules WHERE tenant_id::text = $1', [tenantId]);
      await admin.query('ALTER TABLE public.fiscal_company_tax_rules ENABLE TRIGGER USER');
      for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query('DELETE FROM public.fiscal_price_composition_lines WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.fiscal_price_compositions WHERE tenant_id = $1', [tenantId]);
      for (const table of TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  const pedido = (lineId: string, mode: PriceTaxMode, factDate: string, unitCents = 100_000): CompositionRequest => ({ mode, documents: [{
    establishmentId: matriz, model: 'nfe', purpose: 'normal', factDate, draft: { operationRuleId: OPERATION_ID,
      recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false }, header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
      items: [{ itemId: lineId, description: 'Item SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: null, indOp: null, quantity: '1', unitCents, discountCents: 0,
        selectiveTaxTrigger: false }] } }] });

  async function preparar(request: CompositionRequest): Promise<PreparedComposition> {
    const result = await service.prepare(A, request);
    if (result.kind !== 'composta') throw new Error(`esperava composta, veio ${result.reason}`);
    return result.value;
  }

  async function gravarVenda(tx: DatabaseTransaction, saleId: string, lineId: string, prepared: Pick<PreparedComposition, 'payableCents' | 'mode' | 'factDate'>, agreedCents = 100_000,
    orderId: string | null = null): Promise<void> {
    sequence += 1;
    await tx.execute(sql`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, taxes_on_top_cents, price_tax_mode, origin, service_order_id,
        owner_id, created_by)
      VALUES (${saleId}, ${tenantId}, ${A.companyId}, 'venda', ${sequence}, 'confirmada', ${party}::uuid, ${prepared.factDate}::date, ${agreedCents}::numeric / 100, ${prepared.payableCents}::numeric / 100,
        ${prepared.payableCents - agreedCents}, ${prepared.mode}, ${orderId ? 'ordem_servico' : 'manual'}, ${orderId}::uuid, 'dono', 'teste:r27b6')`);
    await tx.execute(sql`INSERT INTO public.sales_document_items (id, tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total, created_by)
      VALUES (${lineId}, ${tenantId}, ${A.companyId}, ${saleId}, 1, ${item}::uuid, 'Item SINTETICO', 1, ${agreedCents}::numeric / 100, ${agreedCents}::numeric / 100, 'teste:r27b6')`);
  }

  it.each([
    ['2027, imposto por fora', 'sem', '2027-03-04', false, 108_610],
    ['2027, imposto dentro', 'inclui', '2027-03-04', false, 100_000],
    ['2027, imposto dentro e IPI por cima', 'inclui', '2027-03-04', true, 102_992],
    ['2026, só o IPI por cima', 'inclui', '2026-12-31', true, 103_250],
  ] as const)('%s: venda gravada, origem lida do banco e nota dão o mesmo valor', async (_nome, mode, factDate, ipi, esperado) => {
    operacao(ipi);
    const [saleId, lineId] = [randomUUID(), randomUUID()];
    const request = pedido(lineId, mode, factDate);
    const prepared = await preparar(request);
    expect(prepared.payableCents).toBe(esperado);
    await database.withTenantScope(A, async (tx) => {
      await gravarVenda(tx, saleId, lineId, prepared);
      await service.commit(tx, A, prepared, { kind: 'venda', id: saleId }, request, 'vendas-1');
    });
    const nota = await database.withTenantScope(A, async (tx) => {
      const snapshot = await createSaleOriginReader(postgresFiscalOriginSources(database)).read(tx, A, { kind: 'venda', id: saleId }, { actorId: 'dono' });
      const payload = originPayloadOf(snapshot);
      expect(payload.totalCents).toBe(esperado);
      expect(payload.price).toMatchObject({ mode: prepared.mode, recorded: { payableCents: esperado, compositionHash: prepared.compositionHash } });
      return createTaxFiscalDocumentComposer(preview).compose(tx, { scope: A, actorId: 'dono', type: 'nfe', purpose: 'normal', establishmentId: matriz, knownAt: new Date('2027-03-20T12:00:00.000Z'),
        origin: { ...snapshot, payload: { ...snapshot.payload, fiscal: request.documents[0]!.draft } } });
    });
    expect((nota.document as { totais: { aPagarCents?: number; documentoCents: number } }).totais).toMatchObject(factDate < '2027' ? { documentoCents: esperado } : { aPagarCents: esperado });
    const outra = await database.withTenantScope(B, (tx) => service.find(tx, B, { kind: 'venda', id: saleId }));
    expect(outra).toBeNull();
  });

  it('venda que nasceu na ordem de serviço: gravada pela ordem, a nota da venda acha a mesma composição', async () => {
    operacao(false);
    const [orderId, saleId, lineId] = [randomUUID(), randomUUID(), randomUUID()];
    const request = pedido(lineId, 'sem', '2027-03-04');
    const prepared = await preparar(request);
    const lida = await database.withTenantScope(A, async (tx) => {
      await tx.execute(sql`INSERT INTO public.service_orders (id, tenant_id, company_id, number, sequence_number, customer_party_id, reported_issue, created_by)
        VALUES (${orderId}, ${tenantId}, ${A.companyId}, 'OS-000001', 1, ${party}::uuid, 'Defeito SINTETICO', 'teste:r27b6')`);
      await gravarVenda(tx, saleId, lineId, prepared, 100_000, orderId);
      await service.commit(tx, A, prepared, { kind: 'ordem_servico', id: orderId, salesDocumentId: saleId }, request, 'tecnico-1');
      return originPayloadOf(await createSaleOriginReader(postgresFiscalOriginSources(database)).read(tx, A, { kind: 'venda', id: saleId }, { actorId: 'dono' }));
    });
    expect(lida.price).toMatchObject({ mode: 'sem', recorded: { payableCents: 108_610, compositionHash: prepared.compositionHash } });
  });

  it('a venda mudou depois da conta: recusa, e nem a venda nem a composição ficam gravadas', async () => {
    operacao(false);
    const [saleId, lineId] = [randomUUID(), randomUUID()];
    const prepared = await preparar(pedido(lineId, 'sem', '2027-03-04'));
    await expect(database.withTenantScope(A, async (tx) => {
      await gravarVenda(tx, saleId, lineId, prepared);
      await service.commit(tx, A, prepared, { kind: 'venda', id: saleId }, pedido(lineId, 'sem', '2027-03-04', 90_000), 'vendas-1');
    })).rejects.toMatchObject({ code: 'PRICE_COMPOSITION_STALE' });
    const { rows } = await admin.query('SELECT (SELECT count(*)::int FROM public.sales_documents WHERE id = $1) AS vendas, (SELECT count(*)::int FROM public.fiscal_price_composition_lines WHERE item_id = $2) AS linhas',
      [saleId, lineId]);
    expect(rows[0]).toEqual({ vendas: 0, linhas: 0 });
  });

  it('P257: a venda guarda a base do ICMS com que foi confirmada; a troca da escolha vale para as próximas, e a nota sai com o valor da venda', async () => {
    operacao(false);
    const choices = new CompanyTaxRulesService(postgresCompanyTaxRulesBackend(database, { now: () => new Date() })) as unknown as CompanyTaxRulesService<never>;
    const choose = async (answer: 'dentro' | 'fora') => {
      const { today, choices: seen } = await choices.icmsBase(A);
      await choices.chooseIcmsBase({ scope: A, actorId: 'dono', audit: async () => undefined }, { uf: 'SP', answer, validFrom: today, reason: 'Orientação SINTETICA do contador.', accountantConfirmed: true,
        seen: seen.map((choice) => `${choice.id}@v${choice.version}`) });
      return today < '2027-03-04' ? '2027-03-04' : today;
    };
    const confirm = async (factDate: string) => {
      const [saleId, lineId] = [randomUUID(), randomUUID()];
      const request = pedido(lineId, 'sem', factDate);
      const prepared = await chosen.service.prepare(A, request);
      if (prepared.kind !== 'composta') throw new Error(prepared.reason);
      const split = await database.withTenantScope(A, async (tx) => {
        await gravarVenda(tx, saleId, lineId, prepared.value);
        await chosen.service.commit(tx, A, prepared.value, { kind: 'venda', id: saleId }, request, 'vendas-1');
        return chosen.service.find(tx, A, { kind: 'venda', id: saleId });
      });
      return { saleId, request, split: split!, cents: prepared.value.payableCents };
    };
    const day = await choose('fora');
    const first = await confirm(day);
    expect(first.cents).toBe(108_610);
    expect(first.split.confirmed).toMatchObject({ icmsBase: { SP: 'fora' }, knownAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/u) });
    await choose('dentro');
    const second = await confirm(day);
    expect(second.split.confirmed!.icmsBase).toEqual({ SP: 'dentro' });
    expect(second.cents).not.toBe(first.cents);
    for (const sale of [first, second]) {
      const nota = await database.withTenantScope(A, async (tx) => {
        const snapshot = await createSaleOriginReader(postgresFiscalOriginSources(database)).read(tx, A, { kind: 'venda', id: sale.saleId }, { actorId: 'dono' });
        return createTaxFiscalDocumentComposer(chosen.preview).compose(tx, { scope: A, actorId: 'dono', type: 'nfe', purpose: 'normal', establishmentId: matriz, knownAt: new Date(),
          origin: { ...snapshot, payload: { ...snapshot.payload, fiscal: sale.request.documents[0]!.draft } } });
      });
      expect((nota.document as { totais: { aPagarCents: number } }).totais.aPagarCents).toBe(sale.cents);
    }
  });

  it('confirmar duas vezes grava uma composição só', async () => {
    const [saleId, lineId] = [randomUUID(), randomUUID()];
    const request = pedido(lineId, 'sem', '2027-03-04');
    const prepared = await preparar(request);
    const gravar = (primeira: boolean) => database.withTenantScope(A, async (tx) => {
      if (primeira) await gravarVenda(tx, saleId, lineId, prepared);
      return service.commit(tx, A, prepared, { kind: 'venda', id: saleId }, request, 'vendas-1');
    });
    const antes = await gravar(true);
    expect(await gravar(false)).toEqual(antes);
  });
});
