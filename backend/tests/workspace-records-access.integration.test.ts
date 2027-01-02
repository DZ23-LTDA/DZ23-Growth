import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { defaultCategoryId } from '../api/src/finance/setup/default-chart.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerSearchRoutes } from '../api/src/plugins/search.js';
import { PostgresSearchRepository } from '../api/src/search/search.repository.js';
import { requestScopedSearchAccess } from '../api/src/search/search.service.js';
import {
  handleCreateWorkspaceRecord,
  handleDeleteWorkspaceRecord,
  handleGetWorkspaceRecord,
  handleListWorkspaceRecords,
  handleUpdateWorkspaceRecord,
} from '../api/src/routes/workspace-records/index.js';
import { WorkspaceRecordsRepository } from '../api/src/workspace-records/index.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import '../api/src/plugins/auth.js';
import '../api/src/plugins/access-profiles.js';

/*
 * F1-C3 no Postgres real (banco descartável dz23_f1_c3), empresas A e B sintéticas no mesmo
 * inquilino (o seed da F0 vive no banco principal, que esta tarefa não toca). Perfis lidos do
 * banco (access_profiles/grants/scopes + company_memberships.access_profile_id), registros pelo
 * WorkspaceRecordsRepository de verdade:
 *   - vendedor DELETE /api/tasks/:id → 403 ACCESS_ACTION_DENIED (F2-I3: era contacts, que saiu);
 *   - F3-C5: o financeiro antigo (/api/finance) responde 410 a todos; os casos que usavam o lançamento
 *     antigo restrito à conta ba1 como exemplo agora usam tarefas "só as suas" (o mesmo perfil restrito
 *     ganha tarefas só as suas) e compras (perfil pronto da B): lista só o que alcança, com total certo
 *     (risco 2), registro sem dono negado no detalhe (risco 3, 403, nunca 500), PATCH que passa para outro
 *     dono → 403;
 *   - perfil da B não vale na A; ?companyId=B na sessão da A → 403 (risco 1);
 *   - busca da G1 (GET /api/search) com o AccessService real: respeita escopo de conta, empresa e
 *     view (quem não vê o financeiro não acha lançamento; nada da B aparece).
 * F1-FIX3 item 1: vendedor e financeiro com os papéis de empresa REAIS ('sales'/'financial'). Antes o
 * RBAC grosso (primeira barreira) não os reconhecia e negava tudo; agora viram operador e o perfil
 * gravado decide o resto.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const users = { dono: randomUUID(), vendedor: randomUUID(), financeiro: randomUUID(), financeiroB: randomUUID() };
type UserKey = keyof typeof users;
const memberships: Record<UserKey, { companyId: string; role: string }> = {
  dono: { companyId: companyA, role: 'company_owner' },
  vendedor: { companyId: companyA, role: 'sales' },
  financeiro: { companyId: companyA, role: 'financial' },
  financeiroB: { companyId: companyB, role: 'financial' },
};
const records = {
  contact: randomUUID(), task: randomUUID(), taskB: randomUUID(), ba1: randomUUID(), ba2: randomUUID(), legacy: randomUUID(), contactB: randomUUID(), financeB: randomUUID(),
  // F3-C5: exemplos no lugar do financeiro antigo.
  taskFin: randomUUID(), purchase: randomUUID(), purchaseB: randomUUID(),
  moduleCalendar: randomUUID(), moduleLayout: randomUUID(), moduleB: randomUUID(),
};
/** F3-C4: títulos do razão (a busca do tipo "Título" lê `fin_documents`), preenchidos no `seed`. */
const titles: Record<string, string> = {};
/** Tabelas do razão com linhas do teste, na ordem de limpeza (dependentes antes). */
const FIN_CLEANUP = ['fin_ledger_entries', 'fin_settlements', 'fin_installments', 'fin_allocations', 'fin_documents', 'fin_settings',
  'fin_dre_lines', 'fin_dre_layouts', 'fin_cost_centers', 'fin_categories', 'fin_bank_accounts'] as const;

// F1-FIX12 item 7: chamadas à cobrança feitas pelos handlers (prova de que quem não tem acesso não chega nela).
const billingCalls: unknown[][] = [];

