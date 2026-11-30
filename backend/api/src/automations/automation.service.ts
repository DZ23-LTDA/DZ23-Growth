import { randomUUID } from 'node:crypto';

import { AutomationError } from './automation.errors.js';
import { automationTemplates, getAutomationTemplate } from './automation.templates.js';
import { sanitizeWorkspaceRecordData } from '../workspace-records/index.js';

import type {
  AutomationAuditEvent,
  AutomationRule,
  AutomationRuleCreateInput,
  AutomationRuleUpdateInput,
  AutomationRun,
  AutomationScope,
  AutomationTemplate,
  AutomationTemplateInstallation,
  AutomationCapability,
  AutomationEventInput,
  AutomationEventResult,
} from './automation.types.js';
import type { WorkspaceRecordsRepository } from '../workspace-records/index.js';

const automationsResource = 'automations';
const ruleRecordType = 'automation_rule';
const runRecordType = 'automation_run';
const auditRecordType = 'automation_audit_event';
const eventReceiptRecordType = 'automation_event_receipt';

export class AutomationService {
  constructor(
    private readonly records: WorkspaceRecordsRepository,
    private readonly now: () => Date = () => new Date(),
    private readonly eventReceiptLeaseMs = 15 * 60_000,
  ) {}

  listTemplates(): AutomationTemplate[] {
    return automationTemplates;
  }

  async installTemplate(scope: AutomationScope, input: { templateKey: string; actorId: string; availableCapabilities: AutomationCapability[] }): Promise<AutomationTemplateInstallation> {
    const template = this.requireTemplate(input.templateKey);
    if (template.status !== 'active') throw new AutomationError('AUTOMATION_TEMPLATE_NOT_INSTALLABLE', 'Automation template is not available for installation.', 409);
    const current = (await this.listRules(scope)).find((rule) => rule.templateKey === template.key);
    const missingCapabilities = template.requiredCapabilities.filter((capability) => !input.availableCapabilities.includes(capability));
    if (current) return { template, rule: current, installed: false, activationStatus: current.status === 'active' ? 'active' : 'configuration_required', missingCapabilities };
    try {
      const rule = await this.createRule(scope, { templateKey: template.key, name: template.name, description: template.description, status: missingCapabilities.length === 0 ? 'active' : 'draft', actorId: input.actorId });
      return { template, rule, installed: true, activationStatus: rule.status === 'active' ? 'active' : 'configuration_required', missingCapabilities };
    } catch (error) {
      const concurrent = (await this.listRules(scope)).find((rule) => rule.templateKey === template.key);
      if (!concurrent) throw error;
      return { template, rule: concurrent, installed: false, activationStatus: concurrent.status === 'active' ? 'active' : 'configuration_required', missingCapabilities };
    }
  }

  assertTemplateCanActivate(templateKey: string, availableCapabilities: AutomationCapability[]): void {
    const template = this.requireTemplate(templateKey);
    const missing = template.requiredCapabilities.filter((capability) => !availableCapabilities.includes(capability));
    if (missing.length > 0) {
      throw new AutomationError('AUTOMATION_CAPABILITIES_MISSING', `Automation requires unavailable capabilities: ${missing.join(', ')}.`, 409);
    }
  }

  async assertRuleCanActivate(scope: AutomationScope, id: string, availableCapabilities: AutomationCapability[]): Promise<void> {
    const rule = await this.getRule(scope, id);
    this.assertTemplateCanActivate(rule.templateKey, availableCapabilities);
  }

  async listRules(scope: AutomationScope): Promise<AutomationRule[]> {
    const result = await this.records.list({
      ...scope,
      resource: automationsResource,
      page: 1,
      pageSize: 100,
    });

    return result.items
      .filter((record) => record.recordType === ruleRecordType)
      .map(toRule);
  }

  async createRule(scope: AutomationScope, input: AutomationRuleCreateInput): Promise<AutomationRule> {
    const template = this.requireTemplate(input.templateKey);
    const now = new Date().toISOString();
    const rule: Omit<AutomationRule, 'id'> = {
      templateKey: template.key,
      version: template.version,
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      status: input.status,
      trigger: input.trigger ?? template.trigger,
      actions: input.actions ?? template.actions,
      conditions: input.conditions ?? [],
      executor: template.executor,
      createdAt: now,
      updatedAt: now,
    };
    const created = await this.records.create({
      ...scope,
      resource: automationsResource,
      actorId: input.actorId,
      data: sanitizeWorkspaceRecordData({
        recordType: ruleRecordType,
        ...rule,
      }),
    });
    const createdRule = toRule(created);
    await this.recordAudit(scope, {
      action: 'rule_created',
      ruleId: createdRule.id,
      actorId: input.actorId,
      details: { templateKey: createdRule.templateKey, status: createdRule.status },
    });

    return createdRule;
  }

