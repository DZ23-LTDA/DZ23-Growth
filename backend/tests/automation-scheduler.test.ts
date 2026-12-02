import { describe, expect, it, vi } from 'vitest';

import { AutomationScheduler, scheduledCandidate } from '../api/src/automations/index.js';
import { schedulerCommercialSource } from '../api/src/automations/automation-commercial-source.js';
import { InMemoryCrmRepository } from '../api/src/crm/in-memory-crm.repository.js';

import type { AutomationService } from '../api/src/automations/index.js';
import type { WorkspaceRecordData, WorkspaceRecordListResult, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';

const now = new Date('2026-07-27T12:00:00.000Z');

describe('automation scheduler', () => {
  it('selects only records that are actually due', () => {
    // F2-I2: oportunidade do funil (crm_opportunities): aberta e sem atualização há 48 h.
    expect(scheduledCandidate('lead.follow_up_due', { id: 'lead', status: 'aberta', updatedAt: '2026-07-24T10:00:00.000Z' }, now)).toBe(true);
    expect(scheduledCandidate('lead.follow_up_due', { id: 'won', status: 'ganha', updatedAt: '2026-07-20T10:00:00.000Z' }, now)).toBe(false);
    expect(scheduledCandidate('lead.follow_up_due', { id: 'fresh', status: 'aberta', updatedAt: '2026-07-26T13:00:00.000Z' }, now)).toBe(false);
    expect(scheduledCandidate('receivable.overdue', { id: 'invoice', direction: 'receber', status: 'aberta', dueAt: '2026-07-26T12:00:00.000Z' }, now)).toBe(true);
    expect(scheduledCandidate('receivable.overdue', { id: 'paid', direction: 'receber', status: 'paga', dueAt: '2026-07-20T12:00:00.000Z' }, now)).toBe(false);
    expect(scheduledCandidate('appointment.confirmation_due', { id: 'appointment', status: 'agendado', startAt: '2026-07-28T10:00:00.000Z' }, now)).toBe(true);
    expect(scheduledCandidate('appointment.confirmation_due', { id: 'far', status: 'agendado', startAt: '2026-07-29T10:00:00.000Z' }, now)).toBe(false);
    // F2-I2: contrato recorrente (sales_contracts): ativo, com fim por data nos próximos 30 dias.
    expect(scheduledCandidate('contract.renewal_due', { id: 'contract', status: 'ativo', billing: { end: { mode: 'ate_data', date: '2026-08-15' } } }, now)).toBe(true);
    expect(scheduledCandidate('contract.renewal_due', { id: 'draft', status: 'rascunho', billing: { end: { mode: 'ate_data', date: '2026-08-15' } } }, now)).toBe(false);
    expect(scheduledCandidate('contract.renewal_due', { id: 'endless', status: 'ativo', billing: { end: { mode: 'sem_fim' } } }, now)).toBe(false);
    expect(scheduledCandidate('contract.renewal_due', { id: 'far', status: 'ativo', billing: { end: { mode: 'ate_data', date: '2026-10-15' } } }, now)).toBe(false);
    expect(scheduledCandidate('unknown.event', { id: 'any', status: 'pendente', dueAt: '2026-07-26T12:00:00.000Z' }, now)).toBe(false);
  });

  it('sweeps companies independently and uses a daily idempotency window', async () => {
    const scopes = [
      { tenantId: 'tenant-a', companyId: 'company-a' },
      { tenantId: 'tenant-b', companyId: 'company-b' },
    ];
    const records = new SchedulerRecordsFixture(scopes, {
      // F2-I2: o recurso antigo não é mais lido; se fosse, geraria candidatos a mais.
      'tenant-a/company-a/deals': [{ id: 'legacy-deal', columnId: 'proposal', lastInteraction: '2026-07-20T10:00:00.000Z' }],
    });
    const commercial = new CommercialFixture({
      'tenant-a/company-a': [{ id: 'deal-a', status: 'aberta', updatedAt: '2026-07-20T10:00:00.000Z' }],
      'tenant-b/company-b': [{ id: 'deal-b', status: 'aberta', updatedAt: '2026-07-20T10:00:00.000Z' }],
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
    const scheduler = new AutomationScheduler(records, automation, { error: vi.fn() }, undefined, undefined, commercial);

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

  it('reads renewal candidates from recurring contracts and fails closed without the commercial source', async () => {
    const scopes = [{ tenantId: 'tenant-a', companyId: 'company-a' }];
    const records = new SchedulerRecordsFixture(scopes, {
      'tenant-a/company-a/contracts': [{ id: 'legacy-contract', status: 'Assinado', endDate: '2026-08-15' }],
    });
    const commercial = new CommercialFixture({}, {
      'tenant-a/company-a': [
        { id: 'contract-a', status: 'ativo', billing: { end: { mode: 'ate_data', date: '2026-08-10' } } },
        { id: 'contract-b', status: 'ativo', billing: { end: { mode: 'sem_fim' } } },
      ],
    });
    const executeEvent = vi.fn(async (_scope: unknown, input: { event: string; idempotencyKey: string }) => ({ event: input.event, idempotencyKey: input.idempotencyKey, duplicate: false, matchedRules: 1, successfulRuns: 1, failedRuns: 0 }));
    const automation = {
      listRules: vi.fn(async () => [
        { id: 'rule', status: 'active', trigger: { type: 'schedule', event: 'contract.renewal_due' }, executor: { kind: 'native_backend' } },
        { id: 'lead', status: 'active', trigger: { type: 'schedule', event: 'lead.follow_up_due' }, executor: { kind: 'native_backend' } },
      ]),
      executeEvent,
    } as unknown as AutomationService;

    const withSource = await new AutomationScheduler(records, automation, { error: vi.fn() }, undefined, undefined, commercial).runOnce(now);
    expect(withSource).toMatchObject({ candidates: 1, successfulRuns: 1 });
    expect(executeEvent).toHaveBeenCalledWith(scopes[0], expect.objectContaining({ idempotencyKey: 'scheduler:contract.renewal_due:contract-a:2026-07-27', payload: { entityId: 'contract-a' } }));

    executeEvent.mockClear();
    const withoutSource = await new AutomationScheduler(records, automation, { error: vi.fn() }).runOnce(now);
    expect(withoutSource).toMatchObject({ candidates: 0, successfulRuns: 0 });
    expect(executeEvent).not.toHaveBeenCalled();
  });
});

class CommercialFixture {
  constructor(
    private readonly opportunities: Record<string, Array<Record<string, unknown>>>,
    private readonly contracts: Record<string, Array<Record<string, unknown>>> = {},
  ) {}

  async openOpportunities(scope: { tenantId: string; companyId: string }) {
    return this.opportunities[`${scope.tenantId}/${scope.companyId}`] ?? [];
  }

  async activeContracts(scope: { tenantId: string; companyId: string }) {
    return this.contracts[`${scope.tenantId}/${scope.companyId}`] ?? [];
  }
}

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

describe('F2-I2: fonte comercial do agendador sobre os repositórios do domínio novo', () => {
  it('lê só oportunidades abertas do funil (todas as páginas) e contratos ativos', async () => {
    const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
    const crm = new InMemoryCrmRepository();
    const pipelineId = '00000000-0000-4000-8000-000000000001';
    const stageId = '00000000-0000-4000-8000-000000000011';
    const lostStageId = '00000000-0000-4000-8000-000000000012';
    await crm.transaction(async (tx) => {
      await crm.insertPipeline(tx, scope, { id: pipelineId, name: 'Funil', isDefault: true, position: 0, stages: [
        { id: stageId, pipelineId, name: 'Novo', position: 0, probabilityBp: 1000, kind: 'aberta' },
        { id: lostStageId, pipelineId, name: 'Perdido', position: 1, probabilityBp: 0, kind: 'perdida' },
      ] }, 'dono');
      for (let index = 0; index < 105; index += 1) {
        await crm.insertOpportunity(tx, scope, { id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, pipelineId, stageId, title: `Oportunidade ${index}`, valueCents: 1, ownerId: 'dono', status: 'aberta', position: index }, 'dono');
      }
      await crm.insertOpportunity(tx, scope, { id: '00000000-0000-4000-8000-0000000000ff', pipelineId, stageId: lostStageId, title: 'Perdida', valueCents: 1, ownerId: 'dono', status: 'perdida', lostReason: 'preço', position: 0 }, 'dono');
    });
    const contractsQueries: unknown[] = [];
    const source = schedulerCommercialSource({
      opportunities: crm,
      contracts: { list: async (_scope, query) => { contractsQueries.push(query); return []; } },
    });
    const open = await source.openOpportunities(scope);
    expect(open).toHaveLength(105);
    expect(open.every((item) => item.status === 'aberta')).toBe(true);
    expect(await source.activeContracts(scope)).toEqual([]);
    expect(contractsQueries).toEqual([{ status: 'ativo' }]);
  });
});
