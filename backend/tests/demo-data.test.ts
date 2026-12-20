import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { BUSINESS_BRANCHES } from '../shared/src/business-branch.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { DashboardService } from '../api/src/dashboard/dashboard.service.js';
import {
  DEMO_COUNTS,
  DEMO_RECORD_TOTAL,
  DEMO_RESOURCES,
  DEMO_WORKSPACE_RESOURCES,
  demoFixturesFor,
  markDemoFixtures,
} from '../api/src/onboarding-missions/demo-fixtures.js';
import {
  DemoAlreadyLoadedError,
  DemoDataService,
} from '../api/src/onboarding-missions/demo-data.service.js';
import { OnboardingMissionsService } from '../api/src/onboarding-missions/missions.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerOnboardingMissionsRoutes } from '../api/src/plugins/onboarding-missions.js';
import { validateWorkspaceDomainRecord } from '../api/src/workspace-records/workspace-records.validation.js';
import { InMemoryAccessStore } from './helpers/in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { BusinessBranch } from '../shared/src/business-branch.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/audit-trail.service.js';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { DemoFixture } from '../api/src/onboarding-missions/demo-fixtures.js';
import type {
  DemoDataRepository,
  DemoLoadInput,
  DemoLoadResult,
  DemoRemoveResult,
  DemoScope,
  DemoStatus,
  DemoWrittenHook,
} from '../api/src/onboarding-missions/demo-data.service.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/workspace-records.types.js';
import '../api/src/plugins/auth.js';

/*
 * F1-F3: dados de demonstração rotulados e removíveis (sem banco; o SQL real, o RLS entre empresas,
 * a trilha na mesma transação e a corrida de duas cargas estão em demo-data.integration.test.ts).
 *   - por ramo: 5 clientes, 5 produtos OU serviços, 3 tarefas, 3 oportunidades e (F2-I1)
 *     2 orçamentos (18; F5-L1: sem compromissos); pessoas, itens, oportunidades e orçamentos vão para o domínio novo;
 *   - nomes claramente fictícios, sem CPF/CNPJ, e-mails do domínio reservado example.com;
 *   - carregar duas vezes → 409 DEMO_ALREADY_LOADED; remover tira só o lote atual;
 *   - POST/DELETE exigem settings.edit; vale só a empresa da sessão; carga e remoção vão para a trilha;
 *   - o Início (dashboard) não conta demonstração.
 */
const NOW = new Date('2026-12-01T12:00:00.000Z');

