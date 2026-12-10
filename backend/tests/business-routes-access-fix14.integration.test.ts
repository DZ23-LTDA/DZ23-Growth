import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { PostgresAgentOpportunityBatch } from '../api/src/agent-executions/agent-commercial.js';
import { DrizzleCrmRepository } from '../api/src/crm/crm.repository.js';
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
 *
 * F1-FIX17 (auditoria DeepSeek do FIX14-16):
 *   - item 1: a mesma pessoa, dona na empresa A e vendedora na empresa B: com a sessão em A não
 *     grava cadastro nem configurações de B (403, nada gravado) e grava as de A; com a sessão em B
 *     o perfil de vendedora nega (403 ACCESS_ACTION_DENIED) e A fica fora (outra empresa);
 *   - item 6: o dono grava as configurações (200 e o valor no banco); a leitura de regra de
 *     automação nega com o código do perfil; a limpeza não engole erro.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyId = randomUUID();
const companyB = randomUUID();
const users = { dono: randomUUID(), financeiro: randomUUID(), contador: randomUUID(), vendedor: randomUUID(), multi: randomUUID() };
type UserKey = keyof typeof users;
const memberships: Record<UserKey, { role: string; preset: string }> = {
  dono: { role: 'company_owner', preset: 'dono' },
  financeiro: { role: 'financial', preset: 'financeiro' },
  contador: { role: 'accountant', preset: 'contador' },
  vendedor: { role: 'sales', preset: 'vendedor' },
  // F1-FIX17 item 1: dona na empresa A (a principal deste teste); vendedora na B (semeada à parte).
  multi: { role: 'company_owner', preset: 'dono' },
};
const ids = { finance: randomUUID(), deal: randomUUID(), task: randomUUID(), knowledge: randomUUID() };
// F2-I2: funil da empresa A (o negócio do teste é uma oportunidade do domínio novo).
const crm = { pipeline: randomUUID(), stage: randomUUID() };
/*
 * F1-FIX18 itens 1 e 2 (auditoria Codex do FIX17): dois vendedores com um perfil PERSONALIZADO
 * gravado no banco ("só os seus" em vendas, com `sofia.view/create/approve`), o agente da Sofia e
 * um negócio de cada um. As ações da Sofia ficam no repositório em memória do app de teste
 * (NODE_ENV=test); agente, negócios (dono) e perfis vêm do PostgreSQL.
 */
/*
 * F1-FIX19 (auditoria Codex do FIX18): `sofiaPropria` tem um perfil gravado com a Sofia "só os seus"
 * (vendas "todos"): não aprova nem cancela a ação pedida pelo colega. A lista é paginada (cursor),
 * e "só os seus" em vendas lê os negócios da página em lote (uma leitura, nenhuma uma a uma).
 */
