import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { inMemoryCashFlowBackend } from '../api/src/finance/cash-flow/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { registerFinanceCashFlowRoutes } from '../api/src/plugins/finance-cash-flow.js';
import { registerReportsLibraryRoutes } from '../api/src/plugins/reports-library.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { FINANCE_METRICS } from '../api/src/reports/catalog/metrics/financeiro.metrics.js';
import { CASH_FLOW_REPORT_KEY, cashFlowReport, createCashFlowReport } from '../api/src/reports/library/cash-flow.report.js';
import {
  ACCESS_TEST_COMPANY, ACCESS_TEST_MEMBERS, ACCESS_TEST_TENANT, accessTestMemberData, errorCode, sendAs,
} from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';
import type { CashFlowReport, CashFlowRow } from '../api/src/finance/cash-flow/index.js';
import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { ReportsLibraryPluginDependencies } from '../api/src/plugins/reports-library.js';
import type { ReportReadExecutor } from '../api/src/reports/engine/index.js';
import type { ReportResult } from '../api/src/reports/types.js';
import type { AccessTestMember } from './helpers/access-members.js';

/*
 * F6-C4 (REQ-F6-002, REQ-F6-029, REQ-F6-048, REQ-F6-023): o fluxo de caixa na biblioteca é um ADAPTADOR do
 * `CashFlowService` da F3-B6 — o mesmo serviço, o mesmo armazenamento e a mesma visibilidade de títulos do
 * `GET /api/finance/cash-flow`. App de teste sem banco (razão e cadastros em memória da F3; o Postgres real está em
 * f6-relatorio-dre-fluxo.integration.test.ts), com a rota antiga E a biblioteca no MESMO app. Dados SINTETICOS
 * (empresa A, "hoje" = 22/12/2026 no fuso de São Paulo):
 *
 *   - conta X aberta em 01/01/2026 com saldo inicial 50000;
 *   - D1 a receber 60000 (CC1), pago em 05/12 na conta X; D2 a receber 40000 (CC2), vence 28/12 (previsto);
 *   - D3 a receber 80000 (CC1, de "vendedor-1"), venceu 20/11 (vencido, fora do previsto);
 *   - D4 a pagar 30000 (CC1), pago em 10/12 na conta X.
 *
 * Esperado em dez: entradas realizadas 60000, saídas realizadas 30000, previsto de entradas 40000, saldo final 80000
 * (50000 + 60000 − 30000); conferência com o razão de caixa: 30000 × 30000, diferença 0.
 */
const SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const OTHER = { tenantId: ACCESS_TEST_TENANT, companyId: 'company-2' };
const NOW = new Date('2026-12-22T15:00:00.000Z');
const AS_OF = new Date('2026-12-22T14:59:59.000Z');
const LIB = '/api/reports/library/fluxo_caixa';
const DEZ = 'preset=personalizado&from=2026-12-01&to=2026-12-31';

