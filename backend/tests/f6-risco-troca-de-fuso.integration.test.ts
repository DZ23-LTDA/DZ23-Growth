import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { businessDateOf, businessToday, zonedInstant } from '../shared/src/business-date.js';
import { CompanySettingsRepository } from '../api/src/companies/settings/company-settings.repository.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PosFinanceLedgerService, postgresPosFinanceDeps } from '../api/src/finance/pos-finance-ledger.service.js';
import { defaultBankAccountId } from '../api/src/finance/setup/default-chart.js';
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
import { splitSqlStatements } from './helpers/f5-down-transacao.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { cleanupTenant } from './helpers/f6-risco-limpeza.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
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

/*
 * F6-FIX-ABERTURA-FUSO (migração 20261222000899): o "Caixa da empresa" abre no dia da EMPRESA. Achado às 00:46 de 25/12/2026 (Brasília): a
 * conta de uma empresa de Manaus nascia aberta "amanhã" e toda venda do caixa era recusada (FINANCE_BEFORE_OPENING). Nada aqui depende da
 * hora em que roda: o relógio das funções do banco é trocado por um instante fixo dentro de uma transação desfeita, ou a abertura errada é
 * gravada de propósito (sempre o dia seguinte da empresa). Dados SINTETICOS.
 */
