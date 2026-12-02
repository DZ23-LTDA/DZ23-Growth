import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import {
  Argon2PasswordVerifier,
  InMemoryAuthAttemptRepository,
  InMemoryAuthSessionAuditRepository,
  InMemoryCredentialRepository,
} from '../api/src/auth/index.js';
import { InMemoryTotpRepository, TotpService, base32Decode, bindTotpService, hotp } from '../api/src/auth/totp/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerPublicAuthTotpRoutes } from '../api/src/plugins/public-auth-totp.js';
import {
  handleBulkTaskMutation,
  handleCreateWorkspaceRecord,
  handleDeleteWorkspaceRecord,
  handleUpdateWorkspaceRecord,
} from '../api/src/routes/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { InMemoryUserRepositoryData } from '../api/src/users/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import '../api/src/plugins/auth.js';

/*
 * F1-D3: o que passa a ser auditado. Cada ação disparada pelo endpoint correspondente grava
 * EXATAMENTE um evento com o ator, a ação e o registro certos; se a gravação da auditoria falhar,
 * a operação de escrita falha junto (no Postgres, mesma transação: ver audit-coverage.integration).
 *
 * Já cobertos em outros testes (mesma regra, outras tarefas): access.profile.* e
 * access.member.assign (access-profiles-endpoint.test.ts, F1-C4/FIX3), audit.export
 * (audit-trail-endpoint.test.ts, F1-D2), demo.load/demo.remove (F1-F3, em paralelo).
 */

// ---------------------------------------------------------------------------------------------
// Trilha em memória que pode falhar de propósito.
// ---------------------------------------------------------------------------------------------

class FailableAuditStore extends InMemoryAuditTrailStore {
  fail = false;
  readonly transactions: unknown[] = [];

  override async insert(row: AuditTrailInsertRow): Promise<void> {
    if (this.fail) throw new Error('AUDIT_STORE_DOWN');
    await super.insert(row);
  }

  override async insertInTransaction(transaction: DatabaseTransaction, row: AuditTrailInsertRow): Promise<void> {
    if (this.fail) throw new Error('AUDIT_STORE_DOWN');
    this.transactions.push(transaction);
    await super.insert(row);
  }

  rowsFor(action: string): AuditTrailInsertRow[] {
    return this.rows.filter((row) => row.action === action);
  }
}

// ---------------------------------------------------------------------------------------------
// Parte 1: cadastros (workspace_records) pelos handlers, com repositório em memória que chama o
// gancho da auditoria ANTES de confirmar (como a transação do Postgres) e passa a "transação".
// ---------------------------------------------------------------------------------------------

const tenant = 'tenant-d3';
const companyA = 'company-a';
const FAKE_TRANSACTION = { kind: 'transacao-de-teste' } as unknown as DatabaseTransaction;

type Row = WorkspaceRecordData & { id: string; resource: WorkspaceRecordResource; companyId: string };
type AfterCreate = (record: WorkspaceRecordData, transaction?: DatabaseTransaction) => Promise<void>;
type AfterUpdate = (record: WorkspaceRecordData, previous: WorkspaceRecordData, transaction?: DatabaseTransaction) => Promise<void>;
type AfterDelete = (previous: WorkspaceRecordData, transaction?: DatabaseTransaction) => Promise<void>;
type AfterMany = (records: WorkspaceRecordData[], transaction?: DatabaseTransaction) => Promise<void>;

class TransactionalMemoryRecords {
  readonly rows: Row[] = [];

  seed(resource: WorkspaceRecordResource, data: WorkspaceRecordData): string {
    const id = typeof data.id === 'string' ? data.id : randomUUID();
    this.rows.push({ ...data, id, resource, tenantId: tenant, companyId: companyA });
    return id;
  }

  private find(input: { resource: WorkspaceRecordResource; id: string }) {
    return this.rows.find((row) => row.resource === input.resource && row.id === input.id);
  }

  async get(input: { resource: WorkspaceRecordResource; id: string }) {
    const row = this.find(input);
    return row ? { ...row } : undefined;
  }

