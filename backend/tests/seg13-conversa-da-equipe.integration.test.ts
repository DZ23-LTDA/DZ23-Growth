import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { extractText } from 'unpdf';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { SelectingAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { DrizzleOmnichannelRepository, OmnichannelService } from '../api/src/omnichannel/index.js';
import { postgresReportReadExecutor } from '../api/src/reports/engine/index.js';
import { postgresExportCompanyName, postgresReportExportBackend } from '../api/src/reports/export/export.repository.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * SEG-13 no Postgres real: a conversa de uma pessoa da equipe com a Sofia que já estava gravada não sai em nenhuma leitura da
 * aplicação, e a aplicação não grava outra. A do cliente segue visível à equipe. Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const tenantId = randomUUID();
const companyId = randomUUID();
const scope = { tenantId, companyId };
const TABLES = ['inbox_contacts', 'inbox_conversations', 'inbox_messages', 'workspace_records'] as const;

/** O texto de todas as partes da planilha (cabeçalho local do ZIP: 30 bytes, nome, extra e o conteúdo comprimido). */
function sheetText(zip: Buffer): string {
  const parts: string[] = [];
  for (let at = 0; at + 30 < zip.length && zip.readUInt32LE(at) === 0x04034b50;) {
    const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
    const raw = zip.subarray(start, start + zip.readUInt32LE(at + 18));
    parts.push((zip.readUInt16LE(at + 8) === 8 ? inflateRawSync(raw) : raw).toString('utf8'));
    at = start + raw.length;
  }
  return parts.join('\n');
}
const FILE_TEXT = {
  csv: async (file: Buffer) => file.toString('utf8'),
  xlsx: async (file: Buffer) => sheetText(file),
  pdf: async (file: Buffer) => (await extractText(new Uint8Array(file), { mergePages: true })).text.replace(/\s+/gu, ' '),
};
describeWithDatabase('SEG-13: conversa da equipe com a Sofia no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  const [internal, customer] = [randomUUID(), randomUUID()];

  async function conversation(id: string, privateTo: string | null, queue: string): Promise<void> {
    await admin.query('INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, private_to) VALUES ($1, $2, $3, $4, $5, $6, $7)', [id, tenantId, companyId, 'web_chat', id, 'Contato', privateTo]);
    await admin.query('INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, provider_conversation_id, customer_name, private_to) VALUES ($1, $2, $3, $1, $4, $5, $8, $6, $7)',
      [id, tenantId, companyId, queue, 'web_chat', 'Contato', privateTo, id]);
    await admin.query("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, provider_message_id, direction, body, idempotency_key, private_to) VALUES ($1, $2, $3, $4, 'inbound', 'texto', $4, $5)", [tenantId, companyId, id, `m-${id}`, privateTo]);
    await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'whatsapp', $4::jsonb, 'sofia', 'sofia')",
      [id, tenantId, companyId, JSON.stringify({ recordType: 'inbox_thread', provider: privateTo ? 'web_chat' : 'meta_whatsapp', messages: [{ body: 'texto' }] })]);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '2', DATABASE_STATEMENT_TIMEOUT: '10000' })));
    await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [tenantId, companyId]);
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino', 'active')", [tenantId, `seg13-${tenantId}`]);
    await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [companyId, tenantId, `seg13-${companyId}`]);
    const queue = randomUUID();
    await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila')", [queue, tenantId, companyId]);
    await conversation(internal, 'pessoa-1', queue);
    await conversation(customer, null, queue);
  });

  afterAll(async () => {
    for (const table of ['inbox_messages', 'inbox_conversations', 'inbox_contacts', 'inbox_queues', 'audit_trail', 'report_exports', 'sofia_human_queue', 'sofia_conversation_log', 'workspace_activity_events', 'workspace_records',
      'company_memberships', 'tenant_memberships', 'companies']) {
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]).catch(() => undefined);
    }
    await admin.query('DELETE FROM public.tenants WHERE id = $1', [tenantId]).catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  /** O sistema inteiro, com o banco: a pessoa conversa pela rota da Sofia e a dona abre as listas da empresa. */
  async function office() {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'Anotado sobre ZETA-77.' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })));
    const http = await buildTestApp(
      { DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000', DATABASE_CONNECTION_TIMEOUT: '5000', SOFIA_LLM_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'placeholder-deepseek-key' },
      { billing: cobrancaComPlano('business', tenantId, companyId), moduleAccess: new InMemoryWorkspaceModuleAccessService(), auditTrailRepository: new SelectingAuditTrailRepository(ConfigService.fromEnv(validEnv({})), database),
        reportsExports: { backend: postgresReportExportBackend(database), executor: postgresReportReadExecutor(database), companyName: postgresExportCompanyName, storage: { putObject: async () => undefined, deleteObject: async () => undefined, createSignedDownloadUrl: async () => 'http://localhost/arquivo' } } },
    );
    // Em teste a caixa de entrada é em memória; aqui ela lê e grava no banco, como no sistema.
    const channels = new DrizzleOmnichannelRepository(http.app.database);
    Object.assign(http.app, { inbox: new InboxService(new DrizzleInboxRepository(http.app.database), undefined, channels), omnichannel: new OmnichannelService(channels) });
    const owner = PRESET_PROFILES.dono;
    vi.spyOn(http.app.access, 'forRequest').mockResolvedValue({ profileId: 'preset:dono', profileName: owner.name, isOwner: owner.isOwner,
      grants: owner.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
    const person = async () => {
      const id = randomUUID();
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Pessoa', 'active')", [id, `${id}@example.com`]);
      await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), tenantId, id]);
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), tenantId, companyId, id]);
      const session = await http.sessions.createSession({ userId: id, tenantId, companyIds: [companyId], role: 'manager', metadata: {}, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      const issued = await new JwtTokenIssuer(createJwtAuthConfig(http.config)).issueTokenPair({ session, allowedRoles: ['manager'] });
      if (!issued.success) throw new Error('sessão de teste não criada');
      await http.sessions.markRefreshRotated({ sessionId: session.id, refreshTokenHash: hashSessionToken(issued.tokens.refreshToken), refreshTokenVersion: session.refreshTokenVersion + 1 });
      const send = async (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => {
        const response = await http.app.inject({ method, url, headers: { authorization: `Bearer ${issued.tokens.accessToken}` }, ...(payload ? { payload } : {}) });
        expect(response.statusCode, `${url} ${response.body}`).toBe(200);
        return response.body;
      };
      return { id, send, token: issued.tokens.accessToken };
    };
    return { http, ana: await person(), dona: await person() };
  }

  it('pela rota da Sofia: quem pergunta recebe a resposta e nenhuma lista da empresa mostra a conversa', async () => {
    const { http, ana, dona } = await office();
    try {
      for (const text of ['tenho um problema com o acordo ZETA-77', 'quero falar com um atendente sobre ZETA-77', 'quero comprar o plano, orçamento ZETA-77']) {
        expect(await ana.send('POST', '/api/sofia/chat', { type: 'text', text })).toContain('"replies":[{');
      }
      for (const url of ['/api/whatsapp?q=ZETA-77', '/api/whatsapp', '/api/tasks', '/api/inbox/conversations', '/api/inbox/audit', '/api/inbox/quality', '/api/search?q=ZETA-77', '/api/dashboard/summary', '/api/audit']) {
        expect((await dona.send('GET', url)).replaceAll('?q=ZETA-77', ''), url).not.toContain('ZETA-77');
      }
      for (const url of ['/api/whatsapp', '/api/inbox/conversations']) expect(await dona.send('GET', url), url).not.toContain(ana.id);
      expect(await dona.send('GET', '/api/inbox/conversations')).toContain(customer);
      expect(await dona.send('GET', '/api/tasks')).toContain(ana.id);
      const { rows } = await admin.query("SELECT message_text FROM public.sofia_human_queue WHERE tenant_id::text = $1", [tenantId]);
      expect(rows).toEqual([{ message_text: null }]);
    } finally { vi.unstubAllGlobals(); await http.close(); }
  }, 60_000);

  it('histórico gravado antes: edição e exclusão da tarefa saem sem o texto, também quando só o registro ou só a criação diz o canal', async () => {
    const { http, dona } = await office();
    const [task, gone, client] = [randomUUID(), randomUUID(), randomUUID()];
    const event = (recordId: string, action: string, changes: Record<string, unknown>) => admin.query(`INSERT INTO public.audit_trail (tenant_id, company_id, actor_id, actor_kind, action, resource, record_id, summary, changes)
      VALUES ($1, $2, 'sofia-enterprise', 'agent', $3, 'tasks', $4, 'Tarefa SINTETICO', $5::jsonb)`, [tenantId, companyId, action, recordId, JSON.stringify(changes)]);
    try {
      await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, deleted_at) VALUES ($1, $2, $3, 'tasks', $4::jsonb, 'sofia', 'sofia', now())",
        [task, tenantId, companyId, JSON.stringify({ provider: 'web_chat', title: 'Ligar' })]);
      await event(gone, 'record.create', { provider: [null, 'web_chat'], customerSummary: [null, 'acordo ZETA-88'] });
      await event(client, 'record.create', { provider: [null, 'meta_whatsapp'], customerSummary: [null, 'pedido ZETA-99'] });
      for (const id of [task, gone]) for (const action of ['record.update', 'record.delete']) await event(id, action, { status: ['aberta', 'feita'], summary: ['acordo ZETA-88', null] });
      for (const url of ['/api/audit?limit=100', '/api/audit/export.csv', `/api/audit/records/tasks/${task}`, `/api/audit/records/tasks/${gone}`]) {
        const text = await dona.send('GET', url);
        expect(text, url).toContain(url.includes('csv') ? 'record.delete' : 'feita');
        expect(text, url).not.toContain('ZETA-88');
      }
      expect(await dona.send('GET', '/api/audit?limit=100')).toContain('ZETA-99');
    } finally { vi.unstubAllGlobals(); await http.close(); }
  }, 60_000);

  it('relatórios de tarefas e atendimentos em CSV, planilha e PDF não levam a conversa da equipe', async () => {
    const { http, ana } = await office();
    try {
      for (const text of ['quero falar com um atendente sobre ZETA-77', 'quero comprar o plano, orçamento ZETA-77']) await ana.send('POST', '/api/sofia/chat', { type: 'text', text });
      await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'tasks', $4::jsonb, 'dona', 'dona')",
        [randomUUID(), tenantId, companyId, JSON.stringify({ title: 'TarefaVisivel', status: 'todo' })]);
      for (const report of ['tarefas', 'atendimentos']) for (const format of ['csv', 'xlsx', 'pdf'] as const) {
        const response = await http.app.inject({ method: 'GET', url: `/api/reports/library/${report}/export?preset=mes_atual&format=${format}`, headers: { authorization: `Bearer ${ana.token}` } });
        expect(response.statusCode, `${report} ${format} ${response.statusCode === 200 ? '' : response.body}`).toBe(200);
        const text = await FILE_TEXT[format](response.rawPayload);
        expect(text, `${report} ${format}`).toContain(report === 'tarefas' ? 'TarefaVisivel' : 'Contato');
        expect(text, `${report} ${format}`).not.toContain('ZETA');
      }
    } finally { vi.unstubAllGlobals(); await http.close(); }
  }, 90_000);
  it('a aplicação lê a conversa do cliente e não vê, não muda nem apaga a da equipe', async () => {
    for (const table of TABLES) {
      const column = table === 'inbox_messages' ? 'conversation_id' : 'id';
      const name = sql.raw(`public.${table}`);
      const rows = await database.withTenantScope(scope, async (tx) => (await tx.execute(sql`SELECT ${sql.raw(column)}::text AS id FROM ${name} WHERE ${sql.raw(column)} IN (${internal}::uuid, ${customer}::uuid)`)).rows);
      expect(rows, table).toEqual([{ id: customer }]);
      const touched = await database.withTenantScope(scope, async (tx) => (await tx.execute(sql`UPDATE ${name} SET created_at = created_at WHERE ${sql.raw(column)} = ${internal}::uuid RETURNING 1`)).rows);
      expect(touched, table).toEqual([]);
      expect((await admin.query(`SELECT count(*)::int AS n FROM public.${table} WHERE ${column} = ANY ($1::uuid[])`, [[internal, customer]])).rows, table).toEqual([{ n: 2 }]);
    }
  });

  it('a aplicação não grava conversa da equipe nas listas da empresa nem marca a do cliente', async () => {
    const refused = { cause: { message: expect.stringContaining('row-level security') } };
    await expect(database.withTenantScope(scope, async (tx) => tx.execute(sql`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      VALUES (${randomUUID()}::uuid, ${tenantId}, ${companyId}, 'whatsapp', '{"provider":"web_chat"}'::jsonb, 'sofia', 'sofia')`))).rejects.toMatchObject(refused);
    await expect(database.withTenantScope(scope, async (tx) => tx.execute(sql`UPDATE public.inbox_conversations SET private_to = 'pessoa-2' WHERE id = ${customer}::uuid`))).rejects.toMatchObject(refused);
  });

  it('o texto guardado à parte não é lido pela aplicação', async () => {
    await expect(database.withTenantScope(scope, async (tx) => tx.execute(sql`SELECT 1 FROM dz23_private.seg_team_chat_texts`))).rejects.toMatchObject({ cause: { message: expect.stringContaining('permission denied') } });
  });
});