function preset(member: AccessTestMember): EffectiveAccess {
  const profile = PRESET_PROFILES[ACCESS_TEST_MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const profile = (grants: Array<[string, boolean]>, scopes: EffectiveAccess['scopes'] = { bankAccountIds: 'all', costCenterIds: 'all' }): EffectiveAccess => ({
  profileId: 'perfil-SINTETICO', profileName: 'Perfil SINTETICO', isOwner: false,
  grants: grants.map(([resource, ownOnly]) => ({ resource, actions: ['view'], ownOnly })) as EffectiveAccess['grants'],
  scopes,
});

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

const actor: FinanceActor = { actorId: 'financeiro-1', access: 'system', via: 'api' };

async function buildFixture(options: { access?: Partial<Record<string, EffectiveAccess>> } = {}) {
  const backend = inMemoryCashFlowBackend({ now: () => NOW });
  const { setup, ledger } = backend.memory;
  await setup.provisionDefaults(SCOPE);
  await setup.provisionDefaults(OTHER);
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties: new InMemoryFinancePartyReader(), audit: async () => undefined, now: () => NOW }));
  const account = await setup.saveBankAccount(undefined, SCOPE, { name: 'Conta SINTETICO X', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 50_000 }, 'financeiro-1');
  const cc1 = await setup.saveCostCenter(undefined, SCOPE, { name: 'CC1 SINTETICO' }, 'financeiro-1');
  const cc2 = await setup.saveCostCenter(undefined, SCOPE, { name: 'CC2 SINTETICO' }, 'financeiro-1');
  const servicos = defaultCategoryId(SCOPE, 'servicos');
  const d1 = await service.createDocument(undefined, actor, SCOPE, {
    direction: 'receber', description: 'Serviço SINTETICO CC1', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'financeiro-1',
    allocations: [{ categoryId: servicos, costCenterId: cc1.id, amountCents: 60_000 }], installments: [{ dueDate: '2026-12-05', amountCents: 60_000 }],
    idempotencyKey: `d1-${randomUUID()}`,
  });
  await service.settle(undefined, actor, SCOPE, { installmentId: d1.installments[0]!.id, paidOn: '2026-12-05', bankAccountId: account.id, method: 'pix', source: 'manual',
    idempotencyKey: `baixa-d1-${randomUUID()}` });
  await service.createDocument(undefined, actor, SCOPE, {
    direction: 'receber', description: 'Serviço SINTETICO CC2', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'financeiro-1',
    allocations: [{ categoryId: servicos, costCenterId: cc2.id, amountCents: 40_000 }], installments: [{ dueDate: '2026-12-28', amountCents: 40_000 }],
    idempotencyKey: `d2-${randomUUID()}`,
  });
  await service.createDocument(undefined, actor, SCOPE, {
    direction: 'receber', description: 'Serviço SINTETICO de novembro', competenceDate: '2026-11-01', origin: 'manual', ownerId: 'vendedor-1',
    allocations: [{ categoryId: servicos, costCenterId: cc1.id, amountCents: 80_000 }], installments: [{ dueDate: '2026-11-20', amountCents: 80_000 }],
    idempotencyKey: `d3-${randomUUID()}`,
  });
  await service.createDocument(undefined, actor, SCOPE, {
    direction: 'pagar', description: 'Aluguel SINTETICO', competenceDate: '2026-12-01', origin: 'manual', ownerId: 'financeiro-1',
    allocations: [{ categoryId: defaultCategoryId(SCOPE, 'aluguel'), costCenterId: cc1.id, amountCents: 30_000 }], installments: [{ dueDate: '2026-12-10', amountCents: 30_000 }],
    settleNow: { paidOn: '2026-12-10', bankAccountId: account.id, method: 'pix' }, idempotencyKey: `d4-${randomUUID()}`,
  });
  const otherAccount = await setup.saveBankAccount(undefined, OTHER, { name: 'Conta SINTETICO da outra', kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 999_900 }, 'x');

  const executorCalls: unknown[] = [];
  const executor: ReportReadExecutor = {
    async run(input, work) {
      executorCalls.push(input);
      return work({ tx: { marcador: 'tx-SINTETICO' } as unknown as DatabaseTransaction, dataAsOf: AS_OF });
    },
  };
  // A biblioteca lê o MESMO armazenamento em memória da rota antiga (o adaptador recebe o repositório da F3).
  const library = createCashFlowReport({ repository: backend.repository, txOf: () => undefined });
  const catalog = [...METRIC_CATALOG.filter((metric) => !FINANCE_METRICS.some((own) => own.key === metric.key)), ...FINANCE_METRICS];
  const reportsLibrary: ReportsLibraryPluginDependencies = {
    reports: [library], executor, now: () => NOW, timeZoneOf: async () => 'America/Sao_Paulo', metricCatalog: catalog, moduleEnabled: async () => true,
  };
  const members = accessTestMemberData();
  const context = await buildTestApp({}, {
    ...members, financeCashFlow: { backend }, reportsLibrary,
    membershipFallbackData: {
      ...members.membershipFallbackData,
      tenantMemberships: members.membershipFallbackData.tenantMemberships.map((membership) => ({ ...membership, role: 'operator' as const })),
    },
  });
  if (!context.app.hasRoute({ method: 'GET', url: '/api/finance/cash-flow' })) await registerFinanceCashFlowRoutes(context.app, { backend });
  if (!context.app.hasRoute({ method: 'GET', url: '/api/reports/library/:key' })) await registerReportsLibraryRoutes(context.app, reportsLibrary);
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    const id = request.actor?.id ?? '';
    const custom = options.access?.[id];
    if (custom) return custom;
    if (!(id in ACCESS_TEST_MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as AccessTestMember);
  });
  fixtures.push({ close: () => context.close() });
  const get = (member: string, url: string) => sendAs(context.app, member, { method: 'GET', url });
  return { get, executorCalls, account: account.id, otherAccount: otherAccount.id, cc1: cc1.id };
}

