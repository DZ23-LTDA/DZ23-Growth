import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

/*
 * F1-FIX14 no Postgres real (banco descartável; a API conecta como dz23_app, com RLS ativo). Perfis
 * lidos do banco: os perfis prontos provisionados na empresa e gravados no vínculo de cada membro.
 * Prova, pela API inteira:
 *   - automações: vendedor, financeiro e contador recebem 403 ao ler e ao gravar regra, e nenhuma
 *     regra é gravada; o dono cria e lê a regra (linha no banco);
 *   - inteligência operacional: a linha do tempo e as próximas ações saem item a item pelo perfil
 *     (o vendedor não vê a cobrança nem a conta; o financeiro vê a cobrança e não vê o negócio);
 *   - treino da base de conhecimento e configurações da empresa: 403 sem gravar nada.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyId = randomUUID();
const users = { dono: randomUUID(), financeiro: randomUUID(), contador: randomUUID(), vendedor: randomUUID() };
type UserKey = keyof typeof users;
const memberships: Record<UserKey, { role: string; preset: string }> = {
  dono: { role: 'company_owner', preset: 'dono' },
  financeiro: { role: 'financial', preset: 'financeiro' },
  contador: { role: 'accountant', preset: 'contador' },
  vendedor: { role: 'sales', preset: 'vendedor' },
};
const ids = { finance: randomUUID(), deal: randomUUID(), task: randomUUID(), knowledge: randomUUID() };

describeWithDatabase('F1-FIX14: automações, inteligência operacional e configurações decidem pelo perfil, no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const appClient = new Client({ connectionString: appUrl });
  let context: Awaited<ReturnType<typeof buildTestApp>>;

  beforeAll(async () => {
    await admin.connect();
    await appClient.connect();
    await cleanup();
    await seed();
    context = await buildTestApp(
      { DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' },
      { moduleAccess: new InMemoryWorkspaceModuleAccessService(), billing: cobrancaComPlano('business', tenantId, companyId) },
    );
  }, 120_000);

  afterAll(async () => {
    await context?.close();
    await cleanup().catch(() => undefined);
    await appClient.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM workspace_activity_events WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [Object.values(users)]);
  }

  async function seed(): Promise<void> {
    await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino FIX14', 'active')", [tenantId, `fix14-${run}`]);
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa FIX14', 'active')", [companyId, tenantId, `fix14-${run}`]);
    await asApp('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, companyId]);
    for (const key of Object.keys(users) as UserKey[]) {
      const { role, preset } = memberships[key];
      const profile = await admin.query<{ id: string }>(
        'SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = $3', [tenantId, companyId, preset],
      );
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [users[key], `fix14-${key}-${run}@exemplo.test`, `FIX14 ${key}`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, users[key]]);
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, $5, 'active', $6)",
        [randomUUID(), tenantId, companyId, users[key], role, profile.rows[0]!.id],
      );
    }
    const old = '2026-01-01T00:00:00Z';
    const record = (id: string, resource: string, data: Record<string, unknown>) => asApp(
      'INSERT INTO workspace_records (id, tenant_id, company_id, resource, data, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)',
      [id, tenantId, companyId, resource, JSON.stringify(data), old],
    );
    await record(ids.finance, 'finance', { title: 'Cobrança FIX14 sigilosa', description: 'Cobrança FIX14 sigilosa', direction: 'receivable', status: 'overdue', amount: 990 });
    await record(ids.deal, 'deals', { title: 'Negócio FIX14 do colega', status: 'open', ownerId: users.dono });
    await record(ids.task, 'tasks', { title: 'Tarefa FIX14', status: 'open', dueDate: '2026-01-02' });
    await record(ids.knowledge, 'knowledge', { title: 'Política FIX14', content: 'Trocas em 7 dias.' });
    // A trilha de atividade (workspace_activity_events) nasce do gatilho trg_workspace_activity em cada registro.
  }

  async function token(key: UserKey): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    return new SignJWT({ tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId, companyId }] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject(users[key]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function call(key: UserKey, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: Record<string, unknown>) {
    return context.app.inject({
      method, url,
      headers: { authorization: `Bearer ${await token(key)}`, 'idempotency-key': `fix14-${randomUUID()}` },
      ...(payload ? { payload } : {}),
    });
  }

  /** Como dz23_app no escopo da empresa (RLS ativo: sem o escopo, nada aparece). */
  async function asApp<T extends Record<string, unknown>>(text: string, values: unknown[]): Promise<T[]> {
    await appClient.query('BEGIN');
    try {
      await appClient.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      const { rows } = await appClient.query<T>(text, values);
      await appClient.query('COMMIT');
      return rows;
    } catch (error) {
      await appClient.query('ROLLBACK');
      throw error;
    }
  }

  async function countRules(): Promise<number> {
    const rows = await asApp<{ total: string }>("SELECT count(*)::text AS total FROM workspace_records WHERE tenant_id = $1 AND resource = 'automations' AND data->>'recordType' = 'automation_rule' AND deleted_at IS NULL", [tenantId]);
    return Number(rows[0]!.total);
  }

  it('automações: só o dono grava e lê regra; os outros perfis recebem 403 e nada é gravado', async () => {
    const rule = { templateKey: 'sales-lead-follow-up', name: 'Regra FIX14', status: 'draft' };
    for (const key of ['vendedor', 'financeiro', 'contador'] as const) {
      const write = await call(key, 'POST', '/api/automation/rules', rule);
      expect(write.statusCode, `${key}: ${write.body}`).toBe(403);
      expect(write.json().error.code).toBe('ACCESS_ACTION_DENIED');
      const read = await call(key, 'GET', '/api/automation/rules');
      expect(read.statusCode, `${key}: ${read.body}`).toBe(403);
    }
    expect(await countRules()).toBe(0);

    const created = await call('dono', 'POST', '/api/automation/rules', rule);
    expect(created.statusCode, created.body).toBe(200);
    expect(await countRules()).toBe(1);
    const listed = await call('dono', 'GET', '/api/automation/rules');
    expect(listed.statusCode, listed.body).toBe(200);
    expect(JSON.stringify(listed.json().data)).toContain('Regra FIX14');
  }, 120_000);

  it('inteligência operacional: cada item pelo perfil, sem 403 geral', async () => {
    const sellerTimeline = await call('vendedor', 'GET', '/api/operational-intelligence/timeline');
    expect(sellerTimeline.statusCode, sellerTimeline.body).toBe(200);
    expect(sellerTimeline.body).toContain('Tarefa FIX14');
    expect(sellerTimeline.body).not.toContain('Cobrança FIX14');
    expect(sellerTimeline.body).not.toContain('Negócio FIX14 do colega');

    const financeTimeline = await call('financeiro', 'GET', '/api/operational-intelligence/timeline');
    expect(financeTimeline.statusCode, financeTimeline.body).toBe(200);
    expect(financeTimeline.body).toContain('Cobrança FIX14 sigilosa');
    expect(financeTimeline.body).not.toContain('Tarefa FIX14');
    expect(financeTimeline.body).not.toContain('Negócio FIX14');

    const kinds = async (key: UserKey) => {
      const response = await call(key, 'GET', '/api/operational-intelligence/next-best-actions');
      expect(response.statusCode, `${key}: ${response.body}`).toBe(200);
      return (response.json().data as Array<{ kind: string }>).map((item) => item.kind).sort();
    };
    expect(await kinds('vendedor')).toEqual(['task']);
    expect(await kinds('financeiro')).toEqual(['collection']);
    expect(await kinds('dono')).toEqual(['collection', 'follow_up', 'task']);
  }, 120_000);

  it('treino da base e configurações da empresa: 403 sem gravar; o dono altera as configurações', async () => {
    const train = await call('vendedor', 'POST', `/api/knowledge/${ids.knowledge}/train`);
    expect(train.statusCode, train.body).toBe(403);
    expect(train.json().error.code).toBe('ACCESS_ACTION_DENIED');
    const trained = await asApp<{ trained: string | null }>("SELECT data->>'trainedAt' AS trained FROM workspace_records WHERE id = $1", [ids.knowledge]);
    expect(trained).toEqual([{ trained: null }]);

    for (const key of ['vendedor', 'financeiro', 'contador'] as const) {
      const settings = await call(key, 'PATCH', `/api/companies/${companyId}/settings`, { tradeName: 'Nome FIX14' });
      expect(settings.statusCode, `${key}: ${settings.body}`).toBe(403);
      expect(settings.json().error.code).toBe('ACCESS_ACTION_DENIED');
      const company = await call(key, 'PATCH', `/api/companies/${companyId}`, { name: 'Empresa trocada' });
      expect(company.statusCode, `${key}: ${company.body}`).toBe(403);
    }
    const name = await admin.query<{ name: string }>('SELECT name FROM companies WHERE id = $1', [companyId]);
    expect(name.rows[0]!.name).toBe('Empresa FIX14');
    const owner = await call('dono', 'PATCH', `/api/companies/${companyId}`, { name: 'Empresa FIX14 renomeada' });
    expect(owner.statusCode, owner.body).toBe(200);
    expect((await admin.query<{ name: string }>('SELECT name FROM companies WHERE id = $1', [companyId])).rows[0]!.name).toBe('Empresa FIX14 renomeada');
  }, 120_000);
});
