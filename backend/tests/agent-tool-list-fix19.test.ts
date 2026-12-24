import { randomUUID } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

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
import type { DatabaseService } from '../api/src/database/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/*
 * F1-FIX19 (auditoria Codex do FIX18):
 *   - item 1: a lista de operações não tinha limite e fazia uma leitura de registro por operação
 *     (N+1), até para quem vê tudo; o filtro de estado vinha depois. Agora: página com `limit` e
 *     `cursor` (padrão 50, máximo 100), estado e "só as que pedi" vão para o repositório; quem vê
 *     todos os registros não lê registro nenhum; "só os seus" lê os registros em lote (uma leitura
 *     por tipo de registro, não por operação);
 *   - item 2: com a Sofia "só os seus", aprovar, cancelar e retomar só valem na operação que a
 *     pessoa pediu (ou cujo registro é dela); quem aprova com a Sofia "todos" segue agindo em todas;
 *   - item 3: cancelar com falha ao ler o registro devolve 503 AGENT_TOOL_ACCESS_CHECK_FAILED (não
 *     500 cru), e quem pediu a operação a cancela mesmo se o registro mudou de dono.
 */
const scope = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const agent = {
  id: '11111111-1111-4111-8111-111111111111', ...scope,
  name: 'Sofia', type: 'Operações', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '',
};
const all = { bankAccountIds: 'all', costCenterIds: 'all' } as const;

/** Vendas "só os seus"; a Sofia "todos" (o perfil do achado do FIX18). */
const sellerApprover: EffectiveAccess = {
  profileId: 'p-vendedor-aprovador', profileName: 'Vendedor aprovador', isOwner: false, scopes: all,
  grants: [
    { resource: 'sofia', actions: ['view', 'create', 'approve'], ownOnly: false },
    { resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly: true },
    { resource: 'tasks', actions: ['view', 'create'], ownOnly: false },
    { resource: 'finance_receivables', actions: ['view', 'create'], ownOnly: false },
  ],
};

/** A Sofia "só os seus" (o achado do FIX19 item 2); vendas, tarefas e cobranças "todos". */
const sofiaOwnOnly: EffectiveAccess = {
  profileId: 'p-sofia-propria', profileName: 'Sofia só as próprias', isOwner: false, scopes: all,
  grants: [
    { resource: 'sofia', actions: ['view', 'create', 'approve'], ownOnly: true },
    { resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly: false },
    { resource: 'tasks', actions: ['view', 'create'], ownOnly: false },
    { resource: 'finance_receivables', actions: ['view', 'create'], ownOnly: false },
  ],
};

/** Gerente: vê e aprova tudo, sem ser dono. */
const manager: EffectiveAccess = {
  profileId: 'p-gerente', profileName: 'Gerente', isOwner: false, scopes: all,
  grants: [
    { resource: 'sofia', actions: ['view', 'create', 'approve'], ownOnly: false },
    { resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly: false },
    { resource: 'tasks', actions: ['view', 'create'], ownOnly: false },
    { resource: 'finance_receivables', actions: ['view', 'create'], ownOnly: false },
  ],
};

/** Ator fora do mapa de perfis do mock: nenhuma concessão e nenhum escopo (T-O17-12: nada de `all` aqui). */
const semAcesso: EffectiveAccess = { profileId: 'p-sem-acesso', profileName: 'Sem acesso', isOwner: false, scopes: { bankAccountIds: [], costCenterIds: [] }, grants: [] };

type Row = WorkspaceRecordData & { id: string; tenantId: string; companyId: string; resource: WorkspaceRecordResource };

