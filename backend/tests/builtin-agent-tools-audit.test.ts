import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createBuiltinAgentToolRegistry } from '../api/src/agent-executions/builtin-agent-tools.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';

import type { AgentToolContext } from '../api/src/agent-executions/agent-tool.types.js';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import type { FastifyInstance } from 'fastify';

/*
 * F1-FIX6 item 2: as ferramentas internas de agente (`builtin-agent-tools.ts`) escrevem em
 * `workspace_records` e não iam para a trilha. Agora cada criação, edição e exclusão grava
 * `record.*` como ator "agent" (o agente da execução), na empresa da execução e na mesma
 * transação da escrita (padrão `auditedRecordWrites` da FIX5): se a trilha falhar, nada é gravado.
 */

class FailableStore extends InMemoryAuditTrailStore {
  fail = false;
  override async insert(row: AuditTrailInsertRow): Promise<void> {
    if (this.fail) throw new Error('AUDIT_STORE_DOWN');
    await super.insert(row);
  }
}

type Row = WorkspaceRecordData & { id: string; tenantId: string; companyId: string; resource: WorkspaceRecordResource };

/** Como o repositório em memória do app: chama o gancho ANTES de aplicar a mudança (tudo ou nada). */
class HookedMemoryRecords {
  readonly rows: Row[] = [];

  async list() {
    return { items: [], total: 0, page: 1, pageSize: 100 };
  }

  async listAll() {
    return [];
  }

  async get(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string }) {
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    return row ? { ...row } : undefined;
  }

  async create(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; data: WorkspaceRecordData; afterWrite?: (record: WorkspaceRecordData) => Promise<void> }) {
    const record: Row = { ...input.data, id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: input.resource };
    await input.afterWrite?.({ ...record });
    this.rows.push(record);
    return { ...record };
  }

  async update(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string; data: WorkspaceRecordData; afterWrite?: (record: WorkspaceRecordData, previous: WorkspaceRecordData) => Promise<void> }) {
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    if (!row) return undefined;
    const next = { ...row, ...input.data };
    await input.afterWrite?.({ ...next }, { ...row });
    Object.assign(row, next);
    return { ...row };
  }

  async delete(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string; afterWrite?: (previous: WorkspaceRecordData) => Promise<void> }) {
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    if (!row) return false;
    await input.afterWrite?.({ ...row });
    this.rows.splice(this.rows.indexOf(row), 1);
    return true;
  }
}

function setup() {
  const records = new HookedMemoryRecords();
  const store = new FailableStore();
  const audit = new AuditTrailService({ repository: store, nodeEnv: 'test' });
  const app = {
    billing: { features: { requireFeature: async () => ({}) } },
    hasDecorator: (name: string) => name === 'auditTrail',
    auditTrail: audit,
  } as unknown as FastifyInstance;
  const registry = createBuiltinAgentToolRegistry(app, {} as DatabaseService, { records: records as never });
  return { records, store, registry };
}

function context(signal: AbortSignal = new AbortController().signal): AgentToolContext {
  return {
    tenantId: 'tenant-agente',
    companyId: 'company-agente',
    agentId: 'agent-financeiro',
    actorId: 'user-aprovador',
    requestId: 'req-agente-1',
    executionId: 'exec-1',
    idempotencyKey: 'idem-1',
    signal,
  } as AgentToolContext;
}

describe('F1-FIX6 item 2: ferramentas internas de agente na trilha, como ator "agent"', () => {
  it('tasks.create grava record.create com actorKind agent, o agente como ator e a empresa da execução', async () => {
    const { registry, store, records } = setup();
    const output = await registry.get('tasks.create').execute(context(), { title: 'Ligar para o cliente' }) as { id: string };
    expect(records.rows).toHaveLength(1);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({
      tenantId: 'tenant-agente',
      companyId: 'company-agente',
      actorKind: 'agent',
      actorId: 'agent-financeiro',
      action: 'record.create',
      resource: 'tasks',
      recordId: output.id,
      requestId: 'req-agente-1',
    });
  });

  it('finance.create_receivable, contracts.create_draft e documents.create_draft também entram', async () => {
    const { registry, store } = setup();
    await registry.get('finance.create_receivable').execute(context(), { customerId: 'c1', customerName: 'Cliente', amount: 150, dueDate: '2026-12-20', description: 'Mensalidade' });
    await registry.get('contracts.create_draft').execute(context(), { title: 'Contrato', customerId: 'c1', content: 'Conteúdo do contrato com mais de vinte caracteres.' });
    await registry.get('documents.create_draft').execute(context(), { title: 'Proposta', kind: 'proposal', content: 'Texto' });
    expect(store.rows.map((row) => [row.action, row.resource, row.actorKind])).toEqual([
      ['record.create', 'finance', 'agent'],
      ['record.create', 'contracts', 'agent'],
      ['record.create', 'documents', 'agent'],
    ]);
  });

  it('deals.apply_discount grava record.update com o desconto em `changes`', async () => {
    const { registry, store, records } = setup();
    const deal = await records.create({ tenantId: 'tenant-agente', companyId: 'company-agente', resource: 'deals', data: { title: 'Oportunidade X', discountPercent: 0 } });
    await registry.get('deals.apply_discount').execute(context(), { dealId: String(deal.id), discountPercent: 10, reason: 'cliente antigo' });
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ action: 'record.update', resource: 'deals', actorKind: 'agent', recordId: deal.id });
    expect(store.rows[0]!.changes).toMatchObject({ discountPercent: [0, 10] });
  });

  it('tarefa criada e desfeita por cancelamento: a criação e a exclusão vão para a trilha', async () => {
    const { registry, store, records } = setup();
    const controller = new AbortController();
    const create = records.create.bind(records);
    records.create = async (input) => {
      const created = await create(input);
      controller.abort();
      return created;
    };
    await expect(registry.get('tasks.create').execute(context(controller.signal), { title: 'Cancelada' })).rejects.toMatchObject({ code: 'AGENT_TOOL_CANCELLED' });
    expect(records.rows).toHaveLength(0);
    expect(store.rows.map((row) => row.action)).toEqual(['record.create', 'record.delete']);
    expect(store.rows.every((row) => row.actorKind === 'agent')).toBe(true);
  });

  it('se a trilha falhar, a ferramenta não grava nada', async () => {
    const { registry, store, records } = setup();
    store.fail = true;
    await expect(registry.get('finance.create_receivable').execute(context(), { customerId: 'c1', customerName: 'Cliente', amount: 150, dueDate: '2026-12-20', description: 'Mensalidade' })).rejects.toMatchObject({ code: 'AUDIT_WRITE_FAILED' });
    expect(records.rows).toHaveLength(0);
  });
});
