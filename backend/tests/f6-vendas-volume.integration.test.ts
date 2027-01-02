import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PosSalesReportService, PostgresPosSalesReportReader } from '../api/src/pos/reports/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { metricLookupOf, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { postgresRequesterAccess } from '../api/src/reports/export/export-jobs.js';
import { postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { ReportExportService } from '../api/src/reports/export/export.service.js';
import { kpisReport } from '../api/src/reports/library/kpis.report.js';
import { salesReport } from '../api/src/reports/library/sales.report.js';
import { defaultReportsReconciliationRuntime, reconcileCompanyReports } from '../api/src/reports/reconciliation/index.js';
import { ScheduledDeliveryRunner } from '../api/src/reports/schedules/delivery.job.js';
import { createReportEmailResolver } from '../api/src/reports/schedules/report-email.js';
import { readReportsEmailEnv } from '../api/src/reports/schedules/schedule-env.js';
import { postgresReportScheduleBackend } from '../api/src/reports/schedules/schedule.repository.js';
import { ReportScheduleService } from '../api/src/reports/schedules/schedule.service.js';
import { startMessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import { validEnv } from './helpers/env.js';
import { cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { abrirTurno, apagarBaixas, apagarClientes, gravarBaixas, gravarClientes, gravarVendas, sementeFixa } from './helpers/f6-vendas-em-massa.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { ReportScope } from '../api/src/reports/engine/index.js';
import type { MessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';
import type { BaixaEmMassa, LinhaCaixa, VendaCaixa, VendaVendas } from './helpers/f6-vendas-em-massa.js';

/*
 * FIX-REV-A (achados A1 e A2 da revisão independente da F6), no Postgres real: a venda do caixa com 101 produtos e a loja com 25 mil
 * vendas do caixa (e 11 mil em Vendas) abrem na tela, na exportação (na hora e em segundo plano), no envio agendado e na conferência
 * diária. Dados SINTETICO, apagados no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const TZ = 'America/Sao_Paulo';
/** Segunda-feira, 04/01/2027, 12h em Brasília: o mês anterior é dezembro de 2026, onde estão as vendas. */
const NOW = new Date('2027-01-04T15:00:00.000Z');
const PERIOD = { from: '2026-12-01', to: '2026-12-31' } as const;
const OWNER: EffectiveAccess = { profileId: 'preset:dono', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const POS_SALES = 25_000;
const SALES = 11_000;
const dono = randomUUID();

describeWithDatabase('FIX-REV-A: vendas por canal e indicadores com 101 produtos e com 25 mil vendas', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let trail: AuditTrailService;
  let simulator: MessagesSimulator;
  let tenantId = '';
  const companies: Record<'produtos' | 'volume', EstoqueScope> = {} as never;
  const expected = { produtos: { posCents: 0, posCount: 0, cents: 0, count: 0 }, volume: { posCents: 0, posCount: 0, cents: 0, count: 0 } };
  /** Produtos vendidos sem baixa de estoque: 101 e o avulso; 300 do caixa e o de Vendas. */
  const uncosted = { produtos: 102, volume: 301 };
  let baixas: BaixaEmMassa[] = [];
  const objects = new Map<string, Uint8Array>();
  const lookup = metricLookupOf(METRIC_CATALOG);
  const reports = [salesReport, kpisReport];

  const scopeOf = (company: EstoqueScope): ReportScope => reportScopeOf({ ...company, actorId: dono, access: OWNER, memberBusinessUnitIds: [], timeZone: TZ, now: NOW });
  const open = (company: EstoqueScope, query: Record<string, string> = {}) => runReport(salesReport, scopeOf(company), { preset: 'personalizado', ...PERIOD, ...query },
    { executor: postgresReportReadExecutor(database), now: () => NOW });
  const audit = () => ({ sink: trail, request: { id: 'req-fix-rev-a' } });
  const exportsService = (clock: () => Date) => new ReportExportService<unknown>({
    backend: postgresReportExportBackend(database), executor: postgresReportReadExecutor(database), reports, metricLookup: lookup, clock,
    storage: {
      async putObject(input) { objects.set(input.key, input.body); }, async deleteObject(key) { objects.delete(key); },
      async createSignedDownloadUrl(input) { return `https://x.test/${input.key}`; },
    },
  });
  const requesterAccess = () => postgresRequesterAccess(postgresReportExportBackend(database), new AccessService(new DatabaseAccessRepository(database)));

  beforeAll(async () => {
    for (const [name, value] of Object.entries(validEnv())) vi.stubEnv(name, value);
    await admin.connect();
    simulator = await startMessagesSimulator();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    trail = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'fix-rev-a', 2);
    tenantId = created.tenantId;
    [companies.produtos, companies.volume] = created.scopes as [EstoqueScope, EstoqueScope];
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Dono SINTETICO', 'active')", [dono, `reva-${dono}@exemplo.test`]);
    for (const company of created.scopes) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'company_owner', 'active')", [randomUUID(), tenantId, company.companyId, dono]);
    }

    const random = sementeFixa(20_270_104);
    const caixaDe = async (company: EstoqueScope) => {
      const ids = { terminal: randomUUID(), register: randomUUID() };
      await abrirTurno(admin, company, ids);
      return ids;
    };
    const vendaDe = (ids: { terminal: string; register: string }, day: number, lines: LinhaCaixa[], discount: number): VendaCaixa => {
      const date = `2026-12-${String(day).padStart(2, '0')}`;
      return { id: random.uuid(), register_id: ids.register, terminal_id: ids.terminal, business_unit_id: null, client_id: null, status: 'concluida', discount_cents: discount,
        total_cents: lines.reduce((sum, line) => sum + line.unit_price_cents, 0) - discount, created_at: `${date}T15:00:00Z`, business_date: date, lines };
    };
    const linha = (product: string, name: string, cents: number, at: string): LinhaCaixa => ({ id: random.uuid(), product_id: product, name, quantity: '1.000', unit_price_cents: cents, discount_cents: 0, created_at: at });

    // Uma venda com 101 produtos diferentes e desconto de R$ 1,00 na venda, e outra comum.
    const loja = await caixaDe(companies.produtos);
    const cesta = vendaDe(loja, 10, Array.from({ length: 101 }, (_, index) => linha(random.uuid(), `Produto ${String(index + 1).padStart(3, '0')} SINTETICO`, 100 + index, '2026-12-10T15:00:00Z')), 100);
    const comum = vendaDe(loja, 11, [linha(random.uuid(), 'Avulso SINTETICO', 5_000, '2026-12-11T15:00:00Z')], 0);
    await gravarVendas(admin, companies.produtos, { caixa: [cesta, comum] });
    expected.produtos = { posCents: cesta.total_cents + comum.total_cents, posCount: 2, cents: cesta.total_cents + comum.total_cents, count: 2 };

    // 25 mil vendas do caixa e 11 mil em Vendas, todas em dezembro.
    const volume = await caixaDe(companies.volume);
    const products = Array.from({ length: 300 }, (_, index) => ({ id: random.uuid(), name: `Item ${index} SINTETICO`, cents: random.int(100, 9_999) }));
    const caixa = Array.from({ length: POS_SALES }, (_, index) => {
      const lines = [products[index % 300]!, products[(index * 7 + 1) % 300]!].map((product) => linha(product.id, product.name, product.cents, '2026-12-01T12:00:00Z'));
      return vendaDe(volume, 1 + (index % 31), lines, random.chance(0.3) ? random.int(1, 150) : 0);
    });
    const [party, item] = [random.uuid(), await createCatalogProduct(admin, companies.volume, { name: 'Item de Vendas' })];
    await gravarClientes(admin, companies.volume, [party]);
    const vendas = Array.from({ length: SALES }, (_, index): VendaVendas => ({
      id: random.uuid(), number: index + 1, party_id: party, salesperson_id: null, issue_date: `2026-12-${String(1 + (index % 31)).padStart(2, '0')}`, origin: 'manual', owner_id: dono,
      lines: [{ id: random.uuid(), item_id: item, description: 'Item de Vendas SINTETICO', line_cents: random.int(1_000, 90_000), allocated_cents: 0 }],
    }));
    await gravarVendas(admin, companies.volume, { caixa, vendas });
    // As saídas dessas vendas, com 40 % do preço de custo; algumas só acontecem dias depois. Só o último caso as grava.
    const at = (day: string, late: boolean) => new Date(Date.parse(`${day}T15:00:00Z`) + (late ? 5 * 86_400_000 : 0)).toISOString();
    baixas = [
      ...caixa.flatMap((sale, index) => sale.lines.map((line): BaixaEmMassa => ({ id: random.uuid(), product_id: line.product_id, origin_kind: 'pdv_venda', origin_id: sale.id, created_at: at(sale.business_date, index % 10 === 0),
        cost_cents: Math.round(line.unit_price_cents * 0.4) }))),
      ...vendas.map((sale, index): BaixaEmMassa => ({ id: random.uuid(), product_id: item, origin_kind: 'venda', origin_id: sale.id, created_at: at(sale.issue_date, index % 10 === 0), cost_cents: Math.round(sale.lines[0]!.line_cents * 0.4) })),
    ];
    const posCents = caixa.reduce((sum, sale) => sum + sale.total_cents, 0);
    const salesCents = vendas.reduce((sum, sale) => sum + sale.lines[0]!.line_cents, 0);
    expected.volume = { posCents, posCount: POS_SALES, cents: posCents + salesCents, count: POS_SALES + SALES };
  }, 300_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (tenantId) {
      const history = ['report_delivery_reservations', 'report_deliveries', 'report_schedule_events', 'report_schedule_recipients'];
      const definitions = ['report_definition_versions', 'report_definitions'];
      await admin.query('BEGIN');
      for (const table of [...history, ...definitions]) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of [...history, 'report_schedules', 'report_exports', ...definitions]) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of [...history, ...definitions]) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
      await admin.query('DELETE FROM public.company_memberships WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.users WHERE id = $1', [dono]);
      await apagarBaixas(admin, companies.volume);
      await cleanupEstoqueTenant(admin, tenantId, Object.values(companies).map((company) => company.companyId));
      for (const company of Object.values(companies)) await apagarClientes(admin, company);
    }
    await database?.shutdown();
    await simulator?.close();
    await admin.end();
  }, 300_000);

  it('A1: a venda com 101 produtos aparece inteira por item; a tela do caixa segue com os 100 mais vendidos', async () => {
    const porItem = await open(companies.produtos, { agruparPor: 'item', pageSize: '200' });
    expect(porItem.rows).toHaveLength(102);
    expect(porItem.rows.reduce((sum, row) => sum + row.faturamentoCents, 0)).toBe(expected.produtos.posCents);
    expect(porItem.totals).toMatchObject({ faturamentoCents: expected.produtos.cents, vendas: 2 });
    for (const line of porItem.reconciliation.filter((item) => !item.label.includes('espelhadas em Vendas)'))) expect(line.differenceCents, line.label).toBe(0);
    const caixa = await new PosSalesReportService({ reader: new PostgresPosSalesReportReader(database) })
      .report({ ...companies.produtos, businessUnitIds: [] }, { ...PERIOD }, { actorId: dono, ownOnly: false });
    expect(caixa.byProduct).toMatchObject({ count: 102, limit: 100 });
    expect(caixa.byProduct.items).toHaveLength(100);
  });

  describe.each(['produtos', 'volume'] as const)('mesmo caminho em todos os usos: %s', (name) => {
    it('tela: vendas por canal (todos os agrupamentos) e indicadores', async () => {
      const want = expected[name];
      for (const agruparPor of ['canal', 'dia', 'mes', 'vendedor', 'cliente', 'item']) {
        const result = await open(companies[name], { agruparPor, pageSize: '200' });
        expect(result.totals, agruparPor).toMatchObject({ faturamentoCents: want.cents, vendas: want.count, faturamentoPdvCents: want.posCents, vendasPdv: want.posCount });
      }
      const kpis = await runReport(kpisReport, scopeOf(companies[name]), { preset: 'personalizado', ...PERIOD }, { executor: postgresReportReadExecutor(database), now: () => NOW });
      // Nenhuma destas vendas baixou o estoque: sem custo não há margem, e o aviso diz quantos produtos faltam.
      expect(kpis.totals).toMatchObject({ margem_bruta_gerencial_bp: null, margem_mercadoria_bp: null });
      expect(kpis.limitations.join(' ')).toContain(`faltam custos de ${uncosted[name]} itens`);
      expect(kpis.totals.ticket_medio).toBeGreaterThan(0);
    }, 60_000);

    it('exportação: na hora e em segundo plano', async () => {
      const ctx = { scope: scopeOf(companies[name]), audit: audit() };
      for (const reportKey of ['vendas', 'indicadores']) {
        const source = { kind: 'biblioteca', reportKey } as const;
        const query = { preset: 'personalizado', ...PERIOD, ...(reportKey === 'vendas' ? { agruparPor: 'item' } : {}) };
        const now = await exportsService(() => NOW).exportNow(ctx, source, query, 'csv');
        expect(Buffer.from(now.file.body).toString('utf8')).toContain(reportKey === 'vendas' ? 'SINTETICO' : 'Margem bruta gerencial');
        const pending = await exportsService(() => NOW).requestExport(ctx, { source, query, format: 'xlsx' });
        const later = new Date(NOW.getTime() + 60_000);
        await exportsService(() => later).generatePending({ scope: { ...companies[name], timeZone: TZ }, now: later, audit: audit(), requesterAccess: requesterAccess() });
        expect((await admin.query('SELECT status, error_code FROM public.report_exports WHERE id = $1', [pending.export.id])).rows).toEqual([{ status: 'pronto', error_code: null }]);
      }
    }, 120_000);

    it('envio agendado: o e-mail sai para os dois relatórios', async () => {
      const clock = { now: new Date('2027-01-03T12:00:00.000Z') };
      const ctx = () => ({ scope: reportScopeOf({ ...companies[name], actorId: dono, access: OWNER, memberBusinessUnitIds: [], timeZone: TZ, now: clock.now }), audit: audit() });
      const schedules = new ReportScheduleService<unknown>({ backend: postgresReportScheduleBackend(database), reports, clock: () => clock.now });
      const ids: string[] = [];
      for (const reportKey of ['vendas', 'indicadores']) {
        const { schedule } = await schedules.create(ctx(), { name: `${reportKey} SINTETICO`, source: { kind: 'biblioteca', reportKey }, format: 'csv', filters: { preset: 'mes_anterior' },
          frequency: 'semanal', weekday: 1, localTime: '08:00', recipients: [dono] });
        const { previewHash } = await schedules.authorizationPreview(ctx(), schedule.id);
        await schedules.authorize(ctx(), schedule.id, { previewHash });
        ids.push(schedule.id);
      }
      clock.now = NOW;
      const before = simulator.sent.email.length;
      await new ScheduledDeliveryRunner<unknown>({
        backend: postgresReportScheduleBackend(database), reports, publicBaseUrl: 'http://localhost:5173', clock: () => clock.now, exports: exportsService(() => clock.now), requesterAccess: requesterAccess(),
        email: createReportEmailResolver({ env: readReportsEmailEnv({ NODE_ENV: 'test', REPORTS_EMAIL_PROVIDER: 'simulador', MESSAGES_SIMULATOR_URL: simulator.url }) }),
      }).run({ scope: { ...companies[name], timeZone: TZ }, now: clock.now, audit: audit() });
      expect((await admin.query('SELECT status, reason FROM public.report_deliveries WHERE schedule_id = ANY($1::uuid[])', [ids])).rows).toEqual([{ status: 'enviada', reason: null }, { status: 'enviada', reason: null }]);
      expect(simulator.sent.email.length - before).toBe(2);
    }, 120_000);

    it('conferência diária: sem falha e sem diferença em vendas e indicadores', async () => {
      const report = await reconcileCompanyReports({ ...defaultReportsReconciliationRuntime({ database }) }, companies[name], NOW);
      expect(report.failures).toEqual([]);
      expect(report.divergences).toEqual([]);
    }, 120_000);
  });

  it('com a baixa de estoque das 36 mil vendas, a margem é a conta exata, mesmo com saídas depois do mês; a conferência chega ao mesmo número', async () => {
    const costCents = await gravarBaixas(admin, companies.volume, randomUUID(), baixas);
    expect(baixas.some((baixa) => baixa.created_at > '2027-01-01T03:00:00Z'), 'há saída em janeiro de venda de dezembro').toBe(true);
    const kpis = await runReport(kpisReport, scopeOf(companies.volume), { preset: 'personalizado', ...PERIOD }, { executor: postgresReportReadExecutor(database), now: () => NOW });
    const margin = Math.round(((expected.volume.cents - costCents) * 10_000) / expected.volume.cents);
    expect(margin).toBeLessThan(6_100);
    expect(kpis.totals).toMatchObject({ margem_bruta_gerencial_bp: margin, margem_mercadoria_bp: margin });
    expect(kpis.limitations.join(' ')).not.toMatch(/falta o custo de|faltam custos de/u);
    const report = await reconcileCompanyReports({ ...defaultReportsReconciliationRuntime({ database }) }, companies.volume, NOW);
    expect(report.failures).toEqual([]);
    expect(report.divergences.filter((item) => JSON.stringify(item).includes('margem'))).toEqual([]);
  }, 180_000);
});
