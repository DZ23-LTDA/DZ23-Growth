import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { businessDateOf, zonedInstant } from '../shared/src/business-date.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { posMirrorSaleId } from '../api/src/pos/pos-sales.bridge.js';
import { PosSalesReportService, PostgresPosSalesReportReader } from '../api/src/pos/reports/index.js';
import { ReportDefinitionsService } from '../api/src/reports/builder/definitions.service.js';
import { postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { postgresOperationalSummaryReader } from '../api/src/reports/indicators/operational-summary.reader.js';
import { contractsReport } from '../api/src/reports/library/contracts.report.js';
import { salesReport } from '../api/src/reports/library/sales.report.js';
import { defaultReportsReconciliationRuntime, reconcileCompanyReports } from '../api/src/reports/reconciliation/index.js';
import { postgresDefinitionsRepository } from '../api/src/reports/views/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { cleanupTenant } from './helpers/f6-risco-limpeza.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-F6-RISCO, item d: a empresa troca de fuso no meio do mês (e na virada do mês). Vendas do caixa coladas à meia-noite dos dois lados
 * da troca, o espelho de cada uma em Vendas com o dia do fuso em que foi gravado, vendas comuns e contratos. Depois da troca, somar o
 * período dia a dia, ou cortado no dia da troca, tem de dar o período inteiro: nenhum valor some nem conta duas vezes, nem o relatório nem
 * a conferência diária acusam diferença. Os valores são potências de dois: cada soma diz quais vendas entraram. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const OWNER: EffectiveAccess = { profileId: 'teste', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
const shift = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const days = (from: string, to: string): string[] => (from > to ? [] : [from, ...days(shift(from, 1), to)]);
const sum = (values: Array<number | null | undefined>): number => values.reduce<number>((total, value) => total + (value ?? Number.NaN), 0);
const POS_TOTAL = 100 * (2 ** 7 - 1);
const SALES_TOTAL = 100 * (2 ** 7 + 2 ** 8 + 2 ** 9);

describeWithDatabase.each([
  ['São Paulo → Rio Branco, no meio do mês', 'America/Sao_Paulo', 'America/Rio_Branco', '2026-12-10'],
  ['Rio Branco → São Paulo, no meio do mês', 'America/Rio_Branco', 'America/Sao_Paulo', '2026-12-10'],
  ['Rio Branco → São Paulo, na virada do mês', 'America/Rio_Branco', 'America/Sao_Paulo', '2026-11-30'],
  ['São Paulo → Noronha, na virada do mês', 'America/Sao_Paulo', 'America/Noronha', '2026-11-30'],
])('FIX-F6-RISCO d: troca de fuso (%s)', (_name, OLD, NEW, DAY) => {
  const NOW = new Date('2026-12-20T15:00:00.000Z');
  const FROM = '2026-11-01';
  const TO = '2026-12-19';
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let number = 100;
  /** O que o caixa vendeu em cada dia, pelo relógio da empresa na hora da venda. */
  const dayOfSale = new Map<string, number>();
  const next = () => (number += 1);

  const scope = () => reportScopeOf({ ...A, actorId: 'u-dono', access: OWNER, memberBusinessUnitIds: [], timeZone: NEW, now: NOW });
  const run = <R extends typeof salesReport | typeof contractsReport>(report: R, from: string, to: string, query: Record<string, string> = {}) =>
    runReport(report as typeof salesReport, scope(), { ...query, preset: 'personalizado', from, to, pageSize: '100' }, { executor: postgresReportReadExecutor(database), now: () => NOW });

  beforeAll(async () => {
    for (const [name, value] of Object.entries(validEnv())) vi.stubEnv(name, value);
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'risco-fuso', 1);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    await admin.query('UPDATE public.companies SET timezone = $2 WHERE id::text = $1', [A.companyId, OLD]);
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    const product = await createCatalogProduct(admin, A, { name: 'Produto' });
    const party = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer']::text[], 'Cliente SINTETICO', 'dono', 'teste:risco', 'teste:risco')`, [party, A.tenantId, A.companyId]);
    const base = [A.tenantId, A.companyId];
    const [terminal, register] = [randomUUID(), randomUUID()];
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Caixa SINTETICO', $4, 'teste:risco', 'teste:risco')`, [terminal, ...base, `RF-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, 'Bruno SINTETICO', 'fechado', 0, 0, now(), 'u-bruno')`, [register, ...base, terminal]);

    const sale = (cents: number, issueDate: string, extra: Partial<SalesDocumentDraft> = {}) => database.withTenantScope(A, (tx) => new DrizzleSalesRepository(database).create(tx, A, {
      kind: 'venda', number: next(), status: 'confirmada', partyId: party, ownerId: 'u-ana', issueDate,
      items: [{ itemId: product, description: 'Item SINTETICO', quantity: '1', unitPriceCents: cents }], ...extra } as SalesDocumentDraft, 'teste:risco'));
    /** Venda do caixa no instante `at`, com o espelho em Vendas pelo fuso que a empresa tinha naquela hora. */
    const posSale = async (power: number, at: Date, zone: string) => {
      const [id, cents] = [randomUUID(), 100 * 2 ** power];
      const reais = `${cents / 100}.00`;
      await adminCompanyScope(admin, A);
      await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, discount, subtotal, total, status, discount_cents, subtotal_cents, total_cents,
        change_cents, created_at, created_by) VALUES ($1, $2, $3, NULL, $4, $5, 0, $6, $6, 'concluida', 0, $7, $7, 0, $8, 'teste:risco')`, [id, ...base, register, terminal, reais, cents, at]);
      await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents)
        VALUES ($1, $2, $3, $4, $5, 'Item SINTETICO', '1.000', $6, $7, 0, 0)`, [randomUUID(), ...base, id, product, reais, cents]);
      await admin.query("INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents) VALUES ($1, $2, $3, $4, 'dinheiro', $5, $6)", [randomUUID(), ...base, id, reais, cents]);
      dayOfSale.set(businessDateOf(at, zone), (dayOfSale.get(businessDateOf(at, zone)) ?? 0) + cents);
      await sale(cents, businessDateOf(at, zone), { id: posMirrorSaleId(A, id), origin: 'pdv', ownerId: 'sistema:pdv' } as Partial<SalesDocumentDraft>);
    };
    const old = (date: string, minutes: number) => zonedInstant(date, minutes, OLD);
    await posSale(0, old(shift(DAY, -1), 23 * 60 + 30), OLD);
    await posSale(1, old(DAY, 30), OLD);
    await posSale(2, old(DAY, 12 * 60), OLD);
    await posSale(3, old(DAY, 23 * 60 + 30), OLD);
    await posSale(4, old(shift(DAY, 1), 30), OLD);
    for (const [power, offset] of [[7, -1], [8, 0], [9, 1]] as const) await sale(100 * 2 ** power, shift(DAY, offset));

    // Contrato ativado às 23h30 do dia da troca, cobrado na competência dele; e outro encerrado nesse dia.
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      const contract = async (start: string, activated: Date, ended: string | null) => {
        const id = randomUUID();
        await admin.query(`INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_frequency, billing_day, start_date, end_mode, payment_method, activated_at, ended_on,
          owner_id, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, 'mensal', 10, $7::date, 'sem_fim', 'pix', $8, $9::date, 'u-risco', 'teste:risco', 'teste:risco')`,
        [id, ...base, next(), party, ended === null ? 'ativo' : 'encerrado', start, activated, ended]);
        await admin.query(`INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price)
          VALUES ($1, $2, $3, 1, $4, 'Mensalidade SINTETICO', 1, 330.00)`, [...base, id, product]);
        return id;
      };
      const active = await contract(DAY, old(DAY, 23 * 60 + 30), null);
      await contract('2026-10-01', new Date('2026-10-01T12:00:00Z'), DAY);
      const [saleId, documentId] = [randomUUID(), randomUUID()];
      await admin.query(`INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, origin, contract_id, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'venda', $4, 'confirmada', $5, $6::date, 330.00, 330.00, 'contrato', $7, 'u-risco', 'teste:risco', 'teste:risco')`, [saleId, ...base, next(), party, DAY, active]);
      await admin.query(`INSERT INTO public.sales_document_items (tenant_id, company_id, document_id, "position", item_id, description, quantity, unit_price, line_total, created_by)
        VALUES ($1, $2, $3, 1, $4, 'Mensalidade SINTETICO', 1, 330.00, 330.00, 'teste:risco')`, [...base, saleId, product]);
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, party_id, description, competence_date, origin, origin_ref, total_cents, installments_count, owner_id, created_by)
        VALUES ($1, $2, $3, 'receber', $4, 'Venda SINTETICO de contrato', $5::date, 'contrato', $6, 33000, 1, 'u-risco', 'teste:risco')`, [documentId, ...base, party, DAY, saleId]);
      await admin.query("INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, 33000, 'teste:risco')",
        [...base, documentId, defaultCategoryId(A, 'servicos')]);
      await admin.query("INSERT INTO public.fin_installments (tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, created_by) VALUES ($1, $2, $3, 1, $4::date, 33000, 'u-risco', 'teste:risco')",
        [...base, documentId, DAY]);
      await admin.query(`INSERT INTO public.sales_contract_billings (tenant_id, company_id, contract_id, competence, due_date, amount, sales_document_id, status, created_by, updated_by)
        VALUES ($1, $2, $3, $4, $5::date, 330.00, $6, 'gerada', 'teste:risco', 'teste:risco')`, [...base, active, DAY.slice(0, 7), DAY, saleId]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('UPDATE public.companies SET timezone = $2 WHERE id::text = $1', [A.companyId, NEW]);
    await posSale(5, zonedInstant(shift(DAY, 2), 30, NEW), NEW);
    await posSale(6, zonedInstant(shift(DAY, 2), 23 * 60 + 30, NEW), NEW);
  }, 180_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await database?.shutdown().catch(() => undefined);
    if (tenantId) await cleanupTenant(admin, tenantId, [A.companyId], ['sales_contract_billings', 'sales_contract_items', 'sales_contracts']);
    await admin.end();
  }, 120_000);

  it('vendas por canal: cada dia, e os dois lados do corte, somam o período inteiro, uma vez cada venda', async () => {
    const whole = await run(salesReport, FROM, TO, { agruparPor: 'dia' });
    expect(whole.totals).toMatchObject({ faturamentoPdvCents: POS_TOTAL, vendasPdv: 7, faturamentoVendasCents: SALES_TOTAL + 33_000, vendasVendas: 4 });
    expect(sum(whole.rows.map((row) => row.faturamentoCents))).toBe(POS_TOTAL + SALES_TOTAL + 33_000);
    for (const cut of [shift(DAY, -1), DAY, shift(DAY, 1)]) {
      const [before, after] = [await run(salesReport, FROM, cut), await run(salesReport, shift(cut, 1), TO)];
      expect([sum([before.totals.faturamentoPdvCents, after.totals.faturamentoPdvCents]), sum([before.totals.vendas, after.totals.vendas])]).toEqual([POS_TOTAL, 11]);
      expect(sum([before.totals.faturamentoCents, after.totals.faturamentoCents])).toBe(whole.totals.faturamentoCents);
    }
    const daily = [];
    for (const day of days(shift(DAY, -2), shift(DAY, 3))) daily.push((await run(salesReport, day, day)).totals.faturamentoCents);
    expect(sum(daily)).toBe(whole.totals.faturamentoCents);
  });

  it('vendas por canal: o bloco de conferência da tela não acusa diferença por causa do espelho gravado no fuso antigo', async () => {
    for (const [from, to] of [[FROM, TO], ...[-1, 0, 1].flatMap((offset) => [[FROM, shift(DAY, offset)], [shift(DAY, offset + 1), TO]]),
      ...days(shift(DAY, -2), shift(DAY, 3)).map((day) => [day, day])] as Array<[string, string]>) {
      const { reconciliation } = await run(salesReport, from, to);
      expect(reconciliation).toHaveLength(4);
      expect(reconciliation.filter((line) => line.differenceCents !== 0).map((line) => [from, to, line.label, line.differenceCents])).toEqual([]);
    }
  });

  it('o espelho sem venda no caixa continua aparecendo como diferença, também no período do corte', async () => {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      const { rows } = await admin.query<{ id: string; cents: number }>("SELECT id::text AS id, (total * 100)::int AS cents FROM public.sales_documents WHERE company_id = $1 AND origin = 'pdv' AND total = 4.00", [A.companyId]);
      expect(rows).toEqual([{ id: expect.any(String) as string, cents: 400 }]);
      await admin.query('ALTER TABLE public.pos_sales DISABLE TRIGGER USER');
      await admin.query("UPDATE public.pos_sales SET deleted_at = now() WHERE company_id = $1 AND total_cents = 400", [A.companyId]);
      await admin.query('ALTER TABLE public.pos_sales ENABLE TRIGGER USER');
      await admin.query('COMMIT');
      const { reconciliation } = await run(salesReport, DAY, DAY);
      expect(reconciliation.map((line) => line.differenceCents)).toEqual([-400, 0, 0, 0]);
    } finally {
      await admin.query('ROLLBACK');
      await admin.query('BEGIN');
      await adminCompanyScope(admin, A, true);
      await admin.query('ALTER TABLE public.pos_sales DISABLE TRIGGER USER');
      await admin.query('UPDATE public.pos_sales SET deleted_at = NULL WHERE company_id = $1', [A.companyId]);
      await admin.query('ALTER TABLE public.pos_sales ENABLE TRIGGER USER');
      await admin.query('COMMIT');
    }
  });

  it('caixa: relatório do caixa, resumo operacional e construtor somam o mesmo, dia a dia e no corte', async () => {
    const pos = new PosSalesReportService({ reader: new PostgresPosSalesReportReader(database), now: () => NOW });
    const definitions = new ReportDefinitionsService({ repository: postgresDefinitionsRepository(database), now: () => NOW, run: { executor: postgresReportReadExecutor(database) } });
    const read = async (from: string, to: string) => {
      const register = (await pos.report({ ...A, businessUnitIds: [] }, { from, to }, { actorId: 'u-dono', ownOnly: false })).totals.totalCents;
      const summary = (await database.withTenantScope(A, (tx) => postgresOperationalSummaryReader.posSales(tx, { ...A, period: { from, to }, timeZone: NEW, today: '2026-12-20', businessUnitIds: null }, null))).totalCents;
      const built = await definitions.preview(scope(), { definition: { dataset: 'vendas_itens', dimensions: ['canal'], measures: ['faturamento_liquido'], period: { from, to } } });
      const builder = built.rows.find((row) => row.canal === 'pdv')?.faturamento_liquido ?? 0;
      return [register, summary, builder];
    };
    expect(await read(FROM, TO)).toEqual([POS_TOTAL, POS_TOTAL, POS_TOTAL]);
    // R-F6-54: dia (e mês) fechado não muda. Cada venda fica no dia em que aconteceu, também depois da troca de fuso.
    for (const day of days(shift(DAY, -2), shift(DAY, 3))) {
      const sold = dayOfSale.get(day) ?? 0;
      expect([day, ...await read(day, day), (await run(salesReport, day, day)).totals.faturamentoPdvCents]).toEqual([day, sold, sold, sold, sold]);
    }
    const totals = [0, 0, 0];
    for (const [from, to] of [[FROM, shift(DAY, -2)], ...days(shift(DAY, -1), shift(DAY, 2)).map((day) => [day, day]), [shift(DAY, 3), TO]] as Array<[string, string]>) {
      const part = await read(from, to);
      expect(new Set(part).size).toBe(1);
      part.forEach((cents, index) => { totals[index]! += Number(cents); });
    }
    expect(totals).toEqual([POS_TOTAL, POS_TOTAL, POS_TOTAL]);
  });

  it('banco: o dia é gravado por ele e não muda; o down recusa o que perderia, e o ciclo down → up repõe pelo fuso vigente', async () => {
    const script = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}20261222000898_f6_dia_da_venda_do_caixa.sql`, import.meta.url), 'utf8');
    const refused = async (text: string, params: unknown[] = []) => {
      await admin.query('SAVEPOINT tentativa');
      const message = await admin.query(text, params).then(() => 'passou', (error: Error) => error.message);
      await admin.query('ROLLBACK TO SAVEPOINT tentativa');
      return message;
    };
    const stored = async () => new Map((await admin.query<{ day: string; cents: number }>('SELECT business_date::text AS day, sum(total_cents)::int AS cents FROM public.pos_sales WHERE company_id = $1 GROUP BY 1', [A.companyId])).rows.map((row) => [row.day, row.cents]));
    const inZone = 'SELECT count(*)::int AS n FROM public.pos_sales WHERE company_id = $1 AND business_date <> (created_at AT TIME ZONE $2)::date';
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      expect(await stored()).toEqual(dayOfSale);
      expect(await refused("UPDATE public.pos_sales SET business_date = business_date + 1 WHERE company_id = $1", [A.companyId])).toBe('POS_SALE_BUSINESS_DATE_IMMUTABLE');
      expect(await refused(script('down/'))).toMatch(/^DZ23_F6_DIA_VENDA_DOWN_HAS_ROWS:\d+$/u);
      // Sem dia de fuso anterior, o down passa; o up de novo preenche pelo fuso vigente (o limite declarado das vendas antigas).
      await admin.query('ALTER TABLE public.pos_sales DISABLE TRIGGER trg_pos_sales_business_date');
      // A tabela inteira: outras integrações deixam vendas de empresas que também trocaram de fuso.
      await admin.query(`UPDATE public.pos_sales AS s SET business_date = (s.created_at AT TIME ZONE COALESCE((SELECT c.timezone FROM public.companies AS c
        WHERE c.tenant_id = s.tenant_id AND c.id::text = s.company_id), 'America/Sao_Paulo'))::date`);
      await admin.query('ALTER TABLE public.pos_sales ENABLE TRIGGER trg_pos_sales_business_date');
      await admin.query(script('down/'));
      expect((await admin.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'pos_sales' AND column_name = 'business_date'")).rows).toEqual([]);
      await admin.query(script(''));
      expect((await admin.query(inZone, [A.companyId, NEW])).rows).toEqual([{ n: 0 }]);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await admin.query(inZone, [A.companyId, NEW])).rows[0]).not.toEqual({ n: 0 });
  });

  it('contratos: o faturado fica na competência, e o contrato aberto e o encerrado no dia da troca contam uma vez', async () => {
    const ends = [];
    for (const day of days(shift(DAY, -2), shift(DAY, 3))) ends.push((await run(contractsReport, day, day)).totals.contratosCancelados);
    expect(sum(ends)).toBe(1);
    const active = [];
    for (const day of days(shift(DAY, -2), shift(DAY, 3))) active.push((await run(contractsReport, day, day)).totals.contratosAtivos);
    // Sobe e desce uma vez só: o que encerrou sai no dia da troca e o que abriu entra nele, ou no dia seguinte se a hora passou da meia-noite no fuso novo.
    expect(active.slice(0, 2)).toEqual([1, 1]);
    expect(active.slice(3)).toEqual([1, 1, 1]);
    const month = async (key: string) => (await run(contractsReport, `${key}-01`, key === '2026-12' ? TO : '2026-11-30')).totals.faturadoCents;
    expect([await month('2026-11'), await month('2026-12')]).toEqual(DAY.startsWith('2026-11') ? [33_000, 0] : [0, 33_000]);
  });

  it('a conferência diária não acusa diferença, no dia seguinte à troca nem depois', async () => {
    const runtime = defaultReportsReconciliationRuntime({ database });
    for (const now of [zonedInstant(shift(DAY, 1), 9 * 60, NEW), zonedInstant(shift(DAY, 3), 9 * 60, NEW), NOW]) {
      const report = await reconcileCompanyReports(runtime, A, now);
      expect(report.failures).toEqual([]);
      expect(report.divergences).toEqual([]);
      expect(report.checked).toBeGreaterThan(0);
    }
  });
});