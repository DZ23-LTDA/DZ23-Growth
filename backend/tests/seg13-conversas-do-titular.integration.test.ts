import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { AssetService, DrizzleAssetRepository } from '../api/src/assets/index.js';
import { QdrantMemoryService, memoryOwner } from '../api/src/ai/memory/index.js';
import { conversationMemoryId } from '../api/src/ai/sofia/memory/forget-record-memory.js';
import { JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { conversationErasePorts, sofiaForgetExecutor } from '../api/src/composition/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PrivacyEraseJobs, PrivacySubjectsService, drizzlePrivacySubjectsStore, partyConversationsEraser } from '../api/src/privacy/subject-requests/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { MemoryIndex } from './helpers/ai-memory-index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { deleteLegalHolds } from './helpers/legal-hold-cleanup.js';

import type { FastifyInstance } from 'fastify';
import type { StorageService } from '../api/src/storage/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { PrivacyContext } from '../api/src/privacy/subject-requests/index.js';

/*
 * SEG-13 no Postgres real: o pedido do titular limpa as conversas dele (caixa de entrada, conversas e tarefas da Sofia, fila,
 * registros e histórico de atividade), os arquivos enviados e a memória da Sofia. Fica a linha sem dado pessoal. Conversa de outra
 * pessoa, de outra empresa ou em dúvida não muda. Memória ou armazenamento fora do ar: o pedido fica incompleto, à vista, e o que
 * faltou é tentado de novo sozinho, do ponto em que parou.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const tenantId = randomUUID();
const A = { tenantId, companyId: randomUUID() };
const B = { tenantId, companyId: randomUUID() };
const TRACES = /marina|98877-?6655|988776655|wamid\.marina|segredo da marina/iu;
type Scope = typeof A;

describeWithDatabase('SEG-13: conversas do titular no PostgreSQL', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  let database: DatabaseService;
  let index: MemoryIndex;
  let removed: string[];
  /** Arquivo que o armazenamento não apaga (fora do ar só para ele). */
  let stuckFile: string | undefined;
  let eraser: PrivacyEraseJobs;
  let service: PrivacySubjectsService<unknown>;
  let app: FastifyInstance;
  let ids: Record<'marina' | 'rosa' | 'marinaB' | 'conversation' | 'rosaConversation' | 'queue' | 'conversationB' | 'thread' | 'task' | 'rosaThread' | 'file' | 'sharedFile', string>;

  const context = (scope: Scope): PrivacyContext => ({ scope, actorId: 'dona', authorizeParty: () => undefined, audit: async () => undefined });

  /** As tabelas da caixa de entrada só mostram e aceitam a empresa da sessão, também para quem migra. */
  const actAs = async (scope: Scope) => { await admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [scope.tenantId, scope.companyId]); };

  async function cleanup(): Promise<void> {
    await deleteLegalHolds(admin, [B, A]);
    for (const scope of [B, A]) for (const table of ['privacy_erase_suspensions', 'fin_dda_boletos', 'privacy_erase_doubts', 'privacy_erase_jobs', 'privacy_retention_records', 'privacy_subject_requests', 'party_contacts', 'party_addresses', 'parties', 'document_sequences', 'inbox_channel_outbox',
      'inbox_channel_delivery_events', 'inbox_messages', 'inbox_conversations', 'inbox_contacts', 'inbox_queues', 'sofia_human_queue', 'sofia_conversation_log',
      'sofia_response_evaluations', 'workspace_activity_events', 'workspace_records']) {
      await actAs(scope);
      await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
    }
  }

  async function party(scope: Scope, name: string, phone: string): Promise<string> {
    const id = randomUUID();
    await actAs(scope);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, phone, active, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, true, 'dona', 'dona', 'dona')`, [id, scope.tenantId, scope.companyId, name, phone]);
    return id;
  }

  async function conversation(scope: Scope, queueId: string, input: { channel: string; externalId: string; phone?: string; name: string; message: string; body: string; files?: string[] }): Promise<string> {
    const contact = randomUUID();
    const id = randomUUID();
    const own = [scope.tenantId, scope.companyId];
    await actAs(scope);
    await admin.query('INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, email, phone) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [contact, ...own, input.channel, input.externalId, input.name, `${input.name.split(' ')[0]}@exemplo.test`, input.phone ?? null]);
    await admin.query('INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, provider_conversation_id, customer_name, unread_count) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 2)',
      [id, ...own, contact, queueId, input.channel, input.externalId, input.name]);
    await admin.query("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, provider_message_id, direction, body, idempotency_key) VALUES ($1, $2, $3, $4, 'inbound', $5, $4)",
      [...own, id, input.message, input.body]);
    for (const [position, file] of (input.files ?? []).entries()) {
      const message = randomUUID();
      await admin.query("INSERT INTO public.inbox_messages (id, tenant_id, company_id, conversation_id, direction, kind, body, delivery_status, idempotency_key, media_asset_id) VALUES ($1, $2, $3, $4, 'outbound', 'document', $5, 'queued', $6, $7)",
        [message, ...own, id, `Segue, ${input.name}`, `envio-${position}`, file]);
      await admin.query("INSERT INTO public.inbox_channel_outbox (tenant_id, company_id, message_id, effect, correlation_id) VALUES ($1, $2, $3, 'outbound_send', $4)", [...own, message, randomUUID()]);
    }
    return id;
  }

  async function record(scope: Scope, resource: string, data: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    await actAs(scope);
    await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, $4, $5::jsonb, 'sofia', 'sofia')",
      [id, scope.tenantId, scope.companyId, resource, JSON.stringify(data)]);
    return id;
  }

  async function asset(scope: Scope, filename: string): Promise<string> {
    const id = randomUUID();
    await actAs(scope);
    await admin.query(`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at, completed_at)
      VALUES ($1, $2, $3, 'attachment', $4, $5, 'application/pdf', 10, $6, 'ready', 'dona', now(), now())`, [id, scope.tenantId, scope.companyId, `chave/${id}`, filename, 'a'.repeat(64)]);
    return id;
  }

  async function remember(scope: Scope, module: string, id: string, content: string, metadata: Record<string, string> = {}): Promise<void> {
    const name = app.aiMemory.collectionName(scope.tenantId, module);
    if (!index.documents.has(name)) await index.createCollection({ collectionName: name });
    await index.upsertDocument(name, { id, tenantId: scope.tenantId, module, content, metadata: { ...metadata, ...memoryOwner(scope.tenantId, scope.companyId) }, vector: [1] });
  }

  /** Tudo o que ainda está guardado da empresa nas tabelas de conversa, como texto. */
  async function stored(scope: Scope): Promise<string> {
    const parts: string[] = [];
    await actAs(scope);
    for (const table of ['inbox_contacts', 'inbox_conversations', 'inbox_messages', 'inbox_channel_outbox', 'inbox_channel_delivery_events', 'sofia_human_queue', 'sofia_conversation_log',
      'sofia_response_evaluations', 'workspace_records', 'workspace_activity_events']) {
      const { rows } = await admin.query(`SELECT to_jsonb(t) AS row FROM public.${table} AS t WHERE tenant_id::text = $1 AND company_id::text = $2`, [scope.tenantId, scope.companyId]);
      parts.push(...rows.map((row: { row: unknown }) => `${table} ${JSON.stringify(row.row)}`).sort());
    }
    await actAs(A);
    return parts.join('\n');
  }

  async function anonymize(scope: Scope, partyId: string) {
    const { request } = await service.open(context(scope), { requesterName: 'Titular', channel: 'email', type: 'anonimizacao', partyId });
    return service.anonymize(context(scope), partyId, { requestId: request.id, confirm: true });
  }

  beforeAll(async () => {
    await admin.connect();
    await admin.query("INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino', 'active')", [tenantId, `seg13-${tenantId}`]);
    for (const { companyId } of [A, B]) await admin.query("INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, 'Empresa', 'active')", [companyId, tenantId, `seg13-${companyId}`]);
    const config = ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000', AI_MEMORY_ENABLED: 'true' }));
    database = new DatabaseService(config);
    app = { database, aiMemory: undefined, assets: { remove: async (input: { id: string }) => {
      if (input.id === stuckFile) throw new Error('armazenamento fora do ar');
      removed.push(input.id);
    } } } as unknown as FastifyInstance;
    Object.assign(app, { config });
  });

  beforeEach(async () => {
    await cleanup();
    index = new MemoryIndex();
    removed = [];
    stuckFile = undefined;
    Object.assign(app, { aiMemory: new QdrantMemoryService(app.config, index) });
    eraser = new PrivacyEraseJobs(database, conversationErasePorts(app));
    service = new PrivacySubjectsService<unknown>(drizzlePrivacySubjectsStore(database) as never, undefined, [], [partyConversationsEraser(eraser)], eraser);

    const [queueA, queueB] = [randomUUID(), randomUUID()];
    for (const [id, scope] of [[queueA, A], [queueB, B]] as const) {
      await actAs(scope);
      await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila')", [id, scope.tenantId, scope.companyId]);
    }
    const file = await asset(A, 'contrato-marina.pdf');
    const sharedFile = await asset(A, 'catalogo.pdf');
    ids = {
      file, sharedFile, queue: queueA,
      marina: await party(A, 'Marina Alves', '(11) 98877-6655'), rosa: await party(A, 'Rosa Lima', '(11) 97766-5544'), marinaB: await party(B, 'Marina Alves', '(11) 98877-6655'),
      conversation: await conversation(A, queueA, { channel: 'meta_whatsapp', externalId: '5511988776655', name: 'Marina Alves', message: 'wamid.marina.1', body: 'segredo da Marina', files: [file, sharedFile] }),
      rosaConversation: await conversation(A, queueA, { channel: 'meta_whatsapp', externalId: '5511977665544', name: 'Rosa Lima', message: 'wamid.rosa.1', body: 'recado da Rosa', files: [sharedFile] }),
      conversationB: await conversation(B, queueB, { channel: 'meta_whatsapp', externalId: '5511988776655', name: 'Marina Alves', message: 'wamid.marina.b', body: 'segredo da Marina na outra empresa' }),
      thread: await record(A, 'whatsapp', { recordType: 'inbox_thread', customer: 'Marina Alves', contactName: 'Marina Alves', contactWaId: '5511988776655', provider: 'meta_whatsapp', messages: [{ id: 'wamid.marina.2', body: 'segredo da Marina' }] }),
      task: await record(A, 'tasks', { type: 'sofia_human_handoff', title: 'Atender Marina Alves', contactName: 'Marina Alves', contactWaId: '5511988776655', messageId: 'wamid.marina.3', customerSummary: 'segredo da Marina' }),
      rosaThread: await record(A, 'whatsapp', { recordType: 'inbox_thread', customer: 'Rosa Lima', contactWaId: '5511977665544', messages: [{ id: 'wamid.rosa.2', body: 'recado da Rosa' }] }),
    };
    await actAs(A);
    await admin.query("INSERT INTO public.sofia_human_queue (tenant_id, company_id, project, contact_wa_id, contact_name, message_id, message_text, reason) VALUES ($1, $2, 'p', '5511988776655', 'Marina Alves', $3, 'segredo da Marina', 'error')", [tenantId, A.companyId, `wamid.marina.4.${tenantId}`]);
    await admin.query("INSERT INTO public.sofia_conversation_log (tenant_id, company_id, project, contact_wa_id, direction, message_id, total_tokens) VALUES ($1, $2, 'p', '5511988776655', 'in', $3, 77)", [tenantId, A.companyId, `wamid.marina.5.${tenantId}`]);
    await admin.query("INSERT INTO public.sofia_response_evaluations (id, tenant_id, company_id, message_id, contact_id, channel, score, note, evaluator_id, request_id, created_at, updated_at) VALUES ($1, $2, $3, 'wamid.marina.1', '5511988776655', 'whatsapp', 1, 'Marina gostou', 'dona', 'r', now(), now())", [randomUUID(), tenantId, A.companyId]);
    await remember(A, 'conversations', conversationMemoryId('meta_whatsapp', 'wamid.marina.1', 'in'), 'memoria marina caixa');
    await remember(A, 'services', conversationMemoryId('meta_whatsapp', 'wamid.marina.2', 'learning'), 'memoria marina conversa da Sofia');
    await remember(A, 'conversations', conversationMemoryId('evolution', `wamid.marina.5.${tenantId}`, 'out'), 'memoria marina registro');
    await remember(A, 'customers', 'ficha', 'memoria marina ficha', { customerId: ids.marina });
    await remember(A, 'conversations', conversationMemoryId('meta_whatsapp', 'wamid.rosa.1', 'in'), 'memoria rosa');
    await remember(B, 'conversations', conversationMemoryId('meta_whatsapp', 'wamid.marina.b', 'in'), 'memoria da outra empresa');
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  /** O que sobrou da pessoa. */
  const leftOver = (rows: string[]) => rows.filter((row) => TRACES.test(row));

  it('limpeza interrompida no meio deixa a guarda dos processos ligada', async () => {
    await expect(deleteLegalHolds(admin, [B, A], async () => { throw new Error('interrompida'); })).rejects.toThrow('interrompida');
    const { rows } = await admin.query("SELECT tgenabled FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.privacy_legal_holds'::regclass AND tgname = 'trg_privacy_legal_holds_guard'");
    expect(rows).toEqual([{ tgenabled: 'O' }]);
  });

  it('o pedido do titular não deixa mensagem, nome, telefone, arquivo nem memória; a contagem do atendimento continua', async () => {
    expect(await stored(A)).toMatch(TRACES);
    const result = await anonymize(A, ids.marina);
    expect(leftOver((await stored(A)).split('\n'))).toEqual([]);
    expect(index.all().split('\n').sort()).toEqual(['memoria da outra empresa', 'memoria rosa']);
    expect(removed).toEqual([ids.file]);
    expect((await admin.query('SELECT status, reason_code FROM public.inbox_channel_outbox WHERE tenant_id = $1 AND message_id IN (SELECT id FROM public.inbox_messages WHERE conversation_id = $2)', [tenantId, ids.conversation])).rows)
      .toEqual([{ status: 'dead_letter', reason_code: 'CONVERSATION_ERASED' }, { status: 'dead_letter', reason_code: 'CONVERSATION_ERASED' }]);
    expect((await admin.query('SELECT status, customer_name FROM public.inbox_conversations WHERE id = $1', [ids.conversation])).rows).toEqual([{ status: 'resolved', customer_name: 'Titular anonimizado' }]);
    expect((await admin.query('SELECT count(*)::int AS n FROM public.inbox_messages WHERE conversation_id = $1', [ids.conversation])).rows).toEqual([{ n: 3 }]);
    expect((await admin.query('SELECT total_tokens FROM public.sofia_conversation_log WHERE tenant_id::text = $1', [tenantId])).rows).toEqual([{ total_tokens: 77 }]);
    // A caixa de entrada, a conversa da Sofia e a tarefa são a mesma conversa.
    expect(result.linked).toEqual([{ resource: 'conversations', anonymized: 1, doubtful: 0, noEmail: true }]);
    expect(result.request.response).toContain('Conversas: 1 apagada(s), com as mensagens, os arquivos enviados e o que a Sofia guardou delas.');
  });

  it('os avisos de entrega que o provedor mandou saem com as mensagens da pessoa, da caixa e da Sofia; os das outras conversas ficam', async () => {
    const messages = ['wamid.marina.1', 'wamid.marina.2', 'wamid.rosa.1'];
    for (const message of messages) {
      await admin.query("INSERT INTO public.inbox_channel_delivery_events (tenant_id, company_id, channel, provider_message_id, status, occurred_at) VALUES ($1, $2, 'meta_whatsapp', $3, 'delivered', now())", [tenantId, A.companyId, message]);
    }
    await anonymize(A, ids.marina);
    const { rows } = await admin.query('SELECT provider_message_id AS id FROM public.inbox_channel_delivery_events WHERE tenant_id = $1 ORDER BY 1', [tenantId]);
    expect(rows).toEqual([{ id: 'wamid.rosa.1' }]);
  });

  it('linha da Sofia sem empresa em uso por outra conexão não segura o pedido do titular', async () => {
    await admin.query("INSERT INTO public.sofia_human_queue (tenant_id, company_id, project, contact_wa_id, message_id, reason) VALUES ($1, NULL, 'p', '5511988776655', $2, 'error')", [tenantId, `wamid.solta.${tenantId}`]);
    const other = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      expect((await other.query('SELECT id FROM public.sofia_human_queue WHERE tenant_id::text = $1 AND company_id IS NULL FOR UPDATE', [tenantId])).rows).toHaveLength(1);
      await expect(anonymize(A, ids.marina)).resolves.toMatchObject({ request: { status: 'em_andamento', pendingDoubts: 1 } });
    } finally {
      await other.query('ROLLBACK');
      await other.end();
    }
  });

  it('a conversa de outra pessoa e a da outra empresa ficam como estavam', async () => {
    const before = await stored(B);
    await anonymize(A, ids.marina);
    expect(await stored(B)).toBe(before);
    expect((await admin.query('SELECT body FROM public.inbox_messages WHERE conversation_id = $1 AND direction = $2', [ids.rosaConversation, 'inbound'])).rows).toEqual([{ body: 'recado da Rosa' }]);
    expect((await admin.query('SELECT deleted_at FROM public.workspace_records WHERE id = $1', [ids.rosaThread])).rows).toEqual([{ deleted_at: null }]);
  });

  it('número que também é de outro cadastro: nenhuma conversa é apagada e o pedido espera a decisão', async () => {
    await party(A, 'Irmão da casa', '11 8877-6655');
    const result = await anonymize(A, ids.marina);
    // A conversa e, à parte, as linhas da Sofia com o número e sem mensagem dela.
    expect(result.linked).toEqual([{ resource: 'conversations', anonymized: 0, doubtful: 2, noEmail: true }]);
    expect(result.request).toMatchObject({ status: 'em_andamento', pendingDoubts: 2, response: null });
    expect((await admin.query('SELECT body FROM public.inbox_messages WHERE conversation_id = $1 AND direction = $2', [ids.conversation, 'inbound'])).rows).toEqual([{ body: 'segredo da Marina' }]);
  });

  const later = (days = 1) => new Date(Date.now() + days * 24 * 3_600_000);

  it('memória fora do ar: o banco já fica limpo, o pedido fica incompleto e a nova tentativa conclui', async () => {
    index.down = true;
    const result = await anonymize(A, ids.marina);
    expect(result.request).toMatchObject({ status: 'em_andamento', erasePending: true, completedAt: null });
    expect(await service.get(A, result.request.id)).toMatchObject({ status: 'em_andamento', erasePending: true });
    const waiting = async (scope: Scope, erasePending: boolean) => (await service.list(scope, { erasePending, page: 1, pageSize: 1 })).total;
    expect([await waiting(A, true), await waiting(A, false), await waiting(B, true)]).toEqual([1, 0, 0]);
    expect(leftOver((await stored(A)).split('\n'))).toEqual([]);
    // Fechar à mão diria ao titular que acabou.
    await expect(service.close(context(A), result.request.id, 'concluido', 'Pronto')).rejects.toMatchObject({ code: 'PRIVACY_ERASE_PENDING' });
    expect(await eraser.runDue(A, { now: later() })).toEqual({ done: 0, failed: 1 });
    index.down = false;
    // Outra empresa não vê nem executa a tarefa desta.
    expect(await eraser.runDue(B, { now: later() })).toEqual({ done: 0, failed: 0 });
    expect(await eraser.runDue(A, { now: later() })).toEqual({ done: 1, failed: 0 });
    expect(index.all().split('\n').sort()).toEqual(['memoria da outra empresa', 'memoria rosa']);
    const closed = await service.get(A, result.request.id);
    expect(closed).toMatchObject({ status: 'concluido' });
    expect(closed?.erasePending).toBeUndefined();
    expect(closed?.response).toContain('Conversas: 1 apagada(s)');
    // Concluída, a tarefa não guarda identificador de mensagem, cliente nem arquivo.
    await actAs(A);
    expect((await admin.query('SELECT status, message_ids, customer_id, file_ids, conversation_ids, record_ids FROM public.privacy_erase_jobs WHERE tenant_id = $1', [tenantId])).rows)
      .toEqual([{ status: 'concluido', message_ids: [], customer_id: null, file_ids: [], conversation_ids: [], record_ids: [] }]);
  });

  it('o segundo arquivo falha: o que já saiu não volta nem se repete, e a tentativa seguinte retoma do ponto em que parou', async () => {
    await admin.query('UPDATE public.inbox_messages SET media_asset_id = NULL WHERE conversation_id = $1', [ids.rosaConversation]);
    const [first, second] = [ids.file, ids.sharedFile].sort();
    stuckFile = second;
    const { request } = await anonymize(A, ids.marina);
    expect(request).toMatchObject({ status: 'em_andamento', erasePending: true });
    expect(removed).toEqual([first]);
    stuckFile = undefined;
    // Quem pediu também pode mandar tentar de novo, com o mesmo pedido.
    await expect(service.anonymize(context(A), ids.marina, { requestId: request.id, confirm: true })).resolves.toMatchObject({ request: { status: 'concluido' } });
    expect(removed).toEqual([first, second]);
  });

  it('registro da Sofia sem empresa e conversa em que o número foi só declarado ficam como estão, contados em dúvida', async () => {
    const loose = `wamid.sem-empresa.${tenantId}`;
    await admin.query("INSERT INTO public.sofia_human_queue (tenant_id, company_id, project, contact_wa_id, contact_name, message_id, message_text, reason) VALUES ($1, NULL, 'p', '5511988776655', 'Marina de outra empresa', $2, 'recado', 'error')", [tenantId, loose]);
    const declared = await Promise.all(['1', '2'].map((number) => record(A, 'whatsapp', { recordType: 'inbox_thread', contactWaId: '5511988776655', provider: 'public_api', messages: [{ id: `public_api.${number}`, body: 'digitei um numero' }] })));
    const result = await anonymize(A, ids.marina);
    expect((await admin.query('SELECT contact_name, message_text FROM public.sofia_human_queue WHERE message_id = $1', [loose])).rows).toEqual([{ contact_name: 'Marina de outra empresa', message_text: 'recado' }]);
    expect((await admin.query('SELECT deleted_at FROM public.workspace_records WHERE id = ANY ($1::uuid[])', [declared])).rows).toEqual([{ deleted_at: null }, { deleted_at: null }]);
    expect(result.linked).toEqual([{ resource: 'conversations', anonymized: 1, doubtful: 3, noEmail: true }]);
  });

  it('o arquivo apagado perde também o nome, inclusive o que já tinha sido excluído antes', async () => {
    const deleted: string[] = [];
    const storage = { deleteObject: async (key: string) => { deleted.push(key); } } as unknown as StorageService;
    const before = app.assets;
    Object.assign(app, { assets: new AssetService(new DrizzleAssetRepository(database), storage) });
    try {
      const old = await asset(A, 'rg-marina.pdf');
      await admin.query('UPDATE public.tenant_assets SET object_key = $2 WHERE id = $1', [ids.file, `chave/${ids.file}-contrato-marina.pdf`]);
      await admin.query("UPDATE public.inbox_messages SET media_asset_id = $2 WHERE conversation_id = $1 AND idempotency_key = 'envio-1'", [ids.conversation, old]);
      await admin.query("UPDATE public.tenant_assets SET status = 'deleted', deleted_at = now(), object_key = $2 WHERE id = $1", [old, `chave/${old}-rg-marina.pdf`]);
      await expect(anonymize(A, ids.marina)).resolves.toMatchObject({ request: { status: 'concluido' } });
      await actAs(A);
      const { rows } = await admin.query('SELECT id::text AS id, filename, object_key, status FROM public.tenant_assets WHERE id = ANY ($1::uuid[]) ORDER BY id', [[ids.file, old]]);
      expect(rows).toEqual([ids.file, old].sort().map((id) => ({ id, filename: 'arquivo-apagado', object_key: `apagado/${id}`, status: 'deleted' })));
      expect(deleted).toContain(`chave/${ids.file}-contrato-marina.pdf`);
    } finally {
      Object.assign(app, { assets: before });
    }
  });

  it('esquecer: uma conversa só leva aquela; o cliente leva todas as dele e o cadastro continua', async () => {
    const forget = sofiaForgetExecutor(app);
    await forget({ ...A, scope: 'conversation', conversationId: ids.thread });
    expect(index.all()).not.toContain('conversa da Sofia');
    expect(index.all()).toContain('memoria marina caixa');
    await forget({ ...B, scope: 'conversation', conversationId: ids.conversation });
    expect(index.all()).toContain('memoria marina caixa');
    await forget({ ...A, scope: 'customer', customerId: ids.marina });
    expect(index.all().split('\n').sort()).toEqual(['memoria da outra empresa', 'memoria rosa']);
    expect((await admin.query('SELECT name FROM public.parties WHERE id = $1', [ids.marina])).rows).toEqual([{ name: 'Marina Alves' }]);
  });

  it('pela rota da API: a limpeza vem ligada; memória fora do ar responde incompleto, sem detalhe técnico; repetir conclui', async () => {
    // Sem arquivo: a exclusão no armazenamento está nos outros casos.
    await admin.query('DELETE FROM public.inbox_channel_outbox WHERE tenant_id = $1', [tenantId]);
    await admin.query('UPDATE public.inbox_messages SET media_asset_id = NULL WHERE tenant_id = $1', [tenantId]);
    const user = randomUUID();
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Dona', 'active')", [user, `${user}@example.com`]);
    await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), tenantId, user]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), tenantId, A.companyId, user]);
    const http = await buildTestApp(
      { DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '4', DATABASE_STATEMENT_TIMEOUT: '10000', AI_MEMORY_ENABLED: 'true' },
      { aiMemoryAdapter: index, privacySubjects: {} },
    );
    try {
      const owner = PRESET_PROFILES.dono;
      vi.spyOn(http.app.access, 'forRequest').mockResolvedValue({ profileId: 'preset:dono', profileName: owner.name, isOwner: owner.isOwner,
        grants: owner.grants.map((grant) => ({ ...grant, actions: [...grant.actions] })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
      const session = await http.sessions.createSession({ userId: user, tenantId, companyIds: [A.companyId], role: 'manager', metadata: {}, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      const issued = await new JwtTokenIssuer(createJwtAuthConfig(http.config)).issueTokenPair({ session, allowedRoles: ['manager'] });
      if (!issued.success) throw new Error('sessão de teste não criada');
      await http.sessions.markRefreshRotated({ sessionId: session.id, refreshTokenHash: hashSessionToken(issued.tokens.refreshToken), refreshTokenVersion: session.refreshTokenVersion + 1 });
      const post = (url: string, payload: Record<string, unknown>) => http.app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${issued.tokens.accessToken}` }, payload });

      const opened = await post('/api/privacy/subject-requests', { requesterName: 'Titular', channel: 'email', type: 'anonimizacao', partyId: ids.marina });
      expect(opened.statusCode, opened.body).toBe(201);
      const confirm = { requestId: (opened.json() as { data: { id: string } }).data.id, confirm: true };
      index.down = true;
      const partial = await post(`/api/parties/${ids.marina}/anonymize`, confirm);
      expect(partial.statusCode, partial.body).toBe(200);
      expect((partial.json() as { data: { request: unknown } }).data.request).toMatchObject({ status: 'em_andamento', erasePending: true });
      expect(partial.body).not.toContain('indice fora do ar');
      index.down = false;
      const done = await post(`/api/parties/${ids.marina}/anonymize`, confirm);
      expect(done.statusCode, done.body).toBe(200);
      expect((done.json() as { data: { request: unknown } }).data.request).toMatchObject({ status: 'concluido' });
      expect(index.all().split('\n').sort()).toEqual(['memoria da outra empresa', 'memoria rosa']);
      expect((await admin.query('SELECT customer_name FROM public.inbox_conversations WHERE id = $1', [ids.conversation])).rows).toEqual([{ customer_name: 'Titular anonimizado' }]);
    } finally {
      await http.close();
    }
  }, 60_000);

  /** O processo entra direto no banco, como se tivesse sido registrado a qualquer momento. */
  async function lawsuit(scope: Scope, target: { partyId?: string; source?: string; sourceId?: string }): Promise<string> {
    const id = randomUUID();
    await actAs(scope);
    await admin.query(`INSERT INTO public.privacy_legal_holds (id, tenant_id, company_id, party_id, source, source_id, reason, created_at, created_by, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'processo_judicial', clock_timestamp(), 'dona', 'dona')`, [id, scope.tenantId, scope.companyId, target.partyId ?? null, target.source ?? null, target.sourceId ?? null]);
    await actAs(A);
    return id;
  }
  const lawful = (holdIds: string[], reason = 'Advogado liberou o apagamento SINTETICO') => ({ reason, holdIds });
  const endLawsuit = async (id: string) => { await actAs(A); await admin.query("UPDATE public.privacy_legal_holds SET released_at = now(), released_by = 'dona' WHERE id = $1", [id]); };

  it('com processo aberto da pessoa nada é apagado e o pedido fica aguardando; encerrado, o apagamento termina', async () => {
    const [before, memory] = [await stored(A), index.all()];
    const hold = await lawsuit(A, { partyId: ids.marina });
    // Processo de outra empresa não segura nada aqui.
    await lawsuit(B, { partyId: ids.marinaB });
    const { request, party: result } = await anonymize(A, ids.marina);
    expect(await stored(A)).toBe(before);
    expect([index.all(), removed]).toEqual([memory, []]);
    expect(result).toMatchObject({ name: 'Marina Alves', anonymizedAt: null });
    expect(request).toMatchObject({ status: 'em_andamento', legalHold: { reasons: ['processo_judicial'], holds: [{ id: hold }], notice: expect.stringContaining('exigência legal') } });
    expect(request.legalHold!.notice).not.toMatch(/processo/iu);
    await expect(service.close(context(A), request.id, 'concluido', 'feito')).rejects.toMatchObject({ code: 'PRIVACY_LEGAL_HOLD', statusCode: 409 });
    expect((await service.list(A, { page: 1, pageSize: 10 })).items).toMatchObject([{ id: request.id, legalHold: { reasons: ['processo_judicial'] } }]);
    // A espera é só da empresa e a aplicação não a apaga.
    const { sql } = await import('drizzle-orm');
    const read = (scope: Scope) => database.withTenantScope(scope, async (tx) => (await tx.execute(sql`SELECT count(*)::int AS n FROM public.privacy_erase_suspensions`)).rows);
    expect([await read(A), await read(B)]).toEqual([[{ n: 1 }], [{ n: 0 }]]);
    await expect(database.withTenantScope(A, (tx) => tx.execute(sql`DELETE FROM public.privacy_erase_suspensions`))).rejects.toMatchObject({ cause: { message: expect.stringContaining('permission denied') } });

    expect(await service.releaseLegalHold(context(A), hold)).toMatchObject({ hold: { releasedBy: 'dona' }, resumed: [{ request: { id: request.id, status: 'concluido' } }] });
    expect(leftOver((await stored(A)).split('\n'))).toEqual([]);
    expect(removed).toEqual([ids.file]);
    await expect(service.releaseLegalHold(context(A), hold)).rejects.toMatchObject({ code: 'PRIVACY_LEGAL_HOLD_RELEASED' });
  });

  it('processo que chega no meio para o apagamento antes da próxima etapa, e a rotina termina depois do encerramento', async () => {
    index.down = true;
    const { request } = await anonymize(A, ids.marina);
    expect(request).toMatchObject({ status: 'em_andamento', erasePending: true });
    index.down = false;
    const memory = index.all();
    const first = await lawsuit(A, { partyId: ids.marina });
    expect(await eraser.runDue(A, { now: later() })).toEqual({ done: 0, failed: 0, held: 1 });
    // O arquivo já tinha saído na primeira tentativa, antes do processo.
    expect(index.all()).toBe(memory);
    expect(await service.get(A, request.id)).toMatchObject({ status: 'em_andamento', erasePending: true, legalHold: { reasons: ['processo_judicial'] } });
    await endLawsuit(first);
    expect(await eraser.runDue(A, { now: later() })).toEqual({ done: 1, failed: 0 });
    expect(await service.get(A, request.id)).toMatchObject({ status: 'concluido' });
  });

  it('processo registrado com uma etapa em curso espera ela acabar', async () => {
    index.down = true;
    await anonymize(A, ids.marina);
    index.down = false;
    const order: string[] = [];
    let registering: Promise<string> | undefined;
    const erase = index.deleteWhere.bind(index);
    index.deleteWhere = async (...input) => {
      registering ??= lawsuit(A, { partyId: ids.marina }).then((id) => { order.push('processo'); return id; });
      await new Promise((resolve) => setTimeout(resolve, 500));
      order.push('etapa');
      return erase(...input);
    };
    await eraser.runDue(A, { now: later() });
    await endLawsuit(await registering!);
    expect(order[0]).toBe('etapa');
    expect(order.at(-1)).toBe('processo');
  });

  it('entre a memória e o arquivo também: o arquivo só sai depois do encerramento', async () => {
    stuckFile = ids.file;
    const { request } = await anonymize(A, ids.marina);
    expect(removed).toEqual([]);
    stuckFile = undefined;
    const hold = await lawsuit(A, { partyId: ids.marina });
    expect(await service.anonymize(context(A), ids.marina, { requestId: request.id, confirm: true })).toMatchObject({ request: { erasePending: true, legalHold: {} } });
    expect(removed).toEqual([]);
    await endLawsuit(hold);
    expect(await service.anonymize(context(A), ids.marina, { requestId: request.id, confirm: true })).toMatchObject({ request: { status: 'concluido' } });
    expect(removed).toEqual([ids.file]);
  });

  it('a decisão de seguir vale só para os processos citados; um novo faz esperar de novo, e a lista antiga é recusada com a nova', async () => {
    const first = await lawsuit(A, { partyId: ids.marina });
    const { request } = await anonymize(A, ids.marina);
    // Chegou outro depois que a tela abriu: nada é decidido e a resposta traz a lista de agora, que também fica no pedido.
    const late = await lawsuit(A, { partyId: ids.marina });
    await expect(service.decideSuspended(context(A), request.id, lawful([first]))).rejects.toMatchObject({ code: 'PRIVACY_LEGAL_HOLDS_CHANGED', statusCode: 409, details: { holds: [{ id: first }, { id: late }] } });
    expect(leftOver((await stored(A)).split('\n'))).not.toEqual([]);
    expect(await service.get(A, request.id)).toMatchObject({ legalHold: { holds: [{ id: first }, { id: late }] } });
    await endLawsuit(late);
    await expect(service.decideSuspended(context(A), request.id, lawful([first, late]))).rejects.toMatchObject({ details: { holds: [{ id: first }] } });
    index.down = true;
    expect(await service.decideSuspended(context(A), request.id, lawful([first]))).toMatchObject({ request: { status: 'em_andamento', erasePending: true } });
    index.down = false;
    const second = await lawsuit(A, { partyId: ids.marina });
    expect(await eraser.runDue(A, { now: later() })).toEqual({ done: 0, failed: 0, held: 1 });
    expect(await service.get(A, request.id)).toMatchObject({ legalHold: { holds: [{ id: second }] } });
    expect(await service.decideSuspended(context(A), request.id, lawful([second], 'Advogado liberou também o segundo SINTETICO'))).toMatchObject({ request: { status: 'concluido' } });
    await actAs(A);
    expect((await admin.query('SELECT decided_by, decision_reason, resumed_at IS NOT NULL AS resumed FROM public.privacy_erase_suspensions WHERE tenant_id = $1', [tenantId])).rows)
      .toEqual([{ decided_by: 'dona', decision_reason: 'Advogado liberou também o segundo SINTETICO', resumed: true }]);
    await expect(service.decideSuspended(context(A), request.id, lawful([second]))).rejects.toMatchObject({ code: 'PRIVACY_REQUEST_CLOSED' });
  });

  it('no banco: a decisão nasce vazia, cita processo aberto da empresa, tem a hora do banco e não se refaz', async () => {
    const hold = await lawsuit(A, { partyId: ids.marina });
    const other = await lawsuit(B, { partyId: ids.marinaB });
    const { request } = await anonymize(A, ids.marina);
    const { sql } = await import('drizzle-orm');
    const write = (set: ReturnType<typeof sql>) => database.withTenantScope(A, (tx) => tx.execute(sql`UPDATE public.privacy_erase_suspensions SET ${set} WHERE request_id = ${request.id}::uuid`));
    const reason = sql`decided_by = 'dona', decision_reason = 'Motivo da decisao SINTETICO'`;
    const refused = { cause: { message: expect.stringContaining('PRIVACY_ERASE_DECISION_INVALID') } };
    for (const target of [other, randomUUID()]) await expect(write(sql`${reason}, decided_at = now(), decided_holds = ARRAY[${target}::uuid]`), target).rejects.toMatchObject(refused);
    await write(sql`${reason}, decided_at = '2030-01-01', decided_holds = ARRAY[${hold}::uuid]`);
    await actAs(A);
    expect((await admin.query('SELECT decided_at <= clock_timestamp() AS agora FROM public.privacy_erase_suspensions WHERE request_id = $1', [request.id])).rows).toEqual([{ agora: true }]);
    await expect(write(sql`decided_at = '2020-01-01'`)).rejects.toMatchObject(refused);
    await expect(write(sql`decision_reason = 'Outro motivo SINTETICO'`)).rejects.toMatchObject(refused);
    await expect(write(sql`decided_holds = '{}'`)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/PRIVACY_ERASE_DECISION_INVALID|check constraint/u) } });
  });

  it('processo ligado a um documento da pessoa também segura', async () => {
    const boleto = randomUUID();
    await actAs(A);
    await admin.query(`INSERT INTO public.fin_dda_boletos (id, tenant_id, company_id, provider, provider_boleto_id, beneficiary_name, beneficiary_document, amount_cents, due_date, linha_digitavel, linha_valida, party_id, created_by)
      VALUES ($1, $2, $3, 'parceiro_teste', 'b-1', 'Marina Alves', '', 100, current_date, '', false, $4, 'dona')`, [boleto, tenantId, A.companyId, ids.marina]);
    await lawsuit(A, { source: 'fin_dda_boleto', sourceId: randomUUID() });
    const hold = await lawsuit(A, { source: 'fin_dda_boleto', sourceId: boleto });
    const { request } = await anonymize(A, ids.marina);
    expect(request).toMatchObject({ status: 'em_andamento', legalHold: { reasons: ['processo_judicial'] } });
    expect(await service.releaseLegalHold(context(A), hold)).toMatchObject({ resumed: [{ request: { id: request.id, status: 'concluido' } }] });
  });

  it('o "esquecer" da Sofia recusa cliente, conversa e memória da empresa enquanto houver processo aberto', async () => {
    const forget = sofiaForgetExecutor(app);
    const base = { tenantId, companyId: A.companyId, requestedBy: 'dona' };
    const [before, memory] = [await stored(A), index.all()];
    const hold = await lawsuit(A, { partyId: ids.marina });
    const targets = [{ scope: 'customer', customerId: ids.marina }, { scope: 'conversation', conversationId: ids.conversation }, { scope: 'conversation', conversationId: ids.thread }, { scope: 'company' },
      { scope: 'module', module: 'support' }, { scope: 'tenant', companyId: undefined, explicitAllowTenantWide: true }];
    for (const target of targets) await expect(forget({ ...base, ...target } as never), JSON.stringify(target)).rejects.toMatchObject({ code: 'PRIVACY_LEGAL_HOLD', statusCode: 409 });
    expect([await stored(A), index.all()]).toEqual([before, memory]);
    // A conversa de quem não tem processo sai normalmente.
    await expect(forget({ ...base, scope: 'conversation', conversationId: ids.rosaConversation } as never)).resolves.toBeDefined();
    await endLawsuit(hold);
    await expect(forget({ ...base, scope: 'customer', customerId: ids.marina } as never)).resolves.toBeDefined();
    expect(leftOver((await stored(A)).split('\n'))).toEqual([]);
  });

  it('esquecer uma conversa que ficou pela metade: a nova tentativa e a rotina também conferem, mesmo com a pessoa fora do cadastro', async () => {
    const forget = sofiaForgetExecutor(app);
    const target = { ...A, requestedBy: 'dona', scope: 'conversation', conversationId: ids.conversation } as never;
    const waiting = { code: 'PRIVACY_LEGAL_HOLD', statusCode: 409 };
    index.down = true;
    await expect(forget(target)).rejects.toMatchObject({ code: 'SOFIA_FORGET_INCOMPLETE', statusCode: 503 });
    index.down = false;
    const [memory, files] = [index.all(), [...removed]];
    const hold = await lawsuit(A, { partyId: ids.marina });
    await expect(forget(target)).rejects.toMatchObject(waiting);
    expect(await eraser.runDue(A, { now: later() })).toEqual({ done: 0, failed: 0, held: 1 });
    await actAs(A);
    await admin.query('UPDATE public.parties SET deleted_at = now() WHERE id = $1', [ids.marina]);
    await expect(forget(target)).rejects.toMatchObject(waiting);
    expect(await eraser.runDue(A, { now: later(2) })).toEqual({ done: 0, failed: 0, held: 1 });
    expect([index.all(), removed]).toEqual([memory, files]);
    await endLawsuit(hold);
    expect(await eraser.runDue(A, { now: later(3) })).toEqual({ done: 1, failed: 0 });
    expect(index.all()).not.toContain('memoria marina caixa');
    expect((await admin.query('SELECT status, party_ids FROM public.privacy_erase_jobs WHERE tenant_id = $1', [tenantId])).rows).toEqual([{ status: 'concluido', party_ids: [] }]);
  });

  it('esquecer a conversa de quem já tinha saído do cadastro também confere', async () => {
    await actAs(A);
    await admin.query('UPDATE public.parties SET deleted_at = now() WHERE id = $1', [ids.marina]);
    const hold = await lawsuit(A, { partyId: ids.marina });
    const [before, memory] = [await stored(A), index.all()];
    const target = { ...A, requestedBy: 'dona', scope: 'conversation', conversationId: ids.conversation } as never;
    await expect(sofiaForgetExecutor(app)(target)).rejects.toMatchObject({ code: 'PRIVACY_LEGAL_HOLD' });
    expect([await stored(A), index.all()]).toEqual([before, memory]);
    await endLawsuit(hold);
    await expect(sofiaForgetExecutor(app)(target)).resolves.toBeDefined();
  });

  it('esquecer um item da memória: o que veio da conversa segue a pessoa dela; artigo não espera processo', async () => {
    const forget = (documentId: string) => sofiaForgetExecutor(app)({ ...A, requestedBy: 'dona', scope: 'memory_document', documentId } as never);
    await remember(A, 'conversations', 'artigo-1', 'artigo da empresa');
    const unknown = conversationMemoryId('meta_whatsapp', 'wamid.sem.dono', 'in');
    await remember(A, 'conversations', unknown, 'memoria sem conversa');
    const hold = await lawsuit(A, { partyId: ids.marina });
    const memory = index.all();
    for (const id of [conversationMemoryId('meta_whatsapp', 'wamid.marina.1', 'in'), conversationMemoryId('meta_whatsapp', 'wamid.marina.2', 'learning'), unknown]) {
      await expect(forget(id), id).rejects.toMatchObject({ code: 'PRIVACY_LEGAL_HOLD', statusCode: 409 });
    }
    expect(index.all()).toBe(memory);
    await expect(forget(conversationMemoryId('meta_whatsapp', 'wamid.rosa.1', 'in'))).resolves.toMatchObject({ erasedItems: 1 });
    await expect(forget('artigo-1')).resolves.toMatchObject({ erasedItems: 1 });
    await endLawsuit(hold);
    await expect(forget(conversationMemoryId('meta_whatsapp', 'wamid.marina.1', 'in'))).resolves.toMatchObject({ erasedItems: 1 });
  });

  it('memória desligada no meio do apagamento: continua incompleto, sem dizer que apagou, e termina quando religa', async () => {
    index.down = true;
    const { request } = await anonymize(A, ids.marina);
    index.down = false;
    const on = app.aiMemory;
    const off = ConfigService.fromEnv(validEnv({ AI_MEMORY_ENABLED: 'false' }));
    Object.assign(app, { aiMemory: new QdrantMemoryService(off, index) });
    try {
      expect(await eraser.runDue(A, { now: later() })).toEqual({ done: 0, failed: 1 });
      expect(index.all()).toContain('memoria marina');
      expect(await service.get(A, request.id)).toMatchObject({ status: 'em_andamento', erasePending: true });
      await expect(service.close(context(A), request.id, 'concluido', 'feito')).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      Object.assign(app, { aiMemory: on });
    }
    expect(await eraser.runDue(A, { now: later(2) })).toEqual({ done: 1, failed: 0 });
    expect(index.all()).not.toContain('memoria marina');
    expect(await service.get(A, request.id)).toMatchObject({ status: 'concluido' });
  });

  it('a volta da migração das etapas recusa enquanto houver apagamento incompleto', async () => {
    index.down = true;
    await anonymize(A, ids.marina);
    const down = readFileSync(new URL('../api/src/database/migration/scripts/down/20261229000220_seg_apagamento_por_etapas.sql', import.meta.url), 'utf8');
    await admin.query('BEGIN');
    try {
      await expect(admin.query(down)).rejects.toMatchObject({ message: 'DZ23_SEG_APAGAMENTO_DOWN_COM_PENDENCIA' });
    } finally {
      await admin.query('ROLLBACK');
    }
    await actAs(A);
    expect((await admin.query('SELECT status FROM public.privacy_erase_jobs WHERE tenant_id = $1', [tenantId])).rows).toEqual([{ status: 'incompleto' }]);
  });

  it('a limpeza da atividade recusa outra empresa e não alcança registro vivo', async () => {
    const call = (scope: Scope, target: Scope, id: string) => database.withTenantScope(scope, async (tx: DatabaseTransaction) => {
      const { sql } = await import('drizzle-orm');
      return (await tx.execute(sql`SELECT dz23_private.privacy_purge_conversation_activity(${target.tenantId}, ${target.companyId}, ARRAY[${id}]::uuid[]) AS cleared`)).rows;
    });
    await expect(call(B, A, ids.thread)).rejects.toMatchObject({ cause: { message: expect.stringContaining('PRIVACY_PURGE_SCOPE_MISMATCH') } });
    expect(await call(A, A, ids.rosaThread)).toEqual([{ cleared: 0 }]);
  });
});