describeWithDatabase('F1-C3: permissões finas nos registros, no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let server: FastifyInstance;

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' })));
    await cleanup();
    await seed();
    server = await buildServer();
  });

  afterAll(async () => {
    await server?.close();
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]);
    // F3-C4: o razão é só inserção; só a limpeza do teste, como dono, desliga os gatilhos na própria transação.
    await admin.query('BEGIN');
    try {
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of FIN_CLEANUP) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of FIN_CLEANUP) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of FIN_CLEANUP) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]);
  }

  async function asApp<T>(companyId: string, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const result = await work();
      await app.query('COMMIT');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  async function seed(): Promise<void> {
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino C3', 'active')", [tenantId, `c3-${tenantId}`]);
    for (const [companyId, name] of [[companyA, 'Empresa A'], [companyB, 'Empresa B']] as const) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [companyId, tenantId, `c3-${companyId}`, name]);
      await asApp(companyId, () => app.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, companyId]));
    }
    // Perfil próprio da A: financeiro só da conta ba1.
    const restricted = await asApp(companyA, async () => {
      const { rows } = await app.query<{ id: string }>("INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Financeiro da conta 1') RETURNING id::text", [tenantId, companyA]);
      const id = rows[0]!.id;
      for (const resource of ['finance_receivables', 'finance_payables']) {
        await app.query("INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, $4, ARRAY['view','create','edit','delete'])", [id, tenantId, companyA, resource]);
      }
      // F3-C5: tarefas "só as suas" no mesmo perfil (o exemplo de registro com alcance restrito).
      await app.query("INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, 'tasks', ARRAY['view','edit'], true)", [id, tenantId, companyA]);
      await app.query("INSERT INTO access_profile_scopes (profile_id, tenant_id, company_id, scope_type, scope_id) VALUES ($1, $2, $3, 'bank_account', 'ba1')", [id, tenantId, companyA]);
      return id;
    });
    const preset = async (companyId: string, key: string) => (await admin.query<{ id: string }>(
      'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, companyId, key],
    )).rows[0]!.id;
    const assigned: Record<UserKey, string> = {
      dono: await preset(companyA, 'dono'),
      vendedor: await preset(companyA, 'vendedor'),
      financeiro: restricted,
      financeiroB: await preset(companyB, 'financeiro'),
    };
    for (const key of Object.keys(users) as UserKey[]) {
      const { companyId, role } = memberships[key];
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `${users[key]}@example.com`, `C3 ${key}`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, users[key]]);
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, companyId, users[key], role, assigned[key]],
      );
    }
    const finance = (bankAccountId: string | null, amount: number) => ({
      description: `Lançamento ${amount}`, customer: 'Cliente', amount, direction: 'receber', status: 'aberta', dueAt: '2026-12-10T12:00:00.000Z',
      ...(bankAccountId ? { bankAccountId } : {}),
    });
    const insert = async (id: string, companyId: string, resource: string, data: Record<string, unknown>) => admin.query(
      'INSERT INTO workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)',
      [id, tenantId, companyId, resource, JSON.stringify(data), users.dono],
    );
    await insert(records.contact, companyA, 'contacts', { name: 'Cliente A' });
    await insert(records.task, companyA, 'tasks', { title: 'Tarefa da A' });
    await insert(records.taskFin, companyA, 'tasks', { title: 'Tarefa do financeiro', ownerId: users.financeiro });
    await insert(records.purchase, companyA, 'purchases', { title: 'Compra da A' });
    await insert(records.purchaseB, companyB, 'purchases', { title: 'Compra da B' });
    await insert(records.ba1, companyA, 'finance', finance('ba1', 100));
    await insert(records.ba2, companyA, 'finance', finance('ba2', 200));
    await insert(records.legacy, companyA, 'finance', finance(null, 300));
    await insert(records.contactB, companyB, 'contacts', { name: 'Cliente B' });
    await insert(records.taskB, companyB, 'tasks', { title: 'Tarefa exclusiva B' });
    await insert(records.financeB, companyB, 'finance', finance('ba1', 999));
    // F1-FIX11: estado de módulo (com configurações) e layout na A; estado de módulo na B.
    await insert(records.moduleCalendar, companyA, 'modules', { recordType: 'module_state', moduleId: 'calendar', enabled: false, settings: { segredo: 'x' } });
    await insert(records.moduleLayout, companyA, 'modules', { recordType: 'workspace_layout', layout: { pinned: ['finance'] } });
    await insert(records.moduleB, companyB, 'modules', { recordType: 'module_state', moduleId: 'inventory', enabled: false, settings: {} });
    // F3-C4: os mesmos lançamentos como títulos do razão (a busca não lê mais o JSON antigo).
    const ledger = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
    for (const [key, companyId, amount] of [['ba1', companyA, 100], ['ba2', companyA, 200], ['legacy', companyA, 300], ['financeB', companyB, 999]] as const) {
      const scope = { tenantId, companyId };
      const view = await database.withTenantScope(scope, async (tx) => {
        await provisionFinanceDefaults(tx, scope);
        return ledger.createDocument(tx, { actorId: users.dono, access: 'system', via: 'api' }, scope, {
          direction: 'receber', description: `Lançamento ${amount}`, competenceDate: '2026-12-01', origin: 'manual', ownerId: users.dono,
          allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), amountCents: amount * 100 }],
          installments: [{ dueDate: '2026-12-10', amountCents: amount * 100 }], idempotencyKey: `c4-g1-${key}-${tenantId}`,
        });
      });
      titles[key] = view.document.id;
    }
  }

  async function buildServer(): Promise<FastifyInstance> {
    const instance = Fastify();
    instance.decorateRequest('authenticated', false);
    instance.decorateRequest('actor', undefined);
    instance.decorateRequest('membershipContext', undefined);
    instance.decorateRequest('authContext', undefined);
    instance.decorate('workspaceRecords', new WorkspaceRecordsRepository(database));
    instance.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
    instance.decorate('automation', { executeEvent: async () => undefined } as unknown as FastifyInstance['automation']);
    instance.decorate('billing', { features: { requireFeature: async (...args: unknown[]) => { billingCalls.push(args); return {}; } } } as unknown as FastifyInstance['billing']);
    instance.decorate('access', new AccessService(new DatabaseAccessRepository(database)));
    instance.addHook('onRequest', async (request) => {
      const key = request.headers['x-test-actor'] as UserKey | undefined;
      if (!key || !(key in users)) return;
      const { companyId, role } = memberships[key];
      const actorId = users[key];
      request.authenticated = true;
      request.actor = { id: actorId, role: 'operator', tenantId, companyId, companyIds: [companyA, companyB] } as FastifyRequest['actor'];
      request.membershipContext = {
        actorId, tenantId, companyId,
        tenantMembership: { tenantId, actorId, role: 'operator', status: 'active' },
        companyMembership: { tenantId, companyId, actorId, role, status: 'active' },
        tenantRole: 'operator', companyRole: role, status: 'active',
        allowedCompanyIds: [companyA, companyB], allowedBusinessUnitIds: [], roles: ['operator', role],
      } as unknown as FastifyRequest['membershipContext'];
    });
    await registerErrorHandlerPlugin(instance);
    // F2-I3: contacts saiu (410); tarefas no lugar, para as mesmas regras de registro genérico.
    for (const resource of ['tasks', 'purchases', 'finance', 'modules'] as const) {
      instance.get(`/api/${resource}`, async (request) => handleListWorkspaceRecords(request, instance, resource));
      instance.get(`/api/${resource}/:id`, async (request) => handleGetWorkspaceRecord(request, instance, resource));
      instance.post(`/api/${resource}`, async (request) => handleCreateWorkspaceRecord(request, instance, resource));
      instance.patch(`/api/${resource}/:id`, async (request) => handleUpdateWorkspaceRecord(request, instance, resource));
      instance.delete(`/api/${resource}/:id`, async (request) => handleDeleteWorkspaceRecord(request, instance, resource));
    }
    // Junção da G1 como no app.ts: busca ligada ao AccessService da requisição.
    await registerSearchRoutes(instance, { repository: new PostgresSearchRepository(database), access: requestScopedSearchAccess(instance.access) });
    await instance.ready();
    return instance;
  }

  async function call(actor: UserKey, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) {
    const response = await server.inject({ method, url, headers: { 'x-test-actor': actor }, ...(payload ? { payload } : {}) });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
    return { status: response.statusCode, body: response.json() as { data: any; error: { code: string } | null } };
  }

  it('busca (G1) com o AccessService real: empresa da sessão e view; F3-C4: títulos do razão (a conta não esconde título, regra da B5)', async () => {
    const search = async (actor: UserKey, url: string) => {
      const response = await server.inject({ method: 'GET', url, headers: { 'x-test-actor': actor } });
      return { status: response.statusCode, ids: response.statusCode === 200 ? (response.json() as { data: { results: Array<{ id: string }> } }).data.results.map((item) => item.id) : [] };
    };
    const financeiro = await search('financeiro', '/api/search?q=Lan%C3%A7amento&types=finance');
    expect(financeiro.status).toBe(200);
    // Escopo de conta: o título aparece (como na lista da API de títulos; a conta só some do detalhe).
    expect(financeiro.ids.sort()).toEqual([titles.ba1, titles.ba2, titles.legacy].sort());
    const dono = await search('dono', '/api/search?q=Lan%C3%A7amento&types=finance');
    expect(dono.ids.sort()).toEqual([titles.ba1, titles.ba2, titles.legacy].sort());
    expect(dono.ids).not.toContain(titles.financeB);
    // O registro antigo do financeiro (JSON) nunca volta na busca.
    for (const id of [records.ba1, records.ba2, records.legacy]) expect(dono.ids).not.toContain(id);
    expect((await search('vendedor', '/api/search?q=Lan%C3%A7amento&types=finance')).ids).toEqual([]);
    expect((await search('dono', `/api/search?q=Cliente&companyId=${companyB}`)).status).toBe(403);
    expect((await search('financeiroB', '/api/search?q=Lan%C3%A7amento&types=finance')).ids).toEqual([titles.financeB]);
  });

  // F2-I3: contacts saiu de workspace_records (410); a mesma regra com tarefas (vendedor não exclui tarefa).
  it('vendedor DELETE /api/tasks/:id → 403 ACCESS_ACTION_DENIED e a tarefa continua lá', async () => {
    const response = await call('vendedor', 'DELETE', `/api/tasks/${records.task}`);
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    const { rows } = await admin.query('SELECT deleted_at FROM workspace_records WHERE id = $1', [records.task]);
    expect(rows).toEqual([{ deleted_at: null }]);
  });

  it('F3-C5: o financeiro antigo responde 410 a todos (inclusive o dono), sem dado e sem mudar o banco', async () => {
    for (const actor of ['dono', 'financeiro', 'vendedor', 'financeiroB'] as const) {
      for (const [method, url, payload] of [
        ['GET', '/api/finance', undefined], ['GET', `/api/finance/${records.ba1}`, undefined],
        ['PATCH', `/api/finance/${records.ba1}`, { bankAccountId: 'ba2' }], ['DELETE', `/api/finance/${records.ba1}`, undefined],
      ] as const) {
        const response = await call(actor, method, url, payload);
        expect(response.status, `${actor} ${method} ${url}`).toBe(410);
        expect(response.body.error?.code).toBe('RESOURCE_MOVED');
        expect(response.body.data).toBeNull();
      }
    }
    const { rows } = await admin.query<{ bank: string; deleted: Date | null }>("SELECT data->>'bankAccountId' AS bank, deleted_at AS deleted FROM workspace_records WHERE id = $1", [records.ba1]);
    expect(rows).toEqual([{ bank: 'ba1', deleted: null }]);
  });

  // F3-C5: o exemplo era o financeiro restrito à conta ba1; agora tarefas "só as suas" do mesmo perfil.
  it('perfil restrito lista só as tarefas dele, com total 1 (risco 2); a tarefa sem dono nega no detalhe (risco 3)', async () => {
    const response = await call('financeiro', 'GET', '/api/tasks');
    expect(response.status).toBe(200);
    expect(response.body.data.items.map((item: { id: string }) => item.id)).toEqual([records.taskFin]);
    expect(response.body.data.total).toBe(1);
    const orphan = await call('financeiro', 'GET', `/api/tasks/${records.task}`);
    expect(orphan.status).toBe(404);
    expect(orphan.body.error?.code).toMatch(/_NOT_FOUND$/u);
  });

  it('PATCH que passa a tarefa para outro dono → 403 e nada muda no banco', async () => {
    const response = await call('financeiro', 'PATCH', `/api/tasks/${records.taskFin}`, { ownerId: users.dono });
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_OWN_ONLY');
    const { rows } = await admin.query<{ owner: string }>("SELECT data->>'ownerId' AS owner FROM workspace_records WHERE id = $1", [records.taskFin]);
    expect(rows).toEqual([{ owner: users.financeiro }]);
  });

  it('dono da A vê as tarefas da A e nenhuma da B', async () => {
    const response = await call('dono', 'GET', '/api/tasks');
    expect(response.body.data.items.map((item: { id: string }) => item.id).sort()).toEqual([records.task, records.taskFin].sort());
    expect(response.body.data.total).toBe(2);
  });

  it('?companyId= da B na sessão da A → 403 (risco 1), sem dado da B', async () => {
    const response = await call('dono', 'GET', `/api/tasks?companyId=${companyB}`);
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('WORKSPACE_RECORD_COMPANY_DENIED');
    expect(JSON.stringify(response.body)).not.toContain('Tarefa exclusiva B');
  });

  it('F1-FIX11: vendedor e financeiro (sem configurações) leem só o estado dos módulos da A; gravar segue negado', async () => {
    for (const actor of ['vendedor', 'financeiro'] as const) {
      const response = await call(actor, 'GET', '/api/modules');
      expect(response.status, actor).toBe(200);
      expect(response.body.data.items, actor).toEqual([{ id: records.moduleCalendar, recordType: 'module_state', moduleId: 'calendar', enabled: false }]);
      expect(response.body.data.total, actor).toBe(1);
    }
    const denied = await call('vendedor', 'PATCH', `/api/modules/${records.moduleCalendar}`, { enabled: true });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    const stored = await admin.query<{ data: { enabled: boolean } }>('SELECT data FROM workspace_records WHERE id = $1', [records.moduleCalendar]);
    expect(stored.rows[0]!.data.enabled).toBe(false);
    const hidden = await call('vendedor', 'GET', `/api/modules/${records.moduleCalendar}`);
    expect(hidden.status).toBe(404);
    expect(hidden.body.error?.code).toMatch(/_NOT_FOUND$/u);
    // O dono vê os registros completos da A (estado com configurações e layout), nada da B.
    const owner = await call('dono', 'GET', '/api/modules');
    expect(owner.status).toBe(200);
    expect(owner.body.data.items.map((item: { id: string }) => item.id).sort()).toEqual([records.moduleCalendar, records.moduleLayout].sort());
  });

  it('F1-FIX12: sem configurações, gravar módulo é 403 antes da transição (409/422) e da cobrança, no banco real', async () => {
    billingCalls.length = 0;
    const attempts: Array<['POST' | 'PATCH' | 'DELETE', string, Record<string, unknown> | undefined]> = [
      // Já existe estado do calendário na A: a transição real responderia 409.
      ['POST', '/api/modules', { recordType: 'module_state', moduleId: 'calendar', enabled: true }],
      // Módulo fora do catálogo: 422.
      ['POST', '/api/modules', { recordType: 'module_state', moduleId: 'nao-existe', enabled: true }],
      // Módulo pago: chamaria a cobrança.
      ['POST', '/api/modules', { recordType: 'module_state', moduleId: 'purchases', enabled: true }],
      // Trocar o módulo de um registro: 409.
      ['PATCH', `/api/modules/${records.moduleCalendar}`, { moduleId: 'purchases', enabled: true }],
      // Registro que não existe: 404 para quem pode; 403 para quem não pode.
      ['PATCH', '/api/modules/00000000-0000-4000-8000-000000000999', { enabled: true }],
      ['DELETE', '/api/modules/00000000-0000-4000-8000-000000000999', undefined],
    ];
    for (const actor of ['vendedor', 'financeiro'] as const) {
      for (const [method, url, payload] of attempts) {
        const response = await call(actor, method, url, payload);
        expect(response.status, `${actor} ${method} ${url} ${JSON.stringify(payload)}`).toBe(403);
        expect(response.body.error?.code).toBe('ACCESS_ACTION_DENIED');
      }
    }
    expect(billingCalls).toEqual([]);
    const stored = await admin.query<{ total: string }>("SELECT count(*) AS total FROM workspace_records WHERE tenant_id = $1 AND company_id = $2 AND resource = 'modules'", [tenantId, companyA]);
    expect(Number(stored.rows[0]!.total)).toBe(2);
    // O dono continua recebendo a resposta do estado (409 do módulo repetido).
    expect((await call('dono', 'POST', '/api/modules', { recordType: 'module_state', moduleId: 'calendar', enabled: true })).status).toBe(409);
  });

  it('o perfil vem da empresa da sessão: o financeiro da B vê só a B, com o perfil pronto da B', async () => {
    // F3-C5: o exemplo era a lista do financeiro antigo; agora compras (o perfil pronto financeiro vê compras).
    const response = await call('financeiroB', 'GET', '/api/purchases');
    expect(response.status).toBe(200);
    expect(response.body.data.items.map((item: { id: string }) => item.id)).toEqual([records.purchaseB]);
    const access = await new AccessService(new DatabaseAccessRepository(database)).effectiveFor(tenantId, companyA, users.financeiroB, { activeTenantRole: null, companyRole: 'accountant' });
    // Sem vínculo na A, o perfil gravado na B não vale: cai no preset do papel (contador), lido da A.
    const presetA = (await admin.query<{ id: string }>("SELECT id::text FROM access_profiles WHERE company_id = $1 AND preset_key = 'contador'", [companyA])).rows[0]!.id;
    expect(access.profileId).toBe(presetA);
  });
});