describe('fixtures de demonstração por ramo (F1-F3)', () => {
  it.each(BUSINESS_BRANCHES)('ramo %s: 5 clientes, 5 produtos ou serviços, 3 tarefas, 3 oportunidades e 2 orçamentos', (branch) => {
    const fixtures = demoFixturesFor(branch, NOW);
    expect(fixtures).toHaveLength(DEMO_RECORD_TOTAL);
    expect(DEMO_RECORD_TOTAL).toBe(18);
    for (const resource of DEMO_RESOURCES) {
      expect(fixtures.filter((fixture) => fixture.resource === resource)).toHaveLength(DEMO_COUNTS[resource]);
    }
    expect(DEMO_COUNTS).toEqual({ parties: 5, catalog_items: 5, tasks: 3, crm_opportunities: 3, sales_quotes: 2 });
  });

  it('o catálogo segue o ramo: serviços só serviços, comércio e indústria só produtos, misto os dois', () => {
    const types = (branch: BusinessBranch | undefined) => demoFixturesFor(branch, NOW)
      .filter((fixture) => fixture.resource === 'catalog_items')
      .map((fixture) => fixture.data.type);
    expect(new Set(types('servicos'))).toEqual(new Set(['servico']));
    expect(new Set(types('comercio'))).toEqual(new Set(['produto']));
    expect(new Set(types('industria'))).toEqual(new Set(['produto']));
    expect(new Set(types('misto'))).toEqual(new Set(['produto', 'servico']));
    // Sem ramo confirmado: o conjunto misto (mostra um pouco de cada).
    expect(new Set(types(undefined))).toEqual(new Set(['produto', 'servico']));
    // Ramos diferentes, nomes diferentes.
    const names = (branch: BusinessBranch) => demoFixturesFor(branch, NOW).filter((f) => f.resource === 'catalog_items').map((f) => f.data.name);
    expect(names('comercio')).not.toEqual(names('servicos'));
    expect(names('comercio')).not.toEqual(names('industria'));
  });

  it('nomes claramente fictícios ("Exemplo"), sem CPF/CNPJ e com e-mail de domínio reservado', () => {
    for (const branch of [...BUSINESS_BRANCHES, undefined]) {
      const fixtures = demoFixturesFor(branch, NOW);
      const contacts = fixtures.filter((fixture) => fixture.resource === 'parties');
      expect(contacts.map((contact) => contact.data.name)).toEqual([1, 2, 3, 4, 5].map((n) => `Cliente Exemplo ${n}`));
      for (const contact of contacts) expect(String(contact.data.email)).toMatch(/@example\.com$/u);
      for (const fixture of fixtures) {
        const title = String(fixture.data.name ?? fixture.data.title ?? fixture.data.company);
        expect(title).toMatch(/exemplo/iu);
        const text = JSON.stringify(fixture.data);
        // Nenhuma sequência de 11 ou 14 dígitos (CPF/CNPJ), com ou sem pontuação.
        expect(text.replace(/[.\-/]/gu, '')).not.toMatch(/\d{11}/u);
        for (const key of ['cpf', 'cnpj', 'document', 'taxId', 'phone']) expect(fixture.data).not.toHaveProperty(key);
        // Fixture pura: a marcação de demonstração entra só em markDemoFixtures.
        expect(fixture.data).not.toHaveProperty('__demo');
      }
    }
  });

  it('cada tarefa passa na validação de domínio do recurso (o mesmo formulário consegue editar)', () => {
    for (const branch of BUSINESS_BRANCHES) {
      // F2-I1: só tarefas ficam nos registros genéricos (F5-L1: compromisso saiu); o resto vai para o domínio novo.
      for (const fixture of demoFixturesFor(branch, NOW).filter((f) => (DEMO_WORKSPACE_RESOURCES as readonly string[]).includes(f.resource))) {
        expect(() => validateWorkspaceDomainRecord(fixture.resource, fixture.data, 'create')).not.toThrow();
      }
    }
  });

  it('produtos de demonstração não abrem estoque (nada fica para trás ao remover)', () => {
    for (const branch of BUSINESS_BRANCHES) {
      for (const fixture of demoFixturesFor(branch, NOW).filter((f) => f.resource === 'catalog_items')) {
        expect(fixture.data).not.toHaveProperty('stock');
      }
    }
  });

  it('datas relativas a agora: tarefas nos próximos dias; F5-L1: nenhum compromisso no JSON antigo de agenda', () => {
    const fixtures = demoFixturesFor('servicos', NOW);
    // H-21 (O9): sem a comparação tautológica de antes — a agenda nem é um recurso possível da demonstração, e nenhum
    // registro gerado usa esse recurso.
    expect(DEMO_RESOURCES as readonly string[]).not.toContain('calendar');
    expect(fixtures.map((fixture) => String(fixture.resource))).not.toContain('calendar');
    for (const task of fixtures.filter((fixture) => fixture.resource === 'tasks')) {
      expect(Date.parse(String(task.data.dueAt))).toBeGreaterThan(NOW.getTime());
    }
  });

  it('markDemoFixtures grava __demo = true e o lote em cada registro, sem mexer na fixture original', () => {
    const fixtures = demoFixturesFor('comercio', NOW);
    const marked = markDemoFixtures(fixtures, 'lote-1');
    expect(marked).toHaveLength(18);
    for (const fixture of marked) expect(fixture.data).toMatchObject({ __demo: true, __demoBatchId: 'lote-1' });
    expect(fixtures[0]!.data).not.toHaveProperty('__demo');
  });
});

