import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { recordAuditInForeignTransaction } from '../api/src/audit-trail/audit-writer.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { ReportBuilderServiceError, ReportDefinitionsService } from '../api/src/reports/builder/definitions.service.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { CONSTRUTOR_METRICS } from '../api/src/reports/catalog/metrics/construtor.metrics.js';
import { SALES_METRICS } from '../api/src/reports/catalog/metrics/vendas.metrics.js';
import { metricLookupOf, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { salesReport } from '../api/src/reports/library/sales.report.js';
import { ReportViewsService, postgresDefinitionsRepository, postgresViewsRepository } from '../api/src/reports/views/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AuditEvent } from '../api/src/audit-trail/audit-trail.service.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { ReportActor } from '../api/src/reports/builder/definitions.service.js';
import type { AnyLibraryReport, ReportScope } from '../api/src/reports/engine/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F6-D1 no Postgres REAL (banco descartável dz23_f6_d1, todas as migrações; leituras e escritas como dz23_app com RLS
 * forçado). As somas do construtor com DADOS (a B3 só provou o SQL no banco vazio) e as regras de definições e visões.
 *
 * Cenário de vendas da C5 (empresa A, fuso America/Sao_Paulo, "agora" 21/12/2026 12h):
 *   - V1 (Vendas, dona "u-ana") confirmada em 05/12: P1 2 × R$ 150,00 + P2 1 × R$ 200,00 = 50000;
 *   - venda do PDV em 06/12 12h (turno aberto por "u-bruno"): P1 1 × R$ 120,00 = 12000, ESPELHADA em Vendas (origem pdv);
 *   - V2 20000 cancelada (07/12); V0 40000 em 15/11 (período anterior).
 * Empresa B (mesmo inquilino): venda de 77777 em 05/12. Empresa C: venda do PDV com desconto da venda rateado em 2 itens
 * (equivalência com o relatório do caixa por item).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const TIME_ZONE = 'America/Sao_Paulo';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const lookup = metricLookupOf([...METRIC_CATALOG, ...SALES_METRICS, ...CONSTRUTOR_METRICS]);
const POR_PRODUTO = { dataset: 'vendas_itens', dimensions: ['produto'], measures: ['faturamento_liquido', 'quantidade_itens'], period: { preset: 'mes_atual' } };

