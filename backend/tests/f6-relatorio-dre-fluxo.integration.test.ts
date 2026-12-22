import { randomInt, randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresCashFlowBackend } from '../api/src/finance/cash-flow/index.js';
import { postgresDreBackend } from '../api/src/finance/dre/dre.service.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { FINANCE_METRICS } from '../api/src/reports/catalog/metrics/financeiro.metrics.js';
import { metricLookupOf, postgresCompanyTimeZone, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { cashFlowReport } from '../api/src/reports/library/cash-flow.report.js';
import { dreReport } from '../api/src/reports/library/dre.report.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { CashFlowReport, CashFlowRow } from '../api/src/finance/cash-flow/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { DreLibraryRow } from '../api/src/reports/library/dre.report.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { ReportResult } from '../api/src/reports/types.js';

/*
 * F6-C4 no Postgres real (banco descartável dz23_f6_c4, todas as migrações), como dz23_app com RLS forçado: a MESMA
 * equivalência dos testes em memória, agora pelas ROTAS HTTP — a rota antiga (`GET /api/finance/dre`,
 * `GET /api/finance/cash-flow`, com o backend Postgres da F3) e a biblioteca (`GET /api/reports/library/:key`, com o
 * executor do Postgres: UMA transação READ ONLY REPEATABLE READ com tempo-limite, fuso lido no banco) no MESMO app, com a
 * mesma sessão e o mesmo perfil. Dados SINTETICOS gravados pelo serviço do razão da F3 (empresa A, "hoje" 22/12/2026):
 *
 *   - conta X aberta em 01/01/2026 com 50000; centros CC1 e CC2;
 *   - D1 a receber 60000 (CC1, competência 01/12), pago em 05/12 na conta X;
 *   - D2 a receber 40000 (CC2, competência 01/12), vence 28/12;
 *   - D3 a receber 80000 (CC1, competência 01/11), venceu 20/11;
 *   - D4 a pagar 30000 (aluguel, CC1, competência 01/12), pago em 10/12 na conta X.
 * Empresa B (mesmo inquilino): um título de 777700 — nunca aparece na A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

type Scope = { tenantId: string; companyId: string };
const NOW = new Date('2026-12-22T15:00:00.000Z');
const ACTOR_ID = 'u-financeiro-c4';
const access = (grants: Array<[string, boolean]>, scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }, isOwner = false): EffectiveAccess => ({
  profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner, grants: grants.map(([resource, ownOnly]) => ({ resource, actions: ['view'], ownOnly })) as EffectiveAccess['grants'],
  scopes,
});
const OWNER = access([], { bankAccountIds: 'all', costCenterIds: 'all' }, true);
const FINANCE = access([['reports', false], ['finance_receivables', false], ['finance_payables', false], ['bank_accounts', false]]);
const ledgerActor: FinanceActor = { actorId: ACTOR_ID, access: 'system', via: 'api' };
/** Catálogo com as métricas da C4 (antes e depois da junção de `catalog/index.ts`; sem repetir chave). */
const CATALOG = [...METRIC_CATALOG.filter((metric) => !FINANCE_METRICS.some((own) => own.key === metric.key)), ...FINANCE_METRICS];

type OldLine = { key: string; label: string; kind: string; months: Record<string, number>; totalCents: number; percentOfRevenueBp: number | null };
type OldDre = { lines: OldLine[]; unclassified: OldLine; partial: boolean; ledgerCheck: { ledgerResultCents: number; reportResultCents: number; differenceCents: number } };

describeWithDatabase('F6-C4: DRE gerencial e fluxo de caixa na biblioteca, iguais aos do Financeiro, no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: Scope;
  let B: Scope;
  const ids = {} as Record<'account' | 'cc1' | 'cc2', string>;

  async function party(scope: Scope): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, 'pj', ARRAY['customer', 'supplier'], 'Cliente SINTETICO Ltda', 'cnpj', $4, 'dono-c4', 'teste-c4', 'teste-c4')`,
      [id, scope.tenantId, scope.companyId, `${randomInt(100_000, 999_999)}${randomInt(100_000, 999_999)}${randomInt(10, 99)}`],
    );
    return id;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    const tenant = await createTenantWithCompanies(admin, 'f6c4', 2);
    [A, B] = tenant.scopes as [Scope, Scope];
    for (const scope of [A, B]) await database.withTenantScope(scope, (tx) => provisionFinanceDefaults(tx, scope));
    const setup = new DrizzleFinanceSetupRepository();
    const service = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    const run = <T>(scope: Scope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(scope, work);

    ids.account = (await run(A, (tx) => setup.saveBankAccount(tx, A, { name: 'Conta SINTETICO X', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 50_000 }, ACTOR_ID))).id;
    ids.cc1 = (await run(A, (tx) => setup.saveCostCenter(tx, A, { name: 'CC1 SINTETICO' }, ACTOR_ID))).id;
    ids.cc2 = (await run(A, (tx) => setup.saveCostCenter(tx, A, { name: 'CC2 SINTETICO' }, ACTOR_ID))).id;
    const client = await party(A);
    const servicos = defaultCategoryId(A, 'servicos');
    const d1 = await run(A, (tx) => service.createDocument(tx, ledgerActor, A, {
      direction: 'receber', partyId: client, description: 'Serviço SINTETICO CC1', competenceDate: '2026-12-01', origin: 'manual', ownerId: ACTOR_ID,
      allocations: [{ categoryId: servicos, costCenterId: ids.cc1, amountCents: 60_000 }], installments: [{ dueDate: '2026-12-05', amountCents: 60_000 }],
      idempotencyKey: `d1-${randomUUID()}`,
    }));
    await run(A, (tx) => service.settle(tx, ledgerActor, A, { installmentId: d1.installments[0]!.id, paidOn: '2026-12-05', bankAccountId: ids.account, method: 'pix',
      source: 'manual', idempotencyKey: `baixa-d1-${randomUUID()}` }));
    await run(A, (tx) => service.createDocument(tx, ledgerActor, A, {
      direction: 'receber', partyId: client, description: 'Serviço SINTETICO CC2', competenceDate: '2026-12-01', origin: 'manual', ownerId: ACTOR_ID,
      allocations: [{ categoryId: servicos, costCenterId: ids.cc2, amountCents: 40_000 }], installments: [{ dueDate: '2026-12-28', amountCents: 40_000 }],
      idempotencyKey: `d2-${randomUUID()}`,
    }));
    await run(A, (tx) => service.createDocument(tx, ledgerActor, A, {
      direction: 'receber', partyId: client, description: 'Serviço SINTETICO de novembro', competenceDate: '2026-11-01', origin: 'manual', ownerId: ACTOR_ID,
      allocations: [{ categoryId: servicos, costCenterId: ids.cc1, amountCents: 80_000 }], installments: [{ dueDate: '2026-11-20', amountCents: 80_000 }],
      idempotencyKey: `d3-${randomUUID()}`,
    }));
    await run(A, (tx) => service.createDocument(tx, ledgerActor, A, {
      direction: 'pagar', partyId: client, description: 'Aluguel SINTETICO', competenceDate: '2026-12-01', origin: 'manual', ownerId: ACTOR_ID,
      allocations: [{ categoryId: defaultCategoryId(A, 'aluguel'), costCenterId: ids.cc1, amountCents: 30_000 }], installments: [{ dueDate: '2026-12-10', amountCents: 30_000 }],
      settleNow: { paidOn: '2026-12-10', bankAccountId: ids.account, method: 'pix' }, idempotencyKey: `d4-${randomUUID()}`,
    }));
    const clientB = await party(B);
    const centerB = (await run(B, (tx) => setup.saveCostCenter(tx, B, { name: 'Centro SINTETICO da B' }, ACTOR_ID))).id;
    await run(B, (tx) => service.createDocument(tx, ledgerActor, B, {
      direction: 'receber', partyId: clientB, description: 'Serviço SINTETICO da empresa B', competenceDate: '2026-12-01', origin: 'manual', ownerId: ACTOR_ID,
      allocations: [{ categoryId: defaultCategoryId(B, 'servicos'), costCenterId: centerB, amountCents: 777_700 }], installments: [{ dueDate: '2026-12-15', amountCents: 777_700 }],
      idempotencyKey: `b1-${randomUUID()}`,
    }));
  }, 120_000);

  // Sem limpeza linha a linha: o razão é só-inserção; o inquilino é aleatório e o banco descartável dz23_f6_c4 é apagado
  // no fim da tarefa (limpar.ps1).
  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  /** App de teste com as rotas antigas no Postgres (backend da F3) e a biblioteca no executor do Postgres; sessão JWT na empresa A. */
  async function withApp(work: (get: (url: string) => Promise<{ statusCode: number; body: string }>, setAccess: (value: EffectiveAccess) => void) => Promise<void>): Promise<void> {
    const stamp = '2026-12-01T00:00:00.000Z';
    const context = await buildTestApp({}, {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      usersFallbackData: { users: [{ id: ACTOR_ID, email: 'financeiro-c4@exemplo.test', status: 'active', profile: { displayName: 'Financeiro SINTETICO' }, createdAt: stamp, updatedAt: stamp }] },
      companiesFallbackData: { companies: [{ id: A.companyId, tenantId: A.tenantId, slug: `f6c4-${A.companyId.slice(0, 8)}`, name: 'Empresa A SINTETICO', status: 'active',
        type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: {
        tenantMemberships: [{ actorId: ACTOR_ID, tenantId: A.tenantId, role: 'operator', status: 'active' }],
        companyMemberships: [{ actorId: ACTOR_ID, tenantId: A.tenantId, companyId: A.companyId, role: 'manager', status: 'active' }],
      },
      financeDre: { backend: postgresDreBackend(database), audit: { record: async () => undefined } },
      financeCashFlow: { backend: { ...postgresCashFlowBackend(database), now: () => NOW } },
      reportsLibrary: {
        reports: [dreReport, cashFlowReport], executor: postgresReportReadExecutor(database), timeZoneOf: postgresCompanyTimeZone(database), now: () => NOW,
        metricCatalog: CATALOG, moduleEnabled: async () => true,
      },
    });
    try {
      await context.app.ready();
      let current: EffectiveAccess = FINANCE;
      vi.spyOn(context.app.access, 'forRequest').mockImplementation(async () => current);
      const issued = Math.floor(Date.now() / 1_000);
      const token = await new SignJWT({ tenantId: A.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId: A.tenantId, companyId: A.companyId }] } satisfies Partial<JwtClaimsPayload>)
        .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(ACTOR_ID).setIssuedAt(issued).setExpirationTime(issued + 3_600)
        .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
      const get = (url: string) => context.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
      await work(get, (value) => { current = value; });
    } finally {
      vi.restoreAllMocks();
      await context.close();
    }
  }

  const dreOf = (response: { body: string }): OldDre => JSON.parse(response.body).data.report;
  const flowOf = (response: { body: string }): CashFlowReport => JSON.parse(response.body).data;
  const libDre = (response: { body: string }): ReportResult<DreLibraryRow> => JSON.parse(response.body).data.report;
  const libFlow = (response: { body: string }): ReportResult<CashFlowRow> => JSON.parse(response.body).data.report;

  function expectSameDre(lib: ReportResult<DreLibraryRow>, old: OldDre): void {
    expect(lib.rows).toEqual([...old.lines, old.unclassified].map((line) => ({
      chave: line.key, rotulo: line.label, tipo: line.kind, totalCents: line.totalCents, percentualReceitaBp: line.percentOfRevenueBp, mes_2026_12: line.months['2026-12'],
    })));
    expect(lib.partial).toBe(old.partial);
    expect(lib.totals.dre_resultado).toBe(old.ledgerCheck.reportResultCents);
    expect(lib.reconciliation[0]).toMatchObject({ reportCents: old.ledgerCheck.reportResultCents, sourceCents: old.ledgerCheck.ledgerResultCents, differenceCents: 0 });
  }

  function expectSameFlow(lib: ReportResult<CashFlowRow>, old: CashFlowReport): void {
    expect(lib.rows).toEqual(old.rows);
    expect(lib.partial).toBe(old.partial);
    const sum = (field: 'realizedInCents' | 'realizedOutCents') => old.rows.reduce((total, row) => total + row[field], 0);
    expect(lib.reconciliation).toEqual([expect.objectContaining({ reportCents: sum('realizedInCents') - sum('realizedOutCents'), sourceCents: old.ledgerCheck.ledgerCashCents,
      differenceCents: 0 })]);
    expect(lib.totals.saldo_contas).toBe(old.rows.at(-1)!.closingRealizedCents);
  }

  it('DRE: biblioteca = GET /api/finance/dre (dono e financeiro; competência e caixa), com os números do cenário', async () => {
    await withApp(async (get, setAccess) => {
      for (const profile of [OWNER, FINANCE]) {
        setAccess(profile);
        for (const basis of ['competencia', 'caixa'] as const) {
          const old = await get(`/api/finance/dre?from=2026-12&to=2026-12&basis=${basis}`);
          expect(old.statusCode, old.body).toBe(200);
          const lib = await get(`/api/reports/library/dre_gerencial?preset=personalizado&from=2026-12-01&to=2026-12-31&basis=${basis}`);
          expect(lib.statusCode, lib.body).toBe(200);
          expectSameDre(libDre(lib), dreOf(old));
        }
      }
      setAccess(FINANCE);
      const competencia = libDre(await get('/api/reports/library/dre_gerencial?preset=mes_anterior&comparison=periodo_anterior'));
      expect(competencia.period).toEqual({ from: '2026-11-01', to: '2026-11-30' });
      const december = libDre(await get('/api/reports/library/dre_gerencial?preset=personalizado&from=2026-12-01&to=2026-12-31&comparison=periodo_anterior'));
      expect(december.totals).toEqual({ dre_receita_bruta: 100_000, dre_resultado: 70_000 });
      expect(december.totalsComparison?.dre_receita_bruta).toEqual({ currentCents: 100_000, previousCents: 80_000, deltaCents: 20_000, percentBp: 2_500 });
      expect(december.metricBases).toEqual({ dre_receita_bruta: 'competencia', dre_resultado: 'competencia' });
      expect(Date.parse(december.dataAsOf)).not.toBeNaN();
      expect(december.timeZone).toBe('America/Sao_Paulo');
      const caixa = libDre(await get('/api/reports/library/dre_gerencial?preset=personalizado&from=2026-12-01&to=2026-12-31&basis=caixa'));
      expect(caixa.totals).toEqual({ dre_caixa_entradas: 60_000, dre_caixa_saidas: 30_000, dre_resultado: 30_000 });
      expect(caixa.metricBases.dre_resultado).toBe('caixa');
      expect(caixa.reconciliation.every((line) => line.differenceCents === 0)).toBe(true);
    });
  }, 120_000);

  it('DRE: perfil só com o centro CC1 → parcial e só CC1 (receita 60000), igual à rota antiga; CC2 fora do escopo → 403 antes de ler', async () => {
    await withApp(async (get, setAccess) => {
      setAccess(access([['reports', false], ['finance_receivables', false], ['finance_payables', false]], { bankAccountIds: 'all', costCenterIds: [ids.cc1] }));
      const lib = libDre(await get('/api/reports/library/dre_gerencial?preset=personalizado&from=2026-12-01&to=2026-12-31'));
      expect(lib.partial).toBe(true);
      expect(lib.totals.dre_receita_bruta).toBe(60_000);
      expectSameDre(lib, dreOf(await get('/api/finance/dre?from=2026-12&to=2026-12')));
      const denied = await get(`/api/reports/library/dre_gerencial?preset=personalizado&from=2026-12-01&to=2026-12-31&costCenterIds=${ids.cc2}`);
      expect([denied.statusCode, JSON.parse(denied.body).error.code]).toEqual([403, 'ACCESS_SCOPE_DENIED']);
    });
  }, 120_000);

  it('fluxo: biblioteca = GET /api/finance/cash-flow (diário e mensal); conferência 0; saldo 80000', async () => {
    await withApp(async (get, setAccess) => {
      for (const profile of [OWNER, FINANCE]) {
        setAccess(profile);
        const oldDaily = await get('/api/finance/cash-flow?from=2026-12-01&to=2026-12-31&granularity=dia');
        expect(oldDaily.statusCode, oldDaily.body).toBe(200);
        const daily = await get('/api/reports/library/fluxo_caixa?preset=personalizado&from=2026-12-01&to=2026-12-31&granularity=dia&pageSize=500');
        expect(daily.statusCode, daily.body).toBe(200);
        expectSameFlow(libFlow(daily), flowOf(oldDaily));
        const oldMonthly = await get('/api/finance/cash-flow?from=2026-11&to=2026-12&granularity=mes');
        const monthly = await get('/api/reports/library/fluxo_caixa?preset=personalizado&from=2026-11-01&to=2026-12-31&granularity=mes');
        expect(monthly.statusCode, monthly.body).toBe(200);
        expectSameFlow(libFlow(monthly), flowOf(oldMonthly));
      }
      const december = libFlow(await get('/api/reports/library/fluxo_caixa?preset=personalizado&from=2026-12-01&to=2026-12-31&granularity=mes'));
      expect(december.totals).toEqual({ fluxo_entradas_realizadas: 60_000, fluxo_saidas_realizadas: 30_000, fluxo_previsto_entradas: 40_000,
        fluxo_previsto_saidas: 0, saldo_contas: 80_000 });
      expect(december.reconciliation[0]).toMatchObject({ reportCents: 30_000, sourceCents: 30_000, differenceCents: 0 });
      // Restrito ao CC1: parcial e igual à rota antiga.
      setAccess(access([['bank_accounts', false], ['finance_receivables', false], ['finance_payables', false]], { bankAccountIds: 'all', costCenterIds: [ids.cc1] }));
      const restricted = libFlow(await get('/api/reports/library/fluxo_caixa?preset=personalizado&from=2026-11-01&to=2026-12-31&granularity=mes'));
      expect(restricted.partial).toBe(true);
      expectSameFlow(restricted, flowOf(await get('/api/finance/cash-flow?from=2026-11&to=2026-12&granularity=mes')));
    });
  }, 120_000);

  it('isolamento e leitura: a empresa B não vê a A (nem a A vê a B); tudo numa transação só de leitura', async () => {
    const runDre = (scope: Scope, query: Record<string, unknown>) => runReport(dreReport,
      reportScopeOf({ ...scope, actorId: ACTOR_ID, access: OWNER, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW }), query,
      { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: metricLookupOf(CATALOG) });
    const dec = { preset: 'personalizado', from: '2026-12-01', to: '2026-12-31' };
    const dreA = await runDre(A, dec);
    expect(dreA.totals).toEqual({ dre_receita_bruta: 100_000, dre_resultado: 70_000 });
    const dreB = await runDre(B, dec);
    expect(dreB.totals).toEqual({ dre_receita_bruta: 777_700, dre_resultado: 777_700 });
    const flowB = await runReport(cashFlowReport, reportScopeOf({ ...B, actorId: ACTOR_ID, access: OWNER, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW }),
      { ...dec, granularity: 'mes', bankAccountIds: ids.account }, { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: metricLookupOf(CATALOG) }).catch((error: { code?: string }) => error.code);
    // A conta da A pedida na B: o mesmo 404 da rota antiga (não revela a conta).
    expect(flowB).toBe('CASH_FLOW_ACCOUNT_NOT_FOUND');
    const flowA = await runReport(cashFlowReport, reportScopeOf({ ...A, actorId: ACTOR_ID, access: OWNER, memberBusinessUnitIds: [], timeZone: 'America/Sao_Paulo', now: NOW }),
      { ...dec, granularity: 'mes', comparison: 'ano_anterior' }, { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: metricLookupOf(CATALOG) });
    expect(flowA.totals.fluxo_entradas_realizadas).toBe(60_000);
    expect(flowA.comparison.period).toEqual({ from: '2025-12-01', to: '2025-12-31' });
  }, 120_000);
});