const sellers = { aprovA: randomUUID(), aprovB: randomUUID(), sofiaPropria: randomUUID() };
type SellerKey = keyof typeof sellers;
const fix18 = { agent: randomUUID(), dealA: randomUUID(), dealB: randomUUID(), profile: randomUUID() };
const fix19 = { profile: randomUUID() };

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
    // F1-FIX17 item 6: a limpeza não engole erro (falha de limpeza aparece no resultado).
    try {
      await context?.close();
      await cleanup();
    } finally {
      await appClient.end();
      await admin.end();
    }
  });

  async function cleanup(): Promise<void> {
    await admin.query('DELETE FROM workspace_activity_events WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM workspace_records WHERE tenant_id = $1', [tenantId]);
    // F3-FIX4 (CI da onda 6): a cobrança vencida no razão (só-inserção: limpa sem os gatilhos, numa transação).
    const ledgerTables = ['fin_installments', 'fin_allocations', 'fin_documents', 'fin_categories'];
    await admin.query('BEGIN');
    try {
      await admin.query('SET CONSTRAINTS ALL IMMEDIATE');
      for (const table of ledgerTables) await admin.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      for (const table of ledgerTables) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
      for (const table of ledgerTables) await admin.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    await admin.query('DELETE FROM company_settings WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
    await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    await admin.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [[...Object.values(users), ...Object.values(sellers)]]);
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
    // F1-FIX17 item 1: empresa B, com os perfis prontos; a mesma pessoa (multi) é vendedora nela.
    await admin.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa B FIX17', 'active')", [companyB, tenantId, `fix17-b-${run}`]);
    await asApp('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, companyB], companyB);
    const sellerB = await admin.query<{ id: string }>(
      "SELECT id::text FROM access_profiles WHERE tenant_id = $1 AND company_id = $2 AND is_system AND preset_key = 'vendedor'", [tenantId, companyB],
    );
    await admin.query(
      "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, 'sales', 'active', $5)",
      [randomUUID(), tenantId, companyB, users.multi, sellerB.rows[0]!.id],
    );
    const old = '2026-01-01T00:00:00Z';
    const record = (id: string, resource: string, data: Record<string, unknown>) => asApp(
      'INSERT INTO workspace_records (id, tenant_id, company_id, resource, data, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)',
      [id, tenantId, companyId, resource, JSON.stringify(data), old],
    );
    // F3-C5: o registro antigo do financeiro é dado de ANTES do corte — o app não grava mais esse recurso (o banco
    // recusa com WORKSPACE_RESOURCE_MOVED); quem o deixa no banco aqui é o migrador.
    await admin.query(
      'INSERT INTO workspace_records (id, tenant_id, company_id, resource, data, created_at, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)',
      [ids.finance, tenantId, companyId, 'finance', JSON.stringify({ title: 'Cobrança FIX14 sigilosa', description: 'Cobrança FIX14 sigilosa', direction: 'receivable', status: 'overdue', amount: 990 }), old],
    );
    // F3-FIX4 (CI da onda 6): desde a F3-C4 a inteligência operacional conta as cobranças vencidas no RAZÃO. A cópia do
    // título no razão como a C3 faz (documento + parcela com o MESMO id do registro antigo), a receber, vencida em
    // 02/01/2026, do dono — no padrão dos testes que a C4 adaptou (operational-timeline-own-only-f2).
    const ledgerDocument = randomUUID();
    const ledgerCategory = randomUUID();
    await admin.query('BEGIN');
    try {
      await admin.query(`INSERT INTO public.fin_categories (id, tenant_id, company_id, name, kind, dre_group, created_by) VALUES ($1, $2, $3, 'Receita FIX14', 'receita', 'receita_bruta', $4)`,
        [ledgerCategory, tenantId, companyId, users.dono]);
      await admin.query(`INSERT INTO public.fin_documents (id, tenant_id, company_id, direction, description, competence_date, origin, total_cents, installments_count, owner_id, legacy_source, created_by)
        VALUES ($1, $2, $3, 'receber', 'Cobrança FIX14 sigilosa', '2026-01-01', 'migracao', 99000, 1, $4, 'workspace', $4)`, [ledgerDocument, tenantId, companyId, users.dono]);
      await admin.query(`INSERT INTO public.fin_allocations (tenant_id, company_id, document_id, line, category_id, amount_cents, created_by) VALUES ($1, $2, $3, 1, $4, 99000, $5)`,
        [tenantId, companyId, ledgerDocument, ledgerCategory, users.dono]);
      await admin.query(`INSERT INTO public.fin_installments (id, tenant_id, company_id, document_id, number, due_date, amount_cents, owner_id, legacy_source, created_by)
        VALUES ($1, $2, $3, $4, 1, '2026-01-02', 99000, $5, 'workspace', $5)`, [ids.finance, tenantId, companyId, ledgerDocument, users.dono]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    // F2-I2: o negócio vive no funil (crm_opportunities, C7), não em workspace_records 'deals'.
    await asApp(`INSERT INTO crm_pipelines (id, tenant_id, company_id, name, is_default) VALUES ($1, $2, $3, 'Funil FIX14', true)`, [crm.pipeline, tenantId, companyId]);
    await asApp(`INSERT INTO crm_stages (id, tenant_id, company_id, pipeline_id, name, kind, position) VALUES ($1, $2, $3, $4, 'Novo lead', 'aberta', 0)`, [crm.stage, tenantId, companyId, crm.pipeline]);
    const opportunity = async (id: string, title: string, ownerId: string) => {
      await asApp(
        `INSERT INTO crm_opportunities (id, tenant_id, company_id, pipeline_id, stage_id, title, value, owner_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, 100.00, $7, $7, $7)`, [id, tenantId, companyId, crm.pipeline, crm.stage, title, ownerId],
      );
      // Parada há mais de 3 dias (próxima ação "sem avanço").
      await admin.query(`UPDATE crm_opportunities SET updated_at = $2 WHERE id = $1`, [id, old]);
    };
    await opportunity(ids.deal, 'Negócio FIX14 do colega', users.dono);
    await record(ids.task, 'tasks', { title: 'Tarefa FIX14', status: 'open', dueDate: '2026-01-02' });
    await record(ids.knowledge, 'knowledge', { title: 'Política FIX14', content: 'Trocas em 7 dias.' });
    // F1-FIX18: perfil personalizado (vendas "só os seus" + aprovar ações da Sofia), dois vendedores.
    await asApp("INSERT INTO access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Vendedor aprovador FIX18')", [fix18.profile, tenantId, companyId]);
    await asApp(
      `INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES
        ($1, $2, $3, 'sofia', ARRAY['view','create','approve'], false), ($1, $2, $3, 'sales', ARRAY['view','create','edit'], true)`,
      [fix18.profile, tenantId, companyId],
    );
    await asApp("INSERT INTO access_profiles (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Sofia só as próprias FIX19')", [fix19.profile, tenantId, companyId]);
    await asApp(
      `INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES
        ($1, $2, $3, 'sofia', ARRAY['view','create','approve'], true), ($1, $2, $3, 'sales', ARRAY['view','create','edit'], false)`,
      [fix19.profile, tenantId, companyId],
    );
    for (const key of Object.keys(sellers) as SellerKey[]) {
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [sellers[key], `fix18-${key}-${run}@exemplo.test`, `FIX18 ${key}`]);
      await admin.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, sellers[key]]);
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, 'sales', 'active', $5)",
        [randomUUID(), tenantId, companyId, sellers[key], key === 'sofiaPropria' ? fix19.profile : fix18.profile],
      );
    }
    await record(fix18.agent, 'agents', { name: 'Sofia FIX18', type: 'Vendas', tone: 'Natural', autonomy: 'Média', channels: ['whatsapp'], active: true, instructions: '' });
    await opportunity(fix18.dealA, 'Oportunidade FIX18 A', sellers.aprovA);
    await opportunity(fix18.dealB, 'Oportunidade FIX18 B', sellers.aprovB);
    // A trilha de atividade (workspace_activity_events) nasce do gatilho trg_workspace_activity em cada registro.
  }

  /** Sessão na empresa `sessionCompany` (padrão: a empresa A deste teste). */
  async function token(key: UserKey | SellerKey, sessionCompany = companyId): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    return new SignJWT({ tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId, companyId: sessionCompany }] } satisfies Partial<JwtClaimsPayload>)
      .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
      .setSubject({ ...users, ...sellers }[key]).setIssuedAt(now).setExpirationTime(now + 3_600)
      .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
  }

  async function call(key: UserKey | SellerKey, method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: Record<string, unknown>, sessionCompany = companyId) {
    return context.app.inject({
      method, url,
      headers: { authorization: `Bearer ${await token(key, sessionCompany)}`, 'idempotency-key': `fix14-${randomUUID()}` },
      ...(payload ? { payload } : {}),
    });
  }

  /** Como dz23_app no escopo da empresa (RLS ativo: sem o escopo, nada aparece). */
  async function asApp<T extends Record<string, unknown>>(text: string, values: unknown[], scopeCompany = companyId): Promise<T[]> {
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
      expect(read.json().error.code).toBe('ACCESS_ACTION_DENIED');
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
      expect(company.json().error.code).toBe('ACCESS_ACTION_DENIED');
    }
    expect(await tradeName(companyId)).toBeNull();
    // F1-FIX17 item 6: o caminho positivo de /settings (o dono grava; o valor fica no banco).
    const ownerSettings = await call('dono', 'PATCH', `/api/companies/${companyId}/settings`, { tradeName: 'Nome FIX17 do dono' });
    expect(ownerSettings.statusCode, ownerSettings.body).toBe(200);
    expect(await tradeName(companyId)).toBe('Nome FIX17 do dono');
    const name = await admin.query<{ name: string }>('SELECT name FROM companies WHERE id = $1', [companyId]);
    expect(name.rows[0]!.name).toBe('Empresa FIX14');
    const owner = await call('dono', 'PATCH', `/api/companies/${companyId}`, { name: 'Empresa FIX14 renomeada' });
    expect(owner.statusCode, owner.body).toBe(200);
    expect((await admin.query<{ name: string }>('SELECT name FROM companies WHERE id = $1', [companyId])).rows[0]!.name).toBe('Empresa FIX14 renomeada');
  }, 120_000);
  /**
   * Nome fantasia gravado, lido pela própria API com um membro da empresa (o app de teste guarda as
   * configurações em memória; o cadastro da empresa, `companies.name`, é o do banco).
   */
  async function tradeName(target: string): Promise<string | null> {
    const reader: UserKey = target === companyB ? 'multi' : 'dono';
    const response = await call(reader, 'GET', `/api/companies/${target}/settings`, undefined, target);
    expect(response.statusCode, response.body).toBe(200);
    return (response.json().data.tradeName as string | undefined) ?? null;
  }

  it('F1-FIX17 item 1: dona em A e vendedora em B grava só na empresa da sessão, com o perfil dela', async () => {
    // Sessão em A (dona): B fica fora, nada gravado em B.
    const settingsB = await call('multi', 'PATCH', `/api/companies/${companyB}/settings`, { tradeName: 'Invasão FIX17' });
    expect(settingsB.statusCode, settingsB.body).toBe(403);
    expect(settingsB.json().error.code).toBe('COMPANY_NOT_SESSION');
    const profileB = await call('multi', 'PATCH', `/api/companies/${companyB}`, { name: 'Empresa B invadida' });
    expect(profileB.statusCode, profileB.body).toBe(403);
    expect(profileB.json().error.code).toBe('COMPANY_NOT_SESSION');
    expect(await tradeName(companyB)).toBeNull();
    expect((await admin.query<{ name: string }>('SELECT name FROM companies WHERE id = $1', [companyB])).rows[0]!.name).toBe('Empresa B FIX17');

    // Sessão em A: grava as configurações de A (é dona lá).
    const settingsA = await call('multi', 'PATCH', `/api/companies/${companyId}/settings`, { tradeName: 'Nome FIX17 pela multi' });
    expect(settingsA.statusCode, settingsA.body).toBe(200);
    expect(await tradeName(companyId)).toBe('Nome FIX17 pela multi');

    // Sessão em B (vendedora): o perfil de B nega, nada gravado; A fica fora desta sessão.
    const asSeller = await call('multi', 'PATCH', `/api/companies/${companyB}/settings`, { tradeName: 'Vendedora FIX17' }, companyB);
    expect(asSeller.statusCode, asSeller.body).toBe(403);
    expect(asSeller.json().error.code).toBe('ACCESS_ACTION_DENIED');
    const sellerProfile = await call('multi', 'PATCH', `/api/companies/${companyB}`, { name: 'Empresa B pela vendedora' }, companyB);
    expect(sellerProfile.statusCode, sellerProfile.body).toBe(403);
    expect(sellerProfile.json().error.code).toBe('ACCESS_ACTION_DENIED');
    expect(await tradeName(companyB)).toBeNull();
    expect((await admin.query<{ name: string }>('SELECT name FROM companies WHERE id = $1', [companyB])).rows[0]!.name).toBe('Empresa B FIX17');
  }, 120_000);

  it('F1-FIX18 itens 1 e 2: vendedor "só os seus" não cancela nem lista a ação da Sofia no negócio do colega', async () => {
    const enable = await call('dono', 'PUT', `/api/agents/${fix18.agent}/tools/deals.apply_discount`, { enabled: true });
    expect(enable.statusCode, enable.body).toBe(200);
    const ask = async (key: SellerKey, dealId: string) => {
      const response = await call(key, 'POST', `/api/agents/${fix18.agent}/tools/deals.apply_discount/execute`, {
        payload: { dealId, discountPercent: 10, reason: 'cliente antigo FIX18' }, idempotencyKey: `fix18-${randomUUID()}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data.status).toBe('pending_approval');
      return String(response.json().data.id);
    };
    // Cada um pede no próprio negócio; pedir no do colega é negado (FIX17, conferido aqui no banco).
    const opA = await ask('aprovA', fix18.dealA);
    const opB = await ask('aprovB', fix18.dealB);
    const crossed = await call('aprovA', 'POST', `/api/agents/${fix18.agent}/tools/deals.apply_discount/execute`, {
      payload: { dealId: fix18.dealB, discountPercent: 10, reason: 'invasão FIX18' }, idempotencyKey: `fix18-${randomUUID()}`,
    });
    expect(crossed.statusCode, crossed.body).toBe(403);
    expect(crossed.json().error.code).toBe('ACCESS_OWN_ONLY');

    // Item 2: a lista do vendedor A só traz a ação dele (nada do colega: id, quem pediu, explicação).
    const listA = await call('aprovA', 'GET', '/api/agent-tool-operations');
    expect(listA.statusCode, listA.body).toBe(200);
    expect((listA.json().data as Array<{ id: string }>).map((item) => item.id)).toEqual([opA]);
    expect(listA.body).not.toContain(sellers.aprovB);
    const statusOf = async (operationId: string) => {
      const all = await call('dono', 'GET', '/api/agent-tool-operations');
      expect(all.statusCode, all.body).toBe(200);
      return (all.json().data as Array<{ id: string; status: string }>).find((item) => item.id === operationId)?.status;
    };
    expect(await statusOf(opB)).toBe('pending_approval');

    // Item 1: A não cancela a ação do negócio de B (403 pelo perfil do banco), e ela segue pendente.
    const cancelB = await call('aprovA', 'POST', `/api/agent-tool-operations/${opB}/cancel`);
    expect(cancelB.statusCode, cancelB.body).toBe(403);
    expect(cancelB.json().error.code).toBe('ACCESS_OWN_ONLY');
    expect(await statusOf(opB)).toBe('pending_approval');
    // Cancela a própria; o negócio de B segue sem desconto.
    const cancelA = await call('aprovA', 'POST', `/api/agent-tool-operations/${opA}/cancel`);
    expect(cancelA.statusCode, cancelA.body).toBe(200);
    expect(cancelA.json().data.status).toBe('cancelled');
    // F2-I2: o desconto da ferramenta muda o valor da oportunidade; sem execução, segue 100,00.
    const dealB = await asApp<{ value: string }>('SELECT value::text AS value FROM crm_opportunities WHERE id = $1', [fix18.dealB]);
    expect(dealB).toEqual([{ value: '100.00' }]);
  }, 120_000);

  it('F1-FIX19 itens 1 a 3: Sofia "só os seus" não age na ação do colega; lista paginada e em lote; quem pediu cancela', async () => {
    const enable = await call('dono', 'PUT', `/api/agents/${fix18.agent}/tools/deals.apply_discount`, { enabled: true });
    expect(enable.statusCode, enable.body).toBe(200);
    const ask = async (key: SellerKey, dealId: string) => {
      const response = await call(key, 'POST', `/api/agents/${fix18.agent}/tools/deals.apply_discount/execute`, {
        payload: { dealId, discountPercent: 5, reason: 'cliente antigo FIX19' }, idempotencyKey: `fix19-${randomUUID()}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      return String(response.json().data.id);
    };
    const statusOf = async (operationId: string) => {
      const all = await call('dono', 'GET', '/api/agent-tool-operations?limit=100');
      expect(all.statusCode, all.body).toBe(200);
      return (all.json().data as Array<{ id: string; status: string }>).find((item) => item.id === operationId)?.status;
    };

    // Item 2: a ação pedida por B (no negócio de B) não é aprovada nem cancelada por quem tem a
    // Sofia "só os seus", mesmo com vendas "todos" (perfil do banco); segue pendente.
    const opB = await ask('aprovB', fix18.dealB);
    for (const action of ['approve', 'cancel', 'resume'] as const) {
      const denied = await call('sofiaPropria', 'POST', `/api/agent-tool-operations/${opB}/${action}`);
      expect(denied.statusCode, `${action}: ${denied.body}`).toBe(403);
      expect(denied.json().error.code).toBe('ACCESS_OWN_ONLY');
    }
    expect(await statusOf(opB)).toBe('pending_approval');
    // A lista dela não traz a ação do colega.
    const ownList = await call('sofiaPropria', 'GET', '/api/agent-tool-operations');
    expect(ownList.statusCode, ownList.body).toBe(200);
    expect((ownList.json().data as Array<{ id: string }>).map((item) => item.id)).not.toContain(opB);

    // Item 1: paginação pelo cursor (limite 1): percorre tudo sem repetir.
    const opA = await ask('aprovA', fix18.dealA);
    const seen: string[] = [];
    let url = '/api/agent-tool-operations?limit=1';
    for (let guard = 0; guard < 20; guard += 1) {
      const page = await call('dono', 'GET', url);
      expect(page.statusCode, page.body).toBe(200);
      const data = page.json().data as Array<{ id: string }>;
      expect(data.length).toBeLessThanOrEqual(1);
      seen.push(...data.map((item) => item.id));
      const next = page.json().meta.nextCursor as string | null;
      if (!next) break;
      url = `/api/agent-tool-operations?limit=1&cursor=${encodeURIComponent(next)}`;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining([opA, opB]));
    const badCursor = await call('dono', 'GET', '/api/agent-tool-operations?cursor=nao-e-cursor');
    expect(badCursor.statusCode, badCursor.body).toBe(400);

    // Item 1: vendas "só os seus" lê os negócios da página em UMA consulta (no banco), nenhuma por operação.
    // F2-I2: o negócio é a oportunidade do funil; a consulta única é a do leitor em lote do agente.
    const getOne = vi.spyOn(DrizzleCrmRepository.prototype, 'getOpportunity');
    const getMany = vi.spyOn(PostgresAgentOpportunityBatch.prototype, 'read');
    try {
      const listA = await call('aprovA', 'GET', '/api/agent-tool-operations');
      expect(listA.statusCode, listA.body).toBe(200);
      const idsA = (listA.json().data as Array<{ id: string }>).map((item) => item.id);
      expect(idsA).toContain(opA);
      expect(idsA).not.toContain(opB);
      expect(getMany).toHaveBeenCalledTimes(1);
      expect(getOne).not.toHaveBeenCalled();
      // Quem vê todos os negócios não lê negócio nenhum.
      getMany.mockClear();
      const owner = await call('dono', 'GET', '/api/agent-tool-operations');
      expect(owner.statusCode, owner.body).toBe(200);
      expect(getMany).not.toHaveBeenCalled();
      expect(getOne).not.toHaveBeenCalled();
    } finally {
      getOne.mockRestore();
      getMany.mockRestore();
    }

    // Item 3: o negócio de A passa a ser de B; quem pediu (A) ainda cancela a própria ação.
    await asApp('UPDATE crm_opportunities SET owner_id = $2 WHERE id = $1', [fix18.dealA, sellers.aprovB]);
    try {
      const cancelled = await call('aprovA', 'POST', `/api/agent-tool-operations/${opA}/cancel`);
      expect(cancelled.statusCode, cancelled.body).toBe(200);
      expect(cancelled.json().data.status).toBe('cancelled');
    } finally {
      await asApp('UPDATE crm_opportunities SET owner_id = $2 WHERE id = $1', [fix18.dealA, sellers.aprovA]);
    }
    const deals = await asApp<{ value: string }>('SELECT value::text AS value FROM crm_opportunities WHERE id = ANY($1::uuid[]) ORDER BY id', [[fix18.dealA, fix18.dealB]]);
    expect(deals).toEqual([{ value: '100.00' }, { value: '100.00' }]);
  }, 120_000);
});
