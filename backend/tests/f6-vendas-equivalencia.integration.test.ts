import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { metricLookupOf, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { postgresSalesChannelReader } from '../api/src/reports/library/sales-channel.reader.js';
import { createSalesReport } from '../api/src/reports/library/sales.report.js';
import { divideRoundHalfEven } from '../shared/src/rounding.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { abrirTurno, apagarClientes, espelhoDe, gravarClientes, gravarVendas, sementeFixa } from './helpers/f6-vendas-em-massa.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ReportResult } from '../api/src/reports/types.js';
import type { SalesConsolidatedRow } from '../api/src/reports/library/sales.report.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';
import type { LinhaCaixa, VendaCaixa, VendaVendas } from './helpers/f6-vendas-em-massa.js';

/*
 * FIX-REV-A (achado A2 da revisão independente da F6), no Postgres real: "Vendas por canal" somado NO BANCO dá o mesmo resultado, centavo a
 * centavo e texto a texto, que o cálculo venda a venda pelos serviços da F2 e da F5-R1 (`serviceSalesAggregates`). Dados variados de semente
 * fixa: canceladas, apagadas, espelhos (inclusive em outro dia), quantidades quebradas, meio centavo, descontos na linha e na venda, linhas de
 * valor zero, o mesmo produto duas vezes na venda, itens que mudaram de nome, vendas no mesmo instante, unidades, clientes sem cadastro.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const NOW = new Date('2027-01-20T15:00:00.000Z');
const SEEDS = [11, 2_026, 777_001] as const;
const POS_SALES = 500;
const SALES = 260;
const access = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({ profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
const OWNER = access([], true);
const FULL = access([{ resource: 'sales', actions: ['view'], ownOnly: false }, { resource: 'pos', actions: ['view'], ownOnly: false }]);
const OWN = access([{ resource: 'sales', actions: ['view'], ownOnly: true }, { resource: 'pos', actions: ['view'], ownOnly: true }]);
const SALES_ONLY = access([{ resource: 'sales', actions: ['view'], ownOnly: false }]);

const { aggregates: _aggregates, ...serviceReader } = postgresSalesChannelReader;
const inDatabase = createSalesReport();
const saleBySale = createSalesReport({ reader: serviceReader });

describeWithDatabase('FIX-REV-A: vendas por canal somadas no banco = cálculo venda a venda', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let tenantId = '';
  let companies: EstoqueScope[] = [];
  const units = new Map<string, [string, string]>();
  const lookup = metricLookupOf(METRIC_CATALOG);

  /** Todas as páginas do relatório, com o envelope da primeira. */
  async function full(report: typeof inDatabase, company: EstoqueScope, viewer: { access: EffectiveAccess; actorId: string; units?: string[] }, query: Record<string, string>): Promise<ReportResult<SalesConsolidatedRow>> {
    const scope = reportScopeOf({ ...company, actorId: viewer.actorId, access: viewer.access, memberBusinessUnitIds: viewer.units ?? [], timeZone: 'America/Sao_Paulo', now: NOW });
    const page = (number: number) => runReport(report, scope, { preset: 'personalizado', pageSize: '200', page: String(number), ...query }, { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: lookup });
    const first = await page(1);
    const rows = [...first.rows];
    for (let number = 2; rows.length < (first.page?.total ?? rows.length); number += 1) rows.push(...(await page(number)).rows);
    // `dataAsOf` é o relógio do banco no começo de cada consulta: o único campo que muda entre duas execuções.
    return { ...first, rows, dataAsOf: '' };
  }

  async function load(company: EstoqueScope, seed: number): Promise<void> {
    const random = sementeFixa(seed);
    const [one, two] = [await createBusinessUnit(admin, company, 'U1'), await createBusinessUnit(admin, company, 'U2')];
    units.set(company.companyId, [one, two]);
    const turnos: Array<{ terminal: string; register: string; unit: string | null }> = [];
    for (const [unit, owner, operator] of [[null, 'u-ana', 'Ana SINTETICO'], [null, 'u-ana', ' Ana Maria SINTETICO '], [one, 'u-bruno', 'Bruno SINTETICO'], [two, 'u-bruno', 'Bruno B SINTETICO'], [null, null, 'Sem dono SINTETICO'], [one, 'u-vazio', '  ']] as const) {
      const ids = { terminal: random.uuid(), register: random.uuid() };
      await abrirTurno(admin, company, ids, { unit, owner, operator });
      turnos.push({ ...ids, unit });
    }
    const parties = [random.uuid(), random.uuid(), random.uuid()];
    await gravarClientes(admin, company, parties);
    const salespeople = [random.uuid(), random.uuid()];
    await adminCompanyScope(admin, company);
    for (const [index, id] of salespeople.entries()) {
      await admin.query("INSERT INTO public.salespeople (id, tenant_id, company_id, name, active, created_by) VALUES ($1, $2, $3, $4, true, 'teste')", [id, company.tenantId, company.companyId, `Vendedor ${index} SINTETICO`]);
    }
    const clients = [null, null, '', 'balcao', parties[0]!, parties[1]!, parties[1]!.toUpperCase(), random.uuid()];
    const products = Array.from({ length: 40 }, (_, index) => ({ id: index % 9 === 0 ? `sku-${index}` : random.uuid(), names: index % 4 === 0 ? [`Produto ${index} SINTETICO`, `produto ${index} novo SINTETICO`, `Ámbar ${index}`] : [`Produto ${index} SINTETICO`] }));
    const day = (): string => { const month = random.int(0, 13); return `${month < 2 ? 2025 : 2026}-${String(month < 2 ? month + 11 : month - 1).padStart(2, '0')}-${String(random.int(1, 28)).padStart(2, '0')}`; };

    const caixa = Array.from({ length: POS_SALES }, (_, index): VendaCaixa => {
      const turno = random.pick(turnos);
      const date = index % 5 === 0 ? '2026-06-15' : day();
      // Várias vendas (e linhas) no mesmo instante: o desempate é pelo id.
      const at = index % 5 === 0 ? '2026-06-15T15:00:00.000Z' : `${date}T${String(random.int(11, 22))}:${String(random.int(10, 59))}:00.${random.int(100, 999)}Z`;
      const lines = Array.from({ length: random.int(1, 9) }, (): LinhaCaixa => {
        const product = random.pick(products);
        const milli = random.chance(0.4) ? random.pick([1, 5, 250, 333, 500, 1_500, 2_345, 12_500]) : random.int(1, 6) * 1_000;
        const unit = random.chance(0.08) ? 0 : random.pick([random.int(1, 9), random.int(1, 50_000), random.int(1, 999) * 2 + 1]);
        const gross = Number(divideRoundHalfEven(BigInt(milli) * BigInt(unit), 1_000n));
        return { id: random.uuid(), product_id: product.id, name: random.pick(product.names), quantity: `${Math.trunc(milli / 1_000)}.${String(milli % 1_000).padStart(3, '0')}`, unit_price_cents: unit,
          discount_cents: random.chance(0.25) ? random.int(0, gross) : 0, created_at: random.chance(0.7) ? at : `${date}T23:00:00.000Z` };
      });
      const net = lines.reduce((sum, line) => sum + Number(divideRoundHalfEven(BigInt(line.quantity.replace('.', '')) * BigInt(line.unit_price_cents), 1_000n)) - line.discount_cents, 0);
      const discount = random.chance(0.6) ? random.int(0, random.chance(0.2) ? net : Math.trunc(net / 5)) : 0;
      return { id: random.uuid(), register_id: turno.register, terminal_id: turno.terminal, business_unit_id: turno.unit, client_id: random.pick(clients), status: random.chance(0.1) ? 'cancelada' : 'concluida',
        discount_cents: discount, total_cents: net - discount, created_at: at, business_date: date, deleted_at: random.chance(0.03) ? `${date}T23:30:00Z` : null, lines };
    });

    if (seed === SEEDS[0]) {
      // Uma venda de valor absurdo: desconto × linha passa de 64 bits e o rateio tem de seguir exato.
      const [first, second] = [caixa[5]!, caixa[5]!.lines[0]!];
      first.lines = [7_000_000_001, 4_000_000_003, 5].map((cents, index) => ({ ...second, id: random.uuid(), product_id: products[index]!.id, name: products[index]!.names[0]!, quantity: '1.000', unit_price_cents: cents, discount_cents: 0 }));
      Object.assign(first, { status: 'concluida', deleted_at: null, discount_cents: 3_333_333_333, total_cents: 7_666_666_676 });
    }

    const items: string[] = [];
    for (let index = 0; index < 12; index += 1) items.push(await createCatalogProduct(admin, company, { name: `Item ${index}` }));
    let number = 0;
    const vendas = Array.from({ length: SALES }, (_, index): VendaVendas => ({
      id: random.uuid(), number: (number += 1), kind: index % 17 === 0 ? 'pedido' : 'venda', status: index % 17 === 0 ? 'aberto' : random.chance(0.1) ? 'cancelada' : 'confirmada', party_id: random.pick(parties),
      salesperson_id: random.chance(0.3) ? null : random.pick(salespeople), issue_date: index % 6 === 0 ? '2026-06-15' : day(), origin: random.pick(['manual', 'contrato', 'funil', 'importacao']),
      owner_id: random.pick(['u-ana', 'u-bruno']), freight_cents: random.chance(0.3) ? random.int(1, 5_000) : 0, other_cents: random.chance(0.1) ? random.int(1, 900) : 0, deleted_at: random.chance(0.03) ? '2026-12-30T12:00:00Z' : null,
      lines: Array.from({ length: random.int(1, 5) }, () => {
        const item = random.int(0, 11);
        const cents = random.int(0, 80_000);
        return { id: random.uuid(), item_id: items[item]!, description: item % 3 === 0 ? random.pick([`Item ${item} SINTETICO`, `Item ${item} revisado`, `item ${item}`]) : `Item ${item} SINTETICO`, line_cents: cents, allocated_cents: random.chance(0.4) ? random.int(0, cents) : 0 };
      }),
    }));
    // Espelho de quase toda venda do caixa: alguns faltam e alguns ficaram noutro dia.
    const mirrors = caixa.filter((sale) => !sale.deleted_at && random.chance(0.93)).map((sale) => {
      const shifted = new Date(`${sale.business_date}T12:00:00Z`);
      if (random.chance(0.05)) shifted.setUTCDate(shifted.getUTCDate() - 1);
      return espelhoDe(company, sale, { id: random.uuid(), number: (number += 1), party: parties[2]!, item: items[0]!, issueDate: shifted.toISOString().slice(0, 10) });
    });
    await gravarVendas(admin, company, { caixa, vendas: [...vendas, ...mirrors] }, [one, two]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, `reva-eq-${randomUUID().slice(0, 8)}`, SEEDS.length);
    ({ tenantId, scopes: companies } = created);
    for (const [index, seed] of SEEDS.entries()) await load(companies[index]!, seed);
  }, 300_000);

  afterAll(async () => {
    if (tenantId) {
      await cleanupEstoqueTenant(admin, tenantId, companies.map((company) => company.companyId));
      for (const company of companies) await apagarClientes(admin, company);
    }
    await database?.shutdown();
    await admin.end();
  }, 300_000);

  it.each(SEEDS.map((seed, index) => [seed, index] as const))('semente %i: todos os agrupamentos, canais, períodos e recortes de acesso', async (_seed, index) => {
    const company = companies[index]!;
    const [one, two] = units.get(company.companyId)!;
    const viewers = [
      { name: 'dono', access: OWNER, actorId: 'u-dono' },
      { name: 'uma unidade', access: FULL, actorId: 'u-gerente', units: [one] },
      { name: 'duas unidades', access: FULL, actorId: 'u-gerente', units: [one, two] },
      { name: 'sem unidade', access: FULL, actorId: 'u-gerente' },
      { name: 'só os seus (Ana)', access: OWN, actorId: 'u-ana' },
      { name: 'só os seus (Bruno, uma unidade)', access: OWN, actorId: 'u-bruno', units: [two] },
      { name: 'só vendas, sem caixa', access: SALES_ONLY, actorId: 'u-ana' },
    ];
    let compared = 0;
    let withRows = 0;
    for (const { name, ...viewer } of viewers) {
      for (const period of [{ from: '2026-01-01', to: '2026-12-31' }, { from: '2026-06-15', to: '2026-06-15' }, { from: '2025-12-10', to: '2026-02-20' }, { from: '2024-01-01', to: '2024-01-31' }]) {
        for (const agruparPor of ['canal', 'dia', 'mes', 'vendedor', 'cliente', 'item']) {
          for (const canal of period.from === '2026-01-01' ? ['todos', 'vendas', 'pdv'] : ['todos']) {
            if (canal === 'pdv' && viewer.access === SALES_ONLY) continue;
            const query = { ...period, agruparPor, canal };
            const got = await full(inDatabase, company, viewer, query);
            expect(got, `${name} ${JSON.stringify(query)}`).toEqual(await full(saleBySale, company, viewer, query));
            compared += 1;
            if (got.rows.length > 0) withRows += 1;
          }
        }
      }
    }
    expect(compared).toBe(7 * 6 * 6 - 6);
    expect(withRows).toBeGreaterThan(compared / 2);
  }, 300_000);
});
