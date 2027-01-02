import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { filterByAccess, requireAccess } from '../api/src/access-control/require-access.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerPublicDashboardRoutes } from '../api/src/plugins/public-dashboard.js';
import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { FinanceLedgerService, InMemoryFinancePartyReader, inMemoryFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultBankAccountId, defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import type { FinanceReadBackend } from '../api/src/finance/finance-read-backend.js';
import {
  handleCreateWorkspaceRecord,
  handleDeleteWorkspaceRecord,
  handleGetWorkspaceRecord,
  handleListWorkspaceRecords,
  handleUpdateWorkspaceRecord,
} from '../api/src/routes/workspace-records/index.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessGrant, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type {
  WorkspaceRecordData,
  WorkspaceRecordListInput,
  WorkspaceRecordListResult,
  WorkspaceRecordResource,
} from '../api/src/workspace-records/index.js';
import '../api/src/plugins/auth.js';

/*
 * F1-C3: permissões finas aplicadas nos registros (handlers de workspace-records), sem banco.
 * O RBAC grosso (workspace:data:*) continua antes; por cima, o perfil de acesso da empresa:
 *   - excluir sem `delete` → 403 ACCESS_ACTION_DENIED;
 *   - lista e total filtrados pelo alcance do perfil (risco 2: nem no total);
 *   - registro sem dono diante de perfil "só os seus": não aparece e nega, sem 500 (risco 3);
 *   - PATCH que move o registro para fora do alcance → 403 (confere o anterior E o novo);
 *   - quem só mexe nos próprios só vê/edita os seus (ownOnly) e o dono do registro novo é ele;
 *   - F3-C5: o financeiro antigo (finance, finance-cost-centers) responde 410 nas rotas genéricas — os
 *     casos que usavam o lançamento antigo como exemplo (conta, centro, direção) agora usam tarefas, agenda
 *     e compras; o escopo de conta e centro de custo é provado na API de títulos do razão (B5/H2);
 *   - membro sem perfil gravado usa o perfil pronto do papel;
 *   - `?companyId=` de outra empresa do mesmo inquilino → 403 (risco 1, diretriz da dona);
 *   - Início (dashboard): totais só com os lançamentos que o perfil enxerga (risco 2).
 * A mesma coisa no Postgres real está em workspace-records-access.integration.test.ts.
 */

const tenant = 'tenant-c3';
const companyA = 'company-a';
const companyB = 'company-b';
const scopeA = { tenantId: tenant, companyId: companyA };

type TestActor = { id: string; companyRole: string; tenantRole: string };

const actors: Record<string, TestActor> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator' },
  vendedor2: { id: 'user-vendedor-2', companyRole: 'operator', tenantRole: 'operator' },
  financeiroBa1: { id: 'user-fin-ba1', companyRole: 'operator', tenantRole: 'operator' },
  financeiroCc1: { id: 'user-fin-cc1', companyRole: 'operator', tenantRole: 'operator' },
  semPerfil: { id: 'user-sem-perfil', companyRole: 'operator', tenantRole: 'operator' },
  configSoEdita: { id: 'user-config-so-edita', companyRole: 'operator', tenantRole: 'operator' },
  // F2-I3: oportunidades (deals) saíram de workspace_records; o "só os seus" é provado com tarefas.
  tarefasProprias: { id: 'user-tarefas-proprias', companyRole: 'operator', tenantRole: 'operator' },
  tarefasProprias2: { id: 'user-tarefas-proprias-2', companyRole: 'operator', tenantRole: 'operator' },
  // F3-C5: a agenda "só a sua" no lugar do financeiro restrito a um centro de custo.
  agendaPropria: { id: 'user-agenda-propria', companyRole: 'operator', tenantRole: 'operator' },
  agendaPropria2: { id: 'user-agenda-propria-2', companyRole: 'operator', tenantRole: 'operator' },
};

class MemoryWorkspaceRecords {
  readonly rows: Array<WorkspaceRecordData & { id: string; resource: WorkspaceRecordResource; companyId: string }> = [];
  listCalls = 0;
  listAllCalls = 0;

  seed(resource: WorkspaceRecordResource, data: WorkspaceRecordData, companyId = companyA): string {
    const id = typeof data.id === 'string' ? data.id : randomUUID();
    this.rows.push({ ...data, id, resource, tenantId: tenant, companyId });
    return id;
  }

  private visible(input: { companyId: string; resource: WorkspaceRecordResource }) {
    return this.rows.filter((row) => row.companyId === input.companyId && row.resource === input.resource);
  }

  async list(input: WorkspaceRecordListInput): Promise<WorkspaceRecordListResult> {
    this.listCalls += 1;
    const rows = this.visible(input);
    const offset = (input.page - 1) * input.pageSize;
    return { items: rows.slice(offset, offset + input.pageSize).map((row) => ({ ...row })), total: rows.length, page: input.page, pageSize: input.pageSize };
  }

  async listAll(input: { companyId: string; resource: WorkspaceRecordResource }): Promise<WorkspaceRecordData[]> {
    this.listAllCalls += 1;
    return this.visible(input).map((row) => ({ ...row }));
  }

  async get(input: { companyId: string; resource: WorkspaceRecordResource; id: string }): Promise<WorkspaceRecordData | undefined> {
    const row = this.visible(input).find((item) => item.id === input.id);
    return row ? { ...row } : undefined;
  }

  async create(input: { companyId: string; resource: WorkspaceRecordResource; data: WorkspaceRecordData }): Promise<WorkspaceRecordData> {
    const id = this.seed(input.resource, input.data, input.companyId);
    return { ...this.rows.find((row) => row.id === id)! };
  }