describeWithDatabase('F6-FIX-ABERTURA-FUSO: a conta automática abre no dia da empresa', () => {
  /** 00:46 de 25/12 em Brasília; ainda 24/12 em Manaus, Cuiabá e no Acre; 01:46 de 25/12 em Noronha. */
  const APOS_MEIA_NOITE = '2026-12-25T03:46:00Z';
  /** 23:30 de 24/12 em Brasília; já 00:30 de 25/12 em Noronha. */
  const ANTES_DA_MEIA_NOITE = '2026-12-25T02:30:00Z';
  const MIGRATION = '20261222000899_f6_abertura_da_conta_no_fuso.sql';
  const script = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}${MIGRATION}`, import.meta.url), 'utf8');
  const trailScript = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}20270101001802_f7_trilha_troca_de_fuso.sql`, import.meta.url), 'utf8');
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const tenants: Array<{ tenantId: string; scopes: EstoqueScope[] }> = [];

  async function companies(count: number): Promise<EstoqueScope[]> {
    const created = await createTenantWithCompanies(admin, 'abertura-fuso', count);
    tenants.push(created);
    return created.scopes;
  }
  /** Tudo o que `work` faz é desfeito, inclusive a troca do relógio e as empresas criadas nele. */
  async function undone(work: (tx: DatabaseTransaction) => Promise<void>): Promise<void> {
    const undo = new Error('desfazer');
    const kept = tenants.length;
    await drizzle(admin).transaction(async (tx) => {
      await work(tx as unknown as DatabaseTransaction);
      throw undo;
    }).catch((error: unknown) => { if (error !== undo) throw error; });
    tenants.length = kept;
  }
  /** Põe um instante fixo no lugar de now() nas funções que decidem o dia da abertura. */
  async function clock(instant: string): Promise<void> {
    const { rows } = await admin.query<{ definition: string }>(`SELECT pg_catalog.pg_get_functiondef(p.oid) AS definition FROM pg_catalog.pg_proc AS p
      WHERE p.pronamespace = 'dz23_private'::regnamespace AND p.proname IN ('f3_provision_finance_defaults', 'companies_timezone_opening_date')`);
    expect(rows.length).toBeGreaterThan(0);
    for (const { definition } of rows) {
      expect(definition).toMatch(/pg_catalog\.now\(\)|'2026-12-25T[^']+'::timestamptz/u);
      await admin.query(definition.replace(/pg_catalog\.now\(\)|'2026-12-25T[^']+'::timestamptz/gu, `'${instant}'::timestamptz`));
    }
  }
  const zone = (scope: EstoqueScope, name: string) => admin.query('UPDATE public.companies SET timezone = $2 WHERE id::text = $1', [scope.companyId, name]);
  const provision = (scope: EstoqueScope) => admin.query('SELECT dz23_private.f3_provision_finance_defaults($1, $2)', [scope.tenantId, scope.companyId]);
  async function openings(scope: EstoqueScope): Promise<Record<string, string>> {
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ name: string; day: string }>('SELECT name, opening_date::text AS day FROM public.fin_bank_accounts WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
    return Object.fromEntries(rows.map((row) => [row.name, row.day]));
  }
  const opening = async (scope: EstoqueScope) => (await openings(scope))['Caixa da empresa'];
  /** Abertura errada gravada de propósito, como a função antiga deixava: nada mais na conta muda. */
  async function openOn(scope: EstoqueScope, day: string): Promise<void> {
    await adminCompanyScope(admin, scope);
    const changed = await admin.query('UPDATE public.fin_bank_accounts SET opening_date = $2 WHERE id = $1', [defaultBankAccountId(scope), day]);
    expect(changed.rowCount).toBe(1);
  }
  /** Venda do caixa já gravada, para o efeito financeiro dela. */
  async function posSale(scope: EstoqueScope): Promise<string> {
    const [terminal, register, id] = [randomUUID(), randomUUID(), randomUUID()];
    const base = [scope.tenantId, scope.companyId];
    await adminCompanyScope(admin, scope);
    await admin.query("INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, 'Caixa SINTETICO', $4, 'teste:abertura', 'teste:abertura')",
      [terminal, ...base, `AF-${terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, $4, 'Bruno SINTETICO', 'aberto', 0, 0, now(), 'u-bruno')`, [register, ...base, terminal]);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, terminal_id, discount, subtotal, total, status, discount_cents, subtotal_cents, total_cents, change_cents, created_by)
      VALUES ($1, $2, $3, $4, $5, 0, 12.34, 12.34, 'concluida', 0, 1234, 1234, 0, 'teste:abertura')`, [id, ...base, register, terminal]);
    return id;
  }
  const recordSale = (tx: DatabaseTransaction, scope: EstoqueScope, saleId: string, now?: () => Date) =>
    new PosFinanceLedgerService<DatabaseTransaction>(postgresPosFinanceDeps(now ? { now } : {})).recordSale({ ...scope, db: tx, saleId, effectKey: `abertura:${saleId}`,
      payments: [{ method: 'dinheiro', amount: 12.34 }], total: 12.34, actorId: 'u-bruno' } as Parameters<PosFinanceLedgerService<DatabaseTransaction>['recordSale']>[0]);
  const settled = async (scope: EstoqueScope) => {
    await adminCompanyScope(admin, scope);
    return (await admin.query("SELECT amount_cents::int AS cents, entry_date::text AS day FROM public.fin_ledger_entries WHERE tenant_id = $1 AND company_id = $2 AND basis = 'caixa'", [scope.tenantId, scope.companyId])).rows as Array<{ cents: number; day: string }>;
  };

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
  }, 60_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    for (const { tenantId, scopes } of tenants) {
      await adminCompanyScope(admin, scopes[0]!);
      await admin.query('DELETE FROM public.company_settings WHERE tenant_id = $1', [tenantId]);
      await cleanupTenant(admin, tenantId, scopes.map((scope) => scope.companyId), []);
    }
    await admin.end();
  }, 120_000);

  it.each([
    ['America/Sao_Paulo', APOS_MEIA_NOITE, '2026-12-25'],
    ['America/Manaus', APOS_MEIA_NOITE, '2026-12-24'],
    ['America/Cuiaba', APOS_MEIA_NOITE, '2026-12-24'],
    ['America/Rio_Branco', APOS_MEIA_NOITE, '2026-12-24'],
    ['America/Noronha', APOS_MEIA_NOITE, '2026-12-25'],
    ['America/Sao_Paulo', ANTES_DA_MEIA_NOITE, '2026-12-24'],
    ['America/Noronha', ANTES_DA_MEIA_NOITE, '2026-12-25'],
  ])('empresa em %s, padrões criados em %s: a conta abre em %s', (name, instant, day) => undone(async () => {
    const [scope] = await companies(1) as [EstoqueScope];
    await zone(scope, name);
    await clock(instant);
    await provision(scope);
    expect(await opening(scope)).toBe(day);
  }));

  it.each([
    ['America/Manaus', APOS_MEIA_NOITE, '2026-12-25', '2026-12-24'],
    ['America/Cuiaba', APOS_MEIA_NOITE, '2026-12-25', '2026-12-24'],
    ['America/Rio_Branco', APOS_MEIA_NOITE, '2026-12-25', '2026-12-24'],
    ['America/Noronha', APOS_MEIA_NOITE, '2026-12-25', '2026-12-25'],
    // A leste o dia já é 25, mas a abertura (24) não é adiantada: venda de 24 continuaria válida.
    ['America/Noronha', ANTES_DA_MEIA_NOITE, '2026-12-24', '2026-12-24'],
  ])('empresa nasce em Brasília e muda para %s em %s: a abertura vai de %s para %s, e a venda do caixa entra', (name, instant, born, day) => undone(async (tx) => {
    const [scope] = await companies(1) as [EstoqueScope];
    await clock(instant);
    await provision(scope);
    expect(await opening(scope)).toBe(born);
    await zone(scope, name);
    const saleId = await posSale(scope);
    await recordSale(tx, scope, saleId, () => new Date(instant));
    expect(await opening(scope)).toBe(day);
    expect(await settled(scope)).toEqual([{ cents: 1234, day: businessDateOf(new Date(instant), name) }]);
  }));

  /** O que a troca de fuso gravou na trilha da empresa. */
  const trail = async (scope: EstoqueScope) => {
    await adminCompanyScope(admin, scope);
    return (await admin.query("SELECT actor_kind AS kind, action, resource, record_id = $3 AS same, summary, changes FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND actor_id = 'sistema:troca-de-fuso' ORDER BY occurred_at, id",
      [scope.tenantId, scope.companyId, defaultBankAccountId(scope)])).rows as Array<Record<string, unknown>>;
  };
  const br = (date: string) => date.split('-').reverse().join('/');
  const moved = (before: string, after: string) => ({
    kind: 'system', action: 'finance.bank_account.update', resource: 'fin_bank_accounts', same: true, changes: { openingDate: [before, after] },
    summary: `Abertura do Caixa da empresa passou de ${br(before)} para ${br(after)} porque o fuso horário da empresa mudou`,
  });

  it('trocar de fuso várias vezes só recua: Brasília → Acre → Noronha → Brasília; e o mesmo fuso de novo não mexe', () => undone(async () => {
    const [scope] = await companies(1) as [EstoqueScope];
    await clock(APOS_MEIA_NOITE);
    await provision(scope);
    for (const name of ['America/Rio_Branco', 'America/Noronha', 'America/Sao_Paulo']) {
      await zone(scope, name);
      expect(await opening(scope), name).toBe('2026-12-24');
    }
    // F7-LOTE-IA: só o recuo (o primeiro) vai para a trilha.
    expect(await trail(scope)).toEqual([moved('2026-12-25', '2026-12-24')]);
    await openOn(scope, '2026-12-30');
    await zone(scope, 'America/Sao_Paulo');
    expect(await opening(scope)).toBe('2026-12-30');
    expect(await trail(scope)).toHaveLength(1);
  }));

  it('não mexe em conta alterada pela pessoa, em conta com saldo inicial, em conta criada pela pessoa nem em outra empresa', () => undone(async () => {
    const [plain, edited, withBalance, neighbour] = await companies(4) as [EstoqueScope, EstoqueScope, EstoqueScope, EstoqueScope];
    const [stranger] = await companies(1) as [EstoqueScope];
    await clock(APOS_MEIA_NOITE);
    for (const scope of [plain, edited, withBalance, neighbour, stranger]) await provision(scope);
    await adminCompanyScope(admin, edited);
    await admin.query("UPDATE public.fin_bank_accounts SET updated_by = 'u-dono' WHERE id = $1", [defaultBankAccountId(edited)]);
    await adminCompanyScope(admin, withBalance);
    await admin.query('UPDATE public.fin_bank_accounts SET opening_balance_cents = 1 WHERE id = $1', [defaultBankAccountId(withBalance)]);
    await adminCompanyScope(admin, plain);
    await admin.query("INSERT INTO public.fin_bank_accounts (tenant_id, company_id, name, kind, opening_date, created_by) VALUES ($1, $2, 'Conta da pessoa', 'corrente', '2026-12-25', 'u-dono')", [plain.tenantId, plain.companyId]);
    for (const scope of [plain, edited, withBalance]) await zone(scope, 'America/Manaus');
    expect(await openings(plain)).toEqual({ 'Caixa da empresa': '2026-12-24', 'Conta da pessoa': '2026-12-25' });
    for (const scope of [edited, withBalance, neighbour, stranger]) expect(await openings(scope)).toEqual({ 'Caixa da empresa': '2026-12-25' });
    for (const scope of [edited, withBalance, neighbour, stranger]) expect(await trail(scope)).toEqual([]);
    expect(await trail(plain)).toEqual([moved('2026-12-25', '2026-12-24')]);
  }));

  it('caminho real, como dz23_app: escolher Manaus nas configurações acerta a abertura na mesma transação e a venda entra; a vizinha não muda', async () => {
    const [scope, neighbour] = await companies(2) as [EstoqueScope, EstoqueScope];
    for (const each of [scope, neighbour]) await database.withTenantScope(each, (tx) => provisionFinanceDefaults(tx, each));
    const tomorrow = shift(businessToday(new Date(), 'America/Manaus'), 1);
    for (const each of [scope, neighbour]) await openOn(each, tomorrow);
    const saleId = await posSale(scope);
    const before = businessToday(new Date(), 'America/Manaus');
    await new CompanySettingsRepository(database).upsert({ ...scope, actorId: 'u-dono', patch: { businessTimezone: 'America/Manaus' } });
    await database.withTenantScope(scope, (tx) => recordSale(tx, scope, saleId));
    const today = [before, businessToday(new Date(), 'America/Manaus')];
    expect(today).toContain(await opening(scope));
    expect(await opening(neighbour)).toBe(tomorrow);
    expect(await trail(scope)).toEqual([moved(tomorrow, (await opening(scope))!)]);
    expect(await trail(neighbour)).toEqual([]);
    // A trilha pertence à empresa: a vizinha, pela conexão da aplicação, não a lê.
    const seenBy = (reader: EstoqueScope) => database.withTenantScope(reader, async (tx) => (await tx.execute(sql`SELECT 1 FROM public.audit_trail WHERE actor_id = 'sistema:troca-de-fuso' AND record_id = ${defaultBankAccountId(scope)}`)).rows.length);
    expect([await seenBy(scope), await seenBy(neighbour)]).toEqual([1, 0]);
    expect(await settled(scope)).toEqual([{ cents: 1234, day: expect.toBeOneOf(today) as string }]);
  });

  it('migração: ida acerta só a empresa presa na janela; volta repõe a função antiga e tira o gatilho; ida de novo dá o mesmo resultado', () => undone(async () => {
    const [stuck, person, past] = await companies(3) as [EstoqueScope, EstoqueScope, EstoqueScope];
    const today = businessToday(new Date(), 'America/Manaus');
    for (const scope of [stuck, person, past]) await provision(scope);
    const catalog = async () => (await admin.query(`SELECT p.proname AS name, pg_catalog.pg_get_functiondef(p.oid) AS definition, p.proacl::text AS acl, pg_catalog.pg_get_userbyid(p.proowner) AS owner
      FROM pg_catalog.pg_proc AS p WHERE p.pronamespace = 'dz23_private'::regnamespace AND p.proname IN ('f3_provision_finance_defaults', 'companies_timezone_opening_date')
      UNION ALL SELECT t.tgname, pg_catalog.pg_get_triggerdef(t.oid), '', '' FROM pg_catalog.pg_trigger AS t WHERE t.tgname = 'trg_companies_timezone_opening_date' ORDER BY 1`)).rows as Array<{ name: string; definition: string }>;
    const applied = await catalog();
    expect(applied.map((row) => row.name)).toEqual(['companies_timezone_opening_date', 'f3_provision_finance_defaults', 'trg_companies_timezone_opening_date']);

    // F7-LOTE-IA: a 20270101001802 vem depois; a volta dela repõe a função da 899, e a ida a traz de novo no fim.
    await admin.query(trailScript('down/'));
    const previous = (await catalog()).find((row) => row.name === 'companies_timezone_opening_date')!;
    const bodyOf = (text: string) => /AS \$opening\$([\s\S]+?)\$opening\$;/u.exec(text)![1];
    expect(previous.definition).toContain(bodyOf(script(''))!.trim());
    await admin.query(script('down/'));
    const reverted = await catalog();
    expect(reverted.map((row) => row.name)).toEqual(['f3_provision_finance_defaults']);
    expect(reverted[0]!.definition).toContain("pg_catalog.timezone('America/Sao_Paulo', pg_catalog.now())::date");
    for (const scope of [stuck, person, past]) await zone(scope, 'America/Manaus');
    await openOn(stuck, shift(today, 1));
    await openOn(person, shift(today, 1));
    await admin.query("UPDATE public.fin_bank_accounts SET updated_by = 'u-dono' WHERE id = $1", [defaultBankAccountId(person)]);
    await openOn(past, '2026-01-01');

    await admin.query(script(''));
    expect((await catalog()).find((row) => row.name === 'companies_timezone_opening_date')).toEqual(previous);
    await admin.query(trailScript(''));
    expect(await catalog()).toEqual(applied);
    const after = businessToday(new Date(), 'America/Manaus');
    expect([today, after]).toContain(await opening(stuck));
    expect([await opening(person), await opening(past)]).toEqual([shift(today, 1), '2026-01-01']);
  }));

  it('migração: o down rodado comando a comando, sem BEGIN (psql -f), recusa e nada muda', async () => {
    const refusals: string[] = [];
    for (const statement of splitSqlStatements(script('down/'))) {
      await admin.query(statement).catch((error: Error) => refusals.push(error.message));
    }
    expect(refusals).toEqual(['DZ23_F6_ABERTURA_FUSO_DOWN_NOT_IN_TRANSACTION']);
    const { rows } = await admin.query<{ definition: string }>(`SELECT pg_catalog.pg_get_functiondef(p.oid) AS definition FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_trigger AS t ON t.tgname = 'trg_companies_timezone_opening_date'
      WHERE p.oid = 'dz23_private.f3_provision_finance_defaults(text, text)'::regprocedure`);
    expect(rows).toEqual([{ definition: expect.stringContaining('pg_catalog.now() AT TIME ZONE company.timezone') as string }]);
  });
});
