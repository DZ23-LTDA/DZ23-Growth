import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from 'vitest';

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
import { deleteLegalHolds } from './helpers/legal-hold-cleanup.js';

import type { EraseDoubt, PrivacyContext, SubjectRequest } from '../api/src/privacy/subject-requests/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * SEG-13 no Postgres real, pela rota HTTP: o que pode ser do titular aparece numa lista e espera a decisão de quem trata o pedido; o pedido só
 * é concluído sem nenhuma dúvida e só diz "apagado" sobre o que conferiu. Exclusão ao mesmo tempo que o pedido e conversa de dez mil mensagens.
 * Dados SINTETICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const TEXT = 'recado SINTETICO';
/** Um quarto das dez mil mensagens: em lotes, uma chamada fica bem abaixo; uma a uma, passaria de dez mil. */
const MOST_QUERIES = 2_500;

describeWithDatabase('SEG-13: dúvidas do pedido do titular', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const index = new MemoryIndex();
  const trail: Array<{ action: string; summary?: string; after?: unknown }> = [];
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

  async function party(phone: string | null, name = 'Titular', email: string | null = null): Promise<string> {
    const id = randomUUID();
    await q(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, phone, email, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pf', ARRAY['customer'], $4, $5, $6, 'dona', 'dona', 'dona')`, [id, ...own(), `${name} SINTETICO`, phone, email]);
    return id;
  }

  interface Talk { talk: string; record: string; message: string; memory: string }
  /** A conversa na caixa de entrada e no registro da Sofia (o chat do site só tem a primeira); `mail`: o endereço no canal. */
  async function talk(mail: string, input: { channel?: string; phone?: string; email?: string; links?: Record<string, string>; extra?: number } = {}): Promise<Talk> {
    const [talkId, record, contact] = [randomUUID(), randomUUID(), randomUUID()];
    const [message, channel] = [`wamid.${record}`, input.channel ?? 'meta_whatsapp'];
    await q('INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name, phone, email) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [contact, ...own(), channel, mail, 'Quem escreveu', input.phone ?? null, input.email ?? null]);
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
    http = await buildTestApp({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL, DATABASE_POOL_MAX: '6' }, {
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
    const holdsLeft = await deleteLegalHolds(admin, [A]).then(() => null, (error: unknown) => error);
    for (const table of ['privacy_erase_suspensions', 'privacy_erase_doubts', 'privacy_erase_jobs', 'privacy_retention_records', 'privacy_subject_requests', 'inbox_channel_delivery_events', 'inbox_messages', 'inbox_conversations',
      'inbox_contacts', 'inbox_queues', 'sofia_human_queue', 'party_contacts', 'workspace_activity_events', 'workspace_records']) await q(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [A.tenantId]).catch(() => undefined);
    await cleanupEstoqueTenant(admin, A.tenantId, [A.companyId]).catch(() => undefined);
    await http?.close().catch(() => undefined);
    await admin.end();
    expect(holdsLeft, 'a limpeza dos processos falhou').toBeNull();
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

  // O número de outro país como a pessoa o escreve, o endereço dele no canal e, quando há, o número daqui que um pedaço dele lembra.
  it.each([
    ['39 333 124 1104', '393331241104', null], ['39 3331241105', '393331241105', '553331241105'], ['39 333126 1105', '393331261105', '553331261105'], ['393331241106', '393331241106', null],
    ['91 98766 41107', '919876641107', '5598976641107'], ['1 415 556 1108', '14155561108', '554155561108'], ['(415) 556-1109', '14155561109', '554155561109'],
    ['54 9 11 7952-1110', '5491179521110', '5511979521110'], ['351 912 342 111', '351912342111', null], ['595 981 122112', '595981122112', null], ['51 987 652 113', '51987652113', '5551987652113'],
    ['598 99 122 114', '59899122114', null], ['56 9 8766 1115', '56987661115', null], ['52 55 1235 1116', '525512351116', null],
  ])('número de outro país sem o "+" (%s): nada sai sozinho, a conversa parecida e o telefone aparecem para decidir', async (written, address, similar) => {
    const person = await party(written);
    const mine = await talk(address);
    const others = similar === null ? null : await talk(similar);
    const request = await anonymize(person);
    expect(request).toMatchObject({ status: 'em_andamento', response: null });
    expect([await places(mine), others === null ? 3 : await places(others)]).toEqual([3, 3]);
    const items = await listed(request.id);
    expect(items.filter((item) => item.kind === 'telefone')).toMatchObject([{ reason: 'telefone_ilegivel', phone: written.replace(/\D/gu, '') }]);
    expect(items.filter((item) => item.kind === 'conversa').map(({ reason, phone }) => [reason, phone])).toContainEqual(['numero_parecido', address]);
    // Com o país escrito, a conversa certa entra na lista e só ela sai.
    for (const item of items.filter(({ kind }) => kind === 'conversa')) expect((await decide(request.id, item.id, { decision: item.phone === address ? 'apagar' : 'manter' })).status).toBe(200);
    const phoneItem = items.find((item) => item.kind === 'telefone')!;
    expect((await decide(request.id, phoneItem.id, { decision: 'apagar', phone: written })).status).toBe(400);
    expect((await decide(request.id, phoneItem.id, { decision: 'apagar', phone: `+${address}` })).data).toMatchObject({ request: { status: 'concluido' }, items: [] });
    expect([await places(mine), others === null ? 3 : await places(others)]).toEqual([0, 3]);
  });

  it('número de outro país com o "+": a conversa dele sai e a do número daqui que ele lembra fica', async () => {
    const [person, mine, others] = [await party('+39 333 125 1117'), await talk('393331251117'), await talk('553331251117')];
    expect(await anonymize(person)).toMatchObject({ status: 'concluido', response: expect.stringContaining('Conversas: 1 apagada(s)') });
    expect([await places(mine), await places(others)]).toEqual([0, 3]);
  });

  it.each([['cadastro', false], ['contato', true]] as const)('visitante do chat do site só com o e-mail do %s: aparece para decidir e "é desta pessoa" apaga', async (_name, inContact) => {
    const email = `pessoa.${randomUUID()}@example.com`;
    const person = await party(nextPhone(), 'Titular', inContact ? null : email);
    if (inContact) await q("INSERT INTO public.party_contacts (tenant_id, company_id, party_id, name, email, created_by, updated_by) VALUES ($1, $2, $3, 'Recado', $4, 'dona', 'dona')", [...own(), person, email]);
    const [chat, addressed, stranger] = [await talk(`visitante-${randomUUID()}`, { channel: 'web_chat', email: ` ${email.toUpperCase()}` }), await talk(email, { channel: 'web_chat' }), await talk(`visitante-${randomUUID()}`, { channel: 'web_chat', email: `outra.${email}` })];
    const request = await anonymize(person);
    expect(request).toMatchObject({ status: 'em_andamento', pendingDoubts: 2, response: null });
    expect([await places(chat), await places(addressed)]).toEqual([2, 2]);
    const items = await listed(request.id);
    expect(items).toMatchObject([{ kind: 'conversa', reason: 'numero_digitado', phone: null, channel: 'web_chat', name: 'Quem escreveu' }, { kind: 'conversa', reason: 'numero_digitado', channel: 'web_chat' }]);
    for (const item of items) expect((await decide(request.id, item.id, { decision: 'apagar' })).status).toBe(200);
    expect([await places(chat), await places(addressed), await places(stranger)]).toEqual([0, 0, 2]);
    expect(await q('SELECT email FROM public.inbox_contacts AS i JOIN public.inbox_conversations AS c ON c.contact_id = i.id WHERE c.id = $1', [chat.talk])).toEqual([{ email: null }]);
    expect((await responseOf(request.id)).response).toContain('Conversas: 2 apagada(s)');
  });

  it('e-mail que também está em outro cadastro: a conversa espera a decisão e, com processo do outro, não sai', async () => {
    const [phone, email] = [nextPhone(), `dois.${randomUUID()}@example.com`];
    const [person, other] = [await party(phone), await party(null, 'Outra pessoa', email)];
    // O número é da pessoa; o e-mail que o visitante deu, da outra.
    const on = await talk(`55${phone}`, { email });
    const request = await anonymize(person);
    const [item] = await listed(request.id);
    expect(item).toMatchObject({ kind: 'conversa', reason: 'outro_cadastro' });
    expect((await send('POST', `/api/parties/${other}/legal-holds`, { reason: 'processo_judicial' })).status).toBe(201);
    expect(await decide(request.id, item!.id, { decision: 'apagar' })).toMatchObject({ status: 409 });
    expect(await places(on)).toBe(3);
  });

  it('cadastro sem e-mail: a resposta diz que o chat do site não foi procurado por ele; com e-mail, não diz', async () => {
    const text = 'O seu cadastro não tinha e-mail, e por isso as conversas do chat do site em que só o e-mail foi informado não foram procuradas.';
    expect((await anonymize(await party(nextPhone()))).response).toContain(text);
    expect((await anonymize(await party(nextPhone(), 'Titular', `so.${randomUUID()}@example.com`))).response).not.toContain('não tinha e-mail');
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
    // Um pedido pelo id vem mesmo fora do filtro "Em aberto": é o que a tela já aberta relê.
    const one = async (query: string) => ((await send('GET', `/api/privacy/subject-requests?${query}`)).data as { items: SubjectRequest[] }).items;
    expect(await one(`id=${request.id}`)).toMatchObject([{ id: request.id, status: 'em_andamento', pendingDoubts: 1 }]);
    expect(await one(`id=${request.id}&status=aberto`)).toEqual([]);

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
    expect((kept.data as { request: SubjectRequest }).request.response).toMatch(/1 conversa\(s\) ou registro\(s\) ficaram guardados/u);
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

  const responseOf = async (requestId: string) => (await q<{ status: string; response: string | null }>('SELECT status, response FROM public.privacy_subject_requests WHERE id = $1', [requestId]))[0]!;
  const said = (text: string, pattern: RegExp) => Number(pattern.exec(text)?.[1] ?? 0);

  // Toda combinação: conversa certa, conversa mantida por decisão, telefone sem número e memória ligada ou não.
  it.each([0, 1].flatMap((sure) => [0, 1].flatMap((kept) => [0, 1].flatMap((unread) => [true, false].map((memory) => ({ sure, kept, unread, memory }))))))(
    'a resposta diz só o que aconteceu no banco: apagadas $sure, mantidas $kept, telefone sem número $unread, memória ligada $memory', async ({ sure, kept, unread, memory }) => {
      const [phone, other, unknown] = [nextPhone(), nextPhone(), nextPhone()];
      const person = await party(unread ? `${phone} / 11 98765-43` : phone);
      await party(other, 'Outra pessoa');
      const erased = sure ? [await talk(`55${phone}`)] : [];
      const staying = kept ? [await talk(`55${other}`, { links: { customerId: person } })] : [];
      const unsearched = await talk(`55${unknown}`);
      const memoryNow = http.app.aiMemory;
      if (!memory) Object.assign(http.app, { aiMemory: new QdrantMemoryService(ConfigService.fromEnv(validEnv({ AI_MEMORY_ENABLED: 'false' })), index) });
      try {
        const request = await anonymize(person);
        trail.length = 0;
        if (kept + unread > 0) expect(request).toMatchObject({ status: 'em_andamento', pendingDoubts: kept + unread, response: null });
        for (const item of await listed(request.id)) expect((await decide(request.id, item.id, { decision: 'manter' })).status).toBe(200);
        const { status, response } = await responseOf(request.id);
        expect(status).toBe('concluido');
        const text = response!;
        const counts = { gone: 0, whole: 0 };
        for (const on of [...erased, ...staying]) counts[await places(on) === 3 ? 'whole' : 'gone'] += 1;
        for (const on of erased) expect(await places(on)).toBe(memory ? 0 : 1);
        expect(await places(unsearched)).toBe(3);
        expect({ gone: said(text, /Conversas: (\d+) apagada/u), whole: said(text, /(\d+) conversa\(s\) ou registro\(s\) ficaram guardados/u) }).toEqual(counts);
        expect(said(text, /(\d+) telefone\(s\) do seu cadastro .*não foram procuradas/u)).toBe(unread);
        expect(text.includes('A memória da Sofia está desligada')).toBe(!memory);
        expect(/Sofia guardou/u.test(text)).toBe(memory && sure === 1);
        expect(text).not.toMatch(/telefone do cadastro, com as mensagens|memória da Sofia guardou|não são seus/u);
        expect(text).not.toContain('98765');
        if (unread) expect(trail).toContainEqual(expect.objectContaining({ action: 'privacy.subject.erase_completed', after: expect.objectContaining({ telefonesNaoProcurados: 1 }) }));
        if (unread) expect(trail).toContainEqual(expect.objectContaining({ action: 'privacy.subject.doubt_decided', summary: expect.stringContaining('sem procurar') }));
      } finally { Object.assign(http.app, { aiMemory: memoryNow }); }
    });

  it('cadastro sem telefone: a resposta diz que não houve procura por número', async () => {
    const { response } = await anonymize(await party(null));
    expect(response).toContain('O seu cadastro não tinha telefone, e por isso nenhuma conversa foi procurada por número.');
    expect(response).not.toMatch(/apagada\(s\)|Sofia guardou/u);
  });

  it.each([true, false])('mensagem que chega depois de a memória já ter sido limpa: sai da memória, ou a resposta diz que não conferiu (memória ligada %s)', async (enabled) => {
    const phone = nextPhone();
    const person = await party(`${phone} / 11 98765-43`);
    const on = await talk(`55${phone}`);
    const request = await anonymize(person);
    expect(await places(on)).toBe(0);
    const [late, collection] = [`depois.${on.record}`, http.app.aiMemory.collectionName(A.tenantId, 'conversations')];
    const memory = conversationMemoryId('meta_whatsapp', late, 'in');
    await q("INSERT INTO public.inbox_messages (tenant_id, company_id, conversation_id, provider_message_id, direction, body, idempotency_key) VALUES ($1, $2, $3, $4, 'inbound', $5, $4)", [...own(), on.talk, late, TEXT]);
    await index.upsertDocument(collection, { id: memory, tenantId: A.tenantId, module: 'conversations', content: memory, metadata: memoryOwner(A.tenantId, A.companyId), vector: [1] });
    const [item] = await listed(request.id);
    const memoryNow = http.app.aiMemory;
    if (!enabled) Object.assign(http.app, { aiMemory: new QdrantMemoryService(ConfigService.fromEnv(validEnv({ AI_MEMORY_ENABLED: 'false' })), index) });
    try {
      expect((await decide(request.id, item!.id, { decision: 'manter' })).data).toMatchObject({ request: { status: 'concluido' } });
      expect([await places(on), index.all().split('\n').includes(memory)]).toEqual([0, !enabled]);
      expect((await responseOf(request.id)).response!.includes('A memória da Sofia está desligada')).toBe(!enabled);
    } finally { Object.assign(http.app, { aiMemory: memoryNow }); }
  });

  it('registro antigo da Sofia sem empresa entra na lista e sai por decisão', async () => {
    const phone = nextPhone();
    const person = await party(phone);
    const message = `wamid.solta.${phone}`;
    await q("INSERT INTO public.sofia_human_queue (tenant_id, company_id, project, contact_wa_id, contact_name, message_id, message_text, reason) VALUES ($1, NULL, 'p', $2, 'Titular', $3, $4, 'error')", [A.tenantId, `55${phone}`, message, TEXT]);
    // O arquivo que veio nesta mensagem, por um contato que o canal não identifica pelo telefone.
    const file = randomUUID();
    await q(`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at)
      VALUES ($1, $2, $3, 'attachment', $4, 'foto.png', 'image/png', 1, repeat('a', 64), 'ready', 'sistema:sofia', now())`, [file, A.tenantId, A.companyId, `chave/${file}`]);
    await q("INSERT INTO public.sofia_media_files (id, tenant_id, company_id, provider, message_id, contact_wa_id, created_at, keep_until) VALUES ($1, $2, $3, 'p', $4, 'sem-telefone', now(), now() + interval '1 day')", [file, A.tenantId, A.companyId, message]);
    const remove = vi.spyOn(http.app.assets, 'remove').mockResolvedValue({} as never);
    onTestFinished(() => { remove.mockRestore(); });
    const request = await anonymize(person);
    const [item] = await listed(request.id);
    expect(item).toMatchObject({ kind: 'registro', reason: 'sem_empresa', count: 1 });
    expect(remove).not.toHaveBeenCalled();
    expect((await decide(request.id, item!.id, { decision: 'apagar' })).data).toMatchObject({ request: { status: 'concluido' } });
    expect(await q('SELECT contact_name, message_text FROM public.sofia_human_queue WHERE tenant_id = $1 AND (message_id = $2 OR message_text = $3)', [A.tenantId, message, TEXT])).toEqual([]);
    expect(remove.mock.calls.map(([input]) => input.id)).toEqual([file]);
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

  /** A conta de consultas, não o relógio: dez mil mensagens saem em lotes, nunca uma a uma, seja qual for a máquina. */
  const inBatches = async <T>(work: () => Promise<T>): Promise<T> => {
    const queries = vi.spyOn(Client.prototype, 'query');
    try {
      const result = await work();
      expect(queries.mock.contexts.filter((client) => client !== admin).length).toBeLessThan(MOST_QUERIES);
      return result;
    } finally { queries.mockRestore(); }
  };
  const drain = async () => { for (let round = 0; round < 60 && (await q("SELECT 1 FROM public.privacy_erase_jobs WHERE tenant_id = $1 AND status = 'incompleto' AND last_error_code IS DISTINCT FROM 'DOUBTS_PENDING'", [A.tenantId])).length > 0; round += 1) await jobs.runDue(A, { now: later() }); };

  it('conversa de dez mil mensagens sai em etapas, pelo pedido, pelo "esquecer" e pela exclusão; com processo aberto, nada muda', async () => {
    const forget = (conversationId: string) => sofiaForgetExecutor(http.app)({ ...A, requestedBy: 'dona', scope: 'conversation', conversationId } as never).catch((error: { code?: string }) => error.code);
    const [first, second, third, held] = [nextPhone(), nextPhone(), nextPhone(), nextPhone()];
    const [person, watched] = [await party(first), await party(held)];
    const [one, two, three, four] = [await talk(`55${first}`, { extra: 10_000 }), await talk(`55${second}`, { extra: 10_000 }), await talk(`55${third}`, { extra: 10_000 }), await talk(`55${held}`, { extra: 10_000 })];
    await q('ANALYZE public.inbox_messages');

    const request = await inBatches(() => anonymize(person));
    expect(['SOFIA_FORGET_INCOMPLETE', undefined]).toContain(await inBatches(() => forget(two.talk).then((result) => (typeof result === 'string' ? result : undefined))));
    expect(await inBatches(() => send('DELETE', `/api/whatsapp/${three.record}`))).toMatchObject({ status: 200 });
    await drain();
    expect(await q('SELECT status FROM public.privacy_subject_requests WHERE id = $1', [request.id])).toEqual([{ status: 'concluido' }]);
    expect([await places(one), await places(two)]).toEqual([0, 0]);
    expect(index.all()).not.toContain(three.memory);

    expect((await send('POST', `/api/parties/${watched}/legal-holds`, { reason: 'processo_judicial' })).status).toBe(201);
    expect(await inBatches(() => anonymize(watched))).toMatchObject({ status: 'em_andamento', legalHold: {} });
    expect(await inBatches(() => forget(four.talk))).toBe('PRIVACY_LEGAL_HOLD');
    expect(await inBatches(() => send('DELETE', `/api/whatsapp/${four.record}`))).toMatchObject({ status: 409, code: 'PRIVACY_LEGAL_HOLD' });
    expect(await places(four)).toBe(10_003);
  }, 900_000);
});
