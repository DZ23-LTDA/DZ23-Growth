import { describe, expect, it } from 'vitest';

import { AutomationService, automationTemplates } from '../api/src/automations/index.js';
import { createAutomationRuleBodySchema } from '../api/src/routes/automations/index.js';

import type { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import type {
  WorkspaceRecordCreateInput,
  WorkspaceRecordData,
  WorkspaceRecordDeleteInput,
  WorkspaceRecordListInput,
  WorkspaceRecordListResult,
  WorkspaceRecordUpdateInput,
} from '../api/src/workspace-records/index.js';

describe('Automation domain', () => {
  it('exposes only native backend-mediated templates', () => {
    expect(automationTemplates.length).toBeGreaterThan(0);
    expect(automationTemplates.every((template) => template.executor.backendMediated)).toBe(true);
    expect(automationTemplates.every((template) => template.executor.kind === 'native_backend')).toBe(true);
    expect(automationTemplates.filter((template) => template.status === 'active').every((template) => template.tags.length > 0 && template.permissions.length > 0 && template.cost.costUnitsPerRun > 0)).toBe(true);
  });

  it('publishes only core templates, without vertical capabilities', () => {
    const coreCapabilities = new Set(['crm', 'messaging', 'finance', 'calendar', 'documents', 'inventory', 'scheduler']);
    for (const template of automationTemplates) {
      expect(template.requiredCapabilities.filter((capability) => !coreCapabilities.has(capability)), template.key).toEqual([]);
    }
  });

  it('installs native templates idempotently and keeps missing capabilities in draft', async () => {
    const repository = new MemoryWorkspaceRecordsRepository();
    const service = new AutomationService(repository as unknown as WorkspaceRecordsRepository);
    const scope = { tenantId: 'tenant-1', companyId: 'company-1' };
    const first = await service.installTemplate(scope, { templateKey: 'sales-lead-follow-up', actorId: 'user-1', availableCapabilities: ['crm'] });
    const second = await service.installTemplate(scope, { templateKey: 'sales-lead-follow-up', actorId: 'user-1', availableCapabilities: ['crm'] });
    expect(first).toMatchObject({ installed: true, activationStatus: 'configuration_required', missingCapabilities: ['scheduler'], rule: { status: 'draft' } });
    expect(second).toMatchObject({ installed: false, rule: { id: first.rule.id } });
    expect((await service.listRules(scope)).filter((rule) => rule.templateKey === 'sales-lead-follow-up')).toHaveLength(1);
  });

  it('activates a package when every declared capability is available', async () => {
    const repository = new MemoryWorkspaceRecordsRepository();
    const service = new AutomationService(repository as unknown as WorkspaceRecordsRepository);
    const result = await service.installTemplate({ tenantId: 'tenant-1', companyId: 'company-1' }, { templateKey: 'calendar-appointment-confirmation', actorId: 'user-1', availableCapabilities: ['calendar', 'scheduler'] });
    expect(result).toMatchObject({ installed: true, activationStatus: 'active', missingCapabilities: [], rule: { status: 'active' } });
  });

  it('uninstalls a tenant rule while preserving its audit trail', async () => {
    const repository = new MemoryWorkspaceRecordsRepository();
    const service = new AutomationService(repository as unknown as WorkspaceRecordsRepository);
    const scope = { tenantId: 'tenant-1', companyId: 'company-1' };
    const installed = await service.installTemplate(scope, { templateKey: 'support-human-handoff-alert', actorId: 'user-1', availableCapabilities: ['messaging'] });

    await service.deleteRule(scope, { id: installed.rule.id, actorId: 'user-1' });

    expect(await service.listRules(scope)).toHaveLength(0);
    const auditActions = repository.records.filter((record) => record.recordType === 'automation_audit_event').map((record) => record.action);
    expect(auditActions).toHaveLength(2);
    expect(auditActions).toEqual(expect.arrayContaining(['rule_created', 'rule_deleted']));
  });

  it('rejects manual activation when a required runtime capability is missing', () => {
    const repository = new MemoryWorkspaceRecordsRepository();
    const service = new AutomationService(repository as unknown as WorkspaceRecordsRepository);
    expect(() => service.assertTemplateCanActivate('sales-lead-follow-up', ['crm']))
      .toThrowError(/scheduler/u);
    expect(() => service.assertTemplateCanActivate('sales-lead-follow-up', ['crm', 'scheduler']))
      .not.toThrow();
  });

  it('creates versioned tenant rules and records audit without executing side effects', async () => {
    const repository = new MemoryWorkspaceRecordsRepository();
    const service = new AutomationService(repository as unknown as WorkspaceRecordsRepository);
    const scope = { tenantId: 'tenant-1', companyId: 'company-1' };

    const rule = await service.createRule(scope, {
      templateKey: 'crm-lead-whatsapp-follow-up',
      name: 'Follow-up comercial',
      status: 'active',
      actorId: 'user-1',
    });
    const run = await service.testRule(scope, {
      id: rule.id,
      actorId: 'user-1',
    });

    expect(rule).toMatchObject({
      templateKey: 'crm-lead-whatsapp-follow-up',
      version: 1,
      status: 'active',
      executor: { kind: 'native_backend', backendMediated: true },
    });
    expect(run).toMatchObject({
      ruleId: rule.id,
      status: 'skipped',
      mode: 'diagnostic_only',
      adapter: 'native_backend',
    });
    expect(await service.listRuns(scope, rule.id)).toHaveLength(1);
    expect(repository.records.filter((record) => record.recordType === 'automation_audit_event')).toHaveLength(2);
  });

  it('executes native workspace events once and records real tasks and runs', async () => {
    const repository = new MemoryWorkspaceRecordsRepository();
    const service = new AutomationService(repository as unknown as WorkspaceRecordsRepository);
    const scope = { tenantId: 'tenant-1', companyId: 'company-1' };
    await service.installTemplate(scope, { templateKey: 'sales-post-sale-follow-up', actorId: 'user-1', availableCapabilities: ['crm'] });

    const first = await service.executeEvent(scope, { event: 'deal.won', idempotencyKey: 'deal-won-123', payload: { entityId: 'deal-123' }, actorId: 'user-1' });
    const duplicate = await service.executeEvent(scope, { event: 'deal.won', idempotencyKey: 'deal-won-123', payload: { entityId: 'deal-123' }, actorId: 'user-1' });

    expect(first).toMatchObject({ duplicate: false, matchedRules: 1, successfulRuns: 1, failedRuns: 0 });
    expect(duplicate).toMatchObject({ duplicate: true, matchedRules: 0 });
    expect(repository.records.filter((record) => record.resource === 'tasks')).toHaveLength(1);
    expect(repository.records.find((record) => record.resource === 'tasks')).toMatchObject({ source: 'automation', automationTemplateKey: 'sales-post-sale-follow-up', entityId: 'deal-123' });
    expect(await service.listRuns(scope)).toEqual([expect.objectContaining({ status: 'success', mode: 'backend_mediated' })]);
    expect(await service.listRules({ tenantId: 'tenant-1', companyId: 'company-2' })).toEqual([]);
    expect(repository.records.filter((record) => record.companyId === 'company-2' && record.resource === 'tasks')).toEqual([]);
  });

  it('resolves an old event receipt by its exact indexed idempotency key', async () => {
    const repository = new MemoryWorkspaceRecordsRepository();
    const service = new AutomationService(repository as unknown as WorkspaceRecordsRepository);
    const scope = { tenantId: 'tenant-1', companyId: 'company-1' };
    const input = { event: 'deal.won', idempotencyKey: 'old-event-key', payload: { entityId: 'deal-old' }, actorId: 'user-1' };

    await expect(service.executeEvent(scope, input)).resolves.toMatchObject({ duplicate: false });
    for (let index = 0; index < 150; index += 1) {
      await repository.create({
        ...scope,
        resource: 'automations',
        actorId: 'user-1',
        data: { recordType: 'automation_audit_event', action: 'noise', actorId: 'user-1', at: new Date().toISOString(), sequence: index },
      });
    }

    await expect(service.executeEvent(scope, input)).resolves.toMatchObject({ duplicate: true, matchedRules: 0 });
  });

  it('reclaims a stale running receipt after a crash without duplicating an action already persisted', async () => {
    const repository = new MemoryWorkspaceRecordsRepository();
    const now = new Date('2026-07-30T15:30:00.000Z');
    const service = new AutomationService(repository as unknown as WorkspaceRecordsRepository, () => now, 15 * 60_000);
    const scope = { tenantId: 'tenant-1', companyId: 'company-1' };
    const rule = (await service.installTemplate(scope, { templateKey: 'sales-post-sale-follow-up', actorId: 'user-1', availableCapabilities: ['crm'] })).rule;
    const idempotencyKey = 'deal-won-crash-recovery';
    await repository.create({
      ...scope,
      resource: 'automations',
      actorId: 'user-1',
      data: { recordType: 'automation_event_receipt', event: 'deal.won', idempotencyKey, status: 'running', leaseToken: 'dead-worker', startedAt: '2026-07-30T15:00:00.000Z', updatedAt: '2026-07-30T15:00:00.000Z' },
    });
    await repository.create({
      ...scope,
      resource: 'tasks',
      actorId: 'user-1',
      data: { recordType: 'automation_task', idempotencyKey: `${idempotencyKey}:rule:${rule.id}:action:0`, source: 'automation', status: 'pending', title: 'already persisted before crash' },
    });

    await expect(service.executeEvent(scope, { event: 'deal.won', idempotencyKey, payload: { entityId: 'deal-crash' }, actorId: 'user-1' }))
      .resolves.toMatchObject({ duplicate: false, matchedRules: 1, successfulRuns: 1, failedRuns: 0 });
    expect(repository.records.filter((record) => record.recordType === 'automation_task' && record.idempotencyKey === `${idempotencyKey}:rule:${rule.id}:action:0`)).toHaveLength(1);
    expect(repository.records.find((record) => record.recordType === 'automation_event_receipt' && record.idempotencyKey === idempotencyKey)).toMatchObject({ status: 'success', finishedAt: now.toISOString() });
  });

  it('does not steal a live automation receipt before its lease expires', async () => {
    const repository = new MemoryWorkspaceRecordsRepository();
    const now = new Date('2026-07-30T15:30:00.000Z');
    const service = new AutomationService(repository as unknown as WorkspaceRecordsRepository, () => now, 15 * 60_000);
    const scope = { tenantId: 'tenant-1', companyId: 'company-1' };
    await repository.create({ ...scope, resource: 'automations', actorId: 'user-1', data: { recordType: 'automation_event_receipt', event: 'deal.won', idempotencyKey: 'live-receipt', status: 'running', leaseToken: 'live-worker', startedAt: '2026-07-30T15:20:00.000Z', updatedAt: '2026-07-30T15:20:00.000Z' } });

    await expect(service.executeEvent(scope, { event: 'deal.won', idempotencyKey: 'live-receipt', payload: {}, actorId: 'user-1' }))
      .resolves.toMatchObject({ duplicate: true, matchedRules: 0 });
    expect(repository.records.find((record) => record.idempotencyKey === 'live-receipt')).toMatchObject({ leaseToken: 'live-worker', status: 'running' });
  });

  it('validates a native rule without executing side effects', async () => {
    const repository = new MemoryWorkspaceRecordsRepository();
    const service = new AutomationService(repository as unknown as WorkspaceRecordsRepository);
    const scope = { tenantId: 'tenant-1', companyId: 'company-1' };

    const rule = await service.createRule(scope, {
      templateKey: 'documents-contract-renewal',
      name: 'Renovação de contratos',
      status: 'paused',
      actorId: 'user-1',
    });
    const run = await service.testRule(scope, {
      id: rule.id,
      actorId: 'user-1',
    });

    expect(rule.executor.kind).toBe('native_backend');
    expect(run).toMatchObject({
      status: 'skipped',
      mode: 'diagnostic_only',
      adapter: 'native_backend',
    });
    expect(run).not.toHaveProperty('blockerCode');
  });

  it('rejects raw secret-like fields at the API schema boundary', () => {
    const result = createAutomationRuleBodySchema.safeParse({
      templateKey: 'crm-lead-whatsapp-follow-up',
      name: 'Unsafe rule',
      status: 'draft',
      webhookSecret: 'must-not-pass',
    });

    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('Unrecognized key');
  });
});

class MemoryWorkspaceRecordsRepository {
  readonly records: WorkspaceRecordData[] = [];
  private nextId = 1;

  async list(input: WorkspaceRecordListInput): Promise<WorkspaceRecordListResult> {
    const items = this.records.filter((record) =>
      record.tenantId === input.tenantId
      && record.companyId === input.companyId
      && record.resource === input.resource
      && !record.deletedAt,
    );

    return {
      items,
      total: items.length,
      page: input.page,
      pageSize: input.pageSize,
    };
  }

  async get(input: Omit<WorkspaceRecordUpdateInput, 'data' | 'actorId'>): Promise<WorkspaceRecordData | undefined> {
    return this.records.find((record) =>
      record.id === input.id
      && record.tenantId === input.tenantId
      && record.companyId === input.companyId
      && record.resource === input.resource
      && !record.deletedAt,
    );
  }

  async findByRecordTypeAndIdempotencyKey(input: { tenantId: string; companyId: string; resource: string; recordType: string; idempotencyKey: string }): Promise<WorkspaceRecordData | undefined> {
    return this.records.find((record) =>
      record.tenantId === input.tenantId
      && record.companyId === input.companyId
      && record.resource === input.resource
      && record.recordType === input.recordType
      && record.idempotencyKey === input.idempotencyKey
      && !record.deletedAt,
    );
  }

  async create(input: WorkspaceRecordCreateInput): Promise<WorkspaceRecordData> {
    if (((input.resource === 'automations' && input.data.recordType === 'automation_event_receipt') || (input.resource === 'tasks' && input.data.recordType === 'automation_task')) && this.records.some((record) => record.tenantId === input.tenantId && record.companyId === input.companyId && record.resource === input.resource && record.recordType === input.data.recordType && record.idempotencyKey === input.data.idempotencyKey)) {
      throw new Error('duplicate key');
    }
    const now = new Date().toISOString();
    const record = {
      ...input.data,
      id: `00000000-0000-4000-8000-${String(this.nextId++).padStart(12, '0')}`,
      tenantId: input.tenantId,
      companyId: input.companyId,
      resource: input.resource,
      createdAt: typeof input.data.createdAt === 'string' ? input.data.createdAt : now,
      updatedAt: typeof input.data.updatedAt === 'string' ? input.data.updatedAt : now,
    };
    this.records.unshift(record);

    return record;
  }

  async reclaimAutomationEventReceipt(input: { tenantId: string; companyId: string; id: string; staleBefore: Date; leaseToken: string; actorId: string; startedAt: string }): Promise<WorkspaceRecordData | undefined> {
    const record = this.records.find((candidate) => candidate.id === input.id && candidate.tenantId === input.tenantId && candidate.companyId === input.companyId && candidate.resource === 'automations' && candidate.recordType === 'automation_event_receipt');
    if (!record || record.status !== 'running' || Date.parse(String(record.updatedAt)) >= input.staleBefore.getTime()) return undefined;
    Object.assign(record, { status: 'running', leaseToken: input.leaseToken, startedAt: input.startedAt, finishedAt: null, updatedAt: input.startedAt, updatedBy: input.actorId });
    return record;
  }

  async completeAutomationEventReceipt(input: { tenantId: string; companyId: string; id: string; leaseToken: string; actorId: string; data: WorkspaceRecordData }): Promise<boolean> {
    const record = this.records.find((candidate) => candidate.id === input.id && candidate.tenantId === input.tenantId && candidate.companyId === input.companyId && candidate.resource === 'automations' && candidate.recordType === 'automation_event_receipt');
    if (!record || record.status !== 'running' || record.leaseToken !== input.leaseToken) return false;
    Object.assign(record, input.data, { updatedBy: input.actorId });
    return true;
  }

  async update(input: WorkspaceRecordUpdateInput): Promise<WorkspaceRecordData | undefined> {
    const index = this.records.findIndex((record) =>
      record.id === input.id
      && record.tenantId === input.tenantId
      && record.companyId === input.companyId
      && record.resource === input.resource
      && !record.deletedAt,
    );
    if (index < 0) return undefined;

    const current = this.records[index]!;
    const updated = {
      ...current,
      ...input.data,
      updatedAt: typeof input.data.updatedAt === 'string' ? input.data.updatedAt : new Date().toISOString(),
    };
    this.records[index] = updated;

    return updated;
  }

  async delete(input: WorkspaceRecordDeleteInput): Promise<boolean> {
    const record = await this.get(input);
    if (!record) return false;

    record.deletedAt = new Date().toISOString();
    return true;
  }
}
