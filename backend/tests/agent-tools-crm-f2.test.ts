import { describe, expect, it, vi } from 'vitest';

import { crmAgentOpportunities, discountedCents } from '../api/src/agent-executions/agent-commercial.js';
import { createBuiltinAgentToolRegistry } from '../api/src/agent-executions/builtin-agent-tools.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCrmRepository, inMemoryCrmStore } from '../api/src/crm/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/in-memory-parties.repository.js';

import type { AgentToolContext } from '../api/src/agent-executions/agent-tool.types.js';
import type { CrmLookups } from '../api/src/crm/crm.service.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import type { FastifyInstance } from 'fastify';

/**
 * F2-I2: as ferramentas internas de agente não leem nem gravam o domínio antigo (`deals`,
 * `contracts` em `workspace_records`). O desconto vai na oportunidade do funil (mesmo id do negócio
 * antigo, E3), com o valor arredondado pelo `money.ts`, motivo nas observações e trilha `crm.*` como
 * ator "agent"; a minuta de contrato vira documento vinculado a um cliente de `parties`.
 */
const scope = { tenantId: 'tenant-agente', companyId: 'company-agente' };
const PIPELINE = '00000000-0000-4000-8000-000000000001';
const STAGE = '00000000-0000-4000-8000-000000000011';
const OPPORTUNITY = '00000000-0000-4000-8000-0000000000a1';

type Row = WorkspaceRecordData & { id: string; resource: WorkspaceRecordResource };

class RecordingRecords {
  readonly touched: string[] = [];
  readonly rows: Row[] = [];
  async list(input: { resource: WorkspaceRecordResource }) { this.touched.push(input.resource); return { items: [], total: 0, page: 1, pageSize: 100 }; }
  async listAll(input: { resource: WorkspaceRecordResource }) { this.touched.push(input.resource); return []; }
  async get(input: { resource: WorkspaceRecordResource }) { this.touched.push(input.resource); return undefined; }
  async getMany(input: { resource: WorkspaceRecordResource }) { this.touched.push(input.resource); return []; }
  async create(input: { resource: WorkspaceRecordResource; data: WorkspaceRecordData; afterWrite?: (record: WorkspaceRecordData) => Promise<void> }) {
    this.touched.push(input.resource);
    const record: Row = { ...input.data, id: `rec-${this.rows.length + 1}`, resource: input.resource };
    await input.afterWrite?.({ ...record });
    this.rows.push(record);
    return { ...record };
  }
  async update(input: { resource: WorkspaceRecordResource }) { this.touched.push(input.resource); return undefined; }
  async delete(input: { resource: WorkspaceRecordResource }) { this.touched.push(input.resource); return false; }
}

const lookups: CrmLookups = {
  parties: { get: async () => null },
  pricing: { getSalesperson: async () => null },
};

async function setup() {
  const auditStore = new InMemoryAuditTrailStore();
  const audit = new AuditTrailService({ repository: auditStore, nodeEnv: 'test' });
  const app = {
    billing: { features: { requireFeature: async () => ({}) } },
    hasDecorator: (name: string) => name === 'auditTrail',
    auditTrail: audit,
  } as unknown as FastifyInstance;
  const crm = new InMemoryCrmRepository();
  await crm.transaction(async (tx) => {
    await crm.insertPipeline(tx, scope, { id: PIPELINE, name: 'Funil', isDefault: true, position: 0, stages: [{ id: STAGE, pipelineId: PIPELINE, name: 'Proposta', position: 0, probabilityBp: 6000, kind: 'aberta' }] }, 'vendedor-1');
    await crm.insertOpportunity(tx, scope, { id: OPPORTUNITY, pipelineId: PIPELINE, stageId: STAGE, title: 'Oportunidade X', valueCents: 12_345, ownerId: 'vendedor-1', status: 'aberta', position: 0, notes: 'Cliente pediu prazo.' }, 'vendedor-1');
  });
  const parties = new InMemoryPartiesRepository();
  const customer = await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Contrato' }, 'vendedor-1');
  const supplier = await parties.create(undefined, scope, { kind: 'pj', roles: ['supplier'], name: 'Fornecedor' }, 'vendedor-1');
  const records = new RecordingRecords();
  const registry = createBuiltinAgentToolRegistry(app, {} as DatabaseService, {
    records,
    opportunities: crmAgentOpportunities(inMemoryCrmStore(crm), lookups, () => audit),
    parties,
  });
  return { registry, records, crm, auditStore, customer, supplier };
}

function context(): AgentToolContext {
  return {
    ...scope, agentId: 'agent-vendas', actorId: 'user-aprovador', requestId: 'req-1', executionId: 'exec-1',
    idempotencyKey: 'idem-1', signal: new AbortController().signal,
  } as AgentToolContext;
}