/** Registros em memória que contam as leituras (uma a uma e em lote). */
class CountingRecords {
  readonly rows: Row[] = [];
  readonly reads = { get: 0, getMany: 0 };
  failCreate = false;
  failReads = false;
  async list() { return { items: [], total: 0, page: 1, pageSize: 100 }; }
  async listAll() { return []; }
  async get(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; id: string }) {
    this.reads.get += 1;
    if (this.failReads) throw new Error('conexão perdida');
    const row = this.rows.find((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    return row ? { ...row } : undefined;
  }
  async getMany(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; ids: string[] }) {
    this.reads.getMany += 1;
    if (this.failReads) throw new Error('conexão perdida');
    return this.rows.filter((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && item.resource === input.resource && input.ids.includes(item.id)).map((row) => ({ ...row }));
  }
  async create(input: { tenantId: string; companyId: string; resource: WorkspaceRecordResource; data: WorkspaceRecordData; afterWrite?: (record: WorkspaceRecordData) => Promise<void> }) {
    if (this.failCreate) throw new Error('banco fora');
    const record: Row = { ...input.data, id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: input.resource };
    await input.afterWrite?.({ ...record });
    this.rows.push(record);
    return { ...record };
  }
  async update() { return undefined; }
  async delete() { return false; }
}

async function setup(now: () => Date = () => new Date()) {
  const records = new CountingRecords();
  const repository = new InMemoryAgentToolRepository();
  const fakeApp = {
    billing: { features: { requireFeature: async () => ({}) } },
    hasDecorator: (name: string) => name === 'auditTrail',
    auditTrail: new AuditTrailService({ repository: new InMemoryAuditTrailStore(), nodeEnv: 'test' }),
  } as unknown as FastifyInstance;
  // F3-C4: a conta a receber vai para o razão; aqui só importa a operação (porta de lançamento em memória).
  const finance = { create: async () => ({ documentId: randomUUID(), installmentId: randomUUID(), replayed: false }) };
  const registry = createBuiltinAgentToolRegistry(fakeApp, {} as DatabaseService, { records: records as never, opportunities: opportunitiesOverRows(records), finance });
  const service = new AgentToolService(repository, new InMemoryAgentExecutionRepository([agent]), registry, 'agent-tools-test-secret-with-more-than-32-characters', now);
  for (const toolName of ['deals.apply_discount', 'tasks.create', 'finance.create_receivable']) {
    await service.setGrant({ ...scope, agentId: agent.id, toolName, enabled: true, actorId: 'dono-1', requestId: 'grant' });
  }
  await service.setLimits({ ...scope, executionsPerHour: 1_000, costUnitsPerHour: 1_000, concurrentTools: 50, actorId: 'dono-1', requestId: 'limits' });
  await service.setLimits({ ...scope, agentId: agent.id, executionsPerHour: 1_000, costUnitsPerHour: 1_000, concurrentTools: 50, actorId: 'dono-1', requestId: 'limits-agent' });
  const deal = async (ownerId: string) => String((await records.create({ ...scope, resource: 'deals', data: { title: `Negócio de ${ownerId}`, ownerId, discountPercent: 0 } })).id);
  const discount = (dealId: string, actorId: string, access: EffectiveAccess) => service.request({
    ...scope, agentId: agent.id, toolName: 'deals.apply_discount', payload: { dealId, discountPercent: 10, reason: 'cliente antigo' },
    actorId, requestId: `req-${randomUUID()}`, idempotencyKey: `idem-${randomUUID()}`, access,
  });
  const receivable = (actorId: string, access: EffectiveAccess) => service.request({
    ...scope, agentId: agent.id, toolName: 'finance.create_receivable',
    payload: { customerId: 'c1', customerName: 'Cliente', amount: 100, dueDate: '2026-12-31', description: 'Mensalidade' },
    actorId, requestId: `req-${randomUUID()}`, idempotencyKey: `idem-${randomUUID()}`, access,
  });
  const task = (actorId: string, access: EffectiveAccess, title = 'Ligar para o cliente') => service.request({
    ...scope, agentId: agent.id, toolName: 'tasks.create', payload: { title },
    actorId, requestId: `req-${randomUUID()}`, idempotencyKey: `idem-${randomUUID()}`, access,
  });
  const statusOf = async (id: string) => (await repository.findOperation(scope, id))?.status;
  return { service, records, repository, deal, discount, receivable, task, statusOf };
}

describe('F1-FIX19 item 1: lista paginada, com o estado no repositório e sem N+1', () => {
  it('página com limite e cursor: percorre tudo sem repetir, na ordem (criação desc, id desc), mesmo no mesmo milissegundo', async () => {
    const fixed = new Date('2026-12-01T10:00:00.000Z');
    const { service, receivable } = await setup(() => fixed);
    const created: string[] = [];
    for (let index = 0; index < 5; index += 1) created.push((await receivable('vendedor-2', manager)).id);
    const seen: string[] = [];
    let cursor: string | undefined;
    const sizes: number[] = [];
    for (let page = 0; page < 5; page += 1) {
      const result = await service.listPage(scope, { limit: 2, ...(cursor ? { cursor } : {}), viewer: { actorId: 'gerente-1', access: manager } });
      sizes.push(result.items.length);
      seen.push(...result.items.map((item) => item.id));
      if (!result.nextCursor) break;
      cursor = result.nextCursor;
    }
    expect(sizes).toEqual([2, 2, 1]);
    expect(seen).toEqual([...created].sort().reverse());
  });

  it('o estado e o limite vão para o repositório (uma consulta por página)', async () => {
    const { service, repository, receivable, task } = await setup();
    await receivable('vendedor-2', manager);
    await task('vendedor-2', manager);
    const spy = vi.spyOn(repository, 'listOperations');
    const page = await service.listPage(scope, { status: 'pending_approval', limit: 3, viewer: { actorId: 'gerente-1', access: manager } });
    expect(page.items.map((item) => item.toolName)).toEqual(['finance.create_receivable']);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining(scope), expect.objectContaining({ status: 'pending_approval', limit: 4 }));
  });

  it('limite padrão 50 e máximo 100', async () => {
    const { service, repository } = await setup();
    const spy = vi.spyOn(repository, 'listOperations');
    await service.listPage(scope, { viewer: { actorId: 'gerente-1', access: manager } });
    await service.listPage(scope, { limit: 5_000, viewer: { actorId: 'gerente-1', access: manager } });
    expect(spy.mock.calls.map(([, query]) => query.limit)).toEqual([51, 101]);
  });

  it('B: sem caminho sem filtro — perfil ausente ou malformado não vê operação nenhuma', async () => {
    const { service, receivable, task } = await setup();
    await receivable('vendedor-2', manager);
    await task('vendedor-2', manager);
    for (const access of [undefined, null, {}, { grants: 'x' }] as unknown as EffectiveAccess[]) {
      expect((await service.listPage(scope, { viewer: { actorId: 'vendedor-2', access } })).items).toEqual([]);
    }
  });

  it('cursor inválido: 400 AGENT_TOOL_CURSOR_INVALID', async () => {
    const { service } = await setup();
    await expect(service.listPage(scope, { cursor: 'nao-e-cursor', viewer: { actorId: 'gerente-1', access: manager } })).rejects.toMatchObject({ code: 'AGENT_TOOL_CURSOR_INVALID', statusCode: 400 });
  });

  it('quem vê todos os registros não lê registro nenhum; "só os seus" lê em lote, uma vez por tipo de registro', async () => {
    const { service, records, repository, deal, discount, task } = await setup();
    const own: string[] = [];
    for (let index = 0; index < 6; index += 1) own.push((await discount(await deal('vendedor-1'), 'vendedor-1', sellerApprover)).id);
    for (let index = 0; index < 6; index += 1) await discount(await deal('vendedor-2'), 'vendedor-2', manager);
    const ownTask = (await task('vendedor-1', sellerApprover)).id;
    const listSpy = vi.spyOn(repository, 'listOperations');

    records.reads.get = 0; records.reads.getMany = 0;
    const managerPage = await service.listPage(scope, { viewer: { actorId: 'gerente-1', access: manager } });
    expect(managerPage.items).toHaveLength(13);
    expect(records.reads).toEqual({ get: 0, getMany: 0 });

    records.reads.get = 0; records.reads.getMany = 0;
    const sellerPage = await service.listPage(scope, { viewer: { actorId: 'vendedor-1', access: sellerApprover } });
    expect(sellerPage.items.map((item) => item.id).sort()).toEqual([...own, ownTask].sort());
    expect(records.reads).toEqual({ get: 0, getMany: 1 });
    expect(listSpy).toHaveBeenCalledTimes(2);
  });

  it('Sofia "só os seus": o filtro de quem pediu vai para o repositório', async () => {
    const { service, repository, task } = await setup();
    const mine = (await task('vendedor-1', sofiaOwnOnly)).id;
    await task('vendedor-2', manager);
    const spy = vi.spyOn(repository, 'listOperations');
    const page = await service.listPage(scope, { viewer: { actorId: 'vendedor-1', access: sofiaOwnOnly } });
    expect(page.items.map((item) => item.id)).toEqual([mine]);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining(scope), expect.objectContaining({ requestedBy: 'vendedor-1' }));
  });

  it('falha ao ler os registros em lote: as operações daquele tipo somem (falha fechada), as outras ficam', async () => {
    const { service, records, deal, discount, task } = await setup();
    await discount(await deal('vendedor-1'), 'vendedor-1', sellerApprover);
    const ownTask = (await task('vendedor-1', sellerApprover)).id;
    records.failReads = true;
    const page = await service.listPage(scope, { viewer: { actorId: 'vendedor-1', access: sellerApprover } });
    expect(page.items.map((item) => item.id)).toEqual([ownTask]);
  });
});