function preset(key: keyof typeof PRESET_PROFILES): EffectiveAccess {
  const profile = PRESET_PROFILES[key];
  return { profileId: `preset:${key}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
}
const custom = (grants: EffectiveAccess['grants']): EffectiveAccess => ({ profileId: 'custom', profileName: 'Perfil SINTETICO', isOwner: false, grants,
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
const OWNER = preset('dono');
/** Vendedora Ana: relatórios: ver (personalizado), vendas e caixa "só os seus". */
const ANA = custom([{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'sales', actions: ['view'], ownOnly: true }, { resource: 'pos', actions: ['view'], ownOnly: true }]);
/** Gerente de vendas sem o caixa. */
const GERENTE = custom([{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'sales', actions: ['view'], ownOnly: false }]);
/** Só contas a receber. */
const SO_RECEBER = custom([{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: false }]);

describeWithDatabase('F6-D1: construtor, definições e visões no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let C: EstoqueScope;
  const ids: Record<string, string> = {};
  let number = 9000;
  let failAudit = false;
  let definitions: ReportDefinitionsService<DatabaseTransaction>;
  let views: ReportViewsService<DatabaseTransaction>;

  const scopeOf = (company: EstoqueScope, actorId: string, access: EffectiveAccess): ReportScope =>
    reportScopeOf({ ...company, actorId, access, memberBusinessUnitIds: [], timeZone: TIME_ZONE, now: NOW });

  function actorOf(scope: ReportScope): ReportActor {
    const sink = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    return {
      scope,
      audit: async (event: AuditEvent, tx: unknown) => {
        if (failAudit) throw new Error('trilha SINTETICA fora do ar');
        await recordAuditInForeignTransaction(sink, { id: 'teste-f6d1', authenticated: false }, event, tx as DatabaseTransaction);
      },
    };
  }

  async function sale(scope: EstoqueScope, draft: Partial<SalesDocumentDraft> & Pick<SalesDocumentDraft, 'issueDate' | 'items'>, cancel = false): Promise<string> {
    number += 1;
    const repository = new DrizzleSalesRepository(database);
    return database.withTenantScope(scope, async (tx) => {
      const created = await repository.create(tx, scope, {
        kind: 'venda', number, status: 'confirmada', partyId: ids[`cliente:${scope.companyId}`]!, ownerId: 'u-ana', ...draft,
      } as SalesDocumentDraft, 'teste:f6d1');
      if (cancel) await repository.transition(tx, scope, created.id, 'cancelada', 'teste:f6d1', 'Cancelada no cenário SINTETICO');
      return created.id;
    });
  }

  async function posShift(scope: EstoqueScope): Promise<{ terminal: string; shift: string }> {
    const terminal = randomUUID();
    const shift = randomUUID();
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Caixa SINTETICO', $4, 'teste:f6d1', 'teste:f6d1')`, [terminal, scope.tenantId, scope.companyId, `D1-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, 'Bruno SINTETICO', 'fechado', 0, 0, '2026-12-06T11:00:00Z', 'u-bruno')`, [shift, scope.tenantId, scope.companyId, terminal]);
    return { terminal, shift };
  }

  /** Venda do PDV com itens (preço unitário, quantidade em texto, desconto do item) e desconto da venda. */
  async function posSale(scope: EstoqueScope, register: { terminal: string; shift: string }, input: {
    at: string; discountCents: number; items: Array<{ productId: string; name: string; quantity: string; unitPriceCents: number; discountCents: number }>;
  }): Promise<string> {
    const id = randomUUID();
    const gross = input.items.reduce((sum, item) => sum + Math.round(Number(item.quantity) * item.unitPriceCents) - item.discountCents, 0);
    const total = gross - input.discountCents;
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, vendor, discount, subtotal, total, status,
        discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, $5, NULL, $6, $7, $8, 'concluida', $9, $10, $11, 0, $12, 'teste:f6d1')`,
    [id, scope.tenantId, scope.companyId, register.shift, register.terminal, (input.discountCents / 100).toFixed(2), (gross / 100).toFixed(2), (total / 100).toFixed(2),
      input.discountCents, gross, total, input.at]);
    let offset = 0;
    for (const item of input.items) {
      offset += 1;
      await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz + make_interval(secs => $13))`,
      [randomUUID(), scope.tenantId, scope.companyId, id, item.productId, item.name, item.quantity, (item.unitPriceCents / 100).toFixed(2), item.unitPriceCents,
        (item.discountCents / 100).toFixed(2), item.discountCents, input.at, offset]);
    }
    await admin.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents) VALUES ($1, $2, $3, $4, 'dinheiro', $5, $6)`,
      [randomUUID(), scope.tenantId, scope.companyId, id, (total / 100).toFixed(2), total]);
    return id;
  }

  const runLibrary = (scope: ReportScope, query: Record<string, unknown> = {}) =>
    runReport(salesReport, scope, query, { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: lookup });

  const byProduct = (rows: Array<Record<string, unknown>>) => Object.fromEntries(rows.map((row) => [String(row.produto), [row.faturamento_liquido, row.quantidade_itens]]));

  async function failure(run: () => Promise<unknown>): Promise<{ code: string; statusCode: number }> {
    try {
      await run();
    } catch (error) {
      if (error instanceof ReportBuilderServiceError) return error;
      const shaped = error as { code?: string; statusCode?: number };
      if (typeof shaped?.code === 'string' && typeof shaped.statusCode === 'number') return { code: shaped.code, statusCode: shaped.statusCode };
      throw error;
    }
    throw new Error('deveria ter sido recusado (SINTETICO)');
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'f6d1', 3);
    tenantId = created.tenantId;
    [A, B, C] = created.scopes as [EstoqueScope, EstoqueScope, EstoqueScope];
    ids.p1 = await createCatalogProduct(admin, A, { name: 'Parafuso' });
    ids.p2 = await createCatalogProduct(admin, A, { name: 'Porca' });
    ids.pB = await createCatalogProduct(admin, B, { name: 'Item B' });
    ids.c1 = await createCatalogProduct(admin, C, { name: 'Caneta' });
    ids.c2 = await createCatalogProduct(admin, C, { name: 'Caderno' });
    for (const scope of [A, B, C]) {
      ids[`cliente:${scope.companyId}`] = randomUUID();
      await adminCompanyScope(admin, scope);
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pj', ARRAY['customer']::text[], 'Cliente SINTETICO', 'dono', 'teste:f6d1', 'teste:f6d1')`, [ids[`cliente:${scope.companyId}`], scope.tenantId, scope.companyId]);
    }

    // Empresa A: Vendas (com o espelho do PDV) e o caixa.
    await sale(A, { issueDate: '2026-12-05', items: [
      { itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '2', unitPriceCents: 15000 },
      { itemId: ids.p2!, description: 'Porca SINTETICO', quantity: '1', unitPriceCents: 20000 }] });
    await sale(A, { issueDate: '2026-12-06', origin: 'pdv', ownerId: 'sistema:pdv', internalNotes: '{"pdvSaleId":"SINTETICO"}',
      items: [{ itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '1', unitPriceCents: 12000 }] });
    await sale(A, { issueDate: '2026-12-07', items: [{ itemId: ids.p2!, description: 'Porca SINTETICO', quantity: '1', unitPriceCents: 20000 }] }, true);
    await sale(A, { issueDate: '2026-11-15', items: [{ itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '1', unitPriceCents: 40000 }] });
    const registerA = await posShift(A);
    await posSale(A, registerA, { at: '2026-12-06T15:00:00Z', discountCents: 0,
      items: [{ productId: ids.p1!, name: 'Parafuso SINTETICO', quantity: '1.000', unitPriceCents: 12000, discountCents: 0 }] });

    // Empresa B: uma venda de 77777.
    await sale(B, { issueDate: '2026-12-05', items: [{ itemId: ids.pB!, description: 'Item B SINTETICO', quantity: '1', unitPriceCents: 77777 }] });

    // Empresa C: venda do PDV com desconto da venda de 101 rateado (maior resto) em 3 linhas e desconto de item.
    const registerC = await posShift(C);
    await posSale(C, registerC, { at: '2026-12-10T15:00:00Z', discountCents: 101, items: [
      { productId: ids.c1!, name: 'Caneta SINTETICO', quantity: '3.000', unitPriceCents: 333, discountCents: 0 },
      { productId: ids.c2!, name: 'Caderno SINTETICO', quantity: '1.500', unitPriceCents: 1998, discountCents: 50 },
      { productId: 'codigo-livre-SINTETICO', name: 'Brinde SINTETICO', quantity: '2.000', unitPriceCents: 250, discountCents: 0 }] });

    const executor = postgresReportReadExecutor(database);
    definitions = new ReportDefinitionsService({ repository: postgresDefinitionsRepository(database), now: () => NOW, run: { executor, metricLookup: lookup } });
    views = new ReportViewsService({
      repository: postgresViewsRepository(database), definitions, now: () => NOW,
      library: { reports: [salesReport as unknown as AnyLibraryReport], moduleEnabled: async () => true },
      run: { executor, metricLookup: lookup },
    });
  }, 180_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId, C.companyId]).catch(() => undefined);
    await admin.end();
  }, 120_000);

  it('definição por produto soma 62000 (P1 42000 com 3,000 un; P2 20000 com 1,000 un) = faturamento consolidado da biblioteca', async () => {
    const dono = scopeOf(A, 'u-dono', OWNER);
    const created = await definitions.create(actorOf(dono), { name: 'Vendas por produto SINTETICO', definition: POR_PRODUTO });
    const { report } = await definitions.run(dono, created.definition.id, {});
    expect(byProduct(report.rows)).toEqual({ 'Parafuso SINTETICO': [42000, 3000], 'Porca SINTETICO': [20000, 1000] });
    expect(report.totals.faturamento_liquido).toBe(62000);
    expect(report.reconciliation).toEqual([expect.objectContaining({ reportCents: 62000, sourceCents: 62000, differenceCents: 0 })]);
    const library = await runLibrary(dono);
    expect(library.totals.faturamentoCents).toBe(62000);
    expect(report.totals.faturamento_liquido).toBe(library.totals.faturamentoCents);
    expect(report.partial).toBe(false);
    // por canal: Vendas 50000 (sem o espelho) e PDV 12000 (do caixa) — iguais aos canais da biblioteca
    const porCanal = await definitions.preview(dono, { definition: { ...POR_PRODUTO, dimensions: ['canal'], measures: ['faturamento_liquido', 'vendas_quantidade'] } });
    expect(porCanal.rows).toEqual([{ canal: 'pdv', faturamento_liquido: 12000, vendas_quantidade: 1 }, { canal: 'vendas', faturamento_liquido: 50000, vendas_quantidade: 1 }]);
    expect(library.totals).toMatchObject({ faturamentoVendasCents: 50000, faturamentoPdvCents: 12000 });
  });

  it('a versão 1 fica gravada junto com a definição; PATCH grava a 2; expectedVersion velho → 409 sem gravar', async () => {
    const dono = scopeOf(A, 'u-dono', OWNER);
    const created = await definitions.create(actorOf(dono), { name: 'Versões SINTETICO', definition: POR_PRODUTO });
    const read = async () => (await admin.query('SELECT version, dataset_key FROM public.report_definition_versions WHERE definition_id = $1 ORDER BY version', [created.definition.id])).rows;
    expect(await read()).toEqual([{ version: 1, dataset_key: 'vendas_itens' }]);
    await definitions.edit(actorOf(dono), created.definition.id, { expectedVersion: 1, definition: { ...POR_PRODUTO, dimensions: ['cliente'] } });
    expect(await read()).toEqual([{ version: 1, dataset_key: 'vendas_itens' }, { version: 2, dataset_key: 'vendas_itens' }]);
    expect(await failure(() => definitions.edit(actorOf(dono), created.definition.id, { expectedVersion: 1, name: 'Velha SINTETICO' })))
      .toMatchObject({ code: 'REPORT_CONCURRENT_UPDATE', statusCode: 409 });
    expect(await read()).toHaveLength(2);
    const row = (await admin.query('SELECT version, name FROM public.report_definitions WHERE id = $1', [created.definition.id])).rows[0];
    expect(row).toEqual({ version: 2, name: 'Versões SINTETICO' });
  });

  it('idempotência no banco: mesma chave e corpo → replayed (também em corrida); outro corpo → 409', async () => {
    const dono = scopeOf(A, 'u-dono', OWNER);
    const body = { name: 'Idempotente SINTETICO', definition: POR_PRODUTO, idempotencyKey: `chave-${randomUUID()}` };
    const [one, two] = await Promise.all([definitions.create(actorOf(dono), body), definitions.create(actorOf(dono), body)]);
    expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
    expect(one.definition.id).toBe(two.definition.id);
    const count = (await admin.query('SELECT count(*)::int AS n FROM public.report_definitions WHERE idempotency_key = $1', [body.idempotencyKey])).rows[0];
    expect(count).toEqual({ n: 1 });
    expect(await failure(() => definitions.create(actorOf(dono), { ...body, name: 'Outro SINTETICO' }))).toMatchObject({ code: 'REPORT_IDEMPOTENCY_CONFLICT', statusCode: 409 });
  });

  it('visão compartilhada pelo dono, aberta pela vendedora Ana, mostra só 50000 (biblioteca e personalizado); igual à biblioteca para a Ana', async () => {
    const dono = scopeOf(A, 'u-dono', OWNER);
    const ana = scopeOf(A, 'u-ana', ANA);
    const def = await definitions.create(actorOf(dono), { name: 'Vendas da equipe SINTETICO', definition: { ...POR_PRODUTO, dimensions: [], measures: ['faturamento_liquido'] } });
    await definitions.share(actorOf(dono), def.definition.id, { previewHash: (await definitions.sharePreview(dono, def.definition.id)).previewHash });
    const lib = await views.create(actorOf(dono), { name: 'Vendas do mês SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: { preset: 'mes_atual' } });
    const pers = await views.create(actorOf(dono), { name: 'Personalizada do mês SINTETICO', target: { kind: 'personalizado', definitionId: def.definition.id }, filters: {} });
    for (const view of [lib, pers]) await views.share(actorOf(dono), view.view.id, { previewHash: (await views.sharePreview(dono, view.view.id)).previewHash });

    expect((await views.run(dono, lib.view.id, {})).report.totals.faturamentoCents).toBe(62000);
    expect((await views.run(dono, pers.view.id, {})).report.totals.faturamento_liquido).toBe(62000);
    const anaLib = await views.run(ana, lib.view.id, {});
    const anaPers = await views.run(ana, pers.view.id, {});
    expect(anaLib.report.totals.faturamentoCents).toBe(50000);
    expect(anaPers.report.totals.faturamento_liquido).toBe(50000);
    expect(anaPers.report.partial).toBe(true);
    expect(anaPers.report.totals.faturamento_liquido).toBe((await runLibrary(ana)).totals.faturamentoCents);
  });

  it('gerente sem o caixa: o construtor soma só o canal Vendas (50000), como a biblioteca (PDV restrito), e avisa "parcial"', async () => {
    const gerente = scopeOf(A, 'u-gerente', GERENTE);
    const report = await definitions.preview(gerente, { definition: { ...POR_PRODUTO, dimensions: [], measures: ['faturamento_liquido'] } });
    expect(report.totals.faturamento_liquido).toBe(50000);
    expect(report.partial).toBe(true);
    expect((await runLibrary(gerente)).totals).toMatchObject({ faturamentoCents: 50000, faturamentoPdvCents: null });
  });

  it('comparação com o período anterior no mesmo retrato: dez 62000 × nov 40000 → deltaCents 22000, percentBp 5500', async () => {
    const dono = scopeOf(A, 'u-dono', OWNER);
    const report = await definitions.preview(dono, { definition: { ...POR_PRODUTO, dimensions: [], measures: ['faturamento_liquido'], comparison: 'periodo_anterior' } });
    expect(report.totalsComparison?.faturamento_liquido).toEqual({ currentCents: 62000, previousCents: 40000, deltaCents: 22000, percentBp: 5500 });
    expect(report.comparison).toEqual({ mode: 'periodo_anterior', period: { from: '2026-11-10', to: '2026-11-30' } });
  });

  it('o desconto da venda do PDV é rateado por item como no relatório do caixa (maior resto); a soma por produto = total da venda', async () => {
    const donoC = scopeOf(C, 'u-dono', OWNER);
    const report = await definitions.preview(donoC, { definition: { ...POR_PRODUTO, dimensions: ['produto'], measures: ['faturamento_liquido', 'quantidade_itens'] } });
    const library = await runLibrary(donoC, { agruparPor: 'item', canal: 'pdv' });
    // linhas: 999 (3 × 3,33), 2997 − 50 = 2947 (1,5 × 19,98) e 500; desconto 101 pelo maior resto: 23, 67 e 11 → 976, 2880 e 489.
    expect(Object.fromEntries(report.rows.map((row) => [String(row.produto), row.faturamento_liquido]))).toEqual({ 'Caneta SINTETICO': 976, 'Caderno SINTETICO': 2880, 'Brinde SINTETICO': 489 });
    const expected = Object.fromEntries(library.rows.map((row) => [row.rotulo, row.faturamentoCents]));
    const got = Object.fromEntries(report.rows.map((row) => [String(row.produto), row.faturamento_liquido]));
    expect(got).toEqual(expected);
    expect(report.totals.faturamento_liquido).toBe(library.totals.faturamentoPdvCents);
    expect(report.reconciliation[0]).toMatchObject({ differenceCents: 0 });
  });

  it('empresa B só vê o que é dela (77777); a definição da A não existe para a B (404, RLS)', async () => {
    const donoA = scopeOf(A, 'u-dono', OWNER);
    const donoB = scopeOf(B, 'u-dono', OWNER);
    const doA = await definitions.create(actorOf(donoA), { name: 'Só da A SINTETICO', definition: POR_PRODUTO });
    expect(await failure(() => definitions.get(donoB, doA.definition.id))).toMatchObject({ code: 'REPORT_DEFINITION_NOT_FOUND', statusCode: 404 });
    expect(await failure(() => definitions.run(donoB, doA.definition.id, {}))).toMatchObject({ code: 'REPORT_DEFINITION_NOT_FOUND', statusCode: 404 });
    expect((await definitions.list(donoB)).map((item) => item.name)).not.toContain('Só da A SINTETICO');
    const report = await definitions.preview(donoB, { definition: { ...POR_PRODUTO, dimensions: [], measures: ['faturamento_liquido'] } });
    expect(report.totals.faturamento_liquido).toBe(77777);
  });

  it('compartilhar: o financeiro não compartilha (403); previewHash velho → 409; definição sobre títulos aberta por quem não vê contas a pagar → 403', async () => {
    const dono = scopeOf(A, 'u-dono', OWNER);
    const fin = scopeOf(A, 'u-fin', preset('financeiro'));
    const titulos = { dataset: 'titulos_financeiros', measures: ['valor_parcelas'], period: { preset: 'mes_atual' } };
    const doFin = await definitions.create(actorOf(fin), { name: 'Do financeiro SINTETICO', definition: titulos });
    expect(await failure(() => definitions.sharePreview(fin, doFin.definition.id))).toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    const doDono = await definitions.create(actorOf(dono), { name: 'Títulos da empresa SINTETICO', definition: titulos });
    const preview = await definitions.sharePreview(dono, doDono.definition.id);
    await definitions.edit(actorOf(dono), doDono.definition.id, { expectedVersion: 1, name: 'Títulos renomeados SINTETICO' });
    expect(await failure(() => definitions.share(actorOf(dono), doDono.definition.id, { previewHash: preview.previewHash }))).toMatchObject({ code: 'REPORT_PREVIEW_STALE', statusCode: 409 });
    await definitions.share(actorOf(dono), doDono.definition.id, { previewHash: (await definitions.sharePreview(dono, doDono.definition.id)).previewHash });
    const soReceber = scopeOf(A, 'u-receber', SO_RECEBER);
    expect((await definitions.get(soReceber, doDono.definition.id)).visibility).toBe('empresa');
    expect(await failure(() => definitions.run(soReceber, doDono.definition.id, {}))).toMatchObject({ code: 'REPORT_DATASET_DENIED', statusCode: 403 });
    // o financeiro não edita nem arquiva a definição da empresa (só os seus)
    expect(await failure(() => definitions.archive(actorOf(fin), doDono.definition.id))).toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
  });

  it('trilha reports.definition.* e reports.view.* na MESMA transação: falhou a trilha → nada gravado', async () => {
    const dono = scopeOf(A, 'u-dono', OWNER);
    const created = await definitions.create(actorOf(dono), { name: 'Com trilha SINTETICO', definition: POR_PRODUTO });
    await definitions.archive(actorOf(dono), created.definition.id);
    await adminCompanyScope(admin, A);
    const actions = (await admin.query('SELECT action FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND record_id = $3 ORDER BY occurred_at, id',
      [A.tenantId, A.companyId, created.definition.id])).rows.map((row: { action: string }) => row.action);
    expect(actions).toEqual(['reports.definition.created', 'reports.definition.archived']);
    failAudit = true;
    try {
      await expect(definitions.create(actorOf(dono), { name: 'Sem trilha SINTETICO', definition: POR_PRODUTO })).rejects.toThrow(/trilha SINTETICA/u);
      await expect(views.create(actorOf(dono), { name: 'Visão sem trilha SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: {} })).rejects.toThrow(/trilha SINTETICA/u);
    } finally {
      failAudit = false;
    }
    const left = (await admin.query("SELECT (SELECT count(*)::int FROM public.report_definitions WHERE name = 'Sem trilha SINTETICO') AS d, (SELECT count(*)::int FROM public.report_saved_views WHERE name = 'Visão sem trilha SINTETICO') AS v")).rows[0];
    expect(left).toEqual({ d: 0, v: 0 });
  });

  it('o UPDATE do serviço só toca as colunas liberadas pela B1 (o dz23_app não tem UPDATE no resto): editar e arquivar visão no banco', async () => {
    const dono = scopeOf(A, 'u-dono', OWNER);
    const view = await views.create(actorOf(dono), { name: 'Editável SINTETICO', target: { kind: 'biblioteca', reportKey: 'vendas' }, filters: { canal: 'vendas' } });
    const edited = await views.edit(actorOf(dono), view.view.id, { expectedVersion: 1, filters: { canal: 'pdv' }, comparison: 'ano_anterior', name: 'Editada SINTETICO' });
    expect(edited.view).toMatchObject({ version: 2, filters: { canal: 'pdv' }, comparison: 'ano_anterior', name: 'Editada SINTETICO' });
    const archived = await views.archive(actorOf(dono), view.view.id);
    expect(archived.view.archivedAt).not.toBeNull();
    expect(await failure(() => views.edit(actorOf(dono), view.view.id, { expectedVersion: 1, name: 'Velha SINTETICO' }))).toMatchObject({ statusCode: 404 });
  });
});