const oldReport = (response: { body: string }): CashFlowReport => JSON.parse(response.body).data;
const libReport = (response: { body: string }): ReportResult<CashFlowRow> => JSON.parse(response.body).data.report;
const sum = (rows: readonly CashFlowRow[], field: keyof Omit<CashFlowRow, 'period'>) => rows.reduce((total, row) => total + row[field], 0);

/** O fluxo da biblioteca tem as MESMAS linhas, o mesmo parcial e a mesma conferência do fluxo do Financeiro. */
function expectSameFlow(lib: ReportResult<CashFlowRow>, old: CashFlowReport): void {
  expect(lib.rows).toEqual(old.rows);
  expect(lib.partial).toBe(old.partial);
  expect(lib.totals).toEqual({
    fluxo_entradas_realizadas: sum(old.rows, 'realizedInCents'),
    fluxo_saidas_realizadas: sum(old.rows, 'realizedOutCents'),
    fluxo_previsto_entradas: sum(old.rows, 'plannedInCents'),
    fluxo_previsto_saidas: sum(old.rows, 'plannedOutCents'),
    saldo_contas: old.rows.at(-1)!.closingRealizedCents,
  });
  const reported = sum(old.rows, 'realizedInCents') - sum(old.rows, 'realizedOutCents');
  expect(lib.reconciliation).toEqual([expect.objectContaining({ reportCents: reported, sourceCents: old.ledgerCheck.ledgerCashCents, differenceCents: 0 })]);
  expect(old.ledgerCheck.differenceCents).toBe(0);
}

