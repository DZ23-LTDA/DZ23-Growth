import { describe, expect, it } from 'vitest';

import { DashboardService } from '../api/src/dashboard/index.js';
import { dashboardAccessForMembership } from '../api/src/plugins/public-dashboard.js';

import type { WorkspaceRecordData, WorkspaceRecordListInput } from '../api/src/workspace-records/index.js';

const query = {
  tenantId: 'tenant-1', companyId: 'company-1',
  from: new Date('2026-01-01T00:00:00.000Z'), to: new Date('2026-06-30T23:59:59.999Z'),
  timezone: 'America/Sao_Paulo', page: 1, pageSize: 2,
};

describe('DashboardService', () => {
  it('aggregates every repository record without a 50-row truncation and paginates only activity', async () => {
    const contacts = Array.from({ length: 125 }, (_, index) => record(`contact-${index}`, { name: `Contato ${index}`, createdAt: '2026-03-01T12:00:00.000Z', updatedAt: '2026-03-01T12:00:00.000Z' }));
    const data: Record<string, WorkspaceRecordData[]> = {
      contacts,
      // The immediately preceding period has one contact and R$ 250 received.
      deals: [record('deal-open', { status: 'open', value: 100, createdAt: '2026-03-02T12:00:00.000Z', updatedAt: '2026-03-02T12:00:00.000Z' }), record('deal-old-open', { status: 'open', value: 50, createdAt: '2025-01-01T12:00:00.000Z', updatedAt: '2025-01-01T12:00:00.000Z' }), record('deal-won', { status: 'won', value: 200, createdAt: '2026-03-03T12:00:00.000Z', updatedAt: '2026-03-03T12:00:00.000Z' })],
      finance: [record('income', { status: 'paid', amount: 500, direction: 'in', paidAt: '2026-03-04T01:00:00.000Z', createdAt: '2026-03-04T01:00:00.000Z' }), record('expense', { status: 'expense', amount: 120, direction: 'out', paidAt: '2026-03-05T01:00:00.000Z', createdAt: '2026-03-05T01:00:00.000Z' }), record('open', { status: 'overdue', amount: 80, direction: 'receber', customer: 'Cliente atrasado', dueAt: '2026-03-06T01:00:00.000Z', createdAt: '2026-03-06T01:00:00.000Z' }), record('previous-income', { status: 'paid', amount: 250, direction: 'in', paidAt: '2025-10-01T01:00:00.000Z', createdAt: '2025-10-01T01:00:00.000Z' })],
      tasks: [record('task', { title: 'Enviar contrato', owner: 'Ana', status: 'pending', dueAt: '2026-06-29T01:00:00.000Z', createdAt: '2026-03-07T01:00:00.000Z', updatedAt: '2026-03-07T01:00:00.000Z' })],
      automations: [record('automation', { recordType: 'automation_run', templateKey: 'cobranca-diaria', status: 'failed', createdAt: '2026-03-08T01:00:00.000Z', updatedAt: '2026-06-30T01:00:00.000Z' })],
      whatsapp: [record('thread', { recordType: 'inbox_thread', status: 'in_progress', channel: 'whatsapp', customerName: 'Cliente', slaDueAt: '2026-06-01T00:00:00.000Z', createdAt: '2026-03-01T10:00:00.000Z', updatedAt: '2026-03-01T10:10:00.000Z', messages: [{ author: 'customer', at: '2026-03-01T10:00:00.000Z' }, { author: 'agent', at: '2026-03-01T10:10:00.000Z' }] })],
      modules: [record('module', { recordType: 'module_state', moduleId: 'calendar', enabled: true, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' })],
    };
    const service = new DashboardService({ listAll: async (input: Omit<WorkspaceRecordListInput, 'page' | 'pageSize'>) => data[input.resource] ?? [] }, () => new Date('2026-07-01T00:00:00.000Z'));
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
    expect(result.recentActivity).toMatchObject({ page: 1, pageSize: 2, total: 134, hasNextPage: true });
    expect(result.recentActivity.items).toHaveLength(2);
  });

  it('reports partial availability without fabricating unavailable metrics', async () => {
    const failures: Array<{ resource: string; errorName: string }> = [];
    const service = new DashboardService({ listAll: async (input: Omit<WorkspaceRecordListInput, 'page' | 'pageSize'>) => {
      if (input.resource === 'finance') throw new Error('database unavailable');
      return input.resource === 'contacts' ? [record('contact', { createdAt: '2026-02-01T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z' })] : [];
    } }, () => new Date(), (event) => failures.push(event));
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
    const service = new DashboardService({ listAll: async (input: Omit<WorkspaceRecordListInput, 'page' | 'pageSize'>) => input.resource === 'contacts' ? [
      record('inside', { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }),
      record('outside', { createdAt: '2025-12-31T23:59:59.999Z', updatedAt: '2025-12-31T23:59:59.999Z' }),
    ] : [] });
    const result = await service.summary(query);
    expect(result.metrics.find((metric) => metric.key === 'contacts_created')?.value).toBe(1);
  });

  it('does not load finance for an operator and does not load CRM for the financial role', async () => {
    const loadedByOperator: string[] = [];
    const operatorService = new DashboardService({ listAll: async (input: Omit<WorkspaceRecordListInput, 'page' | 'pageSize'>) => { loadedByOperator.push(input.resource); return []; } });
    const operator = await operatorService.summary(query, dashboardAccessForMembership(membership('operator')));
    expect(loadedByOperator).not.toContain('finance');
    expect(operator.datasets).toContainEqual({ resource: 'finance', status: 'unavailable', recordCount: 0, reasonCode: 'PERMISSION_DENIED' });
    expect(operator.metrics.find((metric) => metric.key === 'revenue_received')).toMatchObject({ value: null, status: 'unavailable' });

    const loadedByAccountant: string[] = [];
    const financialService = new DashboardService({ listAll: async (input: Omit<WorkspaceRecordListInput, 'page' | 'pageSize'>) => { loadedByAccountant.push(input.resource); return []; } });
    const financial = await financialService.summary(query, dashboardAccessForMembership(membership('accountant')));
    expect(loadedByAccountant).toContain('finance');
    expect(loadedByAccountant).not.toContain('deals');
    expect(financial.datasets).toContainEqual({ resource: 'deals', status: 'unavailable', recordCount: 0, reasonCode: 'PERMISSION_DENIED' });
    expect(financial.metrics.find((metric) => metric.key === 'open_deals')).toMatchObject({ value: null, status: 'unavailable' });
  });

  it('does not count outgoing finance records as revenue or receivables', async () => {
    const service = new DashboardService({ listAll: async (input: Omit<WorkspaceRecordListInput, 'page' | 'pageSize'>) => input.resource === 'finance' ? [
      record('out-paid', { status: 'paid', direction: 'out', amount: 900, paidAt: '2026-03-01T12:00:00.000Z' }),
      record('out-open', { status: 'open', direction: 'pagar', amount: 700, dueAt: '2026-03-01T12:00:00.000Z' }),
      record('out-pagar-paid', { status: 'paga', direction: 'pagar', amount: 300, paidAt: '2026-03-01T12:00:00.000Z' }),
      record('paid-without-date', { status: 'paid', direction: 'receber', amount: 400, dueAt: '2026-03-01T12:00:00.000Z' }),
      record('in-paid', { status: 'paid', direction: 'in', amount: 100, paidAt: '2026-03-01T12:00:00.000Z' }),
    ] : [] });
    const result = await service.summary(query);
    expect(result.metrics.find((metric) => metric.key === 'revenue_received')?.value).toBe(100);
    expect(result.metrics.find((metric) => metric.key === 'receivables_open')?.value).toBe(0);
    expect(result.revenue).toEqual([{ period: '2026-03', revenue: 100, expenses: 1200 }]);
    expect(result.financeOverview).toMatchObject({ received: 100, expensesPaid: 1200, netCashFlow: -1100 });
    expect(result.attention.items).toEqual([]);
  });

  it('uses the effective actor role instead of a broader stored membership role', () => {
    const adminMembership = { ...membership('operator'), companyRole: 'company_admin' as const, tenantRole: 'tenant_admin' as const };
    expect(dashboardAccessForMembership(adminMembership, 'operator')).not.toContain('finance');
  });
});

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
