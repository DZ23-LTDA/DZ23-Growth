import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { Argon2PasswordVerifier } from '../api/src/auth/index.js';
import { countDeletedRecords } from '../api/src/privacy/retention/deleted-records.js';
import { workspaceRecordResources } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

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
    await db?.end();
    await context?.close();
  });

  it('some da lista, da busca, do detalhe, da linha do tempo, dos relatórios e das exportações, em todas as entidades', async () => {
    const shared = await sharedReads();
    const seen: string[] = [];
    const broken: string[] = [];
    for (const url of [...shared, ...workspaceRecordResources.flatMap(readsOf)]) {
      const response = await call('GET', url);
      if (response.statusCode >= 500) broken.push(`${url}: ${response.body.slice(0, 200)}`);
      if (response.body.includes(word)) seen.push(url);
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
      expect(response.statusCode, `${resource}: ${response.body}`).toBeLessThan(500);
      if (response.statusCode === 200) byRoute.push(resource);
    }
    expect(byRoute).toEqual(expect.arrayContaining(['tasks', 'projects', 'knowledge', 'whatsapp']));
    // As entidades sem rota de exclusão (movidas ou só de leitura) têm linhas antigas marcadas do mesmo jeito.
    await db.query('UPDATE workspace_records SET deleted_at = now() WHERE company_id = $1 AND deleted_at IS NULL', [companyId]);

    for (const url of [...shared, ...workspaceRecordResources.flatMap(readsOf)]) {
      const response = await call('GET', url);
      expect(response.statusCode, url).toBeLessThan(500);
      expect(response.body, url).not.toContain(`${word} `);
    }
    for (const resource of workspaceRecordResources) {
      for (const response of [await call('PATCH', `/api/${resource}/${records[resource]}`, { title: 'De volta' }), await call('DELETE', `/api/${resource}/${records[resource]}`)]) {
        expect(response.statusCode, `${resource}: ${response.body}`).toBeGreaterThanOrEqual(400);
        expect(response.statusCode, `${resource}: ${response.body}`).toBeLessThan(500);
        expect(response.body).not.toContain(word);
      }
    }
    expect((await db.query('SELECT count(*)::int AS n FROM workspace_records WHERE company_id = $1 AND deleted_at IS NULL', [companyId])).rows[0]).toEqual({ n: 0 });
  }, 120_000);

  it('a rotina de guarda conta o que passou de 90 dias, deixa de fora o que a lei manda guardar, espera o processo e não apaga nada', async () => {
    const due = (day: string) => context.database.withTenantScope({ tenantId, companyId }, (tx) => countDeletedRecords(tx, { tenantId, companyId }, day));
    await db.query("UPDATE workspace_records SET deleted_at = '2026-09-01T15:00:00Z' WHERE company_id = $1", [companyId]);
    expect(await due('2026-11-30')).toEqual({ expired: 0, held: 0 });
    expect(await due('2026-12-01')).toEqual({ expired: 8, held: 0 });
    await db.query(`INSERT INTO privacy_legal_holds (tenant_id, company_id, source, source_id, reason, created_by, updated_by)
      VALUES ($1, $2, 'fin_statement_import', $3, 'processo_judicial', $4, $4)`, [tenantId, companyId, randomUUID(), userId]);
    expect(await due('2026-12-01')).toEqual({ expired: 0, held: 8 });
    expect((await db.query('SELECT count(*)::int AS n FROM workspace_records WHERE company_id = $1', [companyId])).rows[0]).toEqual({ n: workspaceRecordResources.length });
  });
});
