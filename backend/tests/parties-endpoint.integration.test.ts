import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PartiesService, drizzlePartiesStore } from '../api/src/parties/index.js';
import { registerPartiesRoutes } from '../api/src/plugins/parties.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlanoPara } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F2-B3 pela API inteira no Postgres real (banco descartável dz23_f2_b3; a API conecta como dz23_app,
 * com RLS). Perfis lidos do banco: os prontos provisionados em cada empresa e gravados no vínculo.
 *   - comprador (preset da A2) cria fornecedor: linha em `parties` e `party.create` na `audit_trail`,
 *     na mesma transação (mesmo recordId), na empresa A;
 *   - empresa B não acha a pessoa da A: by-document 404, leitura por id 404, lista vazia;
 *   - mesma idempotencyKey em 5 pedidos simultâneos: um cadastro só, todos com o mesmo id;
 *   - chaves diferentes e o mesmo CNPJ em paralelo: um 201, os outros 409 com o id do vencedor;
 *   - vendedor não altera pessoa que também é fornecedor (403, nada muda no banco);
 *   - somente leitura recebe o CPF mascarado; exclusão lógica grava deleted_at e party.delete.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyA = randomUUID();
const companyB = randomUUID();
const users = { donoA: randomUUID(), vendedorA: randomUUID(), compradorA: randomUUID(), leituraA: randomUUID(), donoB: randomUUID(), proprioA: randomUUID() };
type UserKey = keyof typeof users;
const memberships: Record<UserKey, { company: string; role: string; preset: string }> = {
  donoA: { company: companyA, role: 'company_owner', preset: 'dono' },
  vendedorA: { company: companyA, role: 'sales', preset: 'vendedor' },
  // Comprador não tem papel de vínculo próprio: perfil pronto gravado no vínculo (como na tela de perfis).
  compradorA: { company: companyA, role: 'operator', preset: 'comprador' },
  leituraA: { company: companyA, role: 'viewer', preset: 'somente_leitura' },
  donoB: { company: companyB, role: 'company_owner', preset: 'dono' },
  // Perfil PERSONALIZADO gravado no banco: clientes "só os seus".
  proprioA: { company: companyA, role: 'sales', preset: 'personalizado' },
};
const ownOnlyProfile = randomUUID();

// Sintéticos com DV válido, só para teste.
const CNPJ = '11.222.333/0001-81';
const CNPJ_2 = '11.444.777/0001-61';
const CPF = '529.982.247-25';

