import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { VENDAS_ITENS_DATASET } from '../api/src/reports/builder/datasets/vendas-itens.dataset.js';
import { runDefinition } from '../api/src/reports/builder/run-definition.js';
import { postgresReportReadExecutor, reportScopeOf } from '../api/src/reports/engine/index.js';
import { divideRoundHalfEven } from '../shared/src/rounding.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { legacySoldItemRows } from './helpers/f6-fix-perf-2-legado.js';
import { abrirTurno, apagarClientes, espelhoDe, gravarClientes, gravarVendas, sementeFixa } from './helpers/f6-vendas-em-massa.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';
import type { LegacyDimension, LegacyFilters, LegacyMeasure, LegacySelection } from './helpers/f6-fix-perf-2-legado.js';
import type { LinhaCaixa, VendaCaixa, VendaVendas } from './helpers/f6-vendas-em-massa.js';

/*
 * F6 FIX-PERF-2: o conjunto "Vendas por item" do construtor foi reescrito só para ficar rápido. Aqui a consulta antiga, congelada em
 * `helpers/f6-fix-perf-2-legado.ts` (não chama o código do produto), e a execução nova leem os mesmos dados e têm de dar as mesmas linhas, na
 * mesma ordem, e os mesmos totais: vendas canceladas, apagadas e devolvidas, descontos na linha e na venda com sobra de centavo, linha que
 * fica negativa, item sem produto, variação, produto repetido na venda, unidades, "só os seus", caixa escondido, virada do dia, empresa sem
 * dados e duas empresas do mesmo inquilino. Dados SINTETICOS de semente fixa.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const NOW = new Date('2027-01-20T15:00:00.000Z');
const YEAR = { from: '2026-01-01', to: '2026-12-31' };
const MEASURES: readonly LegacyMeasure[] = ['faturamento_liquido', 'vendas_quantidade', 'quantidade_itens'];
const GROUPINGS: ReadonlyArray<readonly LegacyDimension[]> = [
  [], ['produto'], ['cliente'], ['vendedor'], ['canal'], ['origem'], ['dia'], ['mes'], ['dia', 'produto'], ['produto', 'dia'], ['mes', 'canal'], ['canal', 'produto'], ['vendedor', 'cliente'],
];

type Grants = EffectiveAccess['grants'];
const access = (grants: Grants, isOwner = false): EffectiveAccess => ({ profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
const view = (resource: Grants[number]['resource'], ownOnly = false): Grants[number] => ({ resource, actions: ['view'], ownOnly });
interface Viewer { name: string; actorId: string; access: EffectiveAccess; units: string[]; pos: boolean; ownSales: boolean; ownPos: boolean }

describeWithDatabase('F6 FIX-PERF-2: "Vendas por item" antigo = novo (PostgreSQL)', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let companies: EstoqueScope[] = [];
  const known = new Map<string, { units: [string, string]; parties: string[]; salespeople: string[]; products: string[]; parent: string; oneCent: { sale: string; line: string } }>();

  async function load(company: EstoqueScope, seed: number): Promise<void> {
    const random = sementeFixa(seed);
    const units: [string, string] = [await createBusinessUnit(admin, company, 'U1'), await createBusinessUnit(admin, company, 'U2')];
    const turnos: Array<{ terminal: string; register: string; unit: string | null }> = [];
    for (const [unit, owner, operator] of [[null, 'u-ana', 'Ana SINTETICO'], [units[0], 'u-bruno', 'Bruno SINTETICO'], [units[1], 'u-ana', 'Ana SINTETICO'], [null, null, '  ']] as const) {
      const ids = { terminal: random.uuid(), register: random.uuid() };
      await abrirTurno(admin, company, ids, { unit, owner, operator });
      turnos.push({ ...ids, unit });
    }
    const parties = [random.uuid(), random.uuid(), random.uuid()];
    await gravarClientes(admin, company, parties);
    const salespeople = [random.uuid(), random.uuid()];
    const items: string[] = [];
    // Dois cadastros com o MESMO nome: não podem virar uma linha só.
    for (const name of ['Arroz', 'Feijão', 'Camiseta', 'Arroz', 'Ágata', 'zinco']) items.push(await createCatalogProduct(admin, company, { name }));
    const variants = [random.uuid(), random.uuid()];
    await adminCompanyScope(admin, company);
    for (const [index, id] of salespeople.entries()) {
      await admin.query("INSERT INTO public.salespeople (id, tenant_id, company_id, name, active, created_by) VALUES ($1, $2, $3, $4, true, 'teste')", [id, company.tenantId, company.companyId, `Vendedor ${index} SINTETICO`]);
    }
    for (const [index, id] of variants.entries()) {
      await admin.query('INSERT INTO public.catalog_item_variants (id, tenant_id, company_id, item_id, attributes, sku) VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
        [id, company.tenantId, company.companyId, items[2], JSON.stringify(index === 0 ? { cor: 'azul', tamanho: ' M ' } : { cor: 'verde' }), `FP2-${id.slice(0, 8)}`]);
    }
    const orphan = random.uuid();
    // Cadastro, variação, id em maiúsculas, produto apagado do cadastro (dois nomes) e item avulso sem id (três nomes).
    const sold = [...items.map((id, index) => ({ id, names: [`Item ${index} no caixa`] })), ...variants.map((id) => ({ id, names: ['Camiseta no caixa'] })), { id: items[1]!.toUpperCase(), names: ['Feijão no caixa'] },
      { id: orphan, names: ['Produto apagado A', 'Produto apagado B'] }, { id: 'avulso-1', names: ['Avulso', 'avulso', 'Conserto 100%'] }, { id: '', names: ['Avulso'] }];
    const clients = [null, null, '', 'balcao', parties[0]!, parties[1]!, parties[1]!.toUpperCase(), random.uuid()];
    const day = (): string => `${random.pick(['2025-12', '2026-02', '2026-06', '2026-06', '2026-12', '2027-01'])}-${String(random.int(1, 28)).padStart(2, '0')}`;
    const valueOf = (line: LinhaCaixa): number => Number(divideRoundHalfEven(BigInt(line.quantity.replace('.', '')) * BigInt(line.unit_price_cents), 1_000n)) - line.discount_cents;

    const caixa = Array.from({ length: 700 }, (_, index): VendaCaixa => {
      const turno = random.pick(turnos);
      const date = index % 40 === 0 ? random.pick(['2026-06-01', '2026-06-30', '2026-12-31', '2027-01-01']) : day();
      // 23h30 em São Paulo já é o dia seguinte em UTC: vale o dia gravado na venda.
      const at = `${date}T${index % 7 === 0 ? '23:30:00-03:00' : '12:00:00-03:00'}`;
      const equal = random.chance(0.2) ? random.int(1, 99) : null;
      const lines = Array.from({ length: random.int(1, 7) }, (): LinhaCaixa => {
        const product = random.pick(sold);
        const milli = equal === null && random.chance(0.4) ? random.pick([1, 5, 250, 333, 500, 1_500, 2_345]) : random.int(1, 3) * 1_000;
        const unit = equal ?? (random.chance(0.08) ? 0 : random.pick([random.int(1, 9), random.int(1, 50_000), random.int(1, 999) * 2 + 1]));
        const gross = Number(divideRoundHalfEven(BigInt(milli) * BigInt(unit), 1_000n));
        return { id: random.uuid(), product_id: product.id, name: random.pick(product.names), quantity: `${Math.trunc(milli / 1_000)}.${String(milli % 1_000).padStart(3, '0')}`, unit_price_cents: unit,
          discount_cents: random.chance(0.25) ? random.int(0, gross) : 0, created_at: random.chance(0.6) ? at : `${date}T${String(random.int(10, 22))}:00:00Z` };
      });
      // De vez em quando o desconto da linha passa do valor dela: a linha fica negativa e o rateio tem de seguir a mesma conta.
      if (lines.length > 2 && random.chance(0.1)) lines[1]!.discount_cents = valueOf({ ...lines[1]!, discount_cents: 0 }) + random.int(1, 40);
      const net = lines.reduce((sum, line) => sum + valueOf(line), 0);
      const discount = net > 0 && random.chance(0.6) ? random.int(0, random.chance(0.2) ? net : Math.trunc(net / 5)) : 0;
      return { id: random.uuid(), register_id: turno.register, terminal_id: turno.terminal, business_unit_id: turno.unit, client_id: random.pick(clients), status: random.chance(0.1) ? 'cancelada' : 'concluida',
        discount_cents: discount, total_cents: Math.max(0, net - discount), created_at: at, business_date: date, deleted_at: random.chance(0.04) ? `${date}T23:30:00Z` : null, lines };
    });
    // Venda em que tudo saiu de graça e ainda há desconto na venda: não há o que ratear.
    const free = caixa[3]!;
    Object.assign(free, { status: 'concluida', deleted_at: null, business_date: '2026-06-10', discount_cents: 77, total_cents: 0 });
    for (const line of free.lines) Object.assign(line, { unit_price_cents: 0, discount_cents: 0 });

    let number = 0;
    const vendas = Array.from({ length: 260 }, (_, index): VendaVendas => ({
      id: random.uuid(), number: (number += 1), kind: index % 17 === 0 ? 'pedido' : 'venda', status: index % 17 === 0 ? 'aberto' : random.chance(0.1) ? 'cancelada' : 'confirmada', party_id: random.pick(parties),
      salesperson_id: random.chance(0.3) ? null : random.pick(salespeople), issue_date: day(), origin: random.pick(['manual', 'contrato', 'funil', 'importacao']), owner_id: random.pick(['u-ana', 'u-bruno']),
      freight_cents: random.chance(0.3) ? random.int(1, 5_000) : 0, deleted_at: random.chance(0.04) ? '2026-12-30T12:00:00Z' : null,
      lines: Array.from({ length: random.int(1, 5) }, () => {
        const item = random.int(0, items.length - 1);
        const cents = random.int(0, 80_000);
        return { id: random.uuid(), item_id: items[item]!, description: `Item ${item} de Vendas_100%`, line_cents: cents, allocated_cents: random.chance(0.4) ? random.int(0, cents) : 0 };
      }),
    }));
    const mirrors = caixa.filter((sale) => !sale.deleted_at && random.chance(0.9)).map((sale) => espelhoDe(company, sale, { id: random.uuid(), number: (number += 1), party: parties[2]!, item: items[0]! }));
    await gravarVendas(admin, company, { caixa, vendas: [...vendas, ...mirrors] }, units);

    // Quantidade com mais de 3 casas e variação em Vendas, que o gravador comum não faz.
    await admin.query('BEGIN');
    await adminCompanyScope(admin, company, true);
    await admin.query('ALTER TABLE public.sales_document_items DISABLE TRIGGER USER');
    await admin.query(`UPDATE public.sales_document_items AS i SET quantity = (ARRAY[1.0005, 1.0015, 2.33349, 0.0005, 3])[1 + n.pos % 5], variant_id = CASE WHEN i.item_id = $3 AND n.pos % 2 = 0 THEN $4::uuid END
      FROM (SELECT id, (row_number() OVER (ORDER BY id))::int AS pos FROM public.sales_document_items WHERE tenant_id = $1 AND company_id = $2) AS n WHERE n.id = i.id AND n.pos % 3 = 0`,
    [company.tenantId, company.companyId, items[2], variants[0]]);
    await admin.query('ALTER TABLE public.sales_document_items ENABLE TRIGGER USER');
    await admin.query('COMMIT');

    const target = caixa.find((sale) => sale.status === 'concluida' && !sale.deleted_at && sale.business_unit_id === null && sale.discount_cents === 0 && sale.business_date.startsWith('2026') && sale.lines[0]!.quantity === '1.000')!;
    known.set(company.companyId, { units, parties, salespeople, products: items, parent: items[2]!, oneCent: { sale: target.id, line: target.lines[0]!.id } });
  }

  const viewersOf = (company: EstoqueScope): Viewer[] => {
    const units = known.get(company.companyId)?.units ?? [];
    const base = { pos: true, ownSales: false, ownPos: false };
    const full = access([view('sales'), view('pos')]);
    return [
      { ...base, name: 'dono', actorId: 'u-dono', access: access([], true), units: [] },
      { ...base, name: 'todas as unidades', actorId: 'u-gerente', access: full, units: [...units] },
      { ...base, name: 'uma unidade', actorId: 'u-gerente', access: full, units: units.slice(0, 1) },
      { ...base, name: 'nenhuma unidade', actorId: 'u-gerente', access: full, units: [] },
      { ...base, name: 'só os da Ana', actorId: 'u-ana', access: access([view('sales', true), view('pos', true)]), units: [...units], ownSales: true, ownPos: true },
      { ...base, name: 'sem o caixa', actorId: 'u-vendas', access: access([view('sales')]), units: [...units], pos: false },
    ];
  };

  const scopeOf = (company: EstoqueScope, viewer: Viewer) => reportScopeOf({ ...company, actorId: viewer.actorId, access: viewer.access, memberBusinessUnitIds: viewer.units, timeZone: 'America/Sao_Paulo', now: NOW });

  /** A execução nova, com todas as páginas. */
  async function current(company: EstoqueScope, viewer: Viewer, period: { from: string; to: string }, selection: LegacySelection, filters: ReadonlyArray<Record<string, unknown>> = []) {
    const page = (number: number) => runDefinition({
      dataset: VENDAS_ITENS_DATASET, title: 'Vendas por item SINTETICO', scope: scopeOf(company, viewer), query: { page: number, pageSize: 500 }, overrides: { period },
      definition: { dataset: 'vendas_itens', dimensions: [...selection.dimensions], measures: [...selection.measures], filters, sort: selection.sort ?? [], period: { preset: 'mes_atual' } },
    }, { executor: postgresReportReadExecutor(database), now: () => NOW });
    const first = await page(1);
    const rows = [...first.rows];
    for (let number = 2; rows.length < (first.page?.total ?? 0); number += 1) rows.push(...(await page(number)).rows);
    return { rows, totals: first.totals, reconciliation: first.reconciliation };
  }
  /** A consulta antiga, no mesmo tipo de transação e com o RLS de quem vê. */
  const legacy = (company: EstoqueScope, viewer: Viewer, period: { from: string; to: string }, selection: LegacySelection) => {
    const { businessUnitIds } = scopeOf(company, viewer);
    return postgresReportReadExecutor(database).run({ ...company, businessUnitIds, statementTimeoutMs: 30_000 }, ({ tx }) => legacySoldItemRows(tx, {
      tenantId: company.tenantId, companyId: company.companyId, ...period, pos: viewer.pos, units: businessUnitIds, salesOwnerId: viewer.ownSales ? viewer.actorId : null, posOwnerId: viewer.ownPos ? viewer.actorId : null,
    }, selection));
  };
  const asText = (rows: ReadonlyArray<Record<string, unknown>>) => rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value === null ? null : String(value)])));

  async function compare(company: EstoqueScope, viewer: Viewer, period: { from: string; to: string }, selection: LegacySelection, filters: ReadonlyArray<Record<string, unknown>>, name: string): Promise<string> {
    const before = await legacy(company, viewer, period, selection);
    const [beforeTotals] = await legacy(company, viewer, period, { ...selection, dimensions: [], sort: [] });
    const after = await current(company, viewer, period, selection, filters);
    expect(asText(after.rows), name).toEqual(before);
    expect(asText([after.totals]), `total: ${name}`).toEqual([beforeTotals]);
    expect(after.reconciliation.every((line) => line.differenceCents === 0), `conferência: ${name}`).toBe(true);
    return JSON.stringify([beforeTotals, before.length]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '30000' })));
    companies = (await createTenantWithCompanies(admin, 'fix-perf-2', 3)).scopes as EstoqueScope[];
    await load(companies[0]!, 20_261_224);
    await load(companies[1]!, 77);
  }, 180_000);

  afterAll(async () => {
    if (companies.length > 0) {
      await cleanupEstoqueTenant(admin, companies[0]!.tenantId, companies.map((company) => company.companyId)).catch(() => undefined);
      for (const company of companies) await apagarClientes(admin, company).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 180_000);

  it('todos os agrupamentos, para quem vê tudo e para cada recorte de acesso, em duas empresas', async () => {
    const seen = new Set<string>();
    for (const [index, company] of companies.slice(0, 2).entries()) for (const viewer of viewersOf(company)) for (const dimensions of GROUPINGS) {
      seen.add(await compare(company, viewer, YEAR, { dimensions, measures: MEASURES }, [], `empresa ${index + 1}, ${viewer.name}, ${dimensions.join('+') || 'sem dimensão'}`));
    }
    // Se todo recorte desse o mesmo número, a comparação não provaria nada.
    expect(seen.size).toBeGreaterThan(60);
  }, 240_000);

  it('cada medida sozinha (cada uma pode ter o próprio caminho) e a ordenação pedida', async () => {
    const [company] = companies as [EstoqueScope];
    const [owner] = viewersOf(company) as [Viewer];
    for (const measure of MEASURES) for (const dimensions of [[], ['produto'], ['dia', 'produto'], ['mes', 'canal']] as LegacyDimension[][]) {
      await compare(company, owner, YEAR, { dimensions, measures: [measure] }, [], `${measure} por ${dimensions.join('+')}`);
      if (dimensions.length > 0) await compare(company, owner, YEAR, { dimensions, measures: [measure], sort: [{ key: measure, direction: 'desc' }] }, [], `${measure} por ${dimensions.join('+')}, do maior`);
    }
  }, 240_000);

  it('filtros do usuário: cliente, produto (com as variações), vendedor, canal, origem e texto da descrição', async () => {
    for (const company of companies.slice(0, 2)) {
      const { parties, salespeople, products, parent } = known.get(company.companyId)!;
      const inList = (key: keyof LegacyFilters, values: string[]) => ({ legacy: { [key]: values } as LegacyFilters, current: [{ key, op: 'em_lista', values }] });
      const text = (value: string) => ({ legacy: { descricao: value } as LegacyFilters, current: [{ key: 'descricao', op: 'texto_contem', text: value }] });
      const choices = [inList('cliente', [parties[0]!, parties[1]!]), inList('produto', [parent]), inList('produto', [products[0]!, products[1]!]), inList('vendedor', [salespeople[0]!]), inList('canal', ['pdv']), inList('canal', ['vendas']),
        inList('origem', ['manual', 'pdv']), text('100%'), text('avulso'), { legacy: { canal: ['pdv'], cliente: [parties[1]!] }, current: [...inList('canal', ['pdv']).current, ...inList('cliente', [parties[1]!]).current] }];
      for (const viewer of [viewersOf(company)[0]!, viewersOf(company)[2]!]) for (const filter of choices) for (const dimensions of [[], ['produto'], ['dia', 'produto'], ['cliente']] as LegacyDimension[][]) {
        await compare(company, viewer, YEAR, { dimensions, measures: MEASURES, filters: filter.legacy }, filter.current, `${viewer.name}, ${JSON.stringify(filter.legacy)}, ${dimensions.join('+')}`);
      }
    }
  }, 240_000);

  it('período de um dia, de um mês e vazio; empresa sem nenhuma venda; uma empresa não soma a outra', async () => {
    const [first, second, empty] = companies as [EstoqueScope, EstoqueScope, EstoqueScope];
    const [owner] = viewersOf(first) as [Viewer];
    for (const period of [{ from: '2026-06-01', to: '2026-06-01' }, { from: '2026-06-01', to: '2026-06-30' }, { from: '2026-12-31', to: '2026-12-31' }, { from: '2027-01-01', to: '2027-01-01' }, { from: '2024-01-01', to: '2024-01-31' }]) {
      for (const dimensions of [[], ['produto'], ['dia'], ['dia', 'produto']] as LegacyDimension[][]) await compare(first, owner, period, { dimensions, measures: MEASURES }, [], `${period.from} a ${period.to}, ${dimensions.join('+')}`);
    }
    for (const dimensions of GROUPINGS) await compare(empty, owner, YEAR, { dimensions, measures: MEASURES }, [], `empresa vazia, ${dimensions.join('+')}`);
    expect((await current(empty, owner, YEAR, { dimensions: ['produto'], measures: MEASURES })).rows).toEqual([]);
    const totals = await Promise.all([first, second].map(async (company) => (await current(company, owner, YEAR, { dimensions: [], measures: MEASURES })).totals.faturamento_liquido));
    expect(totals[0]).not.toBe(totals[1]);
  }, 120_000);

  it('a comparação pega 1 centavo: um preço mudado em R$ 0,01 depois da leitura antiga aparece no total e numa linha só', async () => {
    const [company] = companies as [EstoqueScope];
    const [owner] = viewersOf(company) as [Viewer];
    const selection: LegacySelection = { dimensions: ['produto'], measures: ['faturamento_liquido'] };
    const { line } = known.get(company.companyId)!.oneCent;
    const change = async (cents: number) => {
      await admin.query('BEGIN');
      await adminCompanyScope(admin, company, true);
      await admin.query('ALTER TABLE public.pos_sale_items DISABLE TRIGGER USER');
      const changed = await admin.query('UPDATE public.pos_sale_items SET unit_price_cents = unit_price_cents + $4 WHERE tenant_id = $1 AND company_id = $2 AND id = $3', [company.tenantId, company.companyId, line, cents]);
      await admin.query('ALTER TABLE public.pos_sale_items ENABLE TRIGGER USER');
      await admin.query('COMMIT');
      expect(changed.rowCount).toBe(1);
    };
    const before = await legacy(company, owner, YEAR, selection);
    const [beforeTotal] = await legacy(company, owner, YEAR, { ...selection, dimensions: [] });
    await change(1);
    try {
      const after = await current(company, owner, YEAR, selection);
      expect(asText(after.rows)).not.toEqual(before);
      const cents = (rows: ReadonlyArray<Record<string, unknown>>) => rows.reduce((sum, row) => sum + Number(row.faturamento_liquido), 0);
      expect(cents(after.rows) - cents(before)).toBe(1);
      expect(Number(after.totals.faturamento_liquido) - Number(beforeTotal!.faturamento_liquido)).toBe(1);
    } finally {
      await change(-1);
    }
    await compare(company, owner, YEAR, selection, [], 'preço devolvido');
  }, 60_000);
});