  async list() { return { items: [], total: 0, page: 1, pageSize: 20 }; }
  async listAll() { return []; }

  async create(input: { resource: WorkspaceRecordResource; data: WorkspaceRecordData; afterWrite?: AfterCreate }) {
    const record: Row = { ...input.data, id: randomUUID(), resource: input.resource, tenantId: tenant, companyId: companyA, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z' };
    await input.afterWrite?.({ ...record }, FAKE_TRANSACTION);
    this.rows.push(record);
    return { ...record };
  }

  async update(input: { resource: WorkspaceRecordResource; id: string; data: WorkspaceRecordData; afterWrite?: AfterUpdate }) {
    const row = this.find(input);
    if (!row) return undefined;
    const previous = { ...row };
    const next = { ...row, ...input.data, updatedAt: '2026-12-01T11:00:00.000Z' };
    await input.afterWrite?.({ ...next }, previous, FAKE_TRANSACTION);
    Object.assign(row, next);
    return { ...row };
  }

  async delete(input: { resource: WorkspaceRecordResource; id: string; afterWrite?: AfterDelete }) {
    const row = this.find(input);
    if (!row) return false;
    await input.afterWrite?.({ ...row }, FAKE_TRANSACTION);
    this.rows.splice(this.rows.indexOf(row), 1);
    return true;
  }

  async updateMany(input: { resource: WorkspaceRecordResource; ids: string[]; data: WorkspaceRecordData; afterWrite?: AfterMany }) {
    const rows = input.ids.map((id) => this.find({ resource: input.resource, id })).filter((row): row is Row => Boolean(row));
    const next = rows.map((row) => ({ ...row, ...input.data }));
    await input.afterWrite?.(next, FAKE_TRANSACTION);
    rows.forEach((row, index) => Object.assign(row, next[index]));
    return rows.length;
  }

  async deleteMany(input: { resource: WorkspaceRecordResource; ids: string[]; afterWrite?: AfterMany }) {
    const rows = input.ids.map((id) => this.find({ resource: input.resource, id })).filter((row): row is Row => Boolean(row));
    await input.afterWrite?.(rows.map((row) => ({ ...row })), FAKE_TRANSACTION);
    for (const row of rows) this.rows.splice(this.rows.indexOf(row), 1);
    return rows.length;
  }
}

const config = ConfigService.fromEnv(validEnv());
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildRecordsFixture() {
  const records = new TransactionalMemoryRecords();
  const store = new FailableAuditStore();
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets({ tenantId: tenant, companyId: companyA });
  access.addMember({ tenantId: tenant, companyId: companyA }, { userId: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', accessProfileId: presets.dono });

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('workspaceRecords', records as unknown as FastifyInstance['workspaceRecords']);
  app.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
  app.decorate('automation', { executeEvent: async () => undefined } as unknown as FastifyInstance['automation']);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.decorate('auditTrail', new AuditTrailService({ repository: store, nodeEnv: 'test' }));
  app.addHook('onRequest', async (request) => {
    request.authenticated = true;
    request.actor = { id: 'user-dono', role: 'tenant_owner', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: 'user-dono',
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: 'user-dono', role: 'tenant_owner', status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: 'user-dono', role: 'company_owner', status: 'active' },
      tenantRole: 'tenant_owner',
      companyRole: 'company_owner',
      status: 'active',
      allowedCompanyIds: [companyA],
      allowedBusinessUnitIds: [],
      roles: ['tenant_owner', 'company_owner'],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  // F2-I3: contacts saiu de workspace_records (410); o mesmo cadastro genérico com tarefas, mesmas asserções.
  for (const resource of ['tasks'] as const) {
    app.post(`/api/${resource}`, async (request) => handleCreateWorkspaceRecord(request, app, resource));
    app.patch(`/api/${resource}/:id`, async (request) => handleUpdateWorkspaceRecord(request, app, resource));
    app.delete(`/api/${resource}/:id`, async (request) => handleDeleteWorkspaceRecord(request, app, resource));
  }
  app.post('/api/tasks/bulk', async (request) => handleBulkTaskMutation(request, app));
  await app.ready();
  return { app, records, store };
}

async function send(app: FastifyInstance, method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) {
  const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
  return { status: response.statusCode, body: response.json() as { data: any; error?: { code: string } | null } };
}

describe('F1-D3: cadastros (record.create|update|delete) auditados na transação da mudança', () => {
  it('criar grava um record.create com ator, recurso, registro e só os campos do cadastro', async () => {
    const { app, store } = await buildRecordsFixture();
    const created = await send(app, 'POST', '/api/tasks', { name: 'Maria', phone: '11999990000', apiToken: 'segredo-123' });
    expect(created.status).toBe(200);
    expect(store.rows).toHaveLength(1);
    const [event] = store.rows;
    expect(event).toMatchObject({
      tenantId: tenant,
      companyId: companyA,
      actorId: 'user-dono',
      action: 'record.create',
      resource: 'tasks',
      recordId: created.body.data.id,
    });
    expect(event!.changes).toMatchObject({ name: [null, 'Maria'], phone: ['[dado pessoal]', '[dado pessoal]'], apiToken: ['[oculto]', '[oculto]'] });
    // Metadados do armazenamento não são "campos alterados" do cadastro.
    for (const key of ['id', 'tenantId', 'companyId', 'createdAt', 'updatedAt']) expect(event!.changes).not.toHaveProperty(key);
    expect(JSON.stringify(store.rows)).not.toContain('segredo-123');
    // Gravado DENTRO da transação que o repositório abriu para a mudança.
    expect(store.transactions).toEqual([FAKE_TRANSACTION]);
  });

  it('editar grava um record.update com só os campos alterados no formato [antes, depois]', async () => {
    const { app, records, store } = await buildRecordsFixture();
    const id = records.seed('tasks', { name: 'Maria', phone: '11999990000', city: 'Santos' });
    const updated = await send(app, 'PATCH', `/api/tasks/${id}`, { name: 'Maria Silva', city: 'Santos' });
    expect(updated.status).toBe(200);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ action: 'record.update', resource: 'tasks', recordId: id, actorId: 'user-dono' });
    expect(store.rows[0]!.changes).toEqual({ name: ['Maria', 'Maria Silva'] });
  });

  it('excluir grava um record.delete com o registro excluído', async () => {
    const { app, records, store } = await buildRecordsFixture();
    const id = records.seed('tasks', { name: 'Maria' });
    expect((await send(app, 'DELETE', `/api/tasks/${id}`)).status).toBe(200);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ action: 'record.delete', resource: 'tasks', recordId: id, actorId: 'user-dono' });
    expect(store.rows[0]!.changes).toMatchObject({ name: ['Maria', null] });
  });

  it('em lote: concluir e excluir tarefas gravam um evento por tarefa afetada', async () => {
    const { app, records, store } = await buildRecordsFixture();
    const first = records.seed('tasks', { title: 'Ligar', status: 'Aberta' });
    const second = records.seed('tasks', { title: 'Cobrar', status: 'Aberta' });
    expect((await send(app, 'POST', '/api/tasks/bulk', { operation: 'complete', ids: [first, second] })).status).toBe(200);
    expect(store.rowsFor('record.update').map((row) => row.recordId).sort()).toEqual([first, second].sort());
    expect(store.rowsFor('record.update')[0]!.changes).toEqual({ status: ['Aberta', 'Concluída'] });
    expect((await send(app, 'POST', '/api/tasks/bulk', { operation: 'delete', ids: [first] })).status).toBe(200);
    expect(store.rowsFor('record.delete').map((row) => row.recordId)).toEqual([first]);
  });

  it('se a auditoria falhar, criar, editar e excluir falham e nada muda', async () => {
    const { app, records, store } = await buildRecordsFixture();
    const id = records.seed('tasks', { name: 'Maria' });
    store.fail = true;

    expect((await send(app, 'POST', '/api/tasks', { name: 'Novo' })).status).toBeGreaterThanOrEqual(500);
    expect(records.rows).toHaveLength(1);
    expect((await send(app, 'PATCH', `/api/tasks/${id}`, { name: 'Outro nome' })).status).toBeGreaterThanOrEqual(500);
    expect(records.rows[0]!.name).toBe('Maria');
    expect((await send(app, 'DELETE', `/api/tasks/${id}`)).status).toBeGreaterThanOrEqual(500);
    expect(records.rows).toHaveLength(1);
    expect(store.rows).toHaveLength(0);
  });
});

describe('F1-FIX5: a trilha registra QUE mudou e QUEM mudou, sem copiar dado pessoal', () => {
  const personal = { email: 'maria@exemplo.test', cpf: '123.456.789-09', phone: '11 98888-7777' };

  it('criar e editar um cliente com e-mail, CPF e telefone: nenhum desses valores aparece na trilha', async () => {
    const { app, store } = await buildRecordsFixture();
    const created = await send(app, 'POST', '/api/tasks', { name: 'Maria', ...personal, status: 'ativo' });
    expect(created.status).toBe(200);
    const id = created.body.data.id as string;
    const updated = await send(app, 'PATCH', `/api/tasks/${id}`, {
      email: 'maria.nova@exemplo.test', cpf: '987.654.321-00', phone: '11 97777-6666', status: 'inativo',
    });
    expect(updated.status).toBe(200);

    const serialized = JSON.stringify(store.rows);
    for (const value of ['maria@exemplo.test', 'maria.nova@exemplo.test', '123.456.789-09', '987.654.321-00', '456.789', '654.321',
      '98888-7777', '97777-6666']) {
      expect(serialized, value).not.toContain(value);
    }
    const [create, update] = store.rows;
    // Fica registrado QUE o campo mudou; o valor de negócio segue legível.
    expect(create!.changes).toMatchObject({ name: [null, 'Maria'], email: ['[dado pessoal]', '[dado pessoal]'], status: [null, 'ativo'] });
    expect(update!.changes).toEqual({
      email: ['[dado pessoal]', '[dado pessoal]'],
      cpf: ['[dado pessoal]', '[dado pessoal]'],
      phone: ['[dado pessoal]', '[dado pessoal]'],
      status: ['ativo', 'inativo'],
    });
    expect(update).toMatchObject({ actorId: 'user-dono', action: 'record.update', recordId: id });
  });

  it('na exclusão, só o nome e o id ficam (nunca o cadastro inteiro)', async () => {
    const { app, records, store } = await buildRecordsFixture();
    const id = records.seed('tasks', { name: 'Maria', ...personal, notes: 'paga sempre atrasado', amount: 10 });
    expect((await send(app, 'DELETE', `/api/tasks/${id}`)).status).toBe(200);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ action: 'record.delete', recordId: id, summary: 'Excluiu uma tarefa: Maria' });
    expect(store.rows[0]!.changes).toEqual({ id: [id, null], name: ['Maria', null] });
  });