describeWithDatabase('F2-B3: API de pessoas no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const appClient = new Client({ connectionString: appUrl });
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let partiesDatabase: DatabaseService;

  beforeAll(async () => {
    await admin.connect();
    await appClient.connect();
    await cleanup();
    await seed();
    partiesDatabase = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '10', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000',
    })));
    // Pessoas e trilha no Postgres (o app de teste usa memória por padrão): o evento entra na transação da mudança.
    const parties = {
      store: drizzlePartiesStore(partiesDatabase),
      audit: new AuditTrailService({ repository: new DrizzleAuditTrailRepository(partiesDatabase), nodeEnv: 'test' }),
    };
    const testOptions = {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      billing: cobrancaComPlanoPara('business', [{ tenantId, companyId: companyA }, { tenantId, companyId: companyB }]),
      // Junção (helpers/app.ts → buildApp): chega ao registerPartiesRoutes do app.ts.
      parties,
    };
    context = await buildTestApp(
      { DATABASE_URL: appUrl, DATABASE_POOL_MAX: '10', DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '10000' },
      testOptions,
    );
    // Antes da junção aplicada, o próprio teste registra as rotas com as mesmas dependências.
    if (!context.app.hasRoute({ method: 'GET', url: '/api/parties' })) await registerPartiesRoutes(context.app, parties);
    await context.app.ready();
  }, 120_000);

  afterAll(async () => {
    try {
      await context?.close();
      await partiesDatabase?.shutdown();
      await cleanup();
    } finally {
      await appClient.end();
      await admin.end();
    }
  });

  async function cleanup(): Promise<void> {
    // A trilha é só-inserção para a app; o migrador limpa o que o teste gravou (se puder).
    await admin.query('DELETE FROM public.audit_trail WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]);
  }

  async function asApp<T extends Record<string, unknown>>(text: string, values: unknown[], scopeCompany: string): Promise<T[]> {
    await appClient.query('BEGIN');
    try {
      await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, scopeCompany]);
      const { rows } = await appClient.query<T>(text, values);
      await appClient.query('COMMIT');
      return rows;
    } catch (error) {
      await appClient.query('ROLLBACK');
      throw error;
    }
  }

  async function seed(): Promise<void> {
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino F2-B3', 'active')", [tenantId, `f2b3-${run}`]);
    for (const [company, label] of [[companyA, 'a'], [companyB, 'b']] as const) {
      await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, 'active')", [company, tenantId, `f2b3-${label}-${run}`, `Empresa ${label.toUpperCase()} F2-B3`]);
      await asApp('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, company], company);
    }
    await asApp("INSERT INTO access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Clientes só os seus F2-B3')", [ownOnlyProfile, tenantId, companyA], companyA);
    await asApp(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, 'customers', ARRAY['view','create','edit'], true)",
      [ownOnlyProfile, tenantId, companyA],
      companyA,
    );
    for (const key of Object.keys(users) as UserKey[]) {
      const { company, role, preset } = memberships[key];
      const profile = preset === 'personalizado' ? { rows: [{ id: ownOnlyProfile }] } : await admin.query<{ id: string }>(
        'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, company, preset],
      );
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `f2b3-${key}-${run}@exemplo.test`, `F2-B3 ${key}`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, users[key]]);
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, company, users[key], role, profile.rows[0]!.id],
      );
    }
  }

  async function token(key: UserKey): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    return new SignJWT({ tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId, companyId: memberships[key].company }] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(users[key]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function call(key: UserKey, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) {
    return context.app.inject({ method, url, headers: { authorization: `Bearer ${await token(key)}` }, ...(payload ? { payload } : {}) });
  }

  type Body = { data: Record<string, unknown> & { id?: string; items?: Array<Record<string, unknown>>; total?: number }; error: { code: string; details: Record<string, unknown> } | null };
  const json = (response: { body: string }) => JSON.parse(response.body) as Body;

  function supplier(overrides: Record<string, unknown> = {}) {
    return { idempotencyKey: `f2b3-${randomUUID()}`, kind: 'pj', roles: ['supplier'], name: 'Distribuidora Alfa Ltda', document: CNPJ, ...overrides };
  }

  it('comprador cria fornecedor: linha em parties e party.create na audit_trail com o mesmo id, na empresa A', async () => {
    const response = await call('compradorA', 'POST', '/api/parties', supplier());
    expect(response.statusCode, response.body).toBe(201);
    const id = json(response).data.id!;
    const rows = await admin.query('SELECT company_id, owner_id, roles, document_value FROM public.parties WHERE id = $1', [id]);
    expect(rows.rows).toEqual([{ company_id: companyA, owner_id: users.compradorA, roles: ['supplier'], document_value: '11222333000181' }]);
    const audit = await admin.query("SELECT company_id, actor_id, resource FROM public.audit_trail WHERE tenant_id = $1 AND action = 'party.create' AND record_id = $2", [tenantId, id]);
    expect(audit.rows).toEqual([{ company_id: companyA, actor_id: users.compradorA, resource: 'parties' }]);
  });

  it('empresa B não acha a pessoa da A: by-document 404, leitura por id 404, lista vazia', async () => {
    const created = await call('donoA', 'POST', '/api/parties', supplier({ document: CNPJ_2, name: 'Só da A' }));
    expect(created.statusCode, created.body).toBe(201);
    const id = json(created).data.id!;
    expect((await call('donoA', 'GET', '/api/parties/by-document/11444777000161')).statusCode).toBe(200);
    const byDocument = await call('donoB', 'GET', '/api/parties/by-document/11444777000161');
    expect(byDocument.statusCode).toBe(404);
    expect((await call('donoB', 'GET', `/api/parties/${id}`)).statusCode).toBe(404);
    const list = json(await call('donoB', 'GET', '/api/parties?role=supplier')).data;
    expect(list.total).toBe(0);
    // O mesmo CNPJ pode existir na B (cadastro de cada empresa).
    expect((await call('donoB', 'POST', '/api/parties', supplier({ document: CNPJ_2 }))).statusCode).toBe(201);
  });

  it('mesma idempotencyKey em 5 pedidos simultâneos: um cadastro só, mesmo id, um evento na trilha', async () => {
    const payload = supplier({ document: undefined, name: `Sem documento ${run}` });
    const responses = await Promise.all(Array.from({ length: 5 }, () => call('donoA', 'POST', '/api/parties', payload)));
    expect(responses.map((response) => response.statusCode)).toEqual([201, 201, 201, 201, 201]);
    const ids = new Set(responses.map((response) => json(response).data.id));
    expect(ids.size).toBe(1);
    const [id] = [...ids];
    const rows = await admin.query('SELECT count(*)::int AS total FROM public.parties WHERE tenant_id = $1 AND name = $2', [tenantId, `Sem documento ${run}`]);
    expect(rows.rows[0].total).toBe(1);
    const audit = await admin.query("SELECT count(*)::int AS total FROM public.audit_trail WHERE tenant_id = $1 AND action = 'party.create' AND record_id = $2", [tenantId, id]);
    expect(audit.rows[0].total).toBe(1);
  });

  it('chaves diferentes e o mesmo CNPJ em paralelo: um 201, os outros 409 com o id do vencedor', async () => {
    const document = '45.723.174/0001-10';
    const responses = await Promise.all(Array.from({ length: 4 }, (_, index) => call('donoA', 'POST', '/api/parties', supplier({ document, name: `Corrida ${index}` }))));
    const winners = responses.filter((response) => response.statusCode === 201);
    const losers = responses.filter((response) => response.statusCode === 409);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(3);
    const winnerId = json(winners[0]!).data.id;
    for (const loser of losers) expect(json(loser).error).toMatchObject({ code: 'PARTY_DOCUMENT_DUPLICATE', details: { existingId: winnerId } });
  });

  it('vendedor não altera pessoa que também é fornecedor: 403 e nada muda no banco', async () => {
    const created = await call('donoA', 'POST', '/api/parties', { idempotencyKey: `f2b3-${randomUUID()}`, kind: 'pf', roles: ['customer', 'supplier'], name: 'Pessoa Dupla', document: CPF });
    expect(created.statusCode, created.body).toBe(201);
    const id = json(created).data.id!;
    const response = await call('vendedorA', 'PATCH', `/api/parties/${id}`, { name: 'Trocado' });
    expect(response.statusCode).toBe(403);
    expect(json(response).error?.code).toBe('ACCESS_ACTION_DENIED');
    const row = await admin.query('SELECT name FROM public.parties WHERE id = $1', [id]);
    expect(row.rows[0].name).toBe('Pessoa Dupla');
    // Somente leitura recebe o CPF mascarado; quem edita (dono) recebe inteiro.
    const readOnly = json(await call('leituraA', 'GET', `/api/parties/${id}`)).data;
    expect(readOnly.document).toEqual({ kind: 'cpf', value: '***.982.247-**', masked: true });
    expect(json(await call('donoA', 'GET', `/api/parties/${id}`)).data.document).toEqual({ kind: 'cpf', value: '52998224725' });
  });

  it('"só os seus" (perfil gravado no banco): a lista e o total trazem só os cadastros do próprio usuário', async () => {
    expect((await call('donoA', 'POST', '/api/parties', { idempotencyKey: `f2b3-${randomUUID()}`, kind: 'pj', roles: ['customer'], name: `Do dono ${run}` })).statusCode).toBe(201);
    const mine = await call('proprioA', 'POST', '/api/parties', { idempotencyKey: `f2b3-${randomUUID()}`, kind: 'pj', roles: ['customer'], name: `Do próprio ${run}` });
    expect(mine.statusCode, mine.body).toBe(201);
    const list = json(await call('proprioA', 'GET', '/api/parties?role=customer')).data;
    expect(list.total).toBe(1);
    expect(list.items?.map((item) => item.name)).toEqual([`Do próprio ${run}`]);
    const owner = json(await call('donoA', 'GET', '/api/parties?role=customer')).data;
    expect(owner.total).toBeGreaterThanOrEqual(2);
  });

  it('PATCH e DELETE: alteração e exclusão lógica no banco, com party.update e party.delete na trilha', async () => {
    const created = await call('donoA', 'POST', '/api/parties', supplier({ document: undefined, name: `Para excluir ${run}` }));
    const id = json(created).data.id!;
    const patched = await call('donoA', 'PATCH', `/api/parties/${id}`, { tradeName: 'Fantasia', paymentTermsDays: 45 });
    expect(patched.statusCode, patched.body).toBe(200);
    expect(json(patched).data).toMatchObject({ tradeName: 'Fantasia', paymentTermsDays: 45 });
    const deleted = await call('donoA', 'DELETE', `/api/parties/${id}`);
    expect(deleted.statusCode, deleted.body).toBe(204);
    const row = await admin.query('SELECT deleted_at IS NOT NULL AS deleted FROM public.parties WHERE id = $1', [id]);
    expect(row.rows[0].deleted).toBe(true);
    expect((await call('donoA', 'GET', `/api/parties/${id}`)).statusCode).toBe(404);
    const audit = await admin.query('SELECT action FROM public.audit_trail WHERE tenant_id = $1 AND record_id = $2 ORDER BY occurred_at', [tenantId, id]);
    expect(audit.rows.map((item: { action: string }) => item.action)).toEqual(expect.arrayContaining(['party.create', 'party.update', 'party.delete']));
  });

  /*
   * F2-FIX2 (auditoria DeepSeek da onda 2), no Postgres: a busca do banco (search_text com índice
   * de trigrama) não deixa quem vê o CPF mascarado confirmá-lo; by-document e 409 também não.
   */
  const CPF_DUPLA = '111.444.777-35';
  const CPF_PROPRIO = '123.456.789-09';

  async function total(key: UserKey, role: string, q: string): Promise<number> {
    const response = await call(key, 'GET', `/api/parties?role=${role}&q=${encodeURIComponent(q)}`);
    expect(response.statusCode, response.body).toBe(200);
    return json(response).data.total!;
  }

  it('F2-FIX2: busca por CPF inteiro não casa para quem vê o CPF mascarado (leitura; vendedor diante de cliente+fornecedor); casa para quem edita; nome continua', async () => {
    const created = await call('donoA', 'POST', '/api/parties', { idempotencyKey: `f2fix2-${randomUUID()}`, kind: 'pf', roles: ['customer', 'supplier'], name: `Dupla Oculta ${run}`, document: CPF_DUPLA });
    expect(created.statusCode, created.body).toBe(201);
    for (const q of ['11144477735', CPF_DUPLA]) {
      expect(await total('leituraA', 'customer', q), `leitura ${q}`).toBe(0);
      // Vendedor vê (cliente), mas não edita (fornecedor): CPF mascarado → não casa.
      expect(await total('vendedorA', 'customer', q), `vendedor ${q}`).toBe(0);
      expect(await total('donoA', 'customer', q), `dono ${q}`).toBe(1);
    }
    expect(await total('leituraA', 'customer', `Dupla Oculta ${run}`)).toBe(1);
    expect(await total('vendedorA', 'customer', `dupla oculta ${run}`)).toBe(1);
    // CNPJ não é dado pessoal: quem só vê continua achando.
    const company = await call('donoA', 'POST', '/api/parties', supplier({ document: '33.444.555/0001-81', name: `Fornecedor CNPJ ${run}` }));
    expect(company.statusCode, company.body).toBe(201);
    expect(await total('leituraA', 'supplier', '33444555000181')).toBe(1);
    expect(await total('leituraA', 'supplier', '33.444.555/0001-81')).toBe(1);
    // by-document: o mesmo 404 do inexistente para quem vê o CPF mascarado.
    expect((await call('leituraA', 'GET', '/api/parties/by-document/11144477735')).statusCode).toBe(404);
    expect((await call('vendedorA', 'GET', '/api/parties/by-document/11144477735')).statusCode).toBe(404);
    expect((await call('donoA', 'GET', '/api/parties/by-document/11144477735')).statusCode).toBe(200);
  });

  it('F2-FIX2: "só os seus" acha o CPF do próprio cadastro (ramo owner_id = ator no SQL)', async () => {
    const mine = await call('proprioA', 'POST', '/api/parties', { idempotencyKey: `f2fix2-${randomUUID()}`, kind: 'pf', roles: ['customer'], name: `CPF Próprio ${run}`, document: CPF_PROPRIO });
    expect(mine.statusCode, mine.body).toBe(201);
    expect(await total('proprioA', 'customer', '12345678909')).toBe(1);
    expect(await total('proprioA', 'customer', CPF_PROPRIO)).toBe(1);
  });

  it('F2-FIX2: 409 de CPF que quem cria vê só mascarado → PARTY_DOCUMENT_UNAVAILABLE genérico; dono recebe o atalho', async () => {
    const response = await call('vendedorA', 'POST', '/api/parties', { idempotencyKey: `f2fix2-${randomUUID()}`, kind: 'pf', roles: ['customer'], name: 'Tentativa', document: CPF_DUPLA });
    expect(response.statusCode).toBe(409);
    expect(json(response).error).toMatchObject({ code: 'PARTY_DOCUMENT_UNAVAILABLE', details: {} });
    expect(JSON.parse(response.body).error.message).toBe('Não foi possível usar este documento. Peça a quem administra os cadastros.');
    const owner = await call('donoA', 'POST', '/api/parties', { idempotencyKey: `f2fix2-${randomUUID()}`, kind: 'pf', roles: ['customer'], name: 'Tentativa', document: CPF_DUPLA });
    expect(json(owner).error?.code).toBe('PARTY_DOCUMENT_DUPLICATE');
    expect(json(owner).error?.details).toHaveProperty('existingId');
  });

  it('F2-FIX2: troca de papéis calculada sobre a linha travada no Postgres (papel ganho no meio não se perde)', async () => {
    const created = await call('donoA', 'POST', '/api/parties', supplier({ document: undefined, roles: ['customer'], name: `Papéis ${run}` }));
    expect(created.statusCode, created.body).toBe(201);
    const id = json(created).data.id!;
    const service = new PartiesService(drizzlePartiesStore(partiesDatabase));
    const context = { scope: { tenantId, companyId: companyA }, actorId: users.donoA, audit: async () => undefined, canSee: () => true };
    const stale = (await service.get(context.scope, id))!;
    await service.changeRoles(context, id, stale, { add: ['supplier'] }, () => undefined);
    const seen: string[][] = [];
    const after = await service.changeRoles(context, id, stale, { add: ['carrier'] }, (locked) => { seen.push(locked.roles); });
    expect(after.roles).toEqual(['customer', 'supplier', 'carrier']);
    expect(seen).toEqual([['customer', 'supplier']]);
    const row = await admin.query('SELECT roles FROM public.parties WHERE id = $1', [id]);
    expect(row.rows[0].roles).toEqual(['customer', 'supplier', 'carrier']);
  });
});
