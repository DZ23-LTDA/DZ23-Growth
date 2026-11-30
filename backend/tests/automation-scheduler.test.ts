import { describe, expect, it, vi } from 'vitest';

import { AutomationScheduler, scheduledCandidate } from '../api/src/automations/index.js';

import type { AutomationService } from '../api/src/automations/index.js';
import type { WorkspaceRecordData, WorkspaceRecordListResult, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';

const now = new Date('2026-07-27T12:00:00.000Z');

describe('automation scheduler', () => {
  it('selects only records that are actually due', () => {
    expect(scheduledCandidate('lead.follow_up_due', { id: 'lead', columnId: 'proposal', lastInteraction: '2026-07-24T10:00:00.000Z' }, now)).toBe(true);
    expect(scheduledCandidate('lead.follow_up_due', { id: 'won', columnId: 'won', lastInteraction: '2026-07-20T10:00:00.000Z' }, now)).toBe(false);
    expect(scheduledCandidate('receivable.overdue', { id: 'invoice', direction: 'receber', status: 'aberta', dueAt: '2026-07-26T12:00:00.000Z' }, now)).toBe(true);
    expect(scheduledCandidate('receivable.overdue', { id: 'paid', direction: 'receber', status: 'paga', dueAt: '2026-07-20T12:00:00.000Z' }, now)).toBe(false);
    expect(scheduledCandidate('appointment.confirmation_due', { id: 'appointment', status: 'agendado', startAt: '2026-07-28T10:00:00.000Z' }, now)).toBe(true);
    expect(scheduledCandidate('appointment.confirmation_due', { id: 'far', status: 'agendado', startAt: '2026-07-29T10:00:00.000Z' }, now)).toBe(false);
    expect(scheduledCandidate('contract.renewal_due', { id: 'contract', status: 'Assinado', endDate: '2026-08-15' }, now)).toBe(true);
    expect(scheduledCandidate('contract.renewal_due', { id: 'draft', status: 'Rascunho', endDate: '2026-08-15' }, now)).toBe(false);
    expect(scheduledCandidate('unknown.event', { id: 'any', status: 'pendente', dueAt: '2026-07-26T12:00:00.000Z' }, now)).toBe(false);
  });

  it('sweeps companies independently and uses a daily idempotency window', async () => {
    const scopes = [
      { tenantId: 'tenant-a', companyId: 'company-a' },
      { tenantId: 'tenant-b', companyId: 'company-b' },
    ];
    const records = new SchedulerRecordsFixture(scopes, {
      'tenant-a/company-a/deals': [{ id: 'deal-a', columnId: 'proposal', lastInteraction: '2026-07-20T10:00:00.000Z' }],
      'tenant-b/company-b/deals': [{ id: 'deal-b', columnId: 'qualified', lastInteraction: '2026-07-20T10:00:00.000Z' }],
    });
    const seen = new Set<string>();
    const executeEvent = vi.fn(async (scope: { tenantId: string; companyId: string }, input: { event: string; idempotencyKey: string }) => {
      const key = `${scope.tenantId}/${scope.companyId}/${input.idempotencyKey}`;
      const duplicate = seen.has(key);
      seen.add(key);
      return { event: input.event, idempotencyKey: input.idempotencyKey, duplicate, matchedRules: duplicate ? 0 : 1, successfulRuns: duplicate ? 0 : 1, failedRuns: 0 };
    });
    const automation = {
      listRules: vi.fn(async () => [{ id: 'rule', status: 'active', trigger: { type: 'schedule', event: 'lead.follow_up_due' }, executor: { kind: 'native_backend' } }]),
      executeEvent,
    } as unknown as AutomationService;
    const scheduler = new AutomationScheduler(records, automation, { error: vi.fn() });

    const first = await scheduler.runOnce(now);
    const duplicate = await scheduler.runOnce(now);

    expect(first).toMatchObject({ scopes: 2, candidates: 2, successfulRuns: 2, failedRuns: 0, duplicates: 0 });
    expect(duplicate).toMatchObject({ scopes: 2, candidates: 2, successfulRuns: 0, failedRuns: 0, duplicates: 2 });
    expect(executeEvent).toHaveBeenCalledWith(
      scopes[0],
      expect.objectContaining({ idempotencyKey: 'scheduler:lead.follow_up_due:deal-a:2026-07-27', payload: { entityId: 'deal-a' } }),
    );
    expect(executeEvent).toHaveBeenCalledWith(
      scopes[1],
      expect.objectContaining({ idempotencyKey: 'scheduler:lead.follow_up_due:deal-b:2026-07-27', payload: { entityId: 'deal-b' } }),
    );
  });
});

class SchedulerRecordsFixture {
  constructor(
    private readonly scopes: Array<{ tenantId: string; companyId: string }>,
    private readonly records: Record<string, WorkspaceRecordData[]>,
  ) {}

  async listAutomationScopes() {
    return this.scopes;
  }

  async list(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; page: number; pageSize: number }): Promise<WorkspaceRecordListResult> {
    const items = this.records[`${input.tenantId}/${input.companyId}/${input.resource}`] ?? [];
    return { items, total: items.length, page: input.page, pageSize: input.pageSize };
  }
}
