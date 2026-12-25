import { Client } from 'pg';
import { afterAll, assert, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { VENDAS_ITENS_DATASET } from '../api/src/reports/builder/datasets/vendas-itens.dataset.js';
import { readDefinitionRows, runDefinition } from '../api/src/reports/builder/run-definition.js';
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
/** Página pequena na exportação, para quase todo caso ter "o resto" a ler. */
const EXPORT_PAGE = 5;
const YEAR = { from: '2026-01-01', to: '2026-12-31' };
const MEASURES: readonly LegacyMeasure[] = ['faturamento_liquido', 'vendas_quantidade', 'quantidade_itens'];
// Tudo o que o conjunto oferece hoje. O gabarito antigo tem de conhecer cada campo: campo novo no produto reprova o teste até entrar aqui.
const DIMENSIONS: readonly LegacyDimension[] = ['produto', 'cliente', 'vendedor', 'canal', 'origem', 'dia', 'mes'];
const FILTERS: ReadonlyArray<keyof LegacyFilters> = ['cliente', 'produto', 'vendedor', 'canal', 'origem', 'descricao'];
const pairsOf = <T>(values: readonly T[]): T[][] => values.flatMap((first, index) => values.slice(index + 1).map((second) => [first, second]));
/** Os 50 agrupamentos permitidos: nenhum, cada campo e cada par nas duas ordens (a ordem muda a das linhas). */
const ALL_GROUPINGS: ReadonlyArray<readonly LegacyDimension[]> = [[], ...DIMENSIONS.map((key) => [key]), ...pairsOf(DIMENSIONS), ...pairsOf(DIMENSIONS).map((pair) => [...pair].reverse())];
/** Os 7 conjuntos de medidas: cada uma sozinha, cada par e as três. */
const ALL_MEASURES: ReadonlyArray<readonly LegacyMeasure[]> = [...MEASURES.map((key) => [key]), ...pairsOf(MEASURES), MEASURES];
const GROUPINGS: ReadonlyArray<readonly LegacyDimension[]> = [
  [], ['produto'], ['cliente'], ['vendedor'], ['canal'], ['origem'], ['dia'], ['mes'], ['dia', 'produto'], ['produto', 'dia'], ['mes', 'canal'], ['canal', 'produto'], ['vendedor', 'cliente'],
];

type Grants = EffectiveAccess['grants'];
const access = (grants: Grants, isOwner = false): EffectiveAccess => ({ profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
const view = (resource: Grants[number]['resource'], ownOnly = false): Grants[number] => ({ resource, actions: ['view'], ownOnly });
interface UserFilter { name: string; legacy: LegacyFilters; current: ReadonlyArray<Record<string, unknown>> }
interface RunOptions { comparison?: 'periodo_anterior' | 'ano_anterior'; forExport?: boolean }
interface Viewer { name: string; actorId: string; access: EffectiveAccess; units: string[]; pos: boolean; ownSales: boolean; ownPos: boolean }

describeWithDatabase('F6 FIX-PERF-2: "Vendas por item" antigo = novo (PostgreSQL)', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let companies: EstoqueScope[] = [];
  const known = new Map<string, { units: [string, string]; parties: string[]; salespeople: string[]; products: string[]; parent: string; oneCent: { sale: string; line: string } }>();

  /** Uma transação do migrador no escopo da empresa. Se algo falhar, volta tudo (inclusive o gatilho desligado) e sobe o erro original. */
  async function inTransaction(company: EstoqueScope, work: () => Promise<void>): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, company, true);
      await work();
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK').catch(() => undefined); // o erro que importa é o de cima
      throw error;
    }
  }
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
    await inTransaction(company, async () => {
      await admin.query('ALTER TABLE public.sales_document_items DISABLE TRIGGER USER');
      await admin.query(`UPDATE public.sales_document_items AS i SET quantity = (ARRAY[1.0005, 1.0015, 2.33349, 0.0005, 3])[1 + n.pos % 5], variant_id = CASE WHEN i.item_id = $3 AND n.pos % 2 = 0 THEN $4::uuid END
        FROM (SELECT id, (row_number() OVER (ORDER BY id))::int AS pos FROM public.sales_document_items WHERE tenant_id = $1 AND company_id = $2) AS n WHERE n.id = i.id AND n.pos % 3 = 0`,
      [company.tenantId, company.companyId, items[2], variants[0]]);
      await admin.query('ALTER TABLE public.sales_document_items ENABLE TRIGGER USER');
    });

    const target = caixa.find((sale) => sale.status === 'concluida' && !sale.deleted_at && sale.business_unit_id === null && sale.discount_cents === 0 && sale.business_date.startsWith('2026') && sale.lines[0]?.quantity === '1.000');
    assert(target?.lines[0], 'a semente não gerou a venda do teste de 1 centavo (caixa, concluída, sem unidade, sem desconto, em 2026, com quantidade 1)');
    known.set(company.companyId, { units, parties, salespeople, products: items, parent: items[2]!, oneCent: { sale: target.id, line: target.lines[0].id } });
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
      // "Só os seus" em UM canal só: trocar uma restrição pela outra tem de aparecer.
      { ...base, name: 'Ana: só os dela em Vendas, caixa livre', actorId: 'u-ana', access: access([view('sales', true), view('pos')]), units: [...units], ownSales: true },
      { ...base, name: 'Ana: Vendas livre, só os dela no caixa', actorId: 'u-ana', access: access([view('sales'), view('pos', true)]), units: [...units], ownPos: true },
    ];
  };

  const scopeOf = (company: EstoqueScope, viewer: Viewer) => reportScopeOf({ ...company, actorId: viewer.actorId, access: viewer.access, memberBusinessUnitIds: viewer.units, timeZone: 'America/Sao_Paulo', now: NOW });

  /** A execução nova, com todas as páginas. */
  async function current(company: EstoqueScope, viewer: Viewer, period: { from: string; to: string }, selection: LegacySelection, filters: ReadonlyArray<Record<string, unknown>> = [], options: RunOptions = {}) {
    const definition = { dataset: 'vendas_itens', dimensions: [...selection.dimensions], measures: [...selection.measures], filters, sort: selection.sort ?? [], period: { preset: 'mes_atual' } };
    const page = (number: number) => runDefinition({
      dataset: VENDAS_ITENS_DATASET, title: 'Vendas por item SINTETICO', scope: scopeOf(company, viewer), query: { page: number, pageSize: options.forExport ? EXPORT_PAGE : 500 },
      overrides: { period, ...(options.comparison ? { comparison: options.comparison } : {}) }, definition, ...(options.forExport ? { forExport: true } : {}),
    }, { executor: postgresReportReadExecutor(database), now: () => NOW });
    const first = await page(1);
    const rows = [...first.rows];
    const total = first.page?.total ?? 0;
    if (options.forExport && total > rows.length) {
      // Como o exportador: o resto vem numa leitura só (`readDefinitionRows`), não página por página.
      const scope = scopeOf(company, viewer);
      rows.push(...await postgresReportReadExecutor(database).run({ ...company, businessUnitIds: scope.businessUnitIds, statementTimeoutMs: 30_000 },
        ({ tx }) => readDefinitionRows({ dataset: VENDAS_ITENS_DATASET, definition, scope, period, offset: rows.length, limit: total - rows.length }, tx)));
    }
    for (let number = 2; rows.length < total; number += 1) rows.push(...(await page(number)).rows);
    return { rows, totals: first.totals, reconciliation: first.reconciliation, comparison: first.comparison, totalsComparison: first.totalsComparison };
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
    // Tenta todas as etapas, mesmo depois de uma falha, e no fim reprova com todas elas.
    const failures: Error[] = [];
    const attempt = async (step: string, work: () => Promise<void>): Promise<void> => {
      try {
        await work();
      } catch (error) {
        failures.push(new Error(`${step}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }));
      }
    };
    if (companies.length > 0) {
      await attempt('dados do inquilino', () => cleanupEstoqueTenant(admin, companies[0]!.tenantId, companies.map((company) => company.companyId)));
      for (const [index, company] of companies.entries()) await attempt(`clientes da empresa ${index + 1}`, () => apagarClientes(admin, company));
    }
    await attempt('conexões do produto', async () => { await database?.shutdown(); });
    await attempt('conexão do migrador', () => admin.end());
    if (failures.length > 0) throw new AggregateError(failures, `a limpeza falhou: ${failures.map((failure) => failure.message).join('; ')}`);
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
    const change = (cents: number) => inTransaction(company, async () => {
      await admin.query('ALTER TABLE public.pos_sale_items DISABLE TRIGGER USER');
      const changed = await admin.query('UPDATE public.pos_sale_items SET unit_price_cents = unit_price_cents + $4 WHERE tenant_id = $1 AND company_id = $2 AND id = $3', [company.tenantId, company.companyId, line, cents]);
      await admin.query('ALTER TABLE public.pos_sale_items ENABLE TRIGGER USER');
      expect(changed.rowCount).toBe(1);
    });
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

  /** Os recortes do usuário: nenhum, cada filtro sozinho e duas junções de filtros. Todos deixam linhas para todo mundo. */
  const userFiltersOf = (company: EstoqueScope, viewer: Viewer): UserFilter[] => {
    const { parties, salespeople, parent } = known.get(company.companyId)!;
    const lists: LegacyFilters = { cliente: [parties[0]!, parties[1]!], produto: [parent], vendedor: [salespeople[0]!], canal: [viewer.pos ? 'pdv' : 'vendas'], origem: ['manual', 'pdv'], descricao: 'item' };
    const choose = (...keys: Array<keyof LegacyFilters>): UserFilter => {
      // Sozinho, o texto tem de cortar também em Vendas, onde toda descrição começa por "Item".
      const values: LegacyFilters = keys.length === 1 ? { ...lists, descricao: 'item 1' } : lists;
      return {
        name: keys.join('+') || 'sem filtro', legacy: Object.fromEntries(keys.map((key) => [key, values[key]])),
        current: keys.map((key) => (key === 'descricao' ? { key, op: 'texto_contem', text: values.descricao } : { key, op: 'em_lista', values: values[key] })),
      };
    };
    return [choose(), ...FILTERS.map((key) => choose(key)), choose('cliente', 'vendedor'), choose('cliente', 'origem', 'descricao')];
  };
  /** Só as colunas pedidas, em texto. As colunas não mudam as linhas nem a ordem da consulta antiga, então uma leitura com as três medidas serve a todas. */
  const pick = (rows: ReadonlyArray<Record<string, unknown>>, keys: readonly string[]): string => JSON.stringify(rows.map((row) => keys.map((key) => (row[key] === null ? null : String(row[key])))));
  /** Faz todas as comparações, quatro por vez (o tamanho do pool), e devolve as diferenças com a entrada e os dois resultados. */
  async function differencesOf(tasks: ReadonlyArray<() => Promise<string[]>>): Promise<string[]> {
    const found: string[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < tasks.length) found.push(...await tasks[next++]!());
    }));
    return found;
  }
  const differs = (name: string, before: string, after: string): string[] => {
    if (before === after) return [];
    const at = Math.max(0, [...before].findIndex((char, index) => char !== after[index]) - 80);
    return [`${name}: antigo …${before.slice(at, at + 240)} | novo …${after.slice(at, at + 240)}`];
  };
  /** Uma combinação: linhas na ordem, total e conferência, contra o que a consulta antiga já deu. */
  async function check(company: EstoqueScope, viewer: Viewer, filter: UserFilter, dimensions: readonly LegacyDimension[], measures: readonly LegacyMeasure[], before: Array<Record<string, string | null>>, beforeTotal: Record<string, string | null>): Promise<string[]> {
    const name = `${viewer.name} | ${filter.name} | ${dimensions.join('+') || 'total'} | ${measures.join('+')}`;
    const after = await current(company, viewer, YEAR, { dimensions, measures }, filter.current);
    const checked = after.reconciliation.map((line) => line.differenceCents);
    return [
      ...(before.length === 0 ? [`${name}: sem linhas, não prova nada`] : []),
      ...differs(name, pick(before, [...dimensions, ...measures]), pick(after.rows, [...dimensions, ...measures])),
      ...differs(`total: ${name}`, pick([beforeTotal], measures), pick([after.totals], measures)),
      ...differs(`conferência: ${name}`, measures.includes('faturamento_liquido') ? '[0]' : '[]', JSON.stringify(checked)),
    ];
  }

  it('o gabarito conhece todos os campos, medidas e filtros que o conjunto oferece', () => {
    expect(VENDAS_ITENS_DATASET.dimensions.map((item) => item.key).sort()).toEqual([...DIMENSIONS].sort());
    expect(VENDAS_ITENS_DATASET.measures.map((item) => item.key).sort()).toEqual([...MEASURES].sort());
    expect(VENDAS_ITENS_DATASET.filters.map((item) => item.key).sort()).toEqual([...FILTERS].sort());
    expect([ALL_GROUPINGS.length, ALL_MEASURES.length]).toEqual([50, 7]);
  });

  it('todo agrupamento (50) × todo conjunto de medidas (7) × todo recorte de acesso (8), sem filtro', async () => {
    const [company] = companies as [EstoqueScope];
    const viewers = viewersOf(company);
    const seen = new Map(viewers.map((viewer) => [viewer.name, new Set<string>()]));
    let compared = 0;
    const tasks = viewers.flatMap((viewer) => ALL_GROUPINGS.map((dimensions) => async () => {
      const [filter] = userFiltersOf(company, viewer) as [UserFilter];
      const before = await legacy(company, viewer, YEAR, { dimensions, measures: MEASURES });
      const [total] = await legacy(company, viewer, YEAR, { dimensions: [], measures: MEASURES });
      seen.get(viewer.name)!.add(pick(before, [...dimensions, ...MEASURES]));
      const found: string[] = [];
      for (const measures of ALL_MEASURES) {
        found.push(...await check(company, viewer, filter, dimensions, measures, before, total!));
        compared += 1;
      }
      return found;
    }));
    expect((await differencesOf(tasks)).slice(0, 5)).toEqual([]);
    expect(compared).toBe(2_800);
    // Cada agrupamento dá um resultado próprio, e cada recorte também (o dono e quem tem todas as unidades veem o mesmo).
    for (const [name, results] of seen) expect(results.size, name).toBe(50);
    expect(new Set([...seen.values()].flatMap((results) => [...results])).size).toBe(7 * 50);
  }, 600_000);

  it('todo agrupamento (50) × todo filtro (8) × todo recorte de acesso (8), com as medidas em rodízio', async () => {
    const [company] = companies as [EstoqueScope];
    const covered = new Set<string>();
    let compared = 0;
    const tasks = viewersOf(company).flatMap((viewer, who) => userFiltersOf(company, viewer).slice(1).map((filter, which) => async () => {
      const [total] = await legacy(company, viewer, YEAR, { dimensions: [], measures: MEASURES, filters: filter.legacy });
      const found: string[] = [];
      for (const [group, dimensions] of ALL_GROUPINGS.entries()) {
        // Rodízio: qualquer trio de agrupamento, filtro, acesso e medidas aparece ao menos uma vez.
        const measures = ALL_MEASURES[(group + which + who) % ALL_MEASURES.length]!;
        const before = await legacy(company, viewer, YEAR, { dimensions, measures: MEASURES, filters: filter.legacy });
        found.push(...await check(company, viewer, filter, dimensions, measures, before, total!));
        covered.add(`${group}|${which}|${measures.join()}`);
        compared += 1;
      }
      return found;
    }));
    expect((await differencesOf(tasks)).slice(0, 5)).toEqual([]);
    expect(compared).toBe(3_200);
    expect(covered.size).toBe(50 * 8 * 7);
  }, 600_000);

  it('os filtros da matriz dão totais diferentes entre si, para cada recorte de acesso', async () => {
    const [company] = companies as [EstoqueScope];
    for (const viewer of viewersOf(company)) {
      const totals = new Set<string>();
      for (const filter of userFiltersOf(company, viewer)) totals.add(JSON.stringify(await legacy(company, viewer, YEAR, { dimensions: [], measures: MEASURES, filters: filter.legacy })));
      // Sem o caixa, "canal = Vendas" é tudo o que a pessoa vê.
      expect(totals.size, viewer.name).toBe(viewer.pos ? 9 : 8);
    }
  }, 60_000);

  it('comparação com o período anterior e com o ano anterior: todo filtro × todo acesso × todo conjunto de medidas', async () => {
    const [company] = companies as [EstoqueScope];
    // Os períodos de comparação estão escritos aqui, não calculados pelo produto.
    const cases = [
      { mode: 'periodo_anterior', period: { from: '2027-01-01', to: '2027-01-31' }, before: { from: '2026-12-01', to: '2026-12-31' } },
      { mode: 'periodo_anterior', period: { from: '2026-06-15', to: '2026-06-28' }, before: { from: '2026-06-01', to: '2026-06-14' } },
      { mode: 'ano_anterior', period: { from: '2026-12-01', to: '2026-12-31' }, before: { from: '2025-12-01', to: '2025-12-31' } },
    ] as const;
    let compared = 0;
    let withBoth = 0;
    const tasks = cases.flatMap((item) => viewersOf(company).flatMap((viewer) => userFiltersOf(company, viewer).map((filter, which) => async () => {
      const [now] = await legacy(company, viewer, item.period, { dimensions: [], measures: MEASURES, filters: filter.legacy });
      const [previous] = await legacy(company, viewer, item.before, { dimensions: [], measures: MEASURES, filters: filter.legacy });
      if (now!.vendas_quantidade !== '0' && previous!.vendas_quantidade !== '0' && now!.faturamento_liquido !== previous!.faturamento_liquido) withBoth += 1;
      const found: string[] = [];
      for (const [index, measures] of ALL_MEASURES.entries()) {
        const dimensions = ALL_GROUPINGS[(index + which) % (DIMENSIONS.length + 1)]!;
        const after = await current(company, viewer, item.period, { dimensions, measures }, filter.current, { comparison: item.mode });
        const expected = measures.map((key) => [key, Number(now![key]), Number(previous![key]), Number(now![key]) - Number(previous![key])]);
        const received = measures.map((key) => { const line = after.totalsComparison?.[key]; return [key, line?.currentCents, line?.previousCents, line?.deltaCents]; });
        const name = `${item.mode} ${item.period.from} | ${viewer.name} | ${filter.name} | ${dimensions.join('+') || 'total'}`;
        found.push(...differs(name, JSON.stringify([item.before, expected]), JSON.stringify([after.comparison.period, received])));
        compared += 1;
      }
      return found;
    })));
    expect((await differencesOf(tasks)).slice(0, 5)).toEqual([]);
    expect(compared).toBe(3 * 8 * 9 * 7);
    expect(withBoth).toBe(3 * 8 * 9);
  }, 600_000);

  it('exportação: todo agrupamento × todo filtro, com acesso e medidas em rodízio; primeira página e resto numa leitura', async () => {
    const [company] = companies as [EstoqueScope];
    const viewers = viewersOf(company);
    const combinations = new Set<string>();
    let withRest = 0;
    const tasks = ALL_GROUPINGS.flatMap((dimensions, group) => Array.from({ length: 9 }, (_, which) => async () => {
      const viewer = viewers[(group + which) % viewers.length]!;
      const filter = userFiltersOf(company, viewer)[which]!;
      const measures = ALL_MEASURES[(group + 2 * which) % ALL_MEASURES.length]!;
      const before = await legacy(company, viewer, YEAR, { dimensions, measures: MEASURES, filters: filter.legacy });
      const [total] = await legacy(company, viewer, YEAR, { dimensions: [], measures: MEASURES, filters: filter.legacy });
      const after = await current(company, viewer, YEAR, { dimensions, measures }, filter.current, { forExport: true });
      const name = `exportação | ${viewer.name} | ${filter.name} | ${dimensions.join('+') || 'total'} | ${measures.join('+')}`;
      combinations.add(name);
      if (before.length > EXPORT_PAGE) withRest += 1;
      return [
        ...(before.length === 0 ? [`${name}: sem linhas, não prova nada`] : []),
        ...differs(name, pick(before, [...dimensions, ...measures]), pick(after.rows, [...dimensions, ...measures])),
        ...differs(`total: ${name}`, pick([total!], measures), pick([after.totals], measures)),
        ...differs(`conferência: ${name}`, measures.includes('faturamento_liquido') ? '[0]' : '[]', JSON.stringify(after.reconciliation.map((line) => line.differenceCents))),
      ];
    }));
    expect((await differencesOf(tasks)).slice(0, 5)).toEqual([]);
    expect(combinations.size).toBe(450);
    expect(withRest).toBeGreaterThan(200);
  }, 600_000);

  it('ordenar por dia e por mês, nos dois sentidos, em todo agrupamento que tem data, com mais de uma página', async () => {
    const [company] = companies as [EstoqueScope];
    const [owner] = viewersOf(company) as [Viewer];
    const long = { from: '2025-12-01', to: '2027-01-31' };
    let compared = 0;
    let pages = 0;
    for (const dimensions of ALL_GROUPINGS) for (const key of dimensions.filter((item) => item === 'dia' || item === 'mes')) for (const direction of ['asc', 'desc'] as const) {
      // Por mês cabe atravessar o ano dos dois lados (12/2025 e 01/2027); por dia o limite é de 366 dias.
      const period = dimensions.includes('dia') ? YEAR : long;
      for (const sort of [[{ key, direction }], [{ key, direction }, { key: 'faturamento_liquido', direction: 'desc' as const }]]) {
        const name = `${dimensions.join('+')} por ${sort.map((item) => `${item.key} ${item.direction}`).join(', ')}`;
        const before = await legacy(company, owner, period, { dimensions, measures: MEASURES, sort });
        const after = await current(company, owner, period, { dimensions, measures: MEASURES, sort });
        expect(asText(after.rows), name).toEqual(before);
        // Sem depender do gabarito: a coluna sai na ordem do calendário.
        const dates = after.rows.map((row) => String(row[key]));
        const calendar = [...dates].sort();
        expect(dates, name).toEqual(direction === 'asc' ? calendar : calendar.reverse());
        expect(new Set(dates).size, name).toBeGreaterThan(2);
        if (after.rows.length > 500) pages += 1;
        compared += 1;
      }
    }
    expect(compared).toBe(104);
    expect(pages).toBeGreaterThan(0);

    const june = { from: '2026-06-01', to: '2026-06-30' };
    const days = async (direction: 'asc' | 'desc') => (await current(company, owner, june, { dimensions: ['dia'], measures: ['faturamento_liquido'], sort: [{ key: 'dia', direction }] })).rows
      .map((row) => row.dia).filter((day) => ['2026-06-01', '2026-06-02', '2026-06-10'].includes(String(day)));
    expect(await days('desc')).toEqual(['2026-06-10', '2026-06-02', '2026-06-01']);
    expect(await days('asc')).toEqual(['2026-06-01', '2026-06-02', '2026-06-10']);
    const months = async (direction: 'asc' | 'desc') => (await current(company, owner, long, { dimensions: ['mes'], measures: ['faturamento_liquido'], sort: [{ key: 'mes', direction }] })).rows.map((row) => row.mes);
    expect(await months('desc')).toEqual(['2027-01', '2026-12', '2026-06', '2026-02', '2025-12']);
    expect(await months('asc')).toEqual(['2025-12', '2026-02', '2026-06', '2026-12', '2027-01']);
  }, 240_000);

  it('"só os seus" em um canal só: cada canal segue a própria permissão, e o outro fica inteiro', async () => {
    const [company] = companies as [EstoqueScope];
    const byName = (name: string): Viewer => viewersOf(company).find((viewer) => viewer.name === name)!;
    const channels = async (viewer: Viewer) => {
      const { rows } = await current(company, viewer, YEAR, { dimensions: ['canal'], measures: MEASURES });
      expect(rows.map((row) => row.canal), viewer.name).toEqual(['pdv', 'vendas']);
      return { pdv: rows[0]!, vendas: rows[1]! };
    };
    const all = await channels(byName('todas as unidades'));
    const own = await channels(byName('só os da Ana'));
    expect(Number(own.vendas.faturamento_liquido)).toBeLessThan(Number(all.vendas.faturamento_liquido));
    expect(Number(own.pdv.faturamento_liquido)).toBeLessThan(Number(all.pdv.faturamento_liquido));
    expect(await channels(byName('Ana: só os dela em Vendas, caixa livre'))).toEqual({ vendas: own.vendas, pdv: all.pdv });
    expect(await channels(byName('Ana: Vendas livre, só os dela no caixa'))).toEqual({ vendas: all.vendas, pdv: own.pdv });

    // Contagem direta nas tabelas, sem o construtor nem o gabarito: de quem são as vendas que a Ana vê em cada canal.
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, company, true);
      await admin.query("SELECT set_config('dz23.business_unit_ids', $1, true)", [known.get(company.companyId)!.units.join(',')]);
      const { rows: [direct] } = await admin.query<{ vendas: string; pdv: string }>(`SELECT
        (SELECT count(*) FROM public.sales_documents AS d WHERE d.tenant_id = $1 AND d.company_id = $2 AND d.kind = 'venda' AND d.status = 'confirmada' AND d.deleted_at IS NULL AND d.origin <> 'pdv'
            AND d.issue_date BETWEEN $3 AND $4 AND d.owner_id = 'u-ana')::text AS vendas,
        (SELECT count(*) FROM public.pos_sales AS p JOIN public.pos_cash_registers AS r ON r.tenant_id = p.tenant_id AND r.company_id = p.company_id AND r.id = p.register_id
          WHERE p.tenant_id = $1 AND p.company_id = $2 AND p.status = 'concluida' AND p.deleted_at IS NULL AND p.business_date BETWEEN $3 AND $4 AND r.created_by = 'u-ana')::text AS pdv`,
      [company.tenantId, company.companyId, YEAR.from, YEAR.to]);
      expect([String(own.vendas.vendas_quantidade), String(own.pdv.vendas_quantidade)]).toEqual([direct!.vendas, direct!.pdv]);
    } finally {
      await admin.query('ROLLBACK');
    }
  }, 60_000);});
