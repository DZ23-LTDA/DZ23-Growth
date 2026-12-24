import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AgentToolService, InMemoryAgentExecutionRepository, InMemoryAgentToolRepository } from '../api/src/agent-executions/index.js';
import { createBuiltinAgentToolRegistry } from '../api/src/agent-executions/builtin-agent-tools.js';
import { opportunitiesOverRows } from './helpers/agent-opportunities.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { requireAuthentication } from '../api/src/security/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AgentToolRepository } from '../api/src/agent-executions/index.js';
import type { DatabaseService } from '../api/src/database/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/*
 * F1-FIX18 (auditoria Codex do FIX17):
 *   - item 1: cancelar uma ação da Sofia não recebia o perfil nem conferia o registro; o vendedor
 *     "só os seus" com `sofia.approve` + `sales.edit` cancelava o desconto pendente do negócio do
 *     colega. Agora cancelar decide com o registro (como aprovar), e a rota repassa o perfil;
 *   - item 1 (execução): se o dono do negócio muda entre a aprovação e a execução, a conferência
 *     do `run` nega (403), nada é aplicado e a operação fica `denied` (não presa em `approved`);
 *   - item 2: a lista de operações mostrava a "só os seus" as operações dos colegas (quem pediu,
 *     estado, explicação). Agora "só os seus" vê só as que pediu, e, nas ferramentas que tocam um
 *     registro, só se o registro também é dele (registro sumido: falha fechada).
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const agent = {
  id: '11111111-1111-4111-8111-111111111111', ...scope,
  name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '',
};

function presetAccess(key: 'dono'): EffectiveAccess {
  const preset = PRESET_PROFILES[key];
  return {
    profileId: `preset:${key}`, profileName: preset.name, isOwner: preset.isOwner,
    grants: preset.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

/** Vendedor "só os seus" que também aprova ações da Sofia (o cenário do achado). */
const sellerApprover: EffectiveAccess = {
  profileId: 'p-vendedor-aprovador', profileName: 'Vendedor aprovador', isOwner: false,
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  grants: [
    { resource: 'sofia', actions: ['view', 'create', 'approve'], ownOnly: false },
    { resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly: true },
    { resource: 'tasks', actions: ['view', 'create'], ownOnly: true },
  ],
};

/** Gerente comercial: vê e edita todos os negócios. */
const salesManager: EffectiveAccess = {
  profileId: 'p-gerente', profileName: 'Gerente comercial', isOwner: false,
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  grants: [
    { resource: 'sofia', actions: ['view', 'create', 'approve'], ownOnly: false },
    { resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly: false },
    { resource: 'tasks', actions: ['view', 'create'], ownOnly: false },
  ],
};

type Row = WorkspaceRecordData & { id: string; tenantId: string; companyId: string; resource: WorkspaceRecordResource };

class MemoryRecords {
  readonly rows: Row[] = [];
  async list() { return { items: [], total: 0, page: 1, pageSize: 100 }; }
  async listAll() { return []; }
  async get(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string }) {
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    return row ? { ...row } : undefined;
  }
  /** F1-FIX19 item 1: a lista lê os registros da página em lote. */
  async getMany(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; ids: string[] }) {
    return this.rows.filter((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && input.ids.includes(item.id)).map((row) => ({ ...row }));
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
  async delete(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string }) {
    const index = this.rows.findIndex((item) => item.id === input.id && item.resource === input.resource);
    if (index < 0) return false;
    this.rows.splice(index, 1);
    return true;
  }
}

async function setup(repository: AgentToolRepository = new InMemoryAgentToolRepository()) {
  const records = new MemoryRecords();
  const fakeApp = {
    billing: { features: { requireFeature: async () => ({}) } },
    hasDecorator: (name: string) => name === 'auditTrail',
    auditTrail: new AuditTrailService({ repository: new InMemoryAuditTrailStore(), nodeEnv: 'test' }),
  } as unknown as FastifyInstance;
  const registry = createBuiltinAgentToolRegistry(fakeApp, {} as DatabaseService, { records: records as never, opportunities: opportunitiesOverRows(records) });
  const service = new AgentToolService(repository, new InMemoryAgentExecutionRepository([agent]), registry, 'agent-tools-test-secret-with-more-than-32-characters');
  for (const toolName of ['deals.apply_discount', 'tasks.create']) {
    await service.setGrant({ ...scope, agentId: agent.id, toolName, enabled: true, actorId: 'dono-1', requestId: 'grant' });
  }
  const deal = async (ownerId: string) => String((await records.create({ ...scope, resource: 'deals', data: { title: `Negócio de ${ownerId}`, ownerId, discountPercent: 0 } })).id);
  const ownDeal = await deal('vendedor-1');
  const colleagueDeal = await deal('vendedor-2');
  const discount = (dealId: string, actorId: string, access: EffectiveAccess) => service.request({
    ...scope, agentId: agent.id, toolName: 'deals.apply_discount', payload: { dealId, discountPercent: 10, reason: 'cliente antigo' },
    actorId, requestId: `req-${randomUUID()}`, idempotencyKey: `idem-${randomUUID()}`, access,
  });
  const discountOf = async (id: string) => (await records.get({ ...scope, resource: 'deals', id }))?.discountPercent;
  const statusOf = async (id: string) => (await service.list(scope, { actorId: 'dono-1', access: presetAccess('dono') })).find((operation) => operation.id === id)?.status;
  return { service, records, discount, discountOf, statusOf, ownDeal, colleagueDeal };
}

describe('F1-FIX18 item 1: cancelar decide com o registro (serviço)', () => {
  it('vendedor "só os seus" não cancela o desconto pendente do negócio do colega (403, segue pendente)', async () => {
    const { service, discount, statusOf, colleagueDeal } = await setup();
    const pending = await discount(colleagueDeal, 'vendedor-2', sellerApprover);
    expect(pending.status).toBe('pending_approval');
    await expect(service.cancel(scope, pending.id, 'vendedor-1', 'cancel-1', sellerApprover)).rejects.toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await statusOf(pending.id)).toBe('pending_approval');
  });

  it('cancelar sem perfil de acesso falha fechado (403) e nada muda', async () => {
    const { service, discount, statusOf, ownDeal } = await setup();
    const pending = await discount(ownDeal, 'vendedor-1', sellerApprover);
    await expect(service.cancel(scope, pending.id, 'vendedor-1', 'cancel-1')).rejects.toMatchObject({ statusCode: 403 });
    expect(await statusOf(pending.id)).toBe('pending_approval');
  });

  it('o próprio vendedor cancela o desconto do próprio negócio; o gerente cancela o de qualquer um', async () => {
    const { service, discount, ownDeal, colleagueDeal } = await setup();
    const own = await discount(ownDeal, 'vendedor-1', sellerApprover);
    expect((await service.cancel(scope, own.id, 'vendedor-1', 'cancel-1', sellerApprover)).status).toBe('cancelled');
    const colleague = await discount(colleagueDeal, 'vendedor-2', sellerApprover);
    expect((await service.cancel(scope, colleague.id, 'gerente-1', 'cancel-2', salesManager)).status).toBe('cancelled');
  });
});