  async update(input: { companyId: string; resource: WorkspaceRecordResource; id: string; data: WorkspaceRecordData }): Promise<WorkspaceRecordData | undefined> {
    const row = this.visible(input).find((item) => item.id === input.id);
    if (!row) return undefined;
    Object.assign(row, input.data);
    return { ...row };
  }

  async delete(input: { companyId: string; resource: WorkspaceRecordResource; id: string }): Promise<boolean> {
    const index = this.rows.findIndex((row) => row.companyId === input.companyId && row.resource === input.resource && row.id === input.id);
    if (index < 0) return false;
    this.rows.splice(index, 1);
    return true;
  }
}

type Fixture = {
  app: FastifyInstance;
  records: MemoryWorkspaceRecords;
  access: InMemoryAccessRepository;
  presets: Record<PresetProfileKey, string>;
};

const config = ConfigService.fromEnv(validEnv());
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

const financeAll: AccessGrant[] = [
  { resource: 'finance_receivables', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false },
  { resource: 'finance_payables', actions: ['view', 'create', 'edit', 'delete', 'approve'], ownOnly: false },
  { resource: 'bank_accounts', actions: ['view'], ownOnly: false },
];

async function buildFixture(options: { requireFeature?: (...args: unknown[]) => Promise<unknown>; assertEnabled?: (...args: unknown[]) => Promise<unknown>; finance?: FinanceReadBackend<unknown>; config?: ConfigService } = {}): Promise<Fixture> {
  const records = new MemoryWorkspaceRecords();
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  access.seedPresets({ tenantId: tenant, companyId: companyB });
  // F3-C4: 'ba1' nos registros antigos; LEDGER_BA1 é a mesma conta no razão (o Início lê o razão).
  const ba1Profile = access.addProfile(scopeA, { name: 'Financeiro da conta 1', grants: financeAll, scopes: { bankAccountIds: ['ba1', LEDGER_BA1], costCenterIds: 'all' } });
  const cc1Profile = access.addProfile(scopeA, { name: 'Financeiro do centro 1', grants: financeAll, scopes: { bankAccountIds: 'all', costCenterIds: ['cc1'] } });
  access.addMember(scopeA, { userId: actors.dono!.id, companyRole: 'company_owner', tenantRole: 'tenant_owner', accessProfileId: presets.dono });
  access.addMember(scopeA, { userId: actors.vendedor!.id, companyRole: 'operator', accessProfileId: presets.vendedor });
  access.addMember(scopeA, { userId: actors.vendedor2!.id, companyRole: 'operator', accessProfileId: presets.vendedor });
  access.addMember(scopeA, { userId: actors.financeiroBa1!.id, companyRole: 'operator', accessProfileId: ba1Profile });
  access.addMember(scopeA, { userId: actors.financeiroCc1!.id, companyRole: 'operator', accessProfileId: cc1Profile });
  access.addMember(scopeA, { userId: actors.semPerfil!.id, companyRole: 'operator', accessProfileId: null });
  const settingsEditOnly = access.addProfile(scopeA, { name: 'Edita configurações sem ver', grants: [{ resource: 'settings', actions: ['edit'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
  access.addMember(scopeA, { userId: actors.configSoEdita!.id, companyRole: 'operator', accessProfileId: settingsEditOnly });
  const tasksOwnOnly = access.addProfile(scopeA, { name: 'Tarefas só as suas', grants: [{ resource: 'tasks', actions: ['view', 'create', 'edit'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
  access.addMember(scopeA, { userId: actors.tarefasProprias!.id, companyRole: 'operator', accessProfileId: tasksOwnOnly });
  access.addMember(scopeA, { userId: actors.tarefasProprias2!.id, companyRole: 'operator', accessProfileId: tasksOwnOnly });
  const calendarOwnOnly = access.addProfile(scopeA, { name: 'Agenda só a sua', grants: [{ resource: 'calendar', actions: ['view', 'create', 'edit'], ownOnly: true }], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
  access.addMember(scopeA, { userId: actors.agendaPropria!.id, companyRole: 'operator', accessProfileId: calendarOwnOnly });
  access.addMember(scopeA, { userId: actors.agendaPropria2!.id, companyRole: 'operator', accessProfileId: calendarOwnOnly });

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('workspaceRecords', records as unknown as FastifyInstance['workspaceRecords']);
  app.decorate('workspaceModuleAccess', { assertEnabled: options.assertEnabled ?? (async () => undefined), assertStateTransition: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
  app.decorate('automation', { executeEvent: async () => undefined } as unknown as FastifyInstance['automation']);
  app.decorate('billing', { features: { requireFeature: options.requireFeature ?? (async () => ({})) } } as unknown as FastifyInstance['billing']);
  app.decorate('access', new AccessService(access));
  app.decorate('config', options.config ?? config);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: companyA, companyIds: [companyA, companyB] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [companyA, companyB],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  // F2-I3: contacts e deals saíram de workspace_records (410); tarefas no lugar, mesmas regras.
  // F3-C5: finance e finance-cost-centers também (410); agenda e compras entram como exemplos.
  for (const resource of ['tasks', 'calendar', 'purchases', 'finance', 'finance-cost-centers', 'modules'] as const) {
    app.get(`/api/${resource}`, async (request) => handleListWorkspaceRecords(request, app, resource));
    app.get(`/api/${resource}/:id`, async (request) => handleGetWorkspaceRecord(request, app, resource));
    app.post(`/api/${resource}`, async (request) => handleCreateWorkspaceRecord(request, app, resource));
    app.patch(`/api/${resource}/:id`, async (request) => handleUpdateWorkspaceRecord(request, app, resource));
    app.delete(`/api/${resource}/:id`, async (request) => handleDeleteWorkspaceRecord(request, app, resource));
  }
  await registerPublicDashboardRoutes(app, config, options.finance ? { finance: options.finance } : {});
  await app.ready();
  return { app, records, access, presets };
}

async function call(app: FastifyInstance, actor: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) {
  const response = await app.inject({ method, url, headers: { 'x-test-actor': actor }, ...(payload ? { payload } : {}) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
  return { status: response.statusCode, body: response.json() as { data: any; error: { code: string; message: string } | null } };
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const LEDGER_BA1 = uuid(901);
const LEDGER_BA2 = uuid(902);

/**
 * F3-C4: o financeiro do Início vem do razão. Três títulos a receber pagos em 10/11/2026: 100,00 na conta 1,
 * 200,00 na conta 2 e 500,00 no caixa da empresa.
 */
async function ledgerWithReceipts(): Promise<FinanceReadBackend<unknown>> {
  const now = () => new Date('2026-11-01T12:00:00.000Z');
  const accountIds = [LEDGER_BA1, LEDGER_BA2];
  const setup = new InMemoryFinanceSetupRepository({ now, newId: () => accountIds.shift() ?? randomUUID() });
  await setup.provisionDefaults(scopeA);
  for (const name of ['Conta 1', 'Conta 2']) await setup.saveBankAccount(undefined, scopeA, { name, kind: 'corrente', openingDate: '2026-01-01' }, 'dono');
  const ledger = new InMemoryFinanceLedgerRepository({ setup, now });
  const service = new FinanceLedgerService(inMemoryFinanceLedgerDeps({ ledger, setup, parties: new InMemoryFinancePartyReader(), now, audit: async () => undefined }));
  for (const [reais, account] of [[100, LEDGER_BA1], [200, LEDGER_BA2], [500, defaultBankAccountId(scopeA)]] as const) {
    await service.createDocument(undefined, { actorId: 'dono', access: 'system', via: 'api' }, scopeA, {
      direction: 'receber', description: `Lançamento ${reais}`, competenceDate: '2026-11-01', origin: 'manual', ownerId: actors.dono!.id,
      allocations: [{ categoryId: defaultCategoryId(scopeA, 'servicos'), amountCents: reais * 100 }],
      installments: [{ dueDate: '2026-11-10', amountCents: reais * 100 }], idempotencyKey: `inicio-${reais}`,
      settleNow: { paidOn: '2026-11-10', bankAccountId: account, method: 'pix' },
    });
  }
  return { ledger, transaction: (_scope, work) => work(undefined) };
}

function financeEntry(id: number, bankAccountId: string | undefined, extra: Record<string, unknown> = {}): WorkspaceRecordData {
  return {
    id: uuid(id),
    description: `Lançamento ${id}`,
    customer: 'Cliente',
    amount: 100 * id,
    direction: 'receber',
    status: 'paga',
    dueAt: '2026-11-10T12:00:00.000Z',
    paidAt: '2026-11-10T12:00:00.000Z',
    ...(bankAccountId ? { bankAccountId } : {}),
    ...extra,
  };
}

describe('F1-C3: ação exigida por operação', () => {
  it('vendedor DELETE /api/tasks/:id → 403 ACCESS_ACTION_DENIED com mensagem clara e nada apagado', async () => {
    const { app, records } = await buildFixture();
    const id = records.seed('tasks', { name: 'Maria' });
    const response = await call(app, 'vendedor', 'DELETE', `/api/tasks/${id}`);
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect(response.body.error?.message).toBe('Você não tem permissão para excluir tarefas.');
    expect(records.rows.some((row) => row.id === id)).toBe(true);
    // Editar tarefa o vendedor pode.
    expect((await call(app, 'vendedor', 'PATCH', `/api/tasks/${id}`, { name: 'Maria Silva' })).status).toBe(200);
  });

  it('sem `view` no recurso: lista e detalhe negados (403), não lista vazia', async () => {
    const { app, records } = await buildFixture();
    // F3-C5: o exemplo era o financeiro antigo; agora compras (o atendente — semPerfil → operator — não tem).
    const id = records.seed('purchases', { title: 'Compra 1', ownerId: actors.dono!.id });
    const list = await call(app, 'semPerfil', 'GET', '/api/purchases');
    expect(list.status).toBe(403);
    expect(list.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect((await call(app, 'semPerfil', 'GET', `/api/purchases/${id}`)).status).toBe(404);
    // Quem só vê as próprias tarefas lista, mas não recebe a de outra pessoa (nem o detalhe dela).
    const other = records.seed('tasks', { title: 'Do colega', ownerId: actors.tarefasProprias2!.id });
    const own = await call(app, 'tarefasProprias', 'GET', '/api/tasks');
    expect(own.status).toBe(200);
    expect(JSON.stringify(own.body)).not.toContain(other);
    expect((await call(app, 'tarefasProprias', 'GET', `/api/tasks/${other}`)).status).toBe(404);
  });

  it('dono passa em tudo', async () => {
    const { app, records } = await buildFixture();
    const id = records.seed('tasks', { title: 'Sem dono' });
    expect((await call(app, 'dono', 'GET', `/api/tasks/${id}`)).status).toBe(200);
    expect((await call(app, 'dono', 'DELETE', `/api/tasks/${id}`)).status).toBe(200);
  });
});

describe('F1-C3: lista filtra pelo alcance do perfil (risco 2)', () => {
  // F3-C5: o exemplo era o financeiro antigo restrito à conta ba1; agora tarefas "só as suas".
  it('perfil "só as suas" recebe só as dele, e o total conta só essas', async () => {
    const { app, records } = await buildFixture();
    records.seed('tasks', { id: uuid(1), title: 'Minha 1', ownerId: actors.tarefasProprias!.id });
    records.seed('tasks', { id: uuid(2), title: 'Do colega', ownerId: actors.tarefasProprias2!.id });
    records.seed('tasks', { id: uuid(3), title: 'Minha 3', ownerId: actors.tarefasProprias!.id });
    records.seed('tasks', { id: uuid(4), title: 'Sem dono' });
    const response = await call(app, 'tarefasProprias', 'GET', '/api/tasks');
    expect(response.status).toBe(200);
    expect(response.body.data.items.map((item: WorkspaceRecordData) => item.id).sort()).toEqual([uuid(1), uuid(3)]);
    expect(response.body.data.total).toBe(2);
  });

  it('paginação depois do filtro: página 2 de tamanho 1 traz o segundo visível e o total é 2', async () => {
    const { app, records } = await buildFixture();
    records.seed('tasks', { id: uuid(1), title: 'Do colega 1', ownerId: actors.tarefasProprias2!.id });
    records.seed('tasks', { id: uuid(2), title: 'Minha 2', ownerId: actors.tarefasProprias!.id });
    records.seed('tasks', { id: uuid(3), title: 'Do colega 3', ownerId: actors.tarefasProprias2!.id });
    records.seed('tasks', { id: uuid(4), title: 'Minha 4', ownerId: actors.tarefasProprias!.id });
    const page2 = await call(app, 'tarefasProprias', 'GET', '/api/tasks?page=2&pageSize=1');
    expect(page2.status).toBe(200);
    expect(page2.body.data.items.map((item: WorkspaceRecordData) => item.id)).toEqual([uuid(4)]);
    expect(page2.body.data.total).toBe(2);
    expect(page2.body.data.page).toBe(2);
  });

  // F3-C5: o exemplo era o financeiro restrito ao centro cc1; agora a agenda "só a sua".
  it('agenda "só a sua" vê só os compromissos dela', async () => {
    const { app, records } = await buildFixture();
    records.seed('calendar', { id: uuid(1), title: 'Meu', ownerId: actors.agendaPropria!.id });
    records.seed('calendar', { id: uuid(2), title: 'Do colega', ownerId: actors.agendaPropria2!.id });
    records.seed('calendar', { id: uuid(3), title: 'Sem dono' });
    const response = await call(app, 'agendaPropria', 'GET', '/api/calendar');
    expect(response.body.data.items.map((item: WorkspaceRecordData) => item.id)).toEqual([uuid(1)]);
    expect(response.body.data.total).toBe(1);
  });

  it('perfil sem restrição usa a paginação do banco (sem carregar tudo)', async () => {
    const { app, records } = await buildFixture();
    records.seed('tasks', { title: 'Qualquer' });
    await call(app, 'dono', 'GET', '/api/tasks');
    expect(records.listCalls).toBe(1);
    expect(records.listAllCalls).toBe(0);
  });
});

describe('F1-C3: registro sem dono diante de perfil "só os seus" (risco 3)', () => {
  // F3-C5: o exemplo era o lançamento antigo sem conta diante de perfil com escopo de conta.
  it('tarefa antiga sem dono: some da lista e o detalhe nega com 404, nunca 500', async () => {
    const { app, records } = await buildFixture();
    const legacy = records.seed('tasks', { title: 'Tarefa 9 antiga' });
    const list = await call(app, 'tarefasProprias', 'GET', '/api/tasks');
    expect(list.status).toBe(200);
    expect(list.body.data.items).toEqual([]);
    expect(list.body.data.total).toBe(0);
    const detail = await call(app, 'tarefasProprias', 'GET', `/api/tasks/${legacy}`);
    expect(detail.status).toBe(404);
    expect(detail.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect(JSON.stringify(detail.body)).not.toContain('Tarefa 9 antiga');
    expect((await call(app, 'tarefasProprias', 'PATCH', `/api/tasks/${legacy}`, { title: 'x' })).status).toBe(404);
    // Este perfil não exclui tarefa nenhuma: 403 antes de ler, exista ela ou não.
    expect((await call(app, 'tarefasProprias', 'DELETE', `/api/tasks/${legacy}`)).status).toBe(403);
  });
});

describe('F1-C3: criar e editar não saem do alcance', () => {
  // F3-C5: o exemplo era mudar a conta do lançamento antigo (ba1 → ba2); agora passar a tarefa ao colega.
  it('PATCH que passa a tarefa para o colega → 403 e o registro não muda', async () => {
    const { app, records } = await buildFixture();
    const id = records.seed('tasks', { title: 'Minha', ownerId: actors.tarefasProprias!.id });
    const moved = await call(app, 'tarefasProprias', 'PATCH', `/api/tasks/${id}`, { ownerId: actors.tarefasProprias2!.id });
    expect(moved.status).toBe(403);
    expect(moved.body.error?.code).toBe('ACCESS_OWN_ONLY');
    expect(records.rows.find((row) => row.id === id)?.ownerId).toBe(actors.tarefasProprias!.id);
    expect((await call(app, 'tarefasProprias', 'PATCH', `/api/tasks/${id}`, { title: 'Ajustada' })).status).toBe(200);
  });

  // F3-C5: a direção do lançamento antigo decidia o recurso de acesso (a receber/a pagar); o recurso acabou e
  // a rota responde 410 a todos, antes de olhar o corpo ou o perfil.
  it('F3-C5: PATCH no financeiro antigo (mesmo trocando a direção) → 410 RESOURCE_MOVED, sem tocar o registro', async () => {
    const { app, records } = await buildFixture();
    const id = records.seed('finance', financeEntry(1, 'ba1'));
    for (const actor of ['semPerfil', 'financeiroBa1', 'dono']) {
      const response = await call(app, actor, 'PATCH', `/api/finance/${id}`, { direction: 'pagar' });
      expect(response.status, actor).toBe(410);
      expect(response.body.error?.code, actor).toBe('RESOURCE_MOVED');
    }
    expect(records.rows.find((row) => row.id === id)?.direction).toBe('receber');
  });

  // F3-C5: o exemplo era criar lançamento fora/dentro da conta do perfil; agora criar sem/com a ação.
  it('POST sem a ação de criar → 403; com ela → 200', async () => {
    const { app, records } = await buildFixture();
    const base = { title: 'Ligar para o cliente', status: 'aberta' };
    const denied = await call(app, 'configSoEdita', 'POST', '/api/tasks', base);
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect((await call(app, 'semPerfil', 'POST', '/api/purchases', { title: 'Compra' })).status).toBe(403);
    expect((await call(app, 'vendedor', 'POST', '/api/tasks', base)).status).toBe(200);
    expect(records.rows.filter((row) => row.resource === 'tasks')).toHaveLength(1);
  });
});

describe('F1-C3: vendedor só com as próprias vendas (ownOnly)', () => {
  it('lista só as tarefas dele (perfil com tarefas "só as suas"); o dono do registro novo é sempre quem criou', async () => {
    const { app, records } = await buildFixture();
    records.seed('tasks', { id: uuid(1), title: 'Minha', ownerId: actors.tarefasProprias!.id });
    records.seed('tasks', { id: uuid(2), title: 'Do colega', ownerId: actors.tarefasProprias2!.id });
    records.seed('tasks', { id: uuid(3), title: 'Antiga sem dono' });
    const list = await call(app, 'tarefasProprias', 'GET', '/api/tasks');
    expect(list.body.data.items.map((item: WorkspaceRecordData) => item.id)).toEqual([uuid(1)]);
    expect(list.body.data.total).toBe(1);

    const created = await call(app, 'tarefasProprias', 'POST', '/api/tasks', { title: 'Nova', ownerId: actors.tarefasProprias2!.id });
    expect(created.status).toBe(200);
    expect(created.body.data.ownerId).toBe(actors.tarefasProprias!.id);
  });

  it('editar a do colega → 404, como inexistente; a própria → 200; passar a própria para o colega → 404', async () => {
    const { app, records } = await buildFixture();
    const mine = records.seed('tasks', { title: 'Minha', ownerId: actors.tarefasProprias!.id });
    const other = records.seed('tasks', { title: 'Do colega', ownerId: actors.tarefasProprias2!.id });
    const denied = await call(app, 'tarefasProprias', 'PATCH', `/api/tasks/${other}`, { title: 'Roubada' });
    expect(denied.status).toBe(404);
    expect(denied.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect((await call(app, 'tarefasProprias', 'GET', `/api/tasks/${other}`)).status).toBe(404);
    expect((await call(app, 'tarefasProprias', 'PATCH', `/api/tasks/${mine}`, { title: 'Minha editada' })).status).toBe(200);
    expect((await call(app, 'tarefasProprias', 'PATCH', `/api/tasks/${mine}`, { ownerId: actors.tarefasProprias2!.id })).status).toBe(403);
  });
});

describe('F1-C3: catálogo do financeiro e membro sem perfil', () => {
  // F3-C5: o catálogo antigo (ler com finance_payables, gravar com settings.edit) acabou; os centros de custo
  // vivem em /api/finance/cost-centers (B4). A rota antiga responde 410 a todos, inclusive ao dono.
  it('F3-C5: centro de custo antigo → 410 RESOURCE_MOVED para quem lia e para quem gravava', async () => {
    const { app, records } = await buildFixture();
    for (const actor of ['financeiroBa1', 'dono']) {
      const read = await call(app, actor, 'GET', '/api/finance-cost-centers');
      expect(read.status, actor).toBe(410);
      expect(read.body.error?.code, actor).toBe('RESOURCE_MOVED');
      const write = await call(app, actor, 'POST', '/api/finance-cost-centers', { name: 'Loja' });
      expect(write.status, actor).toBe(410);
    }
    expect(records.rows.filter((row) => row.resource === 'finance-cost-centers')).toHaveLength(0);
  });

  it('membro sem access_profile_id usa o perfil pronto do papel (operator → atendente)', async () => {
    const { app, records } = await buildFixture();
    const contact = records.seed('tasks', { name: 'Ana' });
    records.seed('purchases', { title: 'Compra 1' });
    expect((await call(app, 'semPerfil', 'GET', `/api/tasks/${contact}`)).status).toBe(200);
    expect((await call(app, 'semPerfil', 'GET', '/api/purchases')).status).toBe(403);
    expect((await call(app, 'semPerfil', 'DELETE', `/api/tasks/${contact}`)).status).toBe(403);
  });
});

describe('F1-FIX11: quais módulos a empresa ligou é leitura de todo membro ativo', () => {
  function seedModules(records: MemoryWorkspaceRecords) {
    const calendar = records.seed('modules', { recordType: 'module_state', moduleId: 'calendar', enabled: false, settings: { segredo: 'x' } });
    const inventory = records.seed('modules', { recordType: 'module_state', moduleId: 'inventory', enabled: true, settings: {} });
    records.seed('modules', { recordType: 'workspace_layout', layout: { pinned: ['finance'] } });
    return { calendar, inventory };
  }

  it('perfis sem configurações (vendedor, financeiro, atendente) leem só o estado de cada módulo', async () => {
    const { app, records } = await buildFixture();
    const ids = seedModules(records);
    for (const actor of ['vendedor', 'financeiroBa1', 'semPerfil']) {
      const response = await call(app, actor, 'GET', '/api/modules');
      expect(response.status, actor).toBe(200);
      expect(response.body.data.total, actor).toBe(2);
      expect(response.body.data.items, actor).toEqual([
        { id: ids.calendar, recordType: 'module_state', moduleId: 'calendar', enabled: false },
        { id: ids.inventory, recordType: 'module_state', moduleId: 'inventory', enabled: true },
      ]);
    }
  });

  it('quem vê configurações recebe os registros completos (com settings e layout)', async () => {
    const { app, records } = await buildFixture();
    seedModules(records);
    const response = await call(app, 'dono', 'GET', '/api/modules');
    expect(response.status).toBe(200);
    expect(response.body.data.total).toBe(3);
    expect(response.body.data.items[0].settings).toEqual({ segredo: 'x' });
  });

  it('quem pode editar configurações sem ter "ver" recebe os registros completos (não perde settings ao gravar)', async () => {
    const { app, records } = await buildFixture();
    seedModules(records);
    const response = await call(app, 'configSoEdita', 'GET', '/api/modules');
    expect(response.status).toBe(200);
    expect(response.body.data.total).toBe(3);
    expect(response.body.data.items[0].settings).toEqual({ segredo: 'x' });
  });

  it('gravar módulo continua exigindo settings: vendedor recebe 403 no POST e no PATCH, e nada muda', async () => {
    const { app, records } = await buildFixture();
    const ids = seedModules(records);
    const created = await call(app, 'vendedor', 'POST', '/api/modules', { recordType: 'module_state', moduleId: 'purchases', enabled: true, settings: {} });
    expect(created.status).toBe(403);
    expect(created.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    const updated = await call(app, 'vendedor', 'PATCH', `/api/modules/${ids.calendar}`, { enabled: true });
    expect(updated.status).toBe(403);
    expect(records.rows.find((row) => row.id === ids.calendar)?.enabled).toBe(false);
    expect(records.rows.filter((row) => row.resource === 'modules')).toHaveLength(3);
  });

  it('o detalhe de um registro de módulo (com configurações) continua só para quem vê configurações', async () => {
    const { app, records } = await buildFixture();
    const ids = seedModules(records);
    expect((await call(app, 'vendedor', 'GET', `/api/modules/${ids.calendar}`)).status).toBe(404);
    expect((await call(app, 'dono', 'GET', `/api/modules/${ids.calendar}`)).status).toBe(200);
  });
});

describe('F1-FIX12: sem permissão é sempre 403, antes de validar estado ou chamar a cobrança', () => {
  function seedModules(records: MemoryWorkspaceRecords) {
    return records.seed('modules', { recordType: 'module_state', moduleId: 'calendar', enabled: false, settings: {} });
  }

  it('POST /api/modules de quem não tem settings: 403 com corpo inválido, transição inválida ou módulo pago, sem chamar a cobrança', async () => {
    const requireFeature = vi.fn(async () => { throw Object.assign(new Error('Plano sem o recurso'), { statusCode: 402, code: 'BILLING_FEATURE_REQUIRED' }); });
    const assertEnabled = vi.fn(async () => undefined);
    const { app, records } = await buildFixture({ requireFeature, assertEnabled });
    seedModules(records);
    const payloads = [
      { recordType: 'module_state', moduleId: 'purchases', enabled: 'sim' },
      { recordType: 'module_state', moduleId: 'calendar', enabled: true },
      { recordType: 'module_state', moduleId: 'nao-existe', enabled: true },
      { recordType: 'module_state', moduleId: 'purchases', enabled: true, settings: {} },
    ];
    for (const payload of payloads) {
      for (const actor of ['vendedor', 'financeiroBa1', 'semPerfil']) {
        const response = await call(app, actor, 'POST', '/api/modules', payload);
        expect(response.status, `${actor} ${JSON.stringify(payload)}`).toBe(403);
        expect(response.body.error?.code).toBe('ACCESS_ACTION_DENIED');
      }
    }
    expect(requireFeature).not.toHaveBeenCalled();
    expect(assertEnabled).not.toHaveBeenCalled();
    expect(records.rows.filter((row) => row.resource === 'modules')).toHaveLength(1);
  });

  it('PATCH e DELETE /api/modules de quem não tem settings: 403 com id inexistente, troca de módulo ou corpo inválido, sem cobrança', async () => {
    const requireFeature = vi.fn(async () => ({}));
    const { app, records } = await buildFixture({ requireFeature });
    const id = seedModules(records);
    const attempts: Array<[string, Record<string, unknown>]> = [
      [uuid(999), { enabled: true }],
      [id, { moduleId: 'purchases', enabled: true }],
      [id, { enabled: 'sim' }],
      [id, { enabled: true }],
    ];
    for (const [target, payload] of attempts) {
      const response = await call(app, 'vendedor', 'PATCH', `/api/modules/${target}`, payload);
      expect(response.status, JSON.stringify(payload)).toBe(403);
    }
    expect(requireFeature).not.toHaveBeenCalled();
    expect(records.rows.find((row) => row.id === id)?.enabled).toBe(false);
    expect((await call(app, 'vendedor', 'DELETE', `/api/modules/${uuid(999)}`)).status).toBe(403);
  });

  it('quem tem settings continua recebendo a validação de estado (422) e o 404', async () => {
    const { app, records } = await buildFixture();
    seedModules(records);
    expect((await call(app, 'dono', 'POST', '/api/modules', { recordType: 'module_state', moduleId: 'purchases', enabled: 'sim' })).status).toBe(422);
    expect((await call(app, 'dono', 'PATCH', `/api/modules/${uuid(999)}`, { enabled: true })).status).toBe(404);
  });

  // F3-C5: o exemplo era o financeiro antigo (a direção do corpo decidia o recurso); o recurso acabou. A regra
  // geral — sem a ação, 403 antes de validar o corpo ou procurar o registro — vale para tarefas e compras; e o
  // financeiro antigo responde 410 antes até da conferência de acesso.
  it('sem a ação: 403 antes de validar o corpo ou procurar o registro; com a ação, o registro decide (404); o financeiro antigo é 410', async () => {
    const { app, records } = await buildFixture();
    // O atendente não tem compras: 403 mesmo com corpo inválido e id inexistente.
    expect((await call(app, 'semPerfil', 'POST', '/api/purchases', { quantidade: 'abc' })).status).toBe(403);
    expect((await call(app, 'semPerfil', 'PATCH', `/api/purchases/${uuid(999)}`, { quantidade: 'abc' })).status).toBe(403);
    // O vendedor edita tarefas mas não exclui: 403 antes de procurar o registro (nunca 404).
    expect((await call(app, 'vendedor', 'DELETE', `/api/tasks/${uuid(999)}`)).status).toBe(403);
    // Com a ação, o registro decide (404 aqui).
    expect((await call(app, 'vendedor', 'PATCH', `/api/tasks/${uuid(999)}`, { title: 'x' })).status).toBe(404);
    // E a tarefa de outro dono continua negada pela conferência completa.
    const other = records.seed('tasks', { title: 'Do colega', ownerId: actors.tarefasProprias2!.id });
    expect((await call(app, 'tarefasProprias', 'PATCH', `/api/tasks/${other}`, { title: 'x' })).status).toBe(404);
    // Financeiro antigo: 410 para qualquer perfil, com corpo inválido ou id inexistente.
    for (const actor of ['vendedor', 'semPerfil']) {
      expect((await call(app, actor, 'POST', '/api/finance', { amount: 'abc' })).status, actor).toBe(410);
      expect((await call(app, actor, 'PATCH', `/api/finance/${uuid(999)}`, { direction: 'pagar' })).status, actor).toBe(410);
    }
  });
});

describe('F1-C3: empresa do pedido é a da sessão (risco 1)', () => {
  it('?companyId= de outra empresa do mesmo inquilino → 403, mesmo com vínculo nela', async () => {
    const { app, records } = await buildFixture();
    records.seed('tasks', { name: 'Cliente da B' }, companyB);
    const response = await call(app, 'dono', 'GET', `/api/tasks?companyId=${companyB}`);
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('WORKSPACE_RECORD_COMPANY_DENIED');
    expect(JSON.stringify(response.body)).not.toContain('Cliente da B');
    expect((await call(app, 'dono', 'GET', `/api/tasks?companyId=${companyA}`)).status).toBe(200);
  });
});

describe('F1-C3: Início não soma o que o perfil não vê (risco 2)', () => {
  it('financeiro restrito a ba1: recebido no período soma só os lançamentos de ba1', async () => {
    // F3-C4: o recebido vem do caixa do razão (o JSON antigo, se fosse lido, somaria 1000).
    const { app, records } = await buildFixture({ finance: await ledgerWithReceipts() });
    records.seed('finance', financeEntry(10, 'ba1'));
    const url = '/api/dashboard/summary?from=2026-11-01T00:00:00.000Z&to=2026-11-30T00:00:00.000Z';
    const restricted = await call(app, 'financeiroBa1', 'GET', url);
    expect(restricted.status).toBe(200);
    expect(restricted.body.data.financeOverview.received).toBe(100);
    const finance = restricted.body.data.datasets.find((dataset: { resource: string }) => dataset.resource === 'finance');
    // Os 3 títulos aparecem na lista (sem conta esperada, como na API de títulos); só o dinheiro de outra conta some.
    expect(finance).toMatchObject({ status: 'available', recordCount: 3 });
    const owner = await call(app, 'dono', 'GET', url);
    expect(owner.body.data.financeOverview.received).toBe(800);
  });

  it('F7-FIX-SEG-3: a análise do Início feita para a dona não é entregue a quem vê menos', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      const content = (JSON.parse(init.body) as { messages: Array<{ content: string }> }).messages[1]!.content;
      asked.push(content);
      const keys = (JSON.parse(content) as { fatosDisponiveis: Array<{ chave: string }> }).fatosDisponiveis.map(({ chave }) => chave).filter((key) => key === 'revenue_received' || key === 'tasks_open');
      return Response.json({ message: { content: JSON.stringify({ headline: 'Resumo do período.', highlights: keys.map((chave) => ({ chave })), risks: [], suggestedActions: [] }) } });
    });
    try {
      const { app, records } = await buildFixture({ finance: await ledgerWithReceipts(), config: ConfigService.fromEnv(validEnv({ SOFIA_LLM_PROVIDER: 'ollama', OLLAMA_URL: 'http://localhost:11434', OLLAMA_MODEL: 'teste' })) });
      for (const owner of ['dono', 'dono', 'tarefasProprias']) records.seed('tasks', { title: 'Tarefa', status: 'aberta', ownerId: actors[owner]!.id });
      const seen = async (actor: string) => {
        const response = await call(app, actor, 'GET', '/api/dashboard/insight?from=2026-11-01T00:00:00.000Z&to=2026-11-30T00:00:00.000Z');
        expect(response.body.data, actor).toMatchObject({ status: 'available' });
        return (response.body.data.highlights as string[]).map((text) => text.replace(/\s/gu, ' '));
      };
      expect(await seen('dono')).toEqual(['R$ 800,00 recebidos no período', '3 tarefas abertas']);
      // Escopo de conta, "só as suas" e perfil sem financeiro: cada um com os seus números, na mesma empresa e no mesmo período.
      expect((await seen('financeiroBa1')).at(0)).toBe('R$ 100,00 recebidos no período');
      expect(await seen('tarefasProprias')).toEqual(['1 tarefa aberta']);
      expect(asked).toHaveLength(3);
      expect(await seen('dono')).toEqual(['R$ 800,00 recebidos no período', '3 tarefas abertas']);
      expect(asked).toHaveLength(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('perfil sem view no financeiro: dataset de finanças sai como PERMISSION_DENIED', async () => {
    const { app, records } = await buildFixture();
    records.seed('finance', financeEntry(1, 'ba1'));
    const response = await call(app, 'semPerfil', 'GET', '/api/dashboard/summary?from=2026-11-01T00:00:00.000Z&to=2026-11-30T00:00:00.000Z');
    const finance = response.body.data.datasets.find((dataset: { resource: string }) => dataset.resource === 'finance');
    expect(finance.status).toBe('unavailable');
    expect(finance.reasonCode).toBe('PERMISSION_DENIED');
    expect(finance.recordCount).toBe(0);
  });

  it('F1-FIX12 item 8: card de módulos do Início para quem não tem configurações usa o estado dos módulos (sem configurações)', async () => {
    const { app, records } = await buildFixture();
    records.seed('modules', { recordType: 'module_state', moduleId: 'calendar', enabled: true, settings: { segredo: 'x' } });
    records.seed('modules', { recordType: 'module_state', moduleId: 'inventory', enabled: false, settings: {} });
    records.seed('modules', { recordType: 'workspace_layout', layout: { pinned: ['finance'] } });
    for (const actor of ['vendedor', 'financeiroBa1', 'semPerfil']) {
      const response = await call(app, actor, 'GET', '/api/dashboard/summary?from=2026-11-01T00:00:00.000Z&to=2026-11-30T00:00:00.000Z');
      expect(response.status, actor).toBe(200);
      const modules = response.body.data.datasets.find((dataset: { resource: string }) => dataset.resource === 'modules');
      expect(modules.status, actor).toBe('available');
      expect(modules.reasonCode, actor).toBeUndefined();
      expect(modules.recordCount, actor).toBe(2);
      expect(response.body.data.operationOverview.enabledOptionalModules, actor).toEqual(['calendar']);
      expect(JSON.stringify(response.body), actor).not.toContain('segredo');
    }
    // Quem vê configurações continua com os registros completos (o layout também conta).
    const owner = await call(app, 'dono', 'GET', '/api/dashboard/summary?from=2026-11-01T00:00:00.000Z&to=2026-11-30T00:00:00.000Z');
    expect(owner.body.data.datasets.find((dataset: { resource: string }) => dataset.resource === 'modules').recordCount).toBe(3);
  });
});

describe('F1-C3: AccessService, requireAccess e filterByAccess', () => {
  it('acesso efetivo é lido uma vez por requisição (cache por requisição)', async () => {
    const { app, records, access } = await buildFixture();
    // F3-C5: o exemplo era a lista filtrada do financeiro antigo; agora a das tarefas "só as suas".
    records.seed('tasks', { title: 'Minha 1', ownerId: actors.tarefasProprias!.id });
    records.seed('tasks', { title: 'Minha 2', ownerId: actors.tarefasProprias!.id });
    access.calls.length = 0;
    await call(app, 'tarefasProprias', 'GET', '/api/tasks');
    expect(access.calls.filter((entry) => entry.startsWith('findMemberProfile'))).toHaveLength(1);
  });

  it('requireAccess sem contexto de empresa nega (403) e filterByAccess sem view devolve vazio', async () => {
    const access = new InMemoryAccessRepository();
    const service = new AccessService(access);
    const request = { authenticated: true, actor: { id: 'x' }, membershipContext: undefined, server: { access: service } } as unknown as FastifyRequest;
    await expect(requireAccess(request, { resource: 'customers', action: 'view' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(filterByAccess(request, 'contacts', [{ id: 'a' }])).resolves.toEqual([]);
  });

  it('filterByAccess segue a unidade onde o registro tem uma: a da pessoa e o que é da empresa toda; o dono vê tudo', async () => {
    const [mine, other] = [randomUUID(), randomUUID()];
    const records = [{ id: 'minha', businessUnitId: mine }, { id: 'outra', businessUnitId: other }, { id: 'empresa' }];
    const seen = async (isOwner: boolean, businessUnitIds: string[], resource: 'tasks' | 'contacts' = 'tasks') => (await filterByAccess({
      actor: { id: 'x' }, authContext: { businessUnitIds }, server: { access: { forRequest: async () => ({
        profileId: 'p', profileName: 'P', isOwner, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
        grants: (['tasks', 'customers'] as const).map((name) => ({ resource: name, actions: ['view'], ownOnly: false })) }) } },
    } as unknown as FastifyRequest, resource, records)).map((record) => record.id);
    expect(await seen(false, [mine])).toEqual(['minha', 'empresa']);
    expect(await seen(false, [])).toEqual(['empresa']);
    expect(await seen(true, [])).toEqual(['minha', 'outra', 'empresa']);
    expect(await seen(false, [mine], 'contacts'), 'cadastro não se separa por unidade').toEqual(['minha', 'outra', 'empresa']);
  });
});

describe('F1-FIX5 item 2.5: filterByAccess registra o erro antes de falhar fechado', () => {
  it('erro ao ler o acesso: loga (sem dado do registro) e devolve lista vazia', async () => {
    const logged: unknown[][] = [];
    const failure = Object.assign(new Error('banco fora do ar'), { code: 'ECONNREFUSED' });
    const request = {
      id: 'req-fix5',
      authenticated: true,
      actor: { id: 'user-x' },
      membershipContext: { tenantId: 't', companyId: 'c' },
      server: { access: { forRequest: async () => { throw failure; } } },
      log: { error: (...args: unknown[]) => { logged.push(args); }, warn: () => undefined },
    } as unknown as FastifyRequest;
    const records = [{ id: 'rec-1', name: 'Maria Sigilosa', email: 'maria@exemplo.test' }];

    await expect(filterByAccess(request, 'contacts', records)).resolves.toEqual([]);
    expect(logged).toHaveLength(1);
    expect(logged[0]![0]).toMatchObject({ event: 'access_filter_failed', resource: 'contacts', recordCount: 1, errorName: 'Error', errorCode: 'ECONNREFUSED' });
    const text = JSON.stringify(logged);
    for (const secret of ['rec-1', 'Maria Sigilosa', 'maria@exemplo.test']) expect(text).not.toContain(secret);
  });
});