describe('F6-C4: fluxo de caixa na biblioteca = GET /api/finance/cash-flow', { timeout: 60_000 }, () => {
  it('equivalência no diário (dez inteiro) para o dono e o financeiro', async () => {
    const { get } = await buildFixture();
    for (const member of ['dono-1', 'financeiro-1']) {
      const old = await get(member, '/api/finance/cash-flow?from=2026-12-01&to=2026-12-31&granularity=dia');
      expect(old.statusCode, old.body).toBe(200);
      const lib = await get(member, `${LIB}?${DEZ}&granularity=dia&pageSize=500`);
      expect(lib.statusCode, lib.body).toBe(200);
      expect(libReport(lib).rows).toHaveLength(31);
      expectSameFlow(libReport(lib), oldReport(old));
    }
  });

  it('equivalência no mensal (nov–dez)', async () => {
    const { get } = await buildFixture();
    for (const member of ['dono-1', 'contador-1']) {
      const old = await get(member, '/api/finance/cash-flow?from=2026-11&to=2026-12&granularity=mes');
      expect(old.statusCode, old.body).toBe(200);
      const lib = await get(member, `/api/reports/library/fluxo_caixa?preset=personalizado&from=2026-11-01&to=2026-12-31&granularity=mes`);
      expect(lib.statusCode, lib.body).toBe(200);
      expect(libReport(lib).rows.map((row) => row.period)).toEqual(['2026-11', '2026-12']);
      expectSameFlow(libReport(lib), oldReport(old));
    }
  });

  it('dez: os números do cenário, as bases no envelope e a conferência com o razão de caixa com diferença 0', async () => {
    const { get } = await buildFixture();
    const report = libReport(await get('financeiro-1', `${LIB}?${DEZ}&granularity=mes`));
    expect(report.totals).toEqual({ fluxo_entradas_realizadas: 60_000, fluxo_saidas_realizadas: 30_000, fluxo_previsto_entradas: 40_000,
      fluxo_previsto_saidas: 0, saldo_contas: 80_000 });
    expect(report.rows).toEqual([{ period: '2026-12', openingCents: 50_000, realizedInCents: 60_000, realizedOutCents: 30_000, plannedInCents: 40_000,
      plannedOutCents: 0, closingRealizedCents: 80_000, closingProjectedCents: 120_000 }]);
    expect(report.reconciliation).toEqual([expect.objectContaining({ reportCents: 30_000, sourceCents: 30_000, differenceCents: 0 })]);
    expect(report.metrics).toEqual(['fluxo_entradas_realizadas', 'fluxo_saidas_realizadas', 'fluxo_previsto_entradas', 'fluxo_previsto_saidas', 'saldo_contas']);
    expect(report.metricBases).toEqual({ fluxo_entradas_realizadas: 'caixa', fluxo_saidas_realizadas: 'caixa', fluxo_previsto_entradas: 'caixa',
      fluxo_previsto_saidas: 'caixa', saldo_contas: 'posicao' });
    expect(report).toMatchObject({ reportKey: 'fluxo_caixa', partial: false, restricted: [], period: { from: '2026-12-01', to: '2026-12-31' } });
    expect(report.limitations.join(' ')).toMatch(/Sem unidade de negócio/u);
  });

  it('comparação com novembro pelo motor (o mesmo retrato); saldo do fim de nov = 50000', async () => {
    const { get } = await buildFixture();
    const report = libReport(await get('financeiro-1', `${LIB}?${DEZ}&granularity=mes&comparison=periodo_anterior`));
    expect(report.comparison).toEqual({ mode: 'periodo_anterior', period: { from: '2026-11-01', to: '2026-11-30' } });
    expect(report.totalsComparison?.saldo_contas).toEqual({ currentCents: 80_000, previousCents: 50_000, deltaCents: 30_000, percentBp: 6_000 });
    expect(report.totalsComparison?.fluxo_entradas_realizadas).toEqual({ currentCents: 60_000, previousCents: 0, deltaCents: 60_000, percentBp: null });
  });

  it('página: o diário de 31 dias em páginas de 10; totais e conferência continuam do período inteiro', async () => {
    const { get } = await buildFixture();
    const report = libReport(await get('financeiro-1', `${LIB}?${DEZ}&granularity=dia&page=2&pageSize=10`));
    expect(report.page).toEqual({ page: 2, pageSize: 10, total: 31 });
    expect(report.rows.map((row) => row.period)).toEqual(Array.from({ length: 10 }, (_, index) => `2026-12-${String(index + 11).padStart(2, '0')}`));
    expect(report.totals.fluxo_entradas_realizadas).toBe(60_000);
    expect(report.reconciliation[0]!.differenceCents).toBe(0);
  });

  it('filtro de conta: igual à rota antiga; conta de outra empresa → 404 CASH_FLOW_ACCOUNT_NOT_FOUND nas duas', async () => {
    const { get, account, otherAccount } = await buildFixture();
    const old = await get('financeiro-1', `/api/finance/cash-flow?from=2026-12-01&to=2026-12-31&granularity=dia&bankAccountIds=${account}`);
    const lib = await get('financeiro-1', `${LIB}?${DEZ}&granularity=dia&pageSize=500&bankAccountIds=${account}`);
    expect(lib.statusCode, lib.body).toBe(200);
    expectSameFlow(libReport(lib), oldReport(old));
    const foreign = await get('financeiro-1', `${LIB}?${DEZ}&bankAccountIds=${otherAccount}`);
    expect([foreign.statusCode, errorCode(foreign.body)]).toEqual([404, 'CASH_FLOW_ACCOUNT_NOT_FOUND']);
    const oldForeign = await get('financeiro-1', `/api/finance/cash-flow?from=2026-12-01&to=2026-12-31&granularity=dia&bankAccountIds=${otherAccount}`);
    expect([oldForeign.statusCode, errorCode(oldForeign.body)]).toEqual([404, 'CASH_FLOW_ACCOUNT_NOT_FOUND']);
  });

  it('perfil restrito (centro CC1; e "só os seus" a receber): parcial e igual à rota antiga', async () => {
    const profiles: Partial<Record<string, EffectiveAccess>> = {};
    const { get, cc1 } = await buildFixture({ access: profiles });
    profiles['financeiro-1'] = profile([['bank_accounts', false], ['finance_receivables', false], ['finance_payables', false]], { bankAccountIds: 'all', costCenterIds: [cc1] });
    profiles['vendedor-1'] = profile([['bank_accounts', false], ['finance_receivables', true]]);
    for (const member of ['financeiro-1', 'vendedor-1']) {
      const old = await get(member, '/api/finance/cash-flow?from=2026-11-01&to=2026-12-31&granularity=dia');
      const lib = await get(member, '/api/reports/library/fluxo_caixa?preset=personalizado&from=2026-11-01&to=2026-12-31&granularity=dia&pageSize=500');
      expect(lib.statusCode, lib.body).toBe(200);
      expect(libReport(lib).partial).toBe(true);
      expectSameFlow(libReport(lib), oldReport(old));
    }
    // O vendedor só vê o título dele (vencido em nov): nada realizado, nada previsto.
    const seller = libReport(await get('vendedor-1', `${LIB}?${DEZ}&granularity=mes`));
    expect(seller.totals).toMatchObject({ fluxo_entradas_realizadas: 0, fluxo_saidas_realizadas: 0, fluxo_previsto_entradas: 0 });
  });

  it('acesso igual à rota antiga: sem contas bancárias: ver, ou sem ver títulos → 403 antes da consulta', async () => {
    const { get, executorCalls } = await buildFixture({ access: {
      'financeiro-1': profile([['finance_receivables', false], ['finance_payables', false]]),
      'contador-1': profile([['bank_accounts', false]]),
    } });
    for (const member of ['financeiro-1', 'contador-1']) {
      const lib = await get(member, `${LIB}?granularity=ano`);
      expect([lib.statusCode, errorCode(lib.body)], member).toEqual([403, 'ACCESS_ACTION_DENIED']);
      const old = await get(member, '/api/finance/cash-flow?granularity=ano');
      expect([old.statusCode, errorCode(old.body)], member).toEqual([403, 'ACCESS_ACTION_DENIED']);
    }
    expect(executorCalls).toEqual([]);
    expect(cashFlowReport.access('u', profile([['bank_accounts', false], ['finance_payables', true]]))).toEqual({ allowed: true });
    expect(cashFlowReport.access('u', { ...profile([]), isOwner: true })).toEqual({ allowed: true });
  });

  it('visão por semana → 400 REPORT_QUERY_INVALID; mensal com mês incompleto → 422 REPORT_PERIOD_INVALID; diário até 366 dias', async () => {
    const { get } = await buildFixture();
    const week = await get('dono-1', `${LIB}?${DEZ}&granularity=semana`);
    expect([week.statusCode, errorCode(week.body)]).toEqual([400, 'REPORT_QUERY_INVALID']);
    const partialMonth = await get('dono-1', `${LIB}?preset=mes_atual&granularity=mes`);
    expect([partialMonth.statusCode, errorCode(partialMonth.body)]).toEqual([422, 'REPORT_PERIOD_INVALID']);
    // No diário, o mês corrente até hoje vale (o período é o pedido, dia a dia).
    const daily = libReport(await get('dono-1', `${LIB}?preset=mes_atual&granularity=dia`));
    expect(daily.period).toEqual({ from: '2026-12-01', to: '2026-12-22' });
    expect(daily.page?.total).toBe(22);
    const tooLong = await get('dono-1', `${LIB}?preset=personalizado&from=2025-01-01&to=2026-01-02&granularity=dia`);
    expect([tooLong.statusCode, errorCode(tooLong.body)]).toEqual([422, 'REPORT_PERIOD_TOO_LONG']);
  });

  it('contrato: chave, módulo do Financeiro e título', () => {
    expect(CASH_FLOW_REPORT_KEY).toBe('fluxo_caixa');
    expect(cashFlowReport).toMatchObject({ key: 'fluxo_caixa', module: 'finance', title: 'Fluxo de caixa' });
  });
});