type StoredRecord = { companyId: string; resource: string; data: WorkspaceRecordData; deleted: boolean };

/** Repositório em memória: um "banco" com várias empresas, para provar que nada cruza. */
class MemoryDemoRepository implements DemoDataRepository {
  readonly records: StoredRecord[] = [];
  readonly batch = new Map<string, string>();
  readonly branch = new Map<string, BusinessBranch>();

  private key(scope: DemoScope) {
    return `${scope.tenantId}/${scope.companyId}`;
  }

  addReal(companyId: string, resource: string, data: WorkspaceRecordData) {
    this.records.push({ companyId, resource, data, deleted: false });
  }

  async status(scope: DemoScope): Promise<DemoStatus> {
    const batchId = this.batch.get(this.key(scope)) ?? null;
    const records = batchId
      ? this.records.filter((r) => r.companyId === scope.companyId && !r.deleted && r.data.__demo === true && r.data.__demoBatchId === batchId).length
      : 0;
    return { loaded: batchId !== null, records };
  }

  async load(scope: DemoScope & { actorId: string }, input: DemoLoadInput, onWritten?: DemoWrittenHook<DemoLoadResult>): Promise<DemoLoadResult | null> {
    if (this.batch.has(this.key(scope))) return null;
    const branch = this.branch.get(this.key(scope));
    const fixtures: DemoFixture[] = input.fixturesFor(branch);
    for (const fixture of fixtures) this.records.push({ companyId: scope.companyId, resource: fixture.resource, data: fixture.data, deleted: false });
    this.batch.set(this.key(scope), input.batchId);
    const result = { batchId: input.batchId, created: fixtures.length, branch: branch ?? null };
    await onWritten?.(result, undefined);
    return result;
  }

  async remove(scope: DemoScope & { actorId: string }, onWritten?: DemoWrittenHook<DemoRemoveResult>): Promise<DemoRemoveResult> {
    const batchId = this.batch.get(this.key(scope)) ?? null;
    let removed = 0;
    if (batchId) {
      for (const record of this.records) {
        if (record.companyId === scope.companyId && !record.deleted && record.data.__demo === true && record.data.__demoBatchId === batchId) {
          record.deleted = true;
          removed += 1;
        }
      }
      this.batch.delete(this.key(scope));
    }
    const result = { batchId, removed };
    if (batchId) await onWritten?.(result, undefined);
    return result;
  }
}

const TENANT = 'tenant-f3';
const COMPANY_A = 'company-a';
const COMPANY_B = 'company-b';
const SCOPE_A = { tenantId: TENANT, companyId: COMPANY_A, actorId: 'u-dono' };

describe('serviço de demonstração (F1-F3)', () => {
  function service(repository: MemoryDemoRepository) {
    let n = 0;
    return new DemoDataService({ repository, now: () => NOW, newBatchId: () => `lote-${++n}` });
  }

  it('carregar duas vezes: a segunda é DemoAlreadyLoadedError (409 DEMO_ALREADY_LOADED)', async () => {
    const repository = new MemoryDemoRepository();
    repository.branch.set(`${TENANT}/${COMPANY_A}`, 'comercio');
    const demo = service(repository);
    expect(await demo.load(SCOPE_A)).toEqual({ batchId: 'lote-1', created: 18, branch: 'comercio' });
    await expect(demo.load(SCOPE_A)).rejects.toBeInstanceOf(DemoAlreadyLoadedError);
    await expect(demo.load(SCOPE_A)).rejects.toMatchObject({ statusCode: 409, code: 'DEMO_ALREADY_LOADED' });
    expect(repository.records).toHaveLength(18);
  });

  it('remover apaga os 18 do lote atual e mantém o contato real criado antes (dado real nunca é apagado)', async () => {
    const repository = new MemoryDemoRepository();
    repository.addReal(COMPANY_A, 'contacts', { name: 'Cliente de verdade' });
    const demo = service(repository);
    await demo.load(SCOPE_A);
    expect(await demo.status(SCOPE_A)).toEqual({ loaded: true, records: 18 });
    expect(await demo.remove(SCOPE_A)).toEqual({ removed: 18 });
    expect(repository.records.filter((record) => !record.deleted)).toEqual([
      expect.objectContaining({ resource: 'contacts', data: { name: 'Cliente de verdade' } }),
    ]);
    expect(await demo.status(SCOPE_A)).toEqual({ loaded: false, records: 0 });
    // Depois de remover dá para carregar de novo (lote novo).
    expect(await demo.load(SCOPE_A)).toMatchObject({ batchId: 'lote-2', created: 18 });
  });

  it('remover sem demonstração carregada: nada muda (0 removidos), sem erro', async () => {
    const repository = new MemoryDemoRepository();
    repository.addReal(COMPANY_A, 'contacts', { name: 'Cliente de verdade' });
    expect(await service(repository).remove(SCOPE_A)).toEqual({ removed: 0 });
    expect(repository.records.every((record) => !record.deleted)).toBe(true);
  });
});