  async updateRule(scope: AutomationScope, input: AutomationRuleUpdateInput): Promise<AutomationRule> {
    const current = await this.getRule(scope, input.id);
    const updated = await this.records.update({
      ...scope,
      id: current.id,
      resource: automationsResource,
      actorId: input.actorId,
      data: sanitizeWorkspaceRecordData({
        ...(input.name ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.status ? { status: input.status } : {}),
        ...(input.trigger ? { trigger: input.trigger } : {}),
        ...(input.actions ? { actions: input.actions } : {}),
        ...(input.conditions ? { conditions: input.conditions } : {}),
        updatedAt: new Date().toISOString(),
      }),
    });

    if (!updated) {
      throw new AutomationError('AUTOMATION_RULE_NOT_FOUND', 'Automation rule was not found.', 404);
    }

    const updatedRule = toRule(updated);
    await this.recordAudit(scope, {
      action: 'rule_updated',
      ruleId: updatedRule.id,
      actorId: input.actorId,
      details: { status: updatedRule.status },
    });

    return updatedRule;
  }

  async deleteRule(scope: AutomationScope, input: { id: string; actorId: string }): Promise<void> {
    const current = await this.getRule(scope, input.id);
    const deleted = await this.records.delete({
      ...scope,
      id: current.id,
      resource: automationsResource,
      actorId: input.actorId,
    });

    if (!deleted) {
      throw new AutomationError('AUTOMATION_RULE_NOT_FOUND', 'Automation rule was not found.', 404);
    }

    await this.recordAudit(scope, {
      action: 'rule_deleted',
      ruleId: current.id,
      actorId: input.actorId,
      details: { templateKey: current.templateKey, status: current.status },
    });
  }

  async testRule(scope: AutomationScope, input: { id: string; actorId: string }): Promise<AutomationRun> {
    const rule = await this.getRule(scope, input.id);
    const now = new Date().toISOString();
    const run: Omit<AutomationRun, 'id'> = {
      ruleId: rule.id,
      templateKey: rule.templateKey,
      status: 'skipped',
      mode: 'diagnostic_only',
      adapter: rule.executor.kind,
      message: 'Backend-mediated automation contract validated without executing side effects.',
      startedAt: now,
      finishedAt: now,
    };
    const created = await this.records.create({
      ...scope,
      resource: automationsResource,
      actorId: input.actorId,
      data: sanitizeWorkspaceRecordData({
        recordType: runRecordType,
        ...run,
      }),
    });
    const automationRun = toRun(created);

    await this.records.update({
      ...scope,
      id: rule.id,
      resource: automationsResource,
      actorId: input.actorId,
      data: sanitizeWorkspaceRecordData({
        lastRunAt: automationRun.finishedAt,
        updatedAt: automationRun.finishedAt,
      }),
    });
    await this.recordAudit(scope, {
      action: 'rule_test_requested',
      ruleId: rule.id,
      runId: automationRun.id,
      actorId: input.actorId,
      details: {
        mode: automationRun.mode,
        adapter: automationRun.adapter,
        status: automationRun.status,
      },
    });

    return automationRun;
  }

  async listRuns(scope: AutomationScope, ruleId?: string): Promise<AutomationRun[]> {
    const result = await this.records.list({
      ...scope,
      resource: automationsResource,
      page: 1,
      pageSize: 100,
    });

    return result.items
      .filter((record) => record.recordType === runRecordType)
      .map(toRun)
      .filter((run) => !ruleId || run.ruleId === ruleId);
  }