describe('F1-FIX18 item 1: troca de dono entre a aprovação e a execução', () => {
  /** F7-C5: a aprovação confere e executa com a operação travada. O repositório devolve o controle ao teste depois da 1ª conferência, antes da trava. */
  function hookedRepository() {
    const inner = new InMemoryAgentToolRepository();
    const hooks: { onLock?: () => void } = {};
    const repository = new Proxy(inner, {
      get(target, property, receiver) {
        if (property === 'withLockedOperation') {
          return async (...args: Parameters<AgentToolRepository['withLockedOperation']>) => {
            hooks.onLock?.();
            return target.withLockedOperation(...args);
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as AgentToolRepository;
    return { inner, hooks, repository };
  }

  it('a conferência com a operação travada nega (403), o desconto não é aplicado, a operação segue pendente para outra pessoa e a negação vai para a trilha', async () => {
    const { inner, hooks, repository } = hookedRepository();
    const { service, records, discount, discountOf, statusOf, ownDeal } = await setup(repository);
    const pending = await discount(ownDeal, 'vendedor-1', sellerApprover);
    hooks.onLock = () => { const row = records.rows.find((item) => item.id === ownDeal); if (row) row.ownerId = 'vendedor-2'; };
    await expect(service.approve(scope, pending.id, 'vendedor-1', 'approve-1', sellerApprover, { authKind: 'sessao', previewHash: pending.previewHash! })).rejects.toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await discountOf(ownDeal)).toBe(0);
    expect(await statusOf(pending.id)).toBe('pending_approval');
    expect(inner.audits.filter((event) => event.operationId === pending.id).map((event) => [event.action, event.outcome, event.errorCode ?? null]))
      .toContainEqual(['tool.denied', 'rejected', 'ACCESS_OWN_ONLY']);
  });

  it('falha ao ler o registro na execução: nada é aplicado, a operação fica failed e a falha vai para a trilha', async () => {
    const { inner, hooks, repository } = hookedRepository();
    const { service, records, discount, discountOf, statusOf, ownDeal } = await setup(repository);
    const pending = await discount(ownDeal, 'vendedor-1', sellerApprover);
    hooks.onLock = () => { records.get = async () => { throw new Error('conexão perdida'); }; };
    await expect(service.approve(scope, pending.id, 'vendedor-1', 'approve-1', sellerApprover, { authKind: 'sessao', previewHash: pending.previewHash! })).rejects.toMatchObject({ code: 'AGENT_TOOL_ACCESS_CHECK_FAILED', statusCode: 503 });
    expect(await statusOf(pending.id)).toBe('failed');
    expect(inner.audits.filter((event) => event.operationId === pending.id).map((event) => [event.action, event.outcome, event.errorCode ?? null]))
      .toContainEqual(['tool.failed', 'failed', 'AGENT_TOOL_ACCESS_CHECK_FAILED']);
    delete (records as { get?: unknown }).get;
    expect(await discountOf(ownDeal)).toBe(0);
  });
});

describe('F1-FIX18 itens 1 e 2: pelas rotas', () => {
  const contexts: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => {
    while (contexts.length) await contexts.pop()!.close();
    vi.restoreAllMocks();
  });

  async function routeSetup() {
    const base = await setup();
    const context = await buildTestApp({}, {
      billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['crm'])),
      agentTools: base.service,
      ...accessTestMemberData(),
    });
    contexts.push(context);
    const profiles: Record<string, EffectiveAccess> = { 'vendedor-1': sellerApprover, 'atendente-1': sellerApprover, 'admin-1': salesManager, 'dono-1': presetAccess('dono') };
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request: FastifyRequest) => profiles[requireAuthentication(request).id]!);
    return { ...base, app: context.app };
  }

  it('POST cancel: a rota repassa o perfil; "só os seus" recebe 403 no do colega e cancela o próprio', async () => {
    const { app, service, discount, statusOf, ownDeal, colleagueDeal } = await routeSetup();
    const cancelSpy = vi.spyOn(service, 'cancel');
    const colleague = await discount(colleagueDeal, 'vendedor-2', salesManager);
    const own = await discount(ownDeal, 'vendedor-1', sellerApprover);

    const denied = await sendAs(app, 'vendedor-1', { method: 'POST', url: `/api/agent-tool-operations/${colleague.id}/cancel` });
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json().error.code).toBe('ACCESS_OWN_ONLY');
    expect(await statusOf(colleague.id)).toBe('pending_approval');
    expect(cancelSpy).toHaveBeenCalledWith(expect.objectContaining(scope), colleague.id, 'vendedor-1', expect.any(String), sellerApprover);

    const cancelled = await sendAs(app, 'vendedor-1', { method: 'POST', url: `/api/agent-tool-operations/${own.id}/cancel` });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json().data.status).toBe('cancelled');

    const byManager = await sendAs(app, 'admin-1', { method: 'POST', url: `/api/agent-tool-operations/${colleague.id}/cancel` });
    expect(byManager.statusCode, byManager.body).toBe(200);
    expect(await statusOf(colleague.id)).toBe('cancelled');
  });

  it('GET operações: "só os seus" vê só as que pediu e cujo registro é dele; o gerente vê todas', async () => {
    const { app, service, records, discount, ownDeal, colleagueDeal } = await routeSetup();
    const listSpy = vi.spyOn(service, 'listPage');
    const colleague = await discount(colleagueDeal, 'vendedor-2', salesManager);
    const own = await discount(ownDeal, 'vendedor-1', sellerApprover);
    // Pedida por ele, mas o negócio passou a ser do colega: some (o registro decide).
    const movedDeal = String((await records.create({ ...scope, resource: 'deals', data: { title: 'Negócio transferido', ownerId: 'vendedor-1', discountPercent: 0 } })).id);
    const moved = await discount(movedDeal, 'vendedor-1', sellerApprover);
    records.rows.find((row) => row.id === movedDeal)!.ownerId = 'vendedor-2';
    // Pedida por ele, mas o negócio foi apagado: some (falha fechada).
    const goneDeal = String((await records.create({ ...scope, resource: 'deals', data: { title: 'Negócio apagado', ownerId: 'vendedor-1', discountPercent: 0 } })).id);
    const gone = await discount(goneDeal, 'vendedor-1', sellerApprover);
    await records.delete({ ...scope, resource: 'deals', id: goneDeal });
    // Ferramenta sem registro: decide quem pediu.
    const colleagueTask = await service.request({ ...scope, agentId: agent.id, toolName: 'tasks.create', payload: { title: 'Ligar para o cliente do colega' }, actorId: 'vendedor-2', requestId: 'req-task-2', idempotencyKey: `idem-${randomUUID()}`, access: salesManager });
    const ownTask = await service.request({ ...scope, agentId: agent.id, toolName: 'tasks.create', payload: { title: 'Ligar para o meu cliente' }, actorId: 'vendedor-1', requestId: 'req-task-1', idempotencyKey: `idem-${randomUUID()}`, access: sellerApprover });

    const seller = await sendAs(app, 'vendedor-1', { method: 'GET', url: '/api/agent-tool-operations' });
    expect(seller.statusCode, seller.body).toBe(200);
    const sellerIds = (seller.json().data as Array<{ id: string }>).map((item) => item.id).sort();
    expect(sellerIds).toEqual([own.id, ownTask.id].sort());
    expect(seller.body).not.toContain('vendedor-2');
    expect(listSpy).toHaveBeenCalledWith(expect.objectContaining(scope), { viewer: { actorId: 'vendedor-1', access: sellerApprover } });

    const manager = await sendAs(app, 'admin-1', { method: 'GET', url: '/api/agent-tool-operations' });
    expect(manager.statusCode, manager.body).toBe(200);
    expect((manager.json().data as Array<{ id: string }>).map((item) => item.id).sort())
      .toEqual([colleague.id, own.id, moved.id, gone.id, colleagueTask.id, ownTask.id].sort());
    // O dono vê tudo.
    const owner = await sendAs(app, 'dono-1', { method: 'GET', url: '/api/agent-tool-operations' });
    expect((owner.json().data as Array<{ id: string }>)).toHaveLength(6);
  });
});