describe('F1-FIX19 item 2: Sofia "só os seus" só age na operação que pediu (serviço)', () => {
  it('aprovar e cancelar a cobrança pedida pelo colega: 403 ACCESS_OWN_ONLY e segue pendente', async () => {
    const { service, receivable, statusOf } = await setup();
    const colleague = await receivable('vendedor-2', manager);
    await expect(service.approve(scope, colleague.id, 'vendedor-1', 'a-1', sofiaOwnOnly, { authKind: 'sessao', previewHash: colleague.previewHash! })).rejects.toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    await expect(service.cancel(scope, colleague.id, 'vendedor-1', 'c-1', sofiaOwnOnly)).rejects.toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await statusOf(colleague.id)).toBe('pending_approval');
  });

  it('a própria operação: cancela; o gerente (Sofia "todos") cancela a de qualquer um', async () => {
    const { service, receivable } = await setup();
    const own = await receivable('vendedor-1', sofiaOwnOnly);
    expect((await service.cancel(scope, own.id, 'vendedor-1', 'c-1', sofiaOwnOnly)).status).toBe('cancelled');
    const colleague = await receivable('vendedor-2', sofiaOwnOnly);
    expect((await service.cancel(scope, colleague.id, 'gerente-1', 'c-2', manager)).status).toBe('cancelled');
  });

  it('retomar a tarefa com falha pedida pelo colega: 403; quem pediu retoma', async () => {
    const { service, records, task, statusOf } = await setup();
    records.failCreate = true;
    const failed = await task('vendedor-2', sofiaOwnOnly).then(() => undefined, (error: unknown) => error);
    expect(failed).toMatchObject({ statusCode: 502 });
    const operation = (await service.listPage(scope, { viewer: { actorId: 'gerente-1', access: manager } })).items[0]!;
    expect(operation.status).toBe('failed');
    records.failCreate = false;
    await expect(service.resume(scope, operation.id, 'vendedor-1', 'r-1', sofiaOwnOnly)).rejects.toMatchObject({ code: 'ACCESS_OWN_ONLY', statusCode: 403 });
    expect(await statusOf(operation.id)).toBe('failed');
    expect((await service.resume(scope, operation.id, 'vendedor-2', 'r-2', sofiaOwnOnly)).status).toBe('completed');
  });

  it('ferramenta com registro: age na operação do colega quando o registro é seu', async () => {
    const { service, deal, discount } = await setup();
    const mine = await deal('vendedor-1');
    const asked = await discount(mine, 'vendedor-2', manager);
    expect((await service.cancel(scope, asked.id, 'vendedor-1', 'c-1', sofiaOwnOnly)).status).toBe('cancelled');
  });
});

