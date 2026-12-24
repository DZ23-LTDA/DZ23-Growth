import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AgentToolService, InMemoryAgentExecutionRepository, InMemoryAgentToolRepository } from '../api/src/agent-executions/index.js';
import { createBuiltinAgentToolRegistry } from '../api/src/agent-executions/builtin-agent-tools.js';
import { opportunitiesOverRows } from './helpers/agent-opportunities.js';
import { sellerApprover } from './helpers/agent-tool-fixtures.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import type { FastifyInstance } from 'fastify';

/*
 * F1-FIX17 item 2 (auditoria DeepSeek do FIX14-16): `deals.apply_discount` decidia só pela AÇÃO
 * (`sales.edit`) e ignorava "só os seus": o vendedor pedia (e outro vendedor aprovava) desconto no
 * negócio de um colega. Agora a ferramenta que toca um registro existente decide COM o registro
 * (dono, conta, centro de custo), pelo mesmo decideAccess das telas, ao pedir E ao executar
 * (aprovação/retomada), com o perfil de quem pede/aprova. Sem perfil: falha fechada (403).
 */
const scope = { tenantId: 'tenant-fix17', companyId: 'company-fix17' };
const agent = {
  id: '11111111-1111-4111-8111-111111111111', ...scope,
  name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '',
};

function presetAccess(key: PresetProfileKey): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

type Row = WorkspaceRecordData & { id: string; tenantId: string; companyId: string; resource: WorkspaceRecordResource };

class MemoryRecords {
  readonly rows: Row[] = [];
  async list() { return { items: [], total: 0, page: 1, pageSize: 100 }; }
  async listAll() { return []; }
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
  async delete() { return false; }
}

async function setup() {
  const records = new MemoryRecords();
  const app = {
    billing: { features: { requireFeature: async () => ({}) } },
    hasDecorator: (name: string) => name === 'auditTrail',
    auditTrail: new AuditTrailService({ repository: new InMemoryAuditTrailStore(), nodeEnv: 'test' }),
  } as unknown as FastifyInstance;
  const registry = createBuiltinAgentToolRegistry(app, {} as DatabaseService, { records: records as never, opportunities: opportunitiesOverRows(records) });
  const service = new AgentToolService(new InMemoryAgentToolRepository(), new InMemoryAgentExecutionRepository([agent]), registry, 'agent-tools-test-secret-with-more-than-32-characters');
  await service.setGrant({ ...scope, agentId: agent.id, toolName: 'deals.apply_discount', enabled: true, actorId: 'dono-1', requestId: 'grant' });
  const ownDeal = await records.create({ ...scope, resource: 'deals', data: { title: 'Negócio do vendedor 1', ownerId: 'vendedor-1', discountPercent: 0 } });
  const colleagueDeal = await records.create({ ...scope, resource: 'deals', data: { title: 'Negócio do colega', ownerId: 'vendedor-2', discountPercent: 0 } });
  const request = (dealId: string, actorId: string, access?: EffectiveAccess) => service.request({
    ...scope, agentId: agent.id, toolName: 'deals.apply_discount', payload: { dealId, discountPercent: 10, reason: 'cliente antigo' },
    actorId, requestId: `req-${randomUUID()}`, idempotencyKey: `idem-${randomUUID()}`, ...(access ? { access } : {}),
  });
  const discountOf = async (id: string) => (await records.get({ ...scope, resource: 'deals', id }))?.discountPercent;
  return { service, request, discountOf, ownDeal: String(ownDeal.id), colleagueDeal: String(colleagueDeal.id) };
}

describe('F1-FIX17 item 2: ferramenta de agente que toca registro decide com o registro', () => {
  it('vendedor "só os seus" não pede desconto no negócio do colega (403 ACCESS_OWN_ONLY, nada criado)', async () => {
    const { service, request, discountOf, colleagueDeal } = await setup();
    await expect(request(colleagueDeal, 'vendedor-1', presetAccess('vendedor'))).rejects.toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await service.list(scope, { actorId: 'dono-1', access: presetAccess('dono') })).toEqual([]);
    expect(await discountOf(colleagueDeal)).toBe(0);
  });

  it('pedido sem perfil de acesso falha fechado (403), sem criar operação', async () => {
    const { service, request, ownDeal } = await setup();
    await expect(request(ownDeal, 'vendedor-1')).rejects.toMatchObject({ statusCode: 403 });
    expect(await service.list(scope, { actorId: 'dono-1', access: presetAccess('dono') })).toEqual([]);
  });

  it('no próprio negócio o pedido fica aguardando aprovação; outro vendedor não aprova (403) e nada muda', async () => {
    const { service, request, discountOf, ownDeal } = await setup();
    const pending = await request(ownDeal, 'vendedor-1', presetAccess('vendedor'));
    expect(pending.status).toBe('pending_approval');
    await expect(service.approve(scope, pending.id, 'vendedor-3', 'approve-1', sellerApprover, { authKind: 'sessao', previewHash: pending.previewHash! })).rejects.toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await discountOf(ownDeal)).toBe(0);
    expect((await service.list(scope, { actorId: 'dono-1', access: presetAccess('dono') }))[0]?.status).toBe('pending_approval');
  });

  it('aprovação sem perfil de acesso falha fechada (403) e nada muda', async () => {
    const { service, request, discountOf, ownDeal } = await setup();
    const pending = await request(ownDeal, 'vendedor-1', presetAccess('vendedor'));
    await expect(service.approve(scope, pending.id, 'dono-1', 'approve-1')).rejects.toMatchObject({ statusCode: 403 });
    expect(await discountOf(ownDeal)).toBe(0);
  });

  it('o dono aprova e o desconto é aplicado', async () => {
    const { service, request, discountOf, ownDeal } = await setup();
    const pending = await request(ownDeal, 'vendedor-1', presetAccess('vendedor'));
    const completed = await service.approve(scope, pending.id, 'dono-1', 'approve-1', presetAccess('dono'), { authKind: 'sessao', previewHash: pending.previewHash! });
    expect(completed.status).toBe('completed');
    expect(await discountOf(ownDeal)).toBe(10);
  });
});