type TestActor = { id: string; companyRole: string; tenantRole: string };
const actors: Record<string, TestActor> = {
  dono: { id: 'u-dono', companyRole: 'company_owner', tenantRole: 'manager' },
  admin: { id: 'u-admin', companyRole: 'company_admin', tenantRole: 'manager' },
  // Operador com o perfil "atendente": passa no RBAC grosso (workspace:data:write), mas sem settings.edit.
  atendente: { id: 'u-atendente', companyRole: 'operator', tenantRole: 'operator' },
  leitura: { id: 'u-leitura', companyRole: 'viewer', tenantRole: 'viewer' },
};

class MemoryAudit implements AuditSink {
  readonly events: AuditEvent[] = [];

  async record(_request: FastifyRequest, event: AuditEvent): Promise<void> {
    this.events.push(event);
  }
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildApp(options: { companyOf?: Record<string, string> } = {}) {
  const repository = new MemoryDemoRepository();
  repository.branch.set(`${TENANT}/${COMPANY_A}`, 'servicos');
  const store = new InMemoryAccessStore();
  for (const companyId of [COMPANY_A, COMPANY_B]) {
    const scope = { tenantId: TENANT, companyId };
    const presets: Record<PresetProfileKey, string> = store.seedPresets(scope);
    store.addMember(scope, { userId: actors.dono!.id, companyRole: 'company_owner', tenantRole: 'manager', accessProfileId: presets.dono });
    store.addMember(scope, { userId: actors.admin!.id, companyRole: 'company_admin', tenantRole: 'manager', accessProfileId: presets.administrador });
    store.addMember(scope, { userId: actors.atendente!.id, companyRole: 'operator', tenantRole: 'operator', accessProfileId: presets.atendente });
  }
  const audit = new MemoryAudit();
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(store));
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    const company = options.companyOf?.[name as string] ?? COMPANY_A;
    request.authenticated = true;
    request.actor = { id: actor.id, role: 'manager', tenantId: TENANT, companyId: company, companyIds: [COMPANY_A, COMPANY_B] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id, tenantId: TENANT, companyId: company,
      tenantMembership: { tenantId: TENANT, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: TENANT, companyId: company, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active',
      allowedCompanyIds: [COMPANY_A, COMPANY_B], roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
    request.authContext = { businessUnitIds: [] } as unknown as FastifyRequest['authContext'];
  });
  await registerErrorHandlerPlugin(app);
  let n = 0;
  await registerOnboardingMissionsRoutes(app, {
    service: new OnboardingMissionsService({ repository: { loadContext: async () => { throw new Error('não usado'); }, setDismissed: async () => {} } }),
    demoService: new DemoDataService({ repository, now: () => NOW, newBatchId: () => `lote-${++n}` }),
    audit,
  });
  await app.ready();
  return { app, repository, audit };
}

type Body = { data: Record<string, unknown> | null; error: { code: string; message?: string } | null };