describe('F1-FIX19 item 3: cancelar com o registro ilegível ou com dono trocado', () => {
  it('falha ao ler o registro: 503 AGENT_TOOL_ACCESS_CHECK_FAILED, nada muda', async () => {
    const { service, records, deal, discount, statusOf } = await setup();
    const asked = await discount(await deal('vendedor-2'), 'vendedor-2', manager);
    records.failReads = true;
    await expect(service.cancel(scope, asked.id, 'gerente-1', 'c-1', manager)).rejects.toMatchObject({ code: 'AGENT_TOOL_ACCESS_CHECK_FAILED', statusCode: 503 });
    await expect(service.approve(scope, asked.id, 'gerente-1', 'a-1', manager, { authKind: 'sessao', previewHash: asked.previewHash! })).rejects.toMatchObject({ code: 'AGENT_TOOL_ACCESS_CHECK_FAILED', statusCode: 503 });
    expect(await statusOf(asked.id)).toBe('pending_approval');
  });

  it('quem pediu cancela a própria operação mesmo se o negócio passou a ser do colega (e mesmo sem conseguir ler o registro)', async () => {
    const { service, records, deal, discount } = await setup();
    const dealId = await deal('vendedor-1');
    const moved = await discount(dealId, 'vendedor-1', sellerApprover);
    records.rows.find((row) => row.id === dealId)!.ownerId = 'vendedor-2';
    expect((await service.cancel(scope, moved.id, 'vendedor-1', 'c-1', sellerApprover)).status).toBe('cancelled');
    const other = await discount(await deal('vendedor-1'), 'vendedor-1', sellerApprover);
    records.failReads = true;
    expect((await service.cancel(scope, other.id, 'vendedor-1', 'c-2', sellerApprover)).status).toBe('cancelled');
  });
});

