import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { Argon2PasswordVerifier } from '../api/src/auth/index.js';
import { purgeDeletedRecords } from '../api/src/privacy/retention/deleted-records.js';
import { postgresPrivacyPurgeRuntime, privacyPurgeModeOf, runPrivacyPurge } from '../api/src/privacy/retention/retention-purge.job.js';
import { workspaceRecordResources } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { confirmPrivacyPurge } from './helpers/purge-confirmation.js';

/*
 * SEG-13: o registro excluído não é relido por nenhum caminho: lista, busca, detalhe, edição, nova exclusão, linha do tempo, painel,
 * relatórios e exportações. Todas as entidades guardadas em workspace_records, pela rota HTTP e com o Postgres real, com a dona da empresa.
 */
const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const PASSWORD = 'Primeira#Senha2026';
const tenantId = randomUUID();
const companyId = randomUUID();
const userId = randomUUID();
const word = `marca${randomUUID().slice(0, 8)}`;
/** As que a rota genérica exclui (as outras têm linhas antigas marcadas direto no banco). */
const DELETED_BY_ROUTE = ['tasks', 'projects', 'inventory', 'whatsapp', 'automations', 'documents', 'agents', 'knowledge', 'modules', 'reports', 'health-score-settings', 'companies', 'users', 'financial-documents'];
/** O status certo de cada rota, com o registro excluído. Entidade nova sem linha aqui cai na regra geral e o teste cobra. */
const WRITTEN_ELSEWHERE = ['calendar', 'purchases'];
const statusOf = (resource: string): Record<'list' | 'detail' | 'write' | 'remove', number> => {
  // Domínio próprio desde a F2 e a F3: a rota antiga só diz o caminho novo.
  if (['contacts', 'products', 'deals', 'contracts', 'finance', 'finance-categories', 'finance-cost-centers', 'pos-quotes', 'pos-commission-rules', 'pos-commissions'].includes(resource)) {
    return { list: 410, detail: 410, write: 410, remove: 410 };
  }
  if (resource.startsWith('pos-')) return { list: 404, detail: 404, write: 404, remove: 404 };
  // Pelo cadastro de empresas: identificador que não é da pessoa nem da sessão.
  if (resource === 'companies') return { list: 200, detail: 403, write: 403, remove: 404 };
  if (resource === 'users') return { list: 200, detail: 403, write: 404, remove: 404 };
  if (WRITTEN_ELSEWHERE.includes(resource)) return { list: 200, detail: 404, write: 410, remove: 410 };
  return { list: 200, detail: 404, write: 404, remove: 404 };
};
/** Edição que o formato da entidade aceita: a recusa tem de ser do registro, não do corpo. */
const EDITS: Record<string, unknown> = { projects: { name: 'De volta' }, 'health-score-settings': { recordType: 'health_score_settings' } };
/** `undefined` devolve a cada relatório o leitor e o fuso que ele usa em produção. */
const production = { executor: undefined, timeZoneOf: undefined } as Record<string, never>;
/** A exportação devolve o arquivo na resposta; a cópia no armazenamento não interessa aqui. */
const discarded = { putObject: async () => undefined, deleteObject: async () => undefined, createSignedDownloadUrl: async () => 'https://arquivos.example.test' };
const records = Object.fromEntries(workspaceRecordResources.map((resource) => [resource, randomUUID()])) as Record<string, string>;