  it('na exclusão de registro com título (tarefa), fica o título e o id', async () => {
    const { app, records, store } = await buildRecordsFixture();
    const id = records.seed('tasks', { title: 'Ligar para a Maria', description: 'detalhes', status: 'Aberta' });
    expect((await send(app, 'DELETE', `/api/tasks/${id}`)).status).toBe(200);
    expect(store.rows[0]!.changes).toEqual({ id: [id, null], title: ['Ligar para a Maria', null] });
  });
});

describe('F1-D3 (pedido do coordenador, F1-F3): marcas de demonstração só pelo servidor', () => {
  it('POST com __demo e __demoBatchId grava o registro SEM as marcas', async () => {
    const { app, records } = await buildRecordsFixture();
    const created = await send(app, 'POST', '/api/tasks', { name: 'Cliente real', __demo: true, __demoBatchId: 'lote-falso' });
    expect(created.status).toBe(200);
    const row = records.rows.find((item) => item.id === created.body.data.id)!;
    expect(row).not.toHaveProperty('__demo');
    expect(row).not.toHaveProperty('__demoBatchId');
    expect(created.body.data).not.toHaveProperty('__demo');
  });

  it('registro real nunca vira demonstração pela edição', async () => {
    const { app, records } = await buildRecordsFixture();
    const id = records.seed('tasks', { name: 'Maria' });
    expect((await send(app, 'PATCH', `/api/tasks/${id}`, { name: 'Maria S.', __demo: true, __demoBatchId: 'lote-falso' })).status).toBe(200);
    const row = records.rows.find((item) => item.id === id)!;
    expect(row.name).toBe('Maria S.');
    expect(row).not.toHaveProperty('__demo');
    expect(row).not.toHaveProperty('__demoBatchId');
  });

  it('edição de registro de demonstração mantém as marcas do servidor (valor do cliente ignorado)', async () => {
    const { app, records } = await buildRecordsFixture();
    const id = records.seed('tasks', { name: 'Cliente demo', __demo: true, __demoBatchId: 'lote-1' });
    expect((await send(app, 'PATCH', `/api/tasks/${id}`, { name: 'Cliente demo editado', __demo: false, __demoBatchId: 'outro' })).status).toBe(200);
    const row = records.rows.find((item) => item.id === id)!;
    expect(row).toMatchObject({ name: 'Cliente demo editado', __demo: true, __demoBatchId: 'lote-1' });
  });
});