describe('F1-FIX19: pelas rotas', () => {
  const contexts: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => {
    while (contexts.length) await contexts.pop()!.close();
    vi.restoreAllMocks();
  });

  async function routeSetup() {
    const base = await setup();
    const context = await buildTestApp({}, {
      billing: cobrancaComPlano('business', ACCESS_TEST_TENANT, ACCESS_TEST_COMPANY),
      moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['crm', 'finance'])),
      agentTools: base.service,
      ...accessTestMemberData(),
    });
    contexts.push(context);
    const profiles: Record<string, EffectiveAccess> = { 'vendedor-1': sofiaOwnOnly, 'atendente-1': sofiaOwnOnly, 'admin-1': manager };
    // T-O16-06: ator fora do mapa falha fechado (sem permissão), nunca vira Gerente por padrão.
    vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request: FastifyRequest) => profiles[requireAuthentication(request).id] ?? semAcesso);
    return { ...base, app: context.app };
  }

  it('GET ?limit=2: data segue lista (o front não muda), meta.nextCursor leva à próxima página', async () => {
    const { app, receivable } = await routeSetup();
    const created: string[] = [];
    for (let index = 0; index < 3; index += 1) created.push((await receivable('vendedor-2', manager)).id);
    const first = await sendAs(app, 'admin-1', { method: 'GET', url: '/api/agent-tool-operations?limit=2' });
    expect(first.statusCode, first.body).toBe(200);
    expect(Array.isArray(first.json().data)).toBe(true);
    expect(first.json().data).toHaveLength(2);
    const nextCursor = first.json().meta.nextCursor as string;
    expect(typeof nextCursor).toBe('string');
    const second = await sendAs(app, 'admin-1', { method: 'GET', url: `/api/agent-tool-operations?limit=2&cursor=${encodeURIComponent(nextCursor)}` });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().data).toHaveLength(1);
    expect(second.json().meta.nextCursor).toBeNull();
    const ids = [...first.json().data, ...second.json().data].map((item: { id: string }) => item.id).sort();
    expect(ids).toEqual([...created].sort());
  });

  it('T-O16-06: ator fora do mapa de acesso falha fechado (sem permissão, 403), nunca vira Gerente por padrão', async () => {
    const { app } = await routeSetup();
    // `contador-1` é membro de teste ativo e não está no mapa de perfis do mock.
    const unmapped = await sendAs(app, 'contador-1', { method: 'GET', url: '/api/agent-tool-operations' });
    expect(unmapped.statusCode, unmapped.body).toBe(403);
    const mapped = await sendAs(app, 'admin-1', { method: 'GET', url: '/api/agent-tool-operations' });
    expect(mapped.statusCode, mapped.body).toBe(200);
  });

  it('GET com limite fora da faixa ou cursor inválido: 400', async () => {
    const { app } = await routeSetup();
    for (const query of ['limit=0', 'limit=101', 'limit=abc', 'cursor=nao-e-cursor']) {
      const response = await sendAs(app, 'admin-1', { method: 'GET', url: `/api/agent-tool-operations?${query}` });
      expect(response.statusCode, `${query}: ${response.body}`).toBe(400);
    }
  });

  it('POST approve/cancel com a Sofia "só os seus" na operação do colega: 403 ACCESS_OWN_ONLY; o gerente aprova', async () => {
    const { app, receivable, statusOf } = await routeSetup();
    const colleague = await receivable('vendedor-2', manager);
    for (const action of ['approve', 'cancel', 'resume'] as const) {
      const denied = await sendAs(app, 'vendedor-1', { method: 'POST', url: `/api/agent-tool-operations/${colleague.id}/${action}` });
      expect(denied.statusCode, `${action}: ${denied.body}`).toBe(403);
      expect(denied.json().error.code).toBe('ACCESS_OWN_ONLY');
    }
    expect(await statusOf(colleague.id)).toBe('pending_approval');
    const own = await receivable('vendedor-1', sofiaOwnOnly);
    const cancelled = await sendAs(app, 'vendedor-1', { method: 'POST', url: `/api/agent-tool-operations/${own.id}/cancel` });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json().data.status).toBe('cancelled');
    const approved = await sendAs(app, 'admin-1', { method: 'POST', url: `/api/agent-tool-operations/${colleague.id}/approve`, payload: { previewHash: colleague.previewHash } });
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json().data.status).toBe('completed');
  });
});