describeWithDatabase('registro excluído', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let db: Pool;
  let bearer: string;
  let address = 0;

  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) => {
    address += 1;
    return context.app.inject({
      method, url, remoteAddress: `10.8.${Math.floor(address / 250)}.${(address % 250) + 1}`,
      headers: { 'user-agent': 'Mozilla/5.0 Chrome/126.0.0.0', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, ...(payload ? { payload } : {}),
    });
  };

  /** A palavra em qualquer lugar da resposta; só não conta a própria busca, devolvida entre aspas e sozinha. */
  const shows = (body: string) => body.replaceAll(`"${word}"`, '""').includes(word);

  /** Todo caminho de leitura que não pede o id. */
  async function sharedReads(): Promise<string[]> {
    const library = (await call('GET', '/api/reports/library')).json().data as { items?: Array<{ key: string }> } | Array<{ key: string }>;
    const keys = (Array.isArray(library) ? library : library.items ?? []).map((report) => report.key);
    expect(keys.length).toBeGreaterThan(5);
    return [
      `/api/search?q=${word}`, '/api/operational-intelligence/timeline?limit=100', '/api/operational-intelligence/next-best-actions', '/api/dashboard/summary',
      '/api/reports/indicators/operational-summary', '/api/privacy/export',
      ...keys.flatMap((key) => [`/api/reports/library/${key}`, `/api/reports/library/${key}/export?format=csv`]),
    ];
  }
  const readsOf = (resource: string) => [`/api/${resource}`, `/api/${resource}?q=${word}`, `/api/${resource}/${records[resource]}`];

  beforeAll(async () => {
    context = await buildTestApp({
      DATABASE_URL: databaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000', RATE_LIMIT_MAX: '5000',
    }, {
      billing: cobrancaComPlano('enterprise', tenantId, companyId),
      // Os relatórios com o leitor de produção, no lugar do que recusa do ajudante.
      reportsLibrary: production, reportsExports: { ...production, storage: discarded }, reportsOperationalSummary: production,
    });
    db = new Pool({ connectionString: migrationDatabaseUrl, max: 2 });
    await db.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino', 'active')", [tenantId, `excluido-${tenantId}`]);
    await db.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [companyId, tenantId, `excluido-${companyId}`]);
    await db.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'Dona', 'active')", [userId, `${userId}@example.com`]);
    await db.query(
      "INSERT INTO user_credentials (id, user_id, password_hash, password_algorithm, password_version, status) VALUES ($1, $2, $3, 'argon2id', 1, 'active')",
      [randomUUID(), userId, await new Argon2PasswordVerifier().hashPassword(PASSWORD)],
    );
    await db.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'operator', 'active')", [randomUUID(), tenantId, userId]);
    await db.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'company_owner', 'active')", [randomUUID(), tenantId, companyId, userId]);
    for (const resource of workspaceRecordResources) {
      const label = `${word} ${resource}`;
      await db.query(
        'INSERT INTO workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $6)',
        [records[resource], tenantId, companyId, resource, JSON.stringify({ name: label, title: label, content: label, contactName: label, status: 'open', ownerId: userId, dueDate: '2026-01-10' }), userId],
      );
    }
    const login = await call('POST', '/api/auth/login', { email: `${userId}@example.com`, password: PASSWORD });
    expect(login.statusCode, login.body).toBe(200);
    bearer = login.json().data.accessToken as string;
  }, 60_000);

  afterAll(async () => {
    if (db) await confirmPrivacyPurge(db, false);
    await db?.end();
    await context?.close();
  });

  it('some da lista, da busca, do detalhe, da linha do tempo, dos relatórios e das exportações, em todas as entidades', async () => {
    const shared = await sharedReads();
    const seen: string[] = [];
    const broken: string[] = [];
    const readBefore = new Map<string, number>();
    for (const url of [...shared, ...workspaceRecordResources.flatMap(readsOf)]) {
      const response = await call('GET', url);
      readBefore.set(url, response.statusCode);
      if (response.statusCode >= 500) broken.push(`${url}: ${response.body.slice(0, 200)}`);
      if (shows(response.body)) seen.push(url);
    }
    expect(broken).toEqual([]);
    // Sem isto a prova abaixo passaria mesmo com tudo vazio.
    expect(seen).toEqual(expect.arrayContaining([
      `/api/search?q=${word}`, '/api/operational-intelligence/timeline?limit=100', '/api/tasks', `/api/tasks/${records.tasks}`, `/api/projects?q=${word}`, '/api/knowledge',
    ]));
    expect(seen.some((url) => url.endsWith('/export?format=csv')), seen.join(' ')).toBe(true);

    const byRoute: string[] = [];
    for (const resource of workspaceRecordResources) {
      const response = await call('DELETE', `/api/${resource}/${records[resource]}`);
      if (response.statusCode === 200) byRoute.push(resource);
      else if (response.statusCode !== statusOf(resource).remove) byRoute.push(`${resource}: ${response.statusCode} ${response.body}`);
    }
    expect(byRoute).toEqual(DELETED_BY_ROUTE);
    // As entidades sem rota de exclusão (movidas ou só de leitura) têm linhas antigas marcadas do mesmo jeito.
    await db.query('UPDATE workspace_records SET deleted_at = now() WHERE company_id = $1 AND deleted_at IS NULL', [companyId]);

    for (const url of shared) {
      const response = await call('GET', url);
      expect([url, response.statusCode]).toEqual([url, readBefore.get(url)]);
      expect(shows(response.body), url).toBe(false);
    }
    const [answered, expected]: Array<Record<string, unknown>> = [{}, {}];
    for (const resource of workspaceRecordResources) {
      const [list, search, detail] = readsOf(resource);
      const responses = {
        list: await call('GET', list!), search: await call('GET', search!), detail: await call('GET', detail!),
        write: await call('PATCH', detail!, EDITS[resource] ?? { title: 'De volta' }), remove: await call('DELETE', detail!),
      };
      for (const response of Object.values(responses)) expect(shows(response.body), resource).toBe(false);
      answered[resource] = Object.fromEntries(Object.entries(responses).map(([name, response]) => [name, response.statusCode]));
      expected[resource] = { ...statusOf(resource), search: statusOf(resource).list };
    }
    expect(answered).toEqual(expected);
    expect((await db.query('SELECT count(*)::int AS n FROM workspace_records WHERE company_id = $1 AND deleted_at IS NULL', [companyId])).rows[0]).toEqual({ n: 0 });
  }, 120_000);

  const DELETABLE = ['tasks', 'projects', 'calendar', 'whatsapp', 'automations', 'agents', 'knowledge', 'reports'];
  const ACTIVITY_NAME = "SELECT count(*)::int AS n FROM workspace_activity_events WHERE company_id = $1 AND resource = ANY ($2) AND snapshot::text LIKE '%' || $3 || '%'";
  const purge = async (mode: 'simular' | 'real', limit = 100) => {
    const audits: unknown[] = [];
    const runtime = postgresPrivacyPurgeRuntime(context.database, async (_scope, event) => { audits.push(event); });
    const { deletedRecords } = await runPrivacyPurge(runtime, { tenantId, companyId }, mode, async () => undefined, { limit });
    return { deletedRecords, audits };
  };
  const left = async () => (await db.query('SELECT resource FROM workspace_records WHERE company_id = $1 ORDER BY resource', [companyId])).rows.map((row: { resource: string }) => row.resource);

  it('a eliminação definitiva espera a confirmação: sem ela só conta; no 90º dia ainda não venceu', async () => {
    await db.query("UPDATE workspace_records SET deleted_at = now() - interval '90 days' WHERE company_id = $1", [companyId]);
    expect((await purge('simular')).deletedRecords).toEqual({ expired: 0, held: 0, eliminated: 0 });
    await db.query("UPDATE workspace_records SET deleted_at = now() - interval '92 days' WHERE company_id = $1", [companyId]);
    const before = await left();
    // Pedir o modo real sem a confirmação dos prazos dá a simulação.
    const { mode } = privacyPurgeModeOf({ PRIVACY_PURGE_MODE: 'real', PRIVACY_RETENTION_MATRIX_RATIFIED: false });
    expect(await purge(mode)).toEqual({ deletedRecords: { expired: 8, held: 0, eliminated: 0 }, audits: [] });
    expect(await left()).toEqual(before);
    expect(before).toHaveLength(workspaceRecordResources.length);
  });

  it('sem a confirmação guardada no banco, inteira e feita por quem administra, nada sai, qualquer que seja o pedido do servidor', async () => {
    await confirmPrivacyPurge(db, false);
    const before = await left();
    const refused = { cause: expect.objectContaining({ code: '42501', message: 'PRIVACY_PURGE_NOT_CONFIRMED' }) };
    await expect(purge('real')).rejects.toMatchObject(refused);
    for (const half of ['real_mode', 'matrix_ratified']) {
      await db.query(`UPDATE dz23_private.privacy_purge_confirmation SET ${half} = true, confirmed_by = 'teste automático', confirmed_at = now()`);
      await expect(purge('real')).rejects.toMatchObject(refused);
      await confirmPrivacyPurge(db, false);
    }
    await expect(db.query('UPDATE dz23_private.privacy_purge_confirmation SET real_mode = true, matrix_ratified = true')).rejects.toMatchObject({ code: '23514' });
    for (const statement of ['SELECT 1 FROM dz23_private.privacy_purge_confirmation', 'UPDATE dz23_private.privacy_purge_confirmation SET real_mode = true']) {
      await expect(context.database.withTenantScope({ tenantId, companyId }, (tx) => tx.execute(statement as never))).rejects.toMatchObject({ cause: { code: '42501' } });
    }
    expect(await left()).toEqual(before);
    expect((await db.query("SELECT count(*)::int AS n FROM privacy_purge_events WHERE company_id = $1", [companyId])).rows[0]).toEqual({ n: 0 });
  });

  it('confirmada, espera o processo aberto; encerrado, elimina em lotes só o vencido que nenhuma lei manda guardar, com prova sem dado pessoal', async () => {
    const { mode } = privacyPurgeModeOf({ PRIVACY_PURGE_MODE: 'real', PRIVACY_RETENTION_MATRIX_RATIFIED: true });
    await confirmPrivacyPurge(db, true);
    const hold = (await db.query(`INSERT INTO privacy_legal_holds (tenant_id, company_id, source, source_id, reason, created_by, updated_by)
      VALUES ($1, $2, 'fin_statement_import', $3, 'processo_judicial', $4, $4) RETURNING id`, [tenantId, companyId, randomUUID(), userId])).rows[0] as { id: string };
    expect(await purge(mode)).toEqual({ deletedRecords: { expired: 0, held: 8, eliminated: 0 }, audits: [] });
    expect(await left()).toHaveLength(workspaceRecordResources.length);
    await db.query('UPDATE privacy_legal_holds SET released_at = now(), released_by = $2, updated_by = $2 WHERE id = $1', [hold.id, userId]);

    // Fica: um excluído há pouco e um que ninguém excluiu.
    const [recent, living] = [randomUUID(), randomUUID()];
    for (const [id, deletedAt] of [[recent, new Date()], [living, null]] as const) {
      await db.query("INSERT INTO workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, deleted_at) VALUES ($1, $2, $3, 'tasks', '{\"title\": \"fica\"}', $4, $4, $5)",
        [id, tenantId, companyId, userId, deletedAt]);
    }
    expect((await db.query(ACTIVITY_NAME, [companyId, DELETABLE, word])).rows[0].n).toBeGreaterThan(0);

    const { deletedRecords, audits } = await purge(mode, 3);
    expect(deletedRecords).toEqual({ expired: 0, held: 0, eliminated: 8 });
    expect(audits).toHaveLength(3);
    expect(JSON.stringify(audits)).not.toContain(word);
    expect(await left()).toEqual([...workspaceRecordResources.filter((resource) => !DELETABLE.includes(resource)), 'tasks', 'tasks'].sort());
    const events = (await db.query("SELECT source_id, policy_class, action FROM privacy_purge_events WHERE company_id = $1 AND source = 'workspace_record'", [companyId])).rows as Array<{ source_id: string }>;
    expect(events.map((event) => event.source_id).sort()).toEqual(DELETABLE.map((resource) => records[resource]!).sort());
    // O histórico diz que houve um registro, sem o nome dele.
    expect((await db.query(ACTIVITY_NAME, [companyId, DELETABLE, word])).rows[0]).toEqual({ n: 0 });
    const timeline = await call('GET', '/api/operational-intelligence/timeline?limit=100');
    expect(timeline.statusCode, timeline.body).toBe(200);
    expect(timeline.body).not.toContain(word);
    expect((await purge(mode)).deletedRecords).toEqual({ expired: 0, held: 0, eliminated: 0 });
  });

  it('registro excluído que o financeiro ou uma venda ainda cita não sai, mesmo vencido', async () => {
    // Só a citação importa aqui: a venda não existe, e tudo é desfeito no fim.
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
      await client.query('ALTER TABLE pos_finance_ledger_entries DISABLE TRIGGER USER, DROP CONSTRAINT pos_finance_ledger_entries_sale_id_fkey');
      await client.query('ALTER TABLE sales_receivable_links DISABLE TRIGGER USER, DROP CONSTRAINT sales_receivable_links_sale_fkey, DROP CONSTRAINT sales_receivable_links_fin_installment_required');
      const [byCashier, bySale, free] = [randomUUID(), randomUUID(), randomUUID()];
      for (const id of [byCashier, bySale, free]) {
        await client.query("INSERT INTO workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, deleted_at) VALUES ($1, $2, $3, 'tasks', '{}', $4, $4, now() - interval '200 days')", [id, tenantId, companyId, userId]);
      }
      await client.query(`INSERT INTO pos_finance_ledger_entries (id, tenant_id, company_id, sale_id, workspace_record_id, movement_type, payment_index, payment_method, amount, amount_cents, status, effect_key)
        VALUES (gen_random_uuid(), $1, $2, gen_random_uuid(), $3, 'pos_sale', 0, 'pix', 10, 1000, 'paid', 'efeito-teste')`, [tenantId, companyId, byCashier]);
      await client.query("INSERT INTO sales_receivable_links (tenant_id, company_id, sale_id, installment, workspace_record_id, effect_key, created_by) VALUES ($1, $2, gen_random_uuid(), 1, $3, 'efeito-teste', 'dona')", [tenantId, companyId, bySale]);
      const { counts } = (await client.query("SELECT dz23_private.privacy_purge_deleted_records($1, $2, 'real', 100) AS counts", [tenantId, companyId])).rows[0] as { counts: unknown };
      expect(counts).toMatchObject({ expired: 1, eliminated: 1, remaining: 0 });
      expect((await client.query('SELECT id::text AS id FROM workspace_records WHERE id = ANY ($1::uuid[]) ORDER BY id', [[byCashier, bySale, free]])).rows.map((row) => row.id)).toEqual([byCashier, bySale].sort());
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('a eliminação só vale para a empresa da transação', async () => {
    const other = { tenantId, companyId: randomUUID() };
    await expect(context.database.withTenantScope(other, (tx) => purgeDeletedRecords(tx, { tenantId, companyId }, 'real', 10))).rejects.toThrow();
  });
});