  async executeEvent(scope: AutomationScope, input: AutomationEventInput): Promise<AutomationEventResult> {
    const receipt = await this.claimEvent(scope, input);
    if (!receipt.claimed) return { event: input.event, idempotencyKey: input.idempotencyKey, duplicate: true, matchedRules: 0, successfulRuns: 0, failedRuns: 0 };

    const rules = (await this.listRules(scope)).filter((rule) => rule.status === 'active' && rule.executor.kind === 'native_backend' && rule.trigger.type !== 'webhook_event' && rule.trigger.event === input.event && conditionsMatch(rule.conditions, input.payload));
    let successfulRuns = 0;
    let failedRuns = 0;
    for (const rule of rules) {
      const startedAt = new Date().toISOString();
      try {
        for (const [actionIndex, action] of rule.actions.entries()) {
          if (action.type === 'backend_webhook') throw new AutomationError('AUTOMATION_ACTION_NOT_ALLOWED', 'External webhook actions require an approved adapter.', 409);
          await this.createActionTaskOnce(scope, input, rule, action, actionIndex);
        }
        await this.recordExecution(scope, rule, input.actorId, startedAt, 'success', `${rule.actions.length} ação(ões) interna(s) executada(s).`);
        successfulRuns += 1;
      } catch (error) {
        await this.recordExecution(scope, rule, input.actorId, startedAt, 'failed', error instanceof Error ? error.message : 'Automation execution failed.');
        failedRuns += 1;
      }
    }
    const completed = await this.records.completeAutomationEventReceipt({
      ...scope,
      id: receipt.id,
      leaseToken: receipt.leaseToken,
      actorId: input.actorId,
      data: { status: failedRuns > 0 ? 'failed' : 'success', matchedRules: rules.length, successfulRuns, failedRuns, finishedAt: this.now().toISOString() },
    });
    if (!completed) throw new AutomationError('AUTOMATION_EVENT_LEASE_LOST', 'Automation event lease was lost before completion.', 409);
    return { event: input.event, idempotencyKey: input.idempotencyKey, duplicate: false, matchedRules: rules.length, successfulRuns, failedRuns };
  }

  private async claimEvent(scope: AutomationScope, input: AutomationEventInput): Promise<{ claimed: boolean; id: string; leaseToken: string }> {
    const startedAt = this.now();
    const leaseToken = randomUUID();
    try {
      const created = await this.records.create({ ...scope, resource: automationsResource, actorId: input.actorId, data: { recordType: eventReceiptRecordType, event: input.event, idempotencyKey: input.idempotencyKey, status: 'running', leaseToken, startedAt: startedAt.toISOString() } });
      return { claimed: true, id: stringField(created, 'id'), leaseToken };
    } catch (error) {
      const existing = await this.records.findByRecordTypeAndIdempotencyKey({
        ...scope,
        resource: automationsResource,
        recordType: eventReceiptRecordType,
        idempotencyKey: input.idempotencyKey,
      });
      if (!existing) throw error;
      if (existing.status === 'running') {
        const reclaimed = await this.records.reclaimAutomationEventReceipt({
          ...scope,
          id: stringField(existing, 'id'),
          staleBefore: new Date(startedAt.getTime() - this.eventReceiptLeaseMs),
          leaseToken,
          actorId: input.actorId,
          startedAt: startedAt.toISOString(),
        });
        if (reclaimed) return { claimed: true, id: stringField(reclaimed, 'id'), leaseToken };
      }
      return { claimed: false, id: stringField(existing, 'id'), leaseToken: '' };
    }
  }

  private async createActionTaskOnce(
    scope: AutomationScope,
    input: AutomationEventInput,
    rule: AutomationRule,
    action: AutomationRule['actions'][number],
    actionIndex: number,
  ): Promise<void> {
    const idempotencyKey = `${input.idempotencyKey}:rule:${rule.id}:action:${actionIndex}`;
    try {
      await this.records.create({ ...scope, resource: 'tasks', actorId: input.actorId, data: sanitizeWorkspaceRecordData({ recordType: 'automation_task', idempotencyKey, title: action.label, description: `Automação ${rule.name} acionada pelo evento ${input.event}.`, status: 'pending', source: 'automation', automationRuleId: rule.id, automationTemplateKey: rule.templateKey, automationEventKey: input.idempotencyKey, target: action.target, actionType: action.type, entityId: typeof input.payload.entityId === 'string' ? input.payload.entityId : undefined }) });
    } catch (error) {
      const existing = await this.records.findByRecordTypeAndIdempotencyKey({ ...scope, resource: 'tasks', recordType: 'automation_task', idempotencyKey });
      if (!existing) throw error;
    }
  }

  private async recordExecution(scope: AutomationScope, rule: AutomationRule, actorId: string, startedAt: string, status: 'success' | 'failed', message: string): Promise<void> {
    const finishedAt = new Date().toISOString();
    const created = await this.records.create({ ...scope, resource: automationsResource, actorId, data: { recordType: runRecordType, ruleId: rule.id, templateKey: rule.templateKey, status, mode: 'backend_mediated', adapter: rule.executor.kind, message, startedAt, finishedAt } });
    await this.records.update({ ...scope, id: rule.id, resource: automationsResource, actorId, data: { lastRunAt: finishedAt, updatedAt: finishedAt } });
    await this.recordAudit(scope, { action: 'run_recorded', ruleId: rule.id, runId: stringField(created, 'id'), actorId, details: { status, mode: 'backend_mediated' } });
  }

