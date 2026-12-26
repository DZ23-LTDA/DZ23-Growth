import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { QdrantMemoryService, memoryOwner } from '../api/src/ai/memory/index.js';
import { conversationMemoryId } from '../api/src/ai/sofia/memory/forget-record-memory.js';
import { JwtTokenIssuer, hashSessionToken } from '../api/src/auth/index.js';
import { conversationErasePorts, sofiaForgetExecutor } from '../api/src/composition/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { PrivacyEraseJobs, PrivacySubjectsService, drizzlePrivacySubjectsStore, partyConversationsEraser } from '../api/src/privacy/subject-requests/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { MemoryIndex } from './helpers/ai-memory-index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EraseDoubt, PrivacyContext, SubjectRequest } from '../api/src/privacy/subject-requests/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * SEG-13 no Postgres real, pela rota HTTP: o que pode ser do titular aparece numa lista e espera a decisão de quem trata o pedido; o pedido só
 * é concluído sem nenhuma dúvida e só diz "apagado" sobre o que conferiu. Exclusão ao mesmo tempo que o pedido e conversa de dez mil mensagens.
 * Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const TEXT = 'recado SINTETICO';

describeWithDatabase('SEG-13: dúvidas do pedido do titular', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const index = new MemoryIndex();
  const trail: Array<{ action: string }> = [];
  let http: Awaited<ReturnType<typeof buildTestApp>>;
  let send: (method: 'GET' | 'POST' | 'DELETE' | 'PATCH', url: string, payload?: Record<string, unknown>) => Promise<{ status: number; data: never; code?: string; body: string }>;
  let profile: (canDecide: boolean) => void;
  let jobs: PrivacyEraseJobs;
  let A: EstoqueScope;
  let queue: string;
  let sequence = 0;

  const own = () => [A.tenantId, A.companyId];
  const nextPhone = () => { sequence += 1; return `119${String(60_000_000 + sequence)}`; };
  const later = () => { sequence += 1; return new Date(Date.now() + sequence * 86_400_000); };
  const q = async <Row = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<Row[]> => { await adminCompanyScope(admin, A); return (await admin.query(text, values)).rows as Row[]; };

  async function party(phone: string | null, name = 'Titular'): Promise<string> {
    const id = randomUUID();
    await q(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, phone, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, 'dona', 'dona', 'dona')`, [id, ...own(), `${name} SINTETICO`, phone]);
    return id;
  }

  interface Talk { talk: string; record: string; message: string; memory: string }
  /** A conversa na caixa de entrada e no registro da Sofia (o chat do site só tem a primeira); `mail`: o endereço no canal. */
  async function talk(mail: string, input: { channel?: string; phone?: string; links?: Record<string, string>; extra?: number } = {}): Promise<Talk> {
    const [talkId, record, contact] = [randomUUID(), randomUUID(), randomUUID()];
    const [message, channel] = [`wamid.${record}`, input.channel ?? 'meta_whatsapp'];
    await q('INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, phone) VALUES ($1, $2, $3, $4, $5, $6, $7)', [contact, ...own(), channel, mail, 'Quem escreveu', input.phone ?? null]);
    await q("INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, provider_conversation_id, customer_name) VALUES ($1, $2, $3, $4, $5, $6, $7, 'Quem escreveu')", [talkId, ...own(), contact, queue, channel, mail]);
    await q("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, provider_message_id, direction, body, idempotency_key) SELECT $1, $2, $3::uuid, id, 'inbound', $4, id FROM (SELECT $5::text AS id UNION ALL SELECT $5::text || '.' || n FROM generate_series(1, $6::int) AS n) AS m", [...own(), talkId, TEXT, message, input.extra ?? 0]);
    if (channel !== 'web_chat') await q(`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by)
      SELECT $1, $2, $3, 'whatsapp', $4::jsonb || jsonb_build_object('messages', (SELECT jsonb_agg(jsonb_build_object('id', id, 'body', $5::text)) FROM (SELECT $6::text AS id UNION ALL SELECT $6::text || '.' || n FROM generate_series(1, $7::int) AS n) AS m)), 'sofia', 'sofia'`,
    [record, ...own(), JSON.stringify({ recordType: 'inbox_thread', provider: channel, status: 'open', contactWaId: mail, ...input.links }), TEXT, message, input.extra ?? 0]);
    const collection = http.app.aiMemory.collectionName(A.tenantId, 'conversations');
    if (!index.documents.has(collection)) await index.createCollection({ collectionName: collection });
    const memory = conversationMemoryId(channel, message, 'in');
    await index.upsertDocument(collection, { id: memory, tenantId: A.tenantId, module: 'conversations', content: memory, metadata: memoryOwner(A.tenantId, A.companyId), vector: [1] });
    return { talk: talkId, record, message, memory };
  }

  /** Em quantos lugares o texto da conversa ainda está: caixa de entrada, registro e memória. */
  async function places(on: Talk): Promise<number> {
    const [row] = await q<{ n: string }>(`SELECT (SELECT count(*) FROM public.inbox_messages WHERE conversation_id = $1 AND body = $3) + (SELECT count(*) FROM public.workspace_records WHERE id = $2 AND data::text LIKE '%' || $3 || '%') AS n`, [on.talk, on.record, TEXT]);
    return Number(row!.n) + (index.all().split('\n').includes(on.memory) ? 1 : 0);
  }

  async function open(partyId: string): Promise<string> {
    const opened = await send('POST', '/api/privacy/subject-requests', { requesterName: 'Titular', channel: 'email', type: 'anonimizacao', partyId });
    expect(opened.status, opened.body).toBe(201);
    return (opened.data as SubjectRequest).id;
  }
  async function anonymize(partyId: string, requestId?: string): Promise<SubjectRequest> {
    const done = await send('POST', `/api/parties/${partyId}/anonymize`, { requestId: requestId ?? await open(partyId), confirm: true });
    expect(done.status, done.body).toBe(200);
    return (done.data as { request: SubjectRequest }).request;
  }
  const listed = async (requestId: string): Promise<EraseDoubt[]> => ((await send('GET', `/api/privacy/subject-requests/${requestId}/doubts`)).data as { items: EraseDoubt[] }).items;
  const decide = (requestId: string, doubtId: string, payload: Record<string, unknown>) => send('POST', `/api/privacy/subject-requests/${requestId}/doubts/${doubtId}`, payload);

  beforeAll(async () => {
    await admin.connect();
    A = (await createTenantWithCompanies(admin, 'seg13-duvidas', 1)).scopes[0]!;
    queue = randomUUID();
    await q("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila')", [queue, ...own()]);
    http = await buildTestApp({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '6', DATABASE_STATEMENT_TIMEOUT: '30000' }, {
      billing: cobrancaComPlano('business', A.tenantId, A.companyId), moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      privacySubjects: { audit: { record: async (_request, event) => { trail.push(event); }, recordInTransaction: async (_request, event) => { trail.push(event); } } },
    });
    Object.assign(http.app, { aiMemory: new QdrantMemoryService(ConfigService.fromEnv(validEnv({ AI_MEMORY_ENABLED: 'true' })), index) });
    const owner = PRESET_PROFILES.dono;
    const access = vi.spyOn(http.app.access, 'forRequest');
    profile = (canDecide) => { access.mockResolvedValue({ profileId: 'preset:dono', profileName: owner.name, isOwner: canDecide,
      grants: owner.grants.map((grant) => ({ ...grant, actions: grant.actions.filter((action) => canDecide || grant.resource !== 'privacy_requests' || action !== 'approve') })), scopes: { bankAccountIds: 'all', costCenterIds: 'all' } }); };
    profile(true);
    const user = randomUUID();
    await q("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Dona', 'active')", [user, `${user}@example.com`]);
    await q("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), A.tenantId, user]);
    await q("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), ...own(), user]);
    const session = await http.sessions.createSession({ userId: user, tenantId: A.tenantId, companyIds: [A.companyId], role: 'manager', metadata: {}, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    const issued = await new JwtTokenIssuer(createJwtAuthConfig(http.config)).issueTokenPair({ session, allowedRoles: ['manager'] });
    if (!issued.success) throw new Error('sessão de teste não criada');
    await http.sessions.markRefreshRotated({ sessionId: session.id, refreshTokenHash: hashSessionToken(issued.tokens.refreshToken), refreshTokenVersion: session.refreshTokenVersion + 1 });
    send = async (method, url, payload) => {
      const response = await http.app.inject({ method, url, headers: { authorization: `Bearer ${issued.tokens.accessToken}` }, ...(payload ? { payload } : {}) });
      const json = response.json() as { data: never; error?: { code: string } };
      return { status: response.statusCode, data: json.data, body: response.body, ...(json.error ? { code: json.error.code } : {}) };
    };
    jobs = new PrivacyEraseJobs(http.app.database, conversationErasePorts(http.app));
  }, 120_000);

  afterEach(() => { index.down = false; profile(true); });

  afterAll(async () => {
    await admin.query('ALTER TABLE public.privacy_legal_holds DISABLE TRIGGER trg_privacy_legal_holds_guard').catch(() => undefined);
    for (const table of ['privacy_erase_suspensions', 'privacy_erase_doubts', 'privacy_erase_jobs', 'privacy_legal_holds', 'privacy_retention_records', 'privacy_subject_requests', 'inbox_channel_delivery_events', 'inbox_messages', 'inbox_conversations',
      'inbox_contacts', 'inbox_queues', 'sofia_human_queue', 'party_contacts', 'workspace_activity_events', 'workspace_records']) await q(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [A.tenantId]).catch(() => undefined);
    await admin.query('ALTER TABLE public.privacy_legal_holds ENABLE TRIGGER trg_privacy_legal_holds_guard').catch(() => undefined);
    await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId]).catch(() => undefined);
    await http?.close().catch(() => undefined);
    await admin.end();
  }, 120_000);

  it.each([
    ['com ramal', (n: string) => `(11) ${n.slice(2)} ramal 23`, 'apagada'], ['dois números no campo', (n: string) => `11 3333-4444 / ${n}`, 'apagada'], ['0 antes do DDD', (n: string) => `0${n}`, 'apagada'],
    ['0, operadora e DDD', (n: string) => `0 21 ${n}`, 'apagada'], ['com o 55', (n: string) => `+55 ${n}`, 'apagada'], ['sem o nono dígito', (n: string) => `11 ${n.slice(3)}`, 'apagada'],
    ['sem DDD', (n: string) => n.slice(2), 'dúvida'], ['com um dígito a mais', (n: string) => `11 ${n.slice(2)}77`, 'dúvida'], ['de outro DDD', (n: string) => `21${n.slice(2)}`, 'de outra pessoa'],
  ])('telefone do cadastro escrito %s: a conversa sai ou aparece como dúvida, nunca em silêncio', async (_name, write, expected) => {
    const phone = nextPhone();
    const [person, on] = [await party(write(phone)), await talk(`55${phone}`)];
    const request = await anonymize(person);
    if (expected === 'apagada') {
      expect(request).toMatchObject({ status: 'concluido', response: expect.stringContaining('Conversas: 1 apagada(s)') });
      expect(await places(on)).toBe(0);
      return;
    }
    expect(await places(on)).toBe(3);
    if (expected === 'dúvida') {
      expect(request).toMatchObject({ status: 'em_andamento', response: null });
      expect((await listed(request.id)).filter((item) => item.kind === 'conversa')).toMatchObject([{ reason: 'numero_parecido', phone: `55${phone}`, name: 'Quem escreveu', channel: 'meta_whatsapp', count: 1, waiting: false }]);
    } else expect(request).toMatchObject({ status: 'concluido', response: expect.not.stringContaining('Conversas') });
  });

  it('conversa ligada à pessoa com número de outro cadastro espera a decisão; "não é" mantém tudo e o pedido conclui dizendo isso', async () => {
    const phone = nextPhone();
    const [person] = [await party(nextPhone()), await party(phone, 'Outra pessoa')];
    const on = await talk(`55${phone}`, { links: { customerId: person } });
    const request = await anonymize(person);
    expect(request).toMatchObject({ status: 'em_andamento', pendingDoubts: 1, response: null });
    expect(request.erasePending).toBeUndefined();
    expect(await places(on)).toBe(3);
    const [item] = await listed(request.id);
    expect(item).toMatchObject({ kind: 'conversa', reason: 'outro_cadastro' });
    expect(await send('POST', `/api/privacy/subject-requests/${request.id}/complete`, { response: 'Pronto' })).toMatchObject({ status: 409, code: 'PRIVACY_DOUBTS_PENDING' });
    expect(((await send('GET', '/api/privacy/subject-requests?erasePending=true')).data as { items: SubjectRequest[] }).items.map(({ id }) => id)).toContain(request.id);

    const url = `/api/privacy/subject-requests/${request.id}/doubts`;
    profile(false);
    expect([(await send('GET', url)).status, (await decide(request.id, item!.id, { decision: 'manter' })).status]).toEqual([403, 403]);
    profile(true);
    expect((await decide(request.id, randomUUID(), { decision: 'manter' })).code).toBe('PRIVACY_DOUBT_NOT_FOUND');
    expect((await decide(request.id, item!.id, { decision: 'talvez' })).status).toBe(400);
    trail.length = 0;
    const kept = await decide(request.id, item!.id, { decision: 'manter' });
    expect(kept.status, kept.body).toBe(200);
    expect(kept.data).toMatchObject({ request: { status: 'concluido' }, items: [] });
    expect((kept.data as { request: SubjectRequest }).request.response).toMatch(/1 conversa\(s\) ou registro\(s\) com número parecido ficaram guardados/u);
    expect((kept.data as { request: SubjectRequest }).request.response).not.toContain('apagada(s)');
    expect(trail.map(({ action }) => action)).toEqual(['privacy.subject.doubt_decided', 'privacy.subject.erase_completed']);
    expect(JSON.stringify(trail)).not.toContain(phone);
    expect(await places(on)).toBe(3);
    // O mesmo clique de novo não muda nada; o contrário é recusado.
    expect((await decide(request.id, item!.id, { decision: 'manter' })).status).toBe(200);
    expect(await decide(request.id, item!.id, { decision: 'apagar' })).toMatchObject({ status: 409, code: 'PRIVACY_DOUBT_DECIDED' });
    expect(await q('SELECT decision, decided_by IS NOT NULL AS who, label, conversation_ids, record_ids FROM public.privacy_erase_doubts WHERE id = $1', [item!.id])).toEqual([{ decision: 'manter', who: true, label: null, conversation_ids: [], record_ids: [] }]);
  });

  it('número só digitado no chat do site: "é desta pessoa" apaga na caixa de entrada e na memória', async () => {
    const phone = nextPhone();
    const [person, chat, sure] = [await party(phone), await talk(`visitante-${phone}`, { channel: 'web_chat', phone }), await talk(`55${phone}`)];
    const request = await anonymize(person);
    expect(request).toMatchObject({ pendingDoubts: 1 });
    expect([await places(chat), await places(sure)]).toEqual([2, 0]);
    const [item] = await listed(request.id);
    expect(item).toMatchObject({ reason: 'numero_digitado', channel: 'web_chat' });
    index.down = true;
    expect((await decide(request.id, item!.id, { decision: 'apagar' })).data).toMatchObject({ request: { status: 'em_andamento', erasePending: true } });
    index.down = false;
    expect(await jobs.runDue(A, { now: later() })).toMatchObject({ failed: 0, done: 1 });
    expect(await places(chat)).toBe(0);
    expect((await q<{ response: string }>('SELECT response FROM public.privacy_subject_requests WHERE id = $1', [request.id]))[0]!.response).toContain('Conversas: 2 apagada(s)');
  });

  it('telefone que não dá para ler aparece no cadastro e no pedido; com o número certo, as conversas dele entram na lista', async () => {
    const phone = nextPhone();
    const person = await party('11 98765-43');
    const on = await talk(`55${phone}`);
    expect((await send('GET', `/api/parties/${person}/legal-holds`)).data).toEqual({ items: [], unreadablePhones: ['11 98765-43'] });
    const request = await anonymize(person);
    const [item] = await listed(request.id);
    expect(item).toMatchObject({ kind: 'telefone', reason: 'telefone_ilegivel', phone: '119876543', waiting: false });
    expect(await decide(request.id, item!.id, { decision: 'apagar' })).toMatchObject({ status: 422, code: 'PRIVACY_DOUBT_PHONE_REQUIRED' });
    expect((await decide(request.id, item!.id, { decision: 'apagar', phone: '98765' })).status).toBe(400);
    const found = await decide(request.id, item!.id, { decision: 'apagar', phone });
    expect(found.data).toMatchObject({ request: { pendingDoubts: 1 }, items: [{ kind: 'conversa', reason: 'numero_informado', phone: `55${phone}` }] });
    expect(await places(on)).toBe(3);
    const done = await decide(request.id, (found.data as { items: EraseDoubt[] }).items[0]!.id, { decision: 'apagar' });
    expect(done.data).toMatchObject({ request: { status: 'concluido' }, items: [] });
    expect(await places(on)).toBe(0);
  });

  it('registro antigo da Sofia sem empresa entra na lista e sai por decisão', async () => {
    const phone = nextPhone();
    const person = await party(phone);
    const message = `wamid.solta.${phone}`;
    await q("INSERT INTO public.sofia_human_queue (tenant_id, company_id, project, contact_wa_id, contact_name, message_id, message_text, reason) VALUES ($1, NULL, 'p', $2, 'Titular', $3, $4, 'error')", [A.tenantId, `55${phone}`, message, TEXT]);
    const request = await anonymize(person);
    const [item] = await listed(request.id);
    expect(item).toMatchObject({ kind: 'registro', reason: 'sem_empresa', count: 1 });
    expect((await decide(request.id, item!.id, { decision: 'apagar' })).data).toMatchObject({ request: { status: 'concluido' } });
    expect(await q('SELECT contact_name, message_text FROM public.sofia_human_queue WHERE tenant_id = $1 AND (message_id = $2 OR message_text = $3)', [A.tenantId, message, TEXT])).toEqual([]);
  });

  it('a mensagem que ficou no banco impede o pedido de dizer que apagou', async () => {
    const phone = nextPhone();
    const [person, on] = [await party(phone), await talk(`55${phone}`)];
    index.down = true;
    const request = await anonymize(person);
    index.down = false;
    // Alguém da equipe respondeu na conversa entre as duas tentativas.
    await q("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, provider_message_id, direction, body, idempotency_key) VALUES ($1, $2, $3, $4, 'outbound', $5, $4)", [...own(), on.talk, `depois.${on.record}`, TEXT]);
    await q("UPDATE public.inbox_conversations SET customer_name = 'Quem escreveu' WHERE id = $1", [on.talk]);
    await jobs.runDue(A, { now: later() });
    await jobs.runDue(A, { now: later() });
    expect(await places(on)).toBe(0);
    expect(await q('SELECT customer_name FROM public.inbox_conversations WHERE id = $1', [on.talk])).toEqual([{ customer_name: 'Titular anonimizado' }]);
    expect(await q('SELECT status FROM public.privacy_subject_requests WHERE id = $1', [request.id])).toEqual([{ status: 'concluido' }]);
  });

  it.each(['DELETE', 'PATCH'] as const)('%s da conversa ao mesmo tempo que o pedido: resposta 409 clara, e repetir dá a mesma', async (method) => {
    const phone = nextPhone();
    const [person, on] = [await party(phone), await talk(`55${phone}`)];
    const context: PrivacyContext = { scope: A, actorId: 'dona', authorizeParty: () => undefined, audit: async () => undefined };
    // O pedido já travou a pessoa quando a exclusão chega.
    const slow = new PrivacySubjectsService<unknown>(drizzlePrivacySubjectsStore(http.app.database) as never, undefined, [], [async () => { await new Promise((resolve) => { setTimeout(resolve, 700); }); return { resource: 'teste', anonymized: 0 }; }, partyConversationsEraser(jobs)], jobs);
    const erasing = slow.anonymize(context, person, { requestId: await open(person), confirm: true });
    await new Promise((resolve) => { setTimeout(resolve, 250); });
    const change = () => send(method, `/api/whatsapp/${on.record}`, method === 'PATCH' ? { messages: [] } : undefined);
    const [erased, answer] = await Promise.all([erasing, change()]);
    expect(erased.request).toMatchObject({ status: 'concluido' });
    expect(answer).toMatchObject({ status: 409, code: 'PRIVACY_RECORD_ERASED' });
    expect(await change()).toMatchObject({ status: 409, code: 'PRIVACY_RECORD_ERASED' });
    expect((await send(method, `/api/whatsapp/${randomUUID()}`, method === 'PATCH' ? { messages: [] } : undefined)).status).toBe(404);
  });

  /** Nada pode passar do limite de uma chamada. */
  const quick = async <T>(work: Promise<T>): Promise<T> => { const start = Date.now(); const result = await work; expect(Date.now() - start).toBeLessThan(25_000); return result; };
  const drain = async () => { for (let round = 0; round < 5 && (await q("SELECT 1 FROM public.privacy_erase_jobs WHERE tenant_id = $1 AND status = 'incompleto' AND last_error_code IS DISTINCT FROM 'DOUBTS_PENDING'", [A.tenantId])).length > 0; round += 1) await jobs.runDue(A, { now: later() }); };

  it('conversa de dez mil mensagens sai em etapas, pelo pedido, pelo "esquecer" e pela exclusão; com processo aberto, nada muda', async () => {
    const forget = (conversationId: string) => sofiaForgetExecutor(http.app)({ ...A, requestedBy: 'dona', scope: 'conversation', conversationId } as never).catch((error: { code?: string }) => error.code);
    const [first, second, third, held] = [nextPhone(), nextPhone(), nextPhone(), nextPhone()];
    const [person, watched] = [await party(first), await party(held)];
    const [one, two, three, four] = [await talk(`55${first}`, { extra: 10_000 }), await talk(`55${second}`, { extra: 10_000 }), await talk(`55${third}`, { extra: 10_000 }), await talk(`55${held}`, { extra: 10_000 })];
    await q('ANALYZE public.inbox_messages');

    const request = await quick(anonymize(person));
    expect(['SOFIA_FORGET_INCOMPLETE', undefined]).toContain(await quick(forget(two.talk).then((result) => (typeof result === 'string' ? result : undefined))));
    expect(await quick(send('DELETE', `/api/whatsapp/${three.record}`))).toMatchObject({ status: 200 });
    await drain();
    expect(await q('SELECT status FROM public.privacy_subject_requests WHERE id = $1', [request.id])).toEqual([{ status: 'concluido' }]);
    expect([await places(one), await places(two)]).toEqual([0, 0]);
    expect(index.all()).not.toContain(three.memory);

    expect((await send('POST', `/api/parties/${watched}/legal-holds`, { reason: 'processo_judicial' })).status).toBe(201);
    expect(await quick(anonymize(watched))).toMatchObject({ status: 'em_andamento', legalHold: {} });
    expect(await quick(forget(four.talk))).toBe('PRIVACY_LEGAL_HOLD');
    expect(await quick(send('DELETE', `/api/whatsapp/${four.record}`))).toMatchObject({ status: 409, code: 'PRIVACY_LEGAL_HOLD' });
    expect(await places(four)).toBe(10_003);
  }, 240_000);
});