// ---------------------------------------------------------------------------------------------
// Parte 2: configurações da empresa e ramo (app completo, repositório em memória).
// ---------------------------------------------------------------------------------------------

const jwtSecret = 'placeholder-jwt-secret-at-least-32-chars';

// F1-FIX14: alterar as configurações da empresa exige settings.edit no perfil; o gerente tem o perfil
// pronto de administrador (o operador da plataforma cai no perfil somente leitura numa empresa).
async function platformToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    tenantId: 'tenant_1',
    role: 'manager',
    allowedRoles: ['manager'],
    allowedCompanyIds: [{ companyId: 'company-1', tenantId: 'tenant_1' }],
  } as Partial<JwtClaimsPayload>)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('dz23-auth-test')
    .setAudience('dz23-api-test')
    .setSubject('manager-1')
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(new TextEncoder().encode(jwtSecret));
}

describe('F1-D3: configurações da empresa (company.settings.update e company.branch.change)', () => {
  it('cada PATCH grava um evento: dado cadastral → company.settings.update; ramo → company.branch.change', async () => {
    const store = new FailableAuditStore();
    const context = await buildTestApp({}, { auditTrailRepository: store });
    try {
      const headers = { authorization: `Bearer ${await platformToken()}` };
      const settings = await context.app.inject({ method: 'PATCH', url: '/api/companies/company-1/settings', headers, payload: { tradeName: 'Loja da Ana' } });
      expect(settings.statusCode, settings.body).toBe(200);
      expect(store.rows).toHaveLength(1);
      expect(store.rows[0]).toMatchObject({
        tenantId: 'tenant_1', companyId: 'company-1', actorId: 'manager-1',
        action: 'company.settings.update', resource: 'company', recordId: 'company-1',
      });
      expect(store.rows[0]!.changes).toEqual({ tradeName: [null, 'Loja da Ana'] });

      const branch = await context.app.inject({ method: 'PATCH', url: '/api/companies/company-1/settings', headers, payload: { businessBranch: 'comercio', businessSubtype: 'varejo' } });
      expect(branch.statusCode, branch.body).toBe(200);
      expect(store.rows).toHaveLength(2);
      expect(store.rows[1]).toMatchObject({ action: 'company.branch.change', resource: 'company', recordId: 'company-1' });
      expect(store.rows[1]!.changes).toMatchObject({ businessBranch: [null, 'comercio'], businessSubtype: [null, 'varejo'] });
    } finally {
      await context.close();
    }
  });

  it('se a auditoria falhar, a configuração não é gravada', async () => {
    const store = new FailableAuditStore();
    const context = await buildTestApp({}, { auditTrailRepository: store });
    try {
      const headers = { authorization: `Bearer ${await platformToken()}` };
      store.fail = true;
      const response = await context.app.inject({ method: 'PATCH', url: '/api/companies/company-1/settings', headers, payload: { tradeName: 'Não grava' } });
      expect(response.statusCode).toBeGreaterThanOrEqual(500);
      store.fail = false;
      const read = await context.app.inject({ method: 'GET', url: '/api/companies/company-1/settings', headers });
      expect((read.json() as { data: Record<string, unknown> }).data.tradeName).toBeUndefined();
    } finally {
      await context.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Parte 3: sessão (entrar, sair, trocar de empresa) e 2FA, pelo app completo.
// ---------------------------------------------------------------------------------------------

const loginPassword = 'test-login-passphrase';
const now = '2026-07-02T00:00:00.000Z';

const usersData: InMemoryUserRepositoryData = {
  users: [{ id: 'manager-1', email: 'manager-1@dz23.com.br', status: 'active', profile: { displayName: 'Ana Gerente' }, createdAt: now, updatedAt: now }],
};

function company(id: string, slug: string) {
  return { id, tenantId: 'tenant_1', slug, name: id, status: 'active' as const, type: 'services_and_commerce' as const, createdAt: now, updatedAt: now };
}

async function authContext(store = new FailableAuditStore()) {
  const verifier = new Argon2PasswordVerifier({ memoryCost: 8192, timeCost: 1 });
  const credentials = new InMemoryCredentialRepository({
    credentials: [{
      id: 'credential-1', userId: 'manager-1', passwordHash: await verifier.hashPassword(loginPassword),
      passwordAlgorithm: 'argon2id', passwordVersion: 1, status: 'active', createdAt: now, updatedAt: now,
    }],
  });
  const context = await buildTestApp({}, {
    usersFallbackData: usersData,
    membershipFallbackData: {
      tenantMemberships: [{ actorId: 'manager-1', tenantId: 'tenant_1', role: 'manager', status: 'active' }],
      companyMemberships: [
        { actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-1', role: 'manager', status: 'active' },
        { actorId: 'manager-1', tenantId: 'tenant_1', companyId: 'company-2', role: 'manager', status: 'active' },
      ],
    },
    companiesFallbackData: { companies: [company('company-1', 'company-one'), company('company-2', 'company-two')] },
    credentialRepository: credentials,
    authAttemptRepository: new InMemoryAuthAttemptRepository(),
    authSessionAuditRepository: new InMemoryAuthSessionAuditRepository(),
    auditTrailRepository: store,
  });
  if (!context.app.hasRoute({ method: 'POST', url: '/api/auth/login/totp' })) {
    await registerPublicAuthTotpRoutes(context.app, context.config);
  }
  let clockMs = 1_800_000_000_000;
  const clock = { now: () => new Date(clockMs), advance(seconds: number) { clockMs += seconds * 1000; } };
  const totp = new InMemoryTotpRepository();
  bindTotpService(context.app, new TotpService({ repository: totp, secret: context.config.get('JWT_SECRET'), clock, issuer: 'DZ23' }));
  return { ...context, store, clock, totp };
}

type AuthContext = Awaited<ReturnType<typeof authContext>>;

function refreshCookie(response: { headers: Record<string, unknown> }): string | undefined {
  const raw = response.headers['set-cookie'];
  const cookies = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const cookie = cookies.find((item: string) => item.startsWith('dz23_rt=') && !item.startsWith('dz23_rt=;'));
  return cookie?.split(';')[0];
}

async function login(context: AuthContext) {
  const response = await context.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email: 'manager-1@dz23.com.br', password: loginPassword, tenantSlug: 'tenant-one', companySlug: 'company-one' },
  });
  return { response, cookie: refreshCookie(response) };
}

function authed(context: AuthContext, token: string, method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>, cookie?: string) {
  return context.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}`, ...(cookie ? { cookie } : {}) },
    ...(payload ? { payload } : {}),
  });
}

/** Liga o 2FA pelas rotas e devolve o segredo e os códigos de recuperação. */
async function enableTotp(context: AuthContext, token: string) {
  const setup = await authed(context, token, 'POST', '/api/auth/totp/setup', { currentPassword: loginPassword });
  expect(setup.statusCode, setup.body).toBe(200);
  const secret = base32Decode(new URL(setup.json().data.otpauthUrl as string).searchParams.get('secret') ?? '');
  const confirm = await authed(context, token, 'POST', '/api/auth/totp/confirm', { code: hotp(secret, Math.floor(context.clock.now().getTime() / 30_000)) });
  return { confirm, secret };
}

describe('F1-D3: entrar e sair (auth.login, auth.logout)', () => {
  it('login com senha grava um auth.login no escopo da empresa do login, com a sessão como registro', async () => {
    const context = await authContext();
    try {
      const { response } = await login(context);
      expect(response.statusCode, response.body).toBe(200);
      const events = context.store.rowsFor('auth.login');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        tenantId: 'tenant_1', companyId: 'company-1', actorId: 'manager-1', actorKind: 'user',
        resource: 'session', recordId: response.json().data.sessionId,
      });
      expect(JSON.stringify(events[0])).not.toContain(loginPassword);
    } finally {
      await context.close();
    }
  });

  it('se a auditoria do login falhar, o login falha (503), sem cookie, e a sessão criada é revogada', async () => {
    const context = await authContext();
    try {
      context.store.fail = true;
      const { response, cookie } = await login(context);
      expect(response.statusCode).toBe(503);
      expect(cookie).toBeUndefined();
      expect(await context.sessions.listActiveSessionsByUser('manager-1')).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('logout grava um auth.logout; se a auditoria falhar, o logout continua (sair nunca é bloqueado)', async () => {
    const context = await authContext();
    try {
      const first = await login(context);
      const sessionId = first.response.json().data.sessionId as string;
      const logout = await context.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: first.cookie! }, payload: { sessionId } });
      expect(logout.statusCode, logout.body).toBe(200);
      const events = context.store.rowsFor('auth.logout');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ tenantId: 'tenant_1', companyId: 'company-1', actorId: 'manager-1', resource: 'session', recordId: sessionId });

      const second = await login(context);
      const secondSession = second.response.json().data.sessionId as string;
      context.store.fail = true;
      const blocked = await context.app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: second.cookie! }, payload: { sessionId: secondSession } });
      expect(blocked.statusCode).toBe(200);
      expect((await context.sessions.getSessionById(secondSession))?.status).toBe('revoked');
    } finally {
      await context.close();
    }
  });
});

describe('F1-D3: troca de empresa (session.company.switch)', () => {
  it('grava um evento na empresa de DESTINO, com a sessão nova como registro e a empresa de origem', async () => {
    const context = await authContext();
    try {
      const { response, cookie } = await login(context);
      const token = response.json().data.accessToken as string;
      const switched = await authed(context, token, 'POST', '/api/auth/session/company', { companyId: 'company-2' }, cookie);
      expect(switched.statusCode, switched.body).toBe(200);
      const events = context.store.rowsFor('session.company.switch');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        tenantId: 'tenant_1', companyId: 'company-2', actorId: 'manager-1', actorKind: 'user',
        resource: 'session', recordId: switched.json().data.sessionId,
      });
      expect(events[0]!.changes).toMatchObject({ companyId: ['company-1', 'company-2'] });
    } finally {
      await context.close();
    }
  });

  it('se a auditoria falhar, a troca é desfeita: 503 e a sessão atual continua valendo', async () => {
    const context = await authContext();
    try {
      const { response, cookie } = await login(context);
      const token = response.json().data.accessToken as string;
      context.store.fail = true;
      const switched = await authed(context, token, 'POST', '/api/auth/session/company', { companyId: 'company-2' }, cookie);
      expect(switched.statusCode).toBe(503);
      expect((await authed(context, token, 'GET', '/api/auth/me')).statusCode).toBe(200);
      expect(await context.sessions.listActiveSessionsByUser('manager-1')).toHaveLength(1);
    } finally {
      await context.close();
    }
  });
});

describe('F1-D3: verificação em duas etapas (auth.totp.*), sem segredo na trilha', () => {
  it('ligar grava auth.totp.enable; código de recuperação no login grava auth.totp.recovery_used; desligar grava auth.totp.disable', async () => {
    const context = await authContext();
    try {
      const first = await login(context);
      const token = first.response.json().data.accessToken as string;
      const { confirm, secret } = await enableTotp(context, token);
      expect(confirm.statusCode, confirm.body).toBe(200);
      const recoveryCodes = confirm.json().data.recoveryCodes as string[];
      expect(context.store.rowsFor('auth.totp.enable')).toHaveLength(1);
      expect(context.store.rowsFor('auth.totp.enable')[0]).toMatchObject({ companyId: 'company-1', actorId: 'manager-1', resource: 'user', recordId: 'manager-1' });

      const challenge = await login(context);
      expect(challenge.response.json().data.status).toBe('totp_required');
      const recovered = await context.app.inject({
        method: 'POST', url: '/api/auth/login/totp',
        payload: { challengeId: challenge.response.json().data.challengeId, code: recoveryCodes[0] },
      });
      expect(recovered.statusCode, recovered.body).toBe(200);
      expect(context.store.rowsFor('auth.totp.recovery_used')).toHaveLength(1);
      expect(context.store.rowsFor('auth.totp.recovery_used')[0]).toMatchObject({ companyId: 'company-1', actorId: 'manager-1', resource: 'user', recordId: 'manager-1' });
      // O login concluído com o segundo fator também é um auth.login.
      expect(context.store.rowsFor('auth.login')).toHaveLength(2);

      context.clock.advance(60);
      const newToken = recovered.json().data.accessToken as string;
      const disable = await authed(context, newToken, 'POST', '/api/auth/totp/disable', { code: hotp(secret, Math.floor(context.clock.now().getTime() / 30_000)) });
      expect(disable.statusCode, disable.body).toBe(200);
      expect(context.store.rowsFor('auth.totp.disable')).toHaveLength(1);
      expect(context.store.rowsFor('auth.totp.disable')[0]).toMatchObject({ actorId: 'manager-1', recordId: 'manager-1' });

      const serialized = JSON.stringify(context.store.rows);
      for (const code of recoveryCodes) expect(serialized).not.toContain(code);
      expect(serialized).not.toContain(secret.toString('hex'));
    } finally {
      await context.close();
    }
  });

  it('se a auditoria falhar, o 2FA não liga nem desliga', async () => {
    const context = await authContext();
    try {
      const first = await login(context);
      const token = first.response.json().data.accessToken as string;
      context.store.fail = true;
      const { confirm } = await enableTotp(context, token);
      expect(confirm.statusCode).toBe(503);
      expect(context.totp.snapshot('manager-1')?.confirmedAt ?? null).toBeNull();

      context.store.fail = false;
      context.clock.advance(60);
      const { confirm: enabled, secret } = await enableTotp(context, token);
      expect(enabled.statusCode, enabled.body).toBe(200);
      context.store.fail = true;
      context.clock.advance(60);
      const disable = await authed(context, token, 'POST', '/api/auth/totp/disable', { code: hotp(secret, Math.floor(context.clock.now().getTime() / 30_000)) });
      expect(disable.statusCode).toBe(503);
      expect(context.totp.snapshot('manager-1')?.confirmedAt).toBeInstanceOf(Date);
    } finally {
      await context.close();
    }
  });
});

describe('F1-D3: o app real sempre tem a trilha', () => {
  it('buildApp decora app.auditTrail (sem ela os handlers não teriam onde gravar)', async () => {
    const context = await buildTestApp();
    try {
      expect(context.app.hasDecorator('auditTrail')).toBe(true);
      expect(context.app.auditTrail).toBeInstanceOf(AuditTrailService);
    } finally {
      await context.close();
    }
  });
});
