import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { DashboardService } from '../api/src/dashboard/dashboard.service.js';
import {
  LedgerDashboardSettled,
  createDashboardFinanceSource,
  dashboardFinanceLoader,
  dashboardFinanceVisibility,
  hasDashboardFinanceAccess,
} from '../api/src/dashboard/dashboard-finance.source.js';
import { CashFlowService, LedgerCashFlowRepository } from '../api/src/finance/cash-flow/index.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import { dashboardAccessForProfile } from '../api/src/plugins/public-dashboard.js';
import { CASH_FLOW_NOW, j2Scenario } from './helpers/cash-flow-contract.js';
import { apiActor, ownerAccess, restrictedAccess } from './helpers/finance-ledger-service-contract.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DashboardFinanceVisibility } from '../api/src/dashboard/dashboard-finance.source.js';
import type { DashboardQuery, DashboardResource } from '../api/src/dashboard/dashboard.types.js';
import type { CashFlowHarness } from './helpers/cash-flow-contract.js';

/*
 * F3-C4: o financeiro do Início vem do RAZÃO, nunca de workspace_records. Cenário fixo da J2 (mesmo do
 * fluxo de caixa B6): a receber de 1200,00 em 3 × 400,00 (10/03, 10/04, 10/05 de 2027), a 1ª paga em 12/03
 * com 2 dias de atraso = 408,27; aluguel de 350,00 pago em 15/03. "Agora" = 20/03/2027 12h (Brasília).
 */
function harnessAt(now: () => Date) {
  const setup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const parties = new InMemoryFinancePartyReader();
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties, now, audit: async () => undefined }));
  const repository = new LedgerCashFlowRepository({ ledger, setup });
  const tenant = randomUUID();
  const harness: CashFlowHarness = {
    service, ledger, setup,
    cashFlow: new CashFlowService({ repository, now }),
    cashFlowAt: (at) => new CashFlowService({ repository, now: () => at }),
    run: (_scope, work) => work('tx-memoria'),
    freshScope: async () => {
      const scope = { tenantId: tenant, companyId: randomUUID() };
      await setup.provisionDefaults(scope);
      return scope;
    },
    addParty: async (scope, kind) => {
      const id = randomUUID();
      parties.add(scope, { id, kind, documentKind: kind === 'pf' ? 'cpf' : 'cnpj' });
      return id;
    },
    auditActions: async () => [],
  };
  return { harness, ledger };
}

const MARCH: Pick<DashboardQuery, 'from' | 'to' | 'timezone' | 'page' | 'pageSize'> = {
  from: new Date('2027-03-01T03:00:00.000Z'), to: new Date('2027-04-01T02:59:59.999Z'), timezone: 'America/Sao_Paulo', page: 1, pageSize: 25,
};

const ALL_DATASETS = new Set<DashboardResource>(['finance', 'tasks']);

function dashboard(ledger: InMemoryFinanceLedgerRepository, now: Date, visibility: DashboardFinanceVisibility, loaded: string[] = []) {
  const source = createDashboardFinanceSource({ backend: { ledger, transaction: (_scope, work) => work(undefined) }, now: () => now });
  return new DashboardService(
    { listAll: async (input) => { loaded.push(input.resource); return []; } },
    () => now,
    undefined,
    dashboardFinanceLoader(source, async () => visibility),
  );
}

const OWNER_VIEW = dashboardFinanceVisibility('usuario-b3', ownerAccess);

describe('F3-C4: painel lê o razão', () => {
  it('cenário fixo: recebido 40827 (R$ 408,27), pago 35000, a receber 80000, série de março e 1 recebimento', async () => {
    const { harness, ledger } = harnessAt(() => CASH_FLOW_NOW);
    const fx = await j2Scenario(harness);
    const loaded: string[] = [];
    const summary = await dashboard(ledger, CASH_FLOW_NOW, OWNER_VIEW, loaded).summary({ ...fx.scope, ...MARCH }, ALL_DATASETS);

    // Nada de workspace_records para o financeiro.
    expect(loaded).not.toContain('finance');
    expect(summary.metrics.find((item) => item.key === 'revenue_received')).toMatchObject({ value: 408.27, previousValue: 0, unit: 'BRL', status: 'available', source: 'finance' });
    expect(summary.metrics.find((item) => item.key === 'receivables_open')).toMatchObject({ value: 800, status: 'available' });
    expect(summary.financeOverview).toEqual({
      status: 'available', notice: null, received: 408.27, receivableForecast: 0, receivableOverdue: 0, payablesOpen: 0,
      expensesPaid: 350, netCashFlow: 58.27, projectedNetFlow: 0,
    });
    expect(summary.revenue).toEqual([{ period: '2027-03', revenue: 408.27, expenses: 350 }]);
    expect(summary.commercialJourney.find((stage) => stage.key === 'receipts')).toMatchObject({ count: 1, value: 408.27, status: 'available', source: 'finance' });
    expect(summary.datasets).toContainEqual({ resource: 'finance', status: 'available', recordCount: 4 });
    expect(summary.attention.items.filter((item) => item.source === 'finance')).toEqual([]);
  });

  it('previsto até o fim do período e vencidas na atenção (vencimento de sábado só vence depois do próximo dia útil)', async () => {
    const { harness, ledger } = harnessAt(() => CASH_FLOW_NOW);
    const fx = await j2Scenario(harness);
    const untilMay = { ...MARCH, to: new Date('2027-06-01T02:59:59.999Z') };
    const ahead = await dashboard(ledger, CASH_FLOW_NOW, OWNER_VIEW).summary({ ...fx.scope, ...untilMay }, ALL_DATASETS);
    expect(ahead.financeOverview).toMatchObject({ receivableForecast: 800, receivableOverdue: 0, projectedNetFlow: 800 });

    const later = new Date('2027-05-20T15:00:00Z');
    const overdue = await dashboard(ledger, later, OWNER_VIEW).summary({ ...fx.scope, ...MARCH }, ALL_DATASETS);
    expect(overdue.financeOverview).toMatchObject({ receivableOverdue: 800, receivableForecast: 0 });
    const items = overdue.attention.items.filter((item) => item.kind === 'overdue_receivable');
    expect(items.map((item) => [item.sourceId, item.severity, item.impactAmount, item.title])).toEqual([
      [fx.installmentIds[1], 'critical', 400, 'Consultoria de março'],
      [fx.installmentIds[2], 'high', 400, 'Consultoria de março'],
    ]);
    expect(items[0]).toMatchObject({ source: 'finance', actionHref: '/dashboard/financeiro', dueAt: '2027-04-10T03:00:00.000Z' });
  });

  it('estorno da baixa: recebido volta a 0 e o recebimento estornado não conta', async () => {
    const { harness, ledger } = harnessAt(() => CASH_FLOW_NOW);
    const fx = await j2Scenario(harness);
    await harness.run(fx.scope, (tx) => harness.service.reverseSettlement(tx, apiActor, fx.scope, { settlementId: fx.settlementId, reason: 'Pix devolvido', idempotencyKey: `estorno-${randomUUID()}` }));
    const summary = await dashboard(ledger, CASH_FLOW_NOW, OWNER_VIEW).summary({ ...fx.scope, ...MARCH }, ALL_DATASETS);
    expect(summary.financeOverview).toMatchObject({ received: 0, expensesPaid: 350, netCashFlow: -350 });
    expect(summary.commercialJourney.find((stage) => stage.key === 'receipts')).toMatchObject({ count: 0, value: 0 });
    expect(summary.metrics.find((item) => item.key === 'receivables_open')).toMatchObject({ value: 1200 });
  });

  it('visibilidade da B5: "só os seus" de outra pessoa soma 0; sem "a pagar" o pago sai vazio, com o motivo; centro fora do escopo some', async () => {
    const { harness, ledger } = harnessAt(() => CASH_FLOW_NOW);
    const fx = await j2Scenario(harness);
    const seller: EffectiveAccess = {
      profileId: 'p-vendedor', profileName: 'Vendedor', isOwner: false,
      grants: [{ resource: 'finance_receivables', actions: ['view'], ownOnly: true }],
      scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    };
    const sellerView = dashboardFinanceVisibility('outra-pessoa', seller);
    expect(sellerView.pagar).toBeNull();
    const asSeller = await dashboard(ledger, CASH_FLOW_NOW, sellerView).summary({ ...fx.scope, ...MARCH }, ALL_DATASETS);
    expect(asSeller.financeOverview).toEqual({
      status: 'available', notice: 'Seu perfil não vê as contas a pagar: esses valores e os saldos vêm vazios.', received: 0, receivableForecast: 0, receivableOverdue: 0,
      payablesOpen: null, expensesPaid: null, netCashFlow: null, projectedNetFlow: null,
    });
    expect(asSeller.revenue.map((point) => point.expenses)).toEqual(asSeller.revenue.map(() => null));
    expect(asSeller.metrics.find((item) => item.key === 'receivables_open')).toMatchObject({ value: 0 });

    // Perfil só do centro B: o recebível (centro A) some; o aluguel (centro B) aparece.
    const onlyCenterB: EffectiveAccess = { ...restrictedAccess([fx.centerB], []), scopes: { costCenterIds: [fx.centerB], bankAccountIds: 'all' } };
    const centerB = dashboardFinanceVisibility('qualquer', onlyCenterB);
    const restricted = await dashboard(ledger, CASH_FLOW_NOW, centerB).summary({ ...fx.scope, ...MARCH }, ALL_DATASETS);
    expect(restricted.financeOverview).toMatchObject({ received: 0, expensesPaid: 350 });
    expect(restricted.commercialJourney.find((stage) => stage.key === 'receipts')).toMatchObject({ count: 0 });
  });

  it('quem só vê "a pagar": o que é de receber sai vazio, nunca 0, nos valores, nas métricas, na jornada e no gráfico', async () => {
    const { harness, ledger } = harnessAt(() => CASH_FLOW_NOW);
    const fx = await j2Scenario(harness);
    const payer: EffectiveAccess = { profileId: 'p-pagar', profileName: 'Contas a pagar', isOwner: false, grants: [{ resource: 'finance_payables', actions: ['view'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const summary = await dashboard(ledger, CASH_FLOW_NOW, dashboardFinanceVisibility('quem-paga', payer)).summary({ ...fx.scope, ...MARCH }, ALL_DATASETS);
    expect(summary.financeOverview).toEqual({
      status: 'available', notice: 'Seu perfil não vê as contas a receber: esses valores e os saldos vêm vazios.', received: null, receivableForecast: null, receivableOverdue: null,
      payablesOpen: 0, expensesPaid: 350, netCashFlow: null, projectedNetFlow: null,
    });
    for (const key of ['revenue_received', 'receivables_open']) expect(summary.metrics.find((item) => item.key === key), key).toMatchObject({ value: null, status: 'unavailable' });
    expect(summary.commercialJourney.find((stage) => stage.key === 'receipts')).toMatchObject({ count: null, value: null, status: 'unavailable' });
    expect(summary.revenue).toEqual([{ period: '2027-03', revenue: null, expenses: 350 }]);
  });

  it('sem nenhuma direção: dataset PERMISSION_DENIED (nunca zero falso) e sem acesso no perfil do Início', async () => {
    const { harness, ledger } = harnessAt(() => CASH_FLOW_NOW);
    const fx = await j2Scenario(harness);
    const none: EffectiveAccess = { profileId: 'p', profileName: 'Sem financeiro', isOwner: false, grants: [{ resource: 'tasks', actions: ['view'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };
    const view = dashboardFinanceVisibility('x', none);
    expect(hasDashboardFinanceAccess(view)).toBe(false);
    const summary = await dashboard(ledger, CASH_FLOW_NOW, view).summary({ ...fx.scope, ...MARCH }, ALL_DATASETS);
    expect(summary.financeOverview.status).toBe('unavailable');
    expect(summary.metrics.find((item) => item.key === 'revenue_received')).toMatchObject({ value: null, status: 'unavailable' });

    const request = { actor: { id: 'x' }, server: { access: { forRequest: async () => none } } };
    const datasets = await dashboardAccessForProfile(request as unknown as FastifyRequest);
    expect(datasets.has('finance')).toBe(false);
  });

  it('sem fonte do razão: o dataset fica indisponível', async () => {
    const service = new DashboardService({ listAll: async () => [] }, () => CASH_FLOW_NOW);
    const summary = await service.summary({ tenantId: 't', companyId: 'c', ...MARCH }, ALL_DATASETS);
    expect(summary.datasets).toContainEqual({ resource: 'finance', status: 'unavailable', recordCount: 0, reasonCode: 'DASHBOARD_DATASET_UNAVAILABLE' });
  });

  it('o leitor genérico do realizado lê só o razão (direção, dia e baixas não estornadas)', async () => {
    const { harness, ledger } = harnessAt(() => CASH_FLOW_NOW);
    const fx = await j2Scenario(harness);
    const reader = new LedgerDashboardSettled(ledger);
    const all = { costCenterIds: 'all' as const, bankAccountIds: 'all' as const };
    expect(await reader.settledByDay(undefined, fx.scope, 'receber', all, { from: '2027-03-01', to: '2027-03-31' })).toEqual([{ day: '2027-03-12', cents: 40_827, settlements: 1 }]);
    expect(await reader.settledByDay(undefined, fx.scope, 'pagar', all, { from: '2027-03-01', to: '2027-03-31' })).toEqual([{ day: '2027-03-15', cents: -35_000, settlements: 1 }]);
    expect(await reader.settledByDay(undefined, fx.scope, 'receber', { ...all, bankAccountIds: [fx.accountY] }, { from: '2027-03-01', to: '2027-03-31' })).toEqual([]);
  });
});