describe('F2-I2: ferramentas de agente no domínio novo', () => {
  // F3-ARRED: NBR 5891 — desconto de 10 % sobre 123,45 = 12,345 → 12,34 (par); valor 111,11.
  it('desconto arredonda pelo money.ts (NBR 5891, empate → par)', () => {
    expect(discountedCents(12_345, 10)).toBe(11_111);
    expect(discountedCents(10_000, 12.5)).toBe(8_750);
    expect(discountedCents(999, 0)).toBe(999);
  });

  it('deals.apply_discount decide pelo dono da oportunidade do funil (recurso sales)', async () => {
    const { registry, records } = await setup();
    const tool = registry.get('deals.apply_discount');
    expect(await tool.recordAccessTarget?.(scope, { dealId: OPPORTUNITY, discountPercent: 10, reason: 'cliente antigo' }))
      .toEqual({ resource: 'sales', action: 'edit', record: { ownerId: 'vendedor-1' } });
    expect(await tool.recordAccessTargets?.(scope, [
      { dealId: OPPORTUNITY, discountPercent: 10, reason: 'cliente antigo' },
      { dealId: '00000000-0000-4000-8000-0000000000ff', discountPercent: 5, reason: 'inexistente' },
    ])).toEqual([{ resource: 'sales', action: 'edit', record: { ownerId: 'vendedor-1' } }, undefined]);
    expect(records.touched).toEqual([]);
  });

  it('deals.apply_discount aplica no valor, guarda o motivo e grava crm.opportunity.update como agente', async () => {
    const { registry, records, crm, auditStore } = await setup();
    const output = await registry.get('deals.apply_discount').execute(context(), { dealId: OPPORTUNITY, discountPercent: 10, reason: 'cliente antigo' });
    expect(output).toEqual({ id: OPPORTUNITY, discountPercent: 10, updated: true });
    const after = await crm.getOpportunity(scope, OPPORTUNITY);
    expect(after?.valueCents).toBe(11_111);
    expect(after?.notes).toContain('Cliente pediu prazo.');
    expect(after?.notes).toContain('Desconto de 10% aprovado (agente): cliente antigo');
    expect(auditStore.rows).toHaveLength(1);
    expect(auditStore.rows[0]).toMatchObject({ action: 'crm.opportunity.update', resource: 'crm_opportunities', recordId: OPPORTUNITY, actorKind: 'agent', actorId: 'agent-vendas', tenantId: scope.tenantId, companyId: scope.companyId });
    expect(records.touched).toEqual([]);
  });

  it('deals.apply_discount em oportunidade inexistente: 404, nada gravado', async () => {
    const { registry, auditStore } = await setup();
    await expect(registry.get('deals.apply_discount').execute(context(), { dealId: '00000000-0000-4000-8000-0000000000ff', discountPercent: 10, reason: 'cliente antigo' }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_DEAL_NOT_FOUND' });
    expect(auditStore.rows).toEqual([]);
  });

  it('contracts.create_draft grava a minuta como documento do cliente de parties; nunca o recurso contracts', async () => {
    const { registry, records, customer, supplier } = await setup();
    const requester = { ...context(), access: { profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants: [{ resource: 'customers', actions: ['view'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } } satisfies AgentToolContext;
    expect(registry.get('contracts.create_draft').accessTarget).toEqual({ resource: 'documents', action: 'create' });
    const output = await registry.get('contracts.create_draft').execute(requester, { title: 'Contrato de manutenção', customerId: customer.id, content: 'Conteúdo do contrato com mais de vinte caracteres.' });
    expect(output).toMatchObject({ status: 'draft', created: true });
    expect(records.rows).toHaveLength(1);
    expect(records.rows[0]).toMatchObject({ resource: 'documents', kind: 'contract', partyId: customer.id, title: 'Contrato de manutenção', status: 'draft' });
    await expect(registry.get('contracts.create_draft').execute(requester, { title: 'X', customerId: supplier.id, content: 'Conteúdo do contrato com mais de vinte caracteres.' }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_CUSTOMER_NOT_FOUND' });
    await expect(registry.get('contracts.create_draft').execute(requester, { title: 'X', customerId: 'c1', content: 'Conteúdo do contrato com mais de vinte caracteres.' }))
      .rejects.toMatchObject({ code: 'AGENT_TOOL_CUSTOMER_NOT_FOUND' });
    expect(records.touched).not.toContain('contracts');
    expect(records.rows).toHaveLength(1);
  });

  it('sem leitores do domínio novo injetados não cai no recurso antigo', async () => {
    const records = new RecordingRecords();
    const spy = vi.spyOn(records, 'get');
    const app = { billing: { features: { requireFeature: async () => ({}) } }, hasDecorator: () => false } as unknown as FastifyInstance;
    const registry = createBuiltinAgentToolRegistry(app, {} as DatabaseService, { records });
    expect(registry.get('deals.apply_discount').accessTarget).toEqual({ resource: 'sales', action: 'edit' });
    expect(spy).not.toHaveBeenCalled();
  });
});