  private async getRule(scope: AutomationScope, id: string): Promise<AutomationRule> {
    const record = await this.records.get({
      ...scope,
      id,
      resource: automationsResource,
    });

    if (!record || record.recordType !== ruleRecordType) {
      throw new AutomationError('AUTOMATION_RULE_NOT_FOUND', 'Automation rule was not found.', 404);
    }

    return toRule(record);
  }

  private requireTemplate(templateKey: string): AutomationTemplate {
    const template = getAutomationTemplate(templateKey);
    if (!template) {
      throw new AutomationError('AUTOMATION_TEMPLATE_NOT_FOUND', 'Automation template was not found.', 404);
    }

    return template;
  }

  private async recordAudit(
    scope: AutomationScope,
    input: Omit<AutomationAuditEvent, 'id' | 'at'>,
  ): Promise<void> {
    const at = new Date().toISOString();
    await this.records.create({
      ...scope,
      resource: automationsResource,
      actorId: input.actorId,
      data: sanitizeWorkspaceRecordData({
        recordType: auditRecordType,
        action: input.action,
        ...(input.ruleId ? { ruleId: input.ruleId } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        actorId: input.actorId,
        at,
        details: input.details,
        auditEventId: randomUUID(),
      }),
    });
  }
}

function conditionsMatch(conditions: AutomationRule['conditions'], payload: AutomationEventInput['payload']): boolean {
  return conditions.every((condition) => {
    const actual = payload[condition.field];
    if (condition.operator === 'exists') return actual !== undefined && actual !== null;
    if (condition.operator === 'equals') return actual === condition.value;
    if (condition.operator === 'not_equals') return actual !== condition.value;
    return typeof actual === 'string' && actual.includes(String(condition.value ?? ''));
  });
}

function toRule(record: Record<string, unknown>): AutomationRule {
  const description = optionalStringField(record, 'description');
  const lastRunAt = optionalStringField(record, 'lastRunAt');
  return {
    id: stringField(record, 'id'),
    templateKey: stringField(record, 'templateKey'),
    version: numberField(record, 'version'),
    name: stringField(record, 'name'),
    ...(description ? { description } : {}),
    status: stringField(record, 'status') as AutomationRule['status'],
    trigger: objectField(record, 'trigger') as AutomationRule['trigger'],
    actions: arrayField(record, 'actions') as AutomationRule['actions'],
    conditions: arrayField(record, 'conditions') as AutomationRule['conditions'],
    executor: objectField(record, 'executor') as AutomationRule['executor'],
    ...(lastRunAt ? { lastRunAt } : {}),
    createdAt: stringField(record, 'createdAt'),
    updatedAt: stringField(record, 'updatedAt'),
  };
}

function toRun(record: Record<string, unknown>): AutomationRun {
  const blockerCode = optionalStringField(record, 'blockerCode');
  return {
    id: stringField(record, 'id'),
    ruleId: stringField(record, 'ruleId'),
    templateKey: stringField(record, 'templateKey'),
    status: stringField(record, 'status') as AutomationRun['status'],
    mode: stringField(record, 'mode') as AutomationRun['mode'],
    adapter: stringField(record, 'adapter') as AutomationRun['adapter'],
    message: stringField(record, 'message'),
    ...(blockerCode ? { blockerCode } : {}),
    startedAt: stringField(record, 'startedAt'),
    finishedAt: stringField(record, 'finishedAt'),
  };
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new AutomationError('AUTOMATION_RECORD_INVALID', `Automation record field ${key} is invalid.`, 500);
  }
  return value;
}

function optionalStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberField(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new AutomationError('AUTOMATION_RECORD_INVALID', `Automation record field ${key} is invalid.`, 500);
  }
  return value;
}

function objectField(record: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = record[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AutomationError('AUTOMATION_RECORD_INVALID', `Automation record field ${key} is invalid.`, 500);
  }
  return value as Record<string, unknown>;
}

function arrayField(record: Record<string, unknown>, key: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    throw new AutomationError('AUTOMATION_RECORD_INVALID', `Automation record field ${key} is invalid.`, 500);
  }
  return value;
}
