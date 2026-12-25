import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { VENDAS_ITENS_DATASET } from '../api/src/reports/builder/datasets/vendas-itens.dataset.js';
import { runDefinition } from '../api/src/reports/builder/run-definition.js';
import { postgresReportReadExecutor, reportScopeOf } from '../api/src/reports/engine/index.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { abrirTurno, apagarClientes, gravarClientes, gravarVendas } from './helpers/f6-vendas-em-massa.js';
import { linhasContadas, nomeDaVariacao, vendasComDesconto } from './helpers/fix-rev-c-vendas-com-desconto.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-REV-C 1B-3 no Postgres real: "vendas por item" do construtor com 3.000 vendas do caixa passava de 15 s (tempo-limite). A base
 * agora só rateia as vendas do período; aqui os totais e cada linha são comparados com a conta refeita em TypeScript (desconto
 * do item e da venda, centavo a centavo), com o nome da variação igual ao do caixa. Dados SINTETICOS, apagados no fim.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const NOW = new Date('2026-12-20T15:00:00.000Z');
const DONO: EffectiveAccess = { profileId: 'dono', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

describeWithDatabase('FIX-REV-C: vendas por item com desconto e volume (PostgreSQL)', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const ids = { terminal: randomUUID(), register: randomUUID(), cliente: randomUUID(), variacao: randomUUID() };
  const names = new Map<string, string>();
  let database: DatabaseService;
  let A: EstoqueScope;
  let data: ReturnType<typeof vendasComDesconto>;

  const run = (dimensions: string[], over: Record<string, unknown> = {}, period?: { from: string; to: string }) => runDefinition({
    ...(period ? { overrides: { period } } : {}),
    dataset: VENDAS_ITENS_DATASET, title: 'Vendas por item SINTETICO', query: { page: 1, pageSize: 500 },
    scope: reportScopeOf({ ...A, actorId: 'u-dono', access: DONO, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW }),
    definition: { dataset: 'vendas_itens', dimensions, measures: ['faturamento_liquido', 'vendas_quantidade', 'quantidade_itens'], period: { preset: 'mes_atual' }, ...over },
  }, { executor: postgresReportReadExecutor(database), now: () => NOW });

  function expected(keyOf: (line: ReturnType<typeof linhasContadas>[number]) => string, period = { from: '2026-12-01', to: '2026-12-20' }) {
    const groups = new Map<string, { cents: number; milli: number; sales: Set<string> }>();
    for (const line of linhasContadas(data, period)) {
      const group = groups.get(keyOf(line)) ?? { cents: 0, milli: 0, sales: new Set<string>() };
      group.cents += line.cents;
      group.milli += line.milli;
      group.sales.add(line.venda);
      groups.set(keyOf(line), group);
    }
    return Object.fromEntries([...groups].map(([key, group]) => [key, [group.cents, group.sales.size, group.milli]]));
  }
  const byKey = (rows: ReadonlyArray<Record<string, unknown>>, dimensions: string[]) =>
    Object.fromEntries(rows.map((row) => [dimensions.map((key) => row[key]).join('|'), [row.faturamento_liquido, row.vendas_quantidade, row.quantidade_itens]]));

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    [A] = (await createTenantWithCompanies(admin, 'fix-rev-c-itens', 1)).scopes as [EstoqueScope];
    for (let n = 1; n <= 8; n += 1) names.set(await createCatalogProduct(admin, A, { name: `Produto ${n}` }), `Produto ${n} SINTETICO`);
    const [parent, parentName] = [...names][0]!;
    const attributes = { cor: 'azul', tamanho: ' M ' };
    await adminCompanyScope(admin, A);
    await admin.query("INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4, $5::jsonb, 'REVC-AZ-M')", [ids.variacao, A.tenantId, A.companyId, parent, JSON.stringify(attributes)]);
    names.set(ids.variacao, nomeDaVariacao(parentName, attributes));
    await gravarClientes(admin, A, [ids.cliente]);
    await abrirTurno(admin, A, ids);
    data = vendasComDesconto(A, { produtos: [...names].map(([id, nome]) => ({ id, nome })), terminal: ids.terminal, register: ids.register, cliente: ids.cliente }, { caixa: 5_000, vendas: 300, seed: 20261223 });
    await gravarVendas(admin, A, data);
  }, 180_000);

  afterAll(async () => {
    if (A) {
      await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId]).catch(() => undefined);
      await apagarClientes(admin, A).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 180_000);

  it('os dados têm o que a prova precisa: mais de 2.500 vendas contadas, desconto da venda com sobra de centavo e itens empatados', () => {
    const counted = data.caixa.filter((sale) => sale.status === 'concluida' && !sale.deleted_at && sale.business_date >= '2026-12-01');
    expect(counted.length).toBeGreaterThan(2_500);
    expect(counted.filter((sale) => sale.discount_cents > 0 && sale.lines.length > 2).length).toBeGreaterThan(500);
    expect(counted.filter((sale) => sale.lines.length > 2 && new Set(sale.lines.map((line) => line.unit_price_cents)).size === 1 && sale.discount_cents % sale.lines.length !== 0).length).toBeGreaterThan(100);
  });

  it('por produto (com a variação pelo nome do caixa), por dia e canal: cada linha igual à conta de referência, dentro do tempo-limite de 15 s', async () => {
    const products = await run(['produto']);
    expect(byKey(products.rows, ['produto'])).toEqual(expected((line) => names.get(line.item)!));
    expect(products.rows.map((row) => row.produto)).toContain('Produto 1 SINTETICO (cor: azul, tamanho: M)');
    expect(byKey((await run(['dia', 'canal'])).rows, ['dia', 'canal'])).toEqual(expected((line) => `${line.dia}|${line.canal}`));
    const all = Object.values(expected(() => 'tudo'))[0]!;
    expect([products.totals.faturamento_liquido, products.totals.vendas_quantidade, products.totals.quantidade_itens]).toEqual(all);
    expect(products.reconciliation.every((line) => line.differenceCents === 0)).toBe(true);
  }, 60_000);

  it('período de fora do mês corrente e filtro pelo produto (traz a variação): a base usa o período pedido', async () => {
    const period = { from: '2026-10-05', to: '2026-11-10' };
    const past = await run(['produto'], {}, period);
    expect(byKey(past.rows, ['produto'])).toEqual(expected((line) => names.get(line.item)!, period));
    const [parent, parentName] = [...names][0]!;
    const filtered = await run(['produto'], { filters: [{ key: 'produto', op: 'em_lista', values: [parent] }] });
    const every = expected((line) => names.get(line.item)!);
    expect(byKey(filtered.rows, ['produto'])).toEqual({ [parentName]: every[parentName], [names.get(ids.variacao)!]: every[names.get(ids.variacao)!] });
  }, 60_000);
});