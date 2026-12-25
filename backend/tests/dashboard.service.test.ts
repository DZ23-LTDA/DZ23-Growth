import { describe, expect, it } from 'vitest';

import { DashboardService } from '../api/src/dashboard/index.js';
import { dashboardAccessForMembership } from '../api/src/plugins/public-dashboard.js';

import type { DashboardFinanceLoader, DashboardFinanceSnapshot } from '../api/src/dashboard/index.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';

const query = {
  tenantId: 'tenant-1', companyId: 'company-1',
  from: new Date('2026-01-01T00:00:00.000Z'), to: new Date('2026-06-30T23:59:59.999Z'),
  timezone: 'America/Sao_Paulo', page: 1, pageSize: 2,
};

describe('DashboardService', () => {
  it('aggregates every repository record without a 50-row truncation and paginates only activity', async () => {
    const contacts = Array.from({ length: 125 }, (_, index) => record(`contact-${index}`, { name: `Contato ${index}`, createdAt: '2026-03-01T12:00:00.000Z', updatedAt: '2026-03-01T12:00:00.000Z' }));
    const data: Record<string, WorkspaceRecordData[]> = {
      customers: contacts,
      // The immediately preceding period has one contact and R$ 250 received.
      opportunities: [record('deal-open', { status: 'aberta', valueCents: 10_000, createdAt: '2026-03-02T12:00:00.000Z', updatedAt: '2026-03-02T12:00:00.000Z' }), record('deal-old-open', { status: 'aberta', valueCents: 5_000, createdAt: '2025-01-01T12:00:00.000Z', updatedAt: '2025-01-01T12:00:00.000Z' }), record('deal-won', { status: 'ganha', valueCents: 20_000, createdAt: '2026-03-03T12:00:00.000Z', updatedAt: '2026-03-03T12:00:00.000Z' })],
      tasks: [record('task', { title: 'Enviar contrato', owner: 'Ana', status: 'pending', dueAt: '2026-06-29T01:00:00.000Z', createdAt: '2026-03-07T01:00:00.000Z', updatedAt: '2026-03-07T01:00:00.000Z' })],
      automations: [record('automation', { recordType: 'automation_run', templateKey: 'cobranca-diaria', status: 'failed', createdAt: '2026-03-08T01:00:00.000Z', updatedAt: '2026-06-30T01:00:00.000Z' })],
      whatsapp: [record('thread', { recordType: 'inbox_thread', status: 'in_progress', channel: 'whatsapp', customerName: 'Cliente', slaDueAt: '2026-06-01T00:00:00.000Z', createdAt: '2026-03-01T10:00:00.000Z', updatedAt: '2026-03-01T10:10:00.000Z', messages: [{ author: 'customer', at: '2026-03-01T10:00:00.000Z' }, { author: 'agent', at: '2026-03-01T10:10:00.000Z' }] })],
      modules: [record('module', { recordType: 'module_state', moduleId: 'calendar', enabled: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' })],
    };
    // F3-C4: o financeiro vem do razão (retrato em centavos): R$ 500 recebidos, R$ 250 no período anterior,
    // R$ 120 pagos e uma parcela a receber de R$ 80 vencida.
    const finance = financeLoader({
      titleCount: 4, receivedCents: 50_000, previousReceivedCents: 25_000, receiptsCount: 1, paidCents: 12_000,
      monthly: [{ period: '2026-03', inCents: 50_000, outCents: 12_000 }],
      receivablesOpenCents: 8_000, receivableOverdueCents: 8_000,
      overdueReceivables: [{ installmentId: 'open', title: 'Cliente atrasado', dueDate: '2026-03-06', openCents: 8_000, ownerId: 'actor-1' }], overdueReceivablesTotal: 1,
    });
    const service = new DashboardService({ listAll: async (input: { resource: string }) => data[input.resource] ?? [] }, () => new Date('2026-07-01T00:00:00.000Z'), undefined, finance);
    const result = await service.summary(query);

    expect(result.availability).toBe('available');
    expect(result.metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'contacts_created', value: 125, previousValue: 0, changePercent: null, trend: 'up', sourceUpdatedAt: '2026-03-01T12:00:00.000Z' }),
      expect.objectContaining({ key: 'open_deals', value: 2, previousValue: null, changePercent: null, trend: 'flat' }),
      expect.objectContaining({ key: 'revenue_received', value: 500, previousValue: 250, changePercent: 100, trend: 'up' }),
      expect.objectContaining({ key: 'receivables_open', value: 80 }),
    ]));
    expect(result.revenue).toEqual([{ period: '2026-03', revenue: 500, expenses: 120 }]);
    expect(result.attention).toMatchObject({ total: 3 });
    expect(result.attention.items.map((item) => item.kind)).toEqual(['overdue_receivable', 'overdue_task', 'failed_automation']);
    expect(result.attention.items[0]).toMatchObject({ source: 'finance', sourceId: 'open', actionHref: '/dashboard/financeiro' });
    expect(result.commercialJourney).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'contacts', count: 125, basis: 'period' }),
      expect.objectContaining({ key: 'conversations', count: 1, basis: 'period' }),
      expect.objectContaining({ key: 'proposals', count: 0, basis: 'current', conversionFromPrevious: null }),
      expect.objectContaining({ key: 'receipts', count: 1, value: 500 }),
    ]));
    expect(result.financeOverview).toMatchObject({ received: 500, expensesPaid: 120, netCashFlow: 380, receivableOverdue: 80 });
    expect(result.serviceOverview).toMatchObject({ inProgress: 1, aboveSla: 1, firstResponseAverageMinutes: 10 });
    expect(result.operationOverview).toMatchObject({ tasks: { status: 'available', open: 1, overdue: 1 }, enabledOptionalModules: ['calendar'] });
    // F3-C4: lançamento do razão não entra na atividade recente (só registros com data de atualização).
    expect(result.recentActivity).toMatchObject({ page: 1, pageSize: 2, total: 131, hasNextPage: true });
    expect(result.recentActivity.items).toHaveLength(2);
  });

  it('reports partial availability without fabricating unavailable metrics', async () => {
    const failures: Array<{ resource: string; errorName: string }> = [];
    const service = new DashboardService({ listAll: async (input: { resource: string }) => {
      return input.resource === 'customers' ? [record('contact', { createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z' })] : [];
    } }, () => new Date(), (event) => failures.push(event), { load: async () => { throw new Error('database unavailable'); } });
    const result = await service.summary(query);

    expect(result.availability).toBe('partial');
    expect(result.datasets).toContainEqual({ resource: 'finance', status: 'unavailable', recordCount: 0, reasonCode: 'DASHBOARD_DATASET_UNAVAILABLE' });
    expect(result.metrics.find((metric) => metric.key === 'revenue_received')).toMatchObject({ value: null, previousValue: null, changePercent: null, trend: 'flat', status: 'unavailable', sourceUpdatedAt: null });
    expect(result.revenue).toEqual([]);
    expect(result.attention.items).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ resource: 'finance', errorName: 'Error' });
  });

  it('applies the inclusive requested period before aggregation', async () => {
    const service = new DashboardService({ listAll: async (input: { resource: string }) => input.resource === 'customers' ? [
      record('inside', { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }),
      record('outside', { createdAt: '2025-12-31T23:59:59.999Z', updatedAt: '2025-12-31T23:59:59.999Z' }),
    ] : [] });
    const result = await service.summary(query);
    expect(result.metrics.find((metric) => metric.key === 'contacts_created')?.value).toBe(1);
  });

  it('does not load finance for an operator and does not load CRM for the financial role', async () => {
    const loadedByOperator: string[] = [];
    const operatorService = new DashboardService({ listAll: async (input: { resource: string }) => { loadedByOperator.push(input.resource); return []; } }, undefined, undefined,
      { load: async () => { loadedByOperator.push('finance'); return snapshot({}); } });
    const operator = await operatorService.summary(query, dashboardAccessForMembership(membership('operator')));
    expect(loadedByOperator).not.toContain('finance');
    expect(operator.datasets).toContainEqual({ resource: 'finance', status: 'unavailable', recordCount: 0, reasonCode: 'PERMISSION_DENIED' });
    expect(operator.metrics.find((metric) => metric.key === 'revenue_received')).toMatchObject({ value: null, status: 'unavailable' });

    const loadedByAccountant: string[] = [];
    const financialService = new DashboardService({ listAll: async (input: { resource: string }) => { loadedByAccountant.push(input.resource); return []; } }, undefined, undefined,
      { load: async () => { loadedByAccountant.push('finance'); return snapshot({}); } });
    const financial = await financialService.summary(query, dashboardAccessForMembership(membership('accountant')));
    expect(loadedByAccountant).toContain('finance');
    expect(loadedByAccountant).not.toContain('opportunities');
    expect(financial.datasets).toContainEqual({ resource: 'opportunities', status: 'unavailable', recordCount: 0, reasonCode: 'PERMISSION_DENIED' });
    expect(financial.metrics.find((metric) => metric.key === 'open_deals')).toMatchObject({ value: null, status: 'unavailable' });
  });

  it('does not count outgoing finance records as revenue or receivables', async () => {
    // F3-C4: a direção é do título no razão (a separação está em dashboard-ledger.test.ts); aqui, o painel
    // mostra o que a fonte devolveu: saídas só em "pago" e na série de despesas, nunca em receita/a receber.
    const service = new DashboardService({ listAll: async () => [] }, undefined, undefined, financeLoader({
      receivedCents: 10_000, receiptsCount: 1, paidCents: 120_000, monthly: [{ period: '2026-03', inCents: 10_000, outCents: 120_000 }],
      payablesOpenCents: 70_000,
    }));
    const result = await service.summary(query);
    expect(result.metrics.find((metric) => metric.key === 'revenue_received')?.value).toBe(100);
    expect(result.metrics.find((metric) => metric.key === 'receivables_open')?.value).toBe(0);
    expect(result.revenue).toEqual([{ period: '2026-03', revenue: 100, expenses: 1200 }]);
    expect(result.financeOverview).toMatchObject({ received: 100, expensesPaid: 1200, netCashFlow: -1100 });
    expect(result.attention.items).toEqual([]);
  });

  it.each([
    [3_300, 3_200, 3.12], // 100 ÷ 3200 = 312,5 bp → 312 (antes 3,13)
    [3_500, 3_200, 9.38], // 300 ÷ 3200 = 937,5 bp → 938
    [2_900, 3_200, -9.38], // −937,5 bp → −938 (antes −9,37)
    [3_100, 3_200, -3.12], // −312,5 bp → −312
    [50_010, 25_000, 100.04], // 25010 ÷ 25000 = 10004 bp, exato
  ])('variação do Início: %i sobre %i centavos = %f %% (meio para o par, R-F6-86)', async (receivedCents, previousReceivedCents, changePercent) => {
    const service = new DashboardService({ listAll: async () => [] }, undefined, undefined, financeLoader({ receivedCents, previousReceivedCents }));
    expect((await service.summary(query)).metrics.find((metric) => metric.key === 'revenue_received')).toMatchObject({ value: receivedCents / 100, changePercent });
  });

  it('FIX-W10: a variação compara os centavos do razão, não os reais: 1 centavo a mais num valor enorme ainda é alta', async () => {
    const [receivedCents, previousReceivedCents] = [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1];
    const service = new DashboardService({ listAll: async () => [] }, undefined, undefined, financeLoader({ receivedCents, previousReceivedCents }));
    expect((await service.summary(query)).metrics.find((metric) => metric.key === 'revenue_received')).toMatchObject({ value: receivedCents / 100, changePercent: 0, trend: 'up' });
  });

  it('automações configuradas: só o cadastro conta; execução, auditoria e recibo ficam fora (R-F6-84 a)', async () => {
    const at = (day: string) => ({ createdAt: `${day}T12:00:00.000Z`, updatedAt: `${day}T12:00:00.000Z` });
    const automations = [
      // Duas automações cadastradas (uma desligada também conta) e quatro registros que a execução delas deixou.
      record('regra-1', { recordType: 'automation_rule', templateKey: 'cobranca-diaria', enabled: true, ...at('2026-03-01') }),
      record('regra-2', { recordType: 'automation_rule', templateKey: 'boas-vindas', enabled: false, ...at('2026-03-02') }),
      record('execucao-1', { recordType: 'automation_run', templateKey: 'cobranca-diaria', status: 'failed', ...at('2026-06-28') }),
      record('execucao-2', { recordType: 'automation_run', templateKey: 'cobranca-diaria', status: 'completed', ...at('2026-06-29') }),
      record('auditoria-1', { recordType: 'automation_audit_event', ...at('2026-06-29') }),
      record('recibo-1', { recordType: 'automation_event_receipt', ...at('2026-06-30') }),
    ];
    const service = new DashboardService({ listAll: async (input: { resource: string }) => input.resource === 'automations' ? automations : [] },
      () => new Date('2026-07-01T00:00:00.000Z'), undefined, financeLoader({}));
    const result = await service.summary(query);
    // À mão: 2 regras. A data da fonte é a da regra mais nova, não a da execução.
    expect(result.metrics.find((metric) => metric.key === 'automations_configured')).toMatchObject({ value: 2, status: 'available', sourceUpdatedAt: '2026-03-02T12:00:00.000Z' });
    // A falha da execução continua no "precisa de atenção".
    expect(result.attention.items.map((item) => item.kind)).toEqual(['failed_automation']);
  });

  it('uses the effective actor role instead of a broader stored membership role', () => {
    const adminMembership = { ...membership('operator'), companyRole: 'company_admin' as const, tenantRole: 'tenant_admin' as const };
    expect(dashboardAccessForMembership(adminMembership, 'operator')).not.toContain('finance');
  });
});

function snapshot(over: Partial<DashboardFinanceSnapshot>): DashboardFinanceSnapshot {
  return {
    titleCount: 0, receivedCents: 0, previousReceivedCents: 0, receiptsCount: 0, paidCents: 0, monthly: [],
    receivablesOpenCents: 0, receivableOverdueCents: 0, receivableForecastCents: 0, payablesOpenCents: 0, payableForecastCents: 0,
    overdueReceivables: [], overdueReceivablesTotal: 0, ...over,
  };
}

function financeLoader(over: Partial<DashboardFinanceSnapshot>): DashboardFinanceLoader {
  return { load: async () => snapshot(over) };
}

function record(id: string, data: Record<string, unknown>): WorkspaceRecordData {
  return { id, tenantId: 'tenant-1', companyId: 'company-1', ...data };
}

function membership(role: 'operator' | 'accountant') {
  return {
    actorId: 'actor-1', tenantId: 'tenant-1', companyId: 'company-1', status: 'active' as const,
    tenantMembership: { actorId: 'actor-1', tenantId: 'tenant-1', role, status: 'active' as const },
    companyMembership: { actorId: 'actor-1', tenantId: 'tenant-1', companyId: 'company-1', role, status: 'active' as const },
    tenantRole: role, companyRole: role, allowedCompanyIds: ['company-1'], roles: [role],
  };
}