async function call(app: FastifyInstance, method: 'GET' | 'POST' | 'DELETE' | 'HEAD', url: string, actor: string | null) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {} });
  return { status: response.statusCode, body: method === 'HEAD' ? null : (response.json() as Body) };
}

describe('rotas /api/demo-data (F1-F3)', () => {
  it('sem sessão: 401 em todas', async () => {
    const { app } = await buildApp();
    for (const method of ['GET', 'POST', 'DELETE'] as const) expect((await call(app, method, '/api/demo-data', null)).status).toBe(401);
  });

  it('dono carrega (201, 18 do ramo da empresa), a trilha registra demo.load e o status mostra carregado', async () => {
    const { app, repository, audit } = await buildApp();
    const loaded = await call(app, 'POST', '/api/demo-data', 'dono');
    expect(loaded.status).toBe(201);
    expect(loaded.body?.data).toEqual({ created: 18, branch: 'servicos' });
    // Lote nunca sai na resposta.
    expect(JSON.stringify(loaded.body)).not.toContain('lote-1');
    expect(repository.records).toHaveLength(18);
    expect(repository.records.every((record) => record.companyId === COMPANY_A && record.data.__demo === true && record.data.__demoBatchId === 'lote-1')).toBe(true);
    expect(repository.records.filter((r) => r.resource === 'catalog_items').every((r) => r.data.type === 'servico')).toBe(true);
    expect(audit.events).toEqual([
      expect.objectContaining({ action: 'demo.load', resource: 'onboarding', recordId: 'lote-1', summary: expect.stringContaining('18') }),
    ]);
    const status = await call(app, 'GET', '/api/demo-data', 'dono');
    expect(status.status).toBe(200);
    expect(status.body?.data).toEqual({ loaded: true, records: 18, canManage: true });
    expect((await call(app, 'HEAD', '/api/demo-data', 'dono')).status).toBe(200);
  });

  it('carregar de novo: 409 DEMO_ALREADY_LOADED, nada duplicado nem auditado', async () => {
    const { app, repository, audit } = await buildApp();
    expect((await call(app, 'POST', '/api/demo-data', 'admin')).status).toBe(201);
    const again = await call(app, 'POST', '/api/demo-data', 'dono');
    expect(again.status).toBe(409);
    expect(again.body?.error?.code).toBe('DEMO_ALREADY_LOADED');
    expect(again.body?.error?.message).toMatch(/remov/iu);
    expect(repository.records).toHaveLength(18);
    expect(audit.events.map((event) => event.action)).toEqual(['demo.load']);
  });

  it('remover: 200 com 18 removidos, contato real fica, a trilha registra demo.remove', async () => {
    const { app, repository, audit } = await buildApp();
    repository.addReal(COMPANY_A, 'contacts', { name: 'Cliente de verdade' });
    await call(app, 'POST', '/api/demo-data', 'dono');
    const removed = await call(app, 'DELETE', '/api/demo-data', 'dono');
    expect(removed.status).toBe(200);
    expect(removed.body?.data).toEqual({ removed: 18 });
    expect(repository.records.filter((record) => !record.deleted).map((record) => record.data.name)).toEqual(['Cliente de verdade']);
    expect(audit.events).toEqual([
      expect.objectContaining({ action: 'demo.load' }),
      expect.objectContaining({ action: 'demo.remove', resource: 'onboarding', recordId: 'lote-1', summary: expect.stringContaining('18') }),
    ]);
    expect((await call(app, 'GET', '/api/demo-data', 'dono')).body?.data).toEqual({ loaded: false, records: 0, canManage: true });
  });

  it('remover sem nada carregado: 200 com 0 e sem evento na trilha', async () => {
    const { app, audit } = await buildApp();
    const removed = await call(app, 'DELETE', '/api/demo-data', 'dono');
    expect(removed.status).toBe(200);
    expect(removed.body?.data).toEqual({ removed: 0 });
    expect(audit.events).toEqual([]);
  });

  it('sem settings.edit (atendente) não carrega nem remove: 403 e nada gravado; status diz canManage false', async () => {
    const { app, repository, audit } = await buildApp();
    const load = await call(app, 'POST', '/api/demo-data', 'atendente');
    expect(load.status).toBe(403);
    expect(load.body?.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect(repository.records).toEqual([]);
    await call(app, 'POST', '/api/demo-data', 'dono');
    expect((await call(app, 'DELETE', '/api/demo-data', 'atendente')).status).toBe(403);
    expect(repository.records.filter((record) => record.deleted)).toEqual([]);
    expect(audit.events.map((event) => event.action)).toEqual(['demo.load']);
    expect((await call(app, 'GET', '/api/demo-data', 'atendente')).body?.data).toEqual({ loaded: true, records: 18, canManage: false });
  });

  it('somente leitura: 403 no RBAC antes de tudo', async () => {
    const { app, repository } = await buildApp();
    expect((await call(app, 'POST', '/api/demo-data', 'leitura')).status).toBe(403);
    expect(repository.records).toEqual([]);
  });

  it('só a empresa da sessão: ?companyId de outra → 403; carga na A não aparece na B; remover na B não toca na A', async () => {
    const { app, repository } = await buildApp({ companyOf: { admin: COMPANY_B } });
    expect((await call(app, 'POST', `/api/demo-data?companyId=${COMPANY_B}`, 'dono')).status).toBe(403);
    expect((await call(app, 'DELETE', `/api/demo-data?companyId=${COMPANY_B}`, 'dono')).status).toBe(403);
    expect(repository.records).toEqual([]);

    expect((await call(app, 'POST', '/api/demo-data', 'dono')).status).toBe(201);
    // "admin" está com a sessão na empresa B.
    expect((await call(app, 'GET', '/api/demo-data', 'admin')).body?.data).toEqual({ loaded: false, records: 0, canManage: true });
    expect((await call(app, 'DELETE', '/api/demo-data', 'admin')).body?.data).toEqual({ removed: 0 });
    expect(repository.records.filter((record) => !record.deleted)).toHaveLength(18);
    // E a B carrega o lote dela, sem 409 por causa da A.
    expect((await call(app, 'POST', '/api/demo-data', 'admin')).status).toBe(201);
    expect(repository.records.filter((record) => record.companyId === COMPANY_B)).toHaveLength(18);
  });
});

describe('o Início não conta demonstração (F1-F3)', () => {
  it('contatos, oportunidades e tarefas de demonstração ficam fora das métricas e da atividade recente', async () => {
    const createdAt = '2026-11-30T10:00:00.000Z';
    const rows: Record<string, WorkspaceRecordData[]> = {
      customers: [
        { id: 'real-1', name: 'Cliente de verdade', createdAt, updatedAt: createdAt },
        { id: 'demo-1', name: 'Cliente Exemplo 1', createdAt, updatedAt: createdAt, __demo: true, __demoBatchId: 'lote-1' },
      ],
      opportunities: [{ id: 'demo-2', title: 'Empresa Exemplo 1', status: 'aberta', createdAt, updatedAt: createdAt, __demo: true }],
      tasks: [{ id: 'demo-3', title: 'Tarefa exemplo', status: 'Pendente', createdAt, updatedAt: createdAt, __demo: true }],
    };
    const dashboard = new DashboardService({ listAll: async (input) => rows[input.resource] ?? [] }, () => NOW);
    const summary = await dashboard.summary({
      tenantId: TENANT, companyId: COMPANY_A, from: new Date('2026-11-01T00:00:00.000Z'), to: NOW, timezone: 'America/Sao_Paulo', page: 1, pageSize: 20,
    });
    const metric = (key: string) => summary.metrics.find((item) => item.key === key)?.value;
    expect(metric('contacts_created')).toBe(1);
    expect(metric('open_deals')).toBe(0);
    expect(metric('tasks_open')).toBe(0);
    expect(summary.recentActivity.items.map((item) => item.id)).toEqual(['customers:real-1']);
    expect(summary.datasets.find((dataset) => dataset.resource === 'customers')?.recordCount).toBe(1);
  });
});
