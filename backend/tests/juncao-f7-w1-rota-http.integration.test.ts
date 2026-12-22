import { createHmac, randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { startMessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import { CompanySettingsRepository, CompanySettingsService } from '../api/src/companies/index.js';
import { MESSAGES_SIMULATOR_CREDENTIALS } from '../api/src/dunning/channels/channel.port.js';
import { DrizzleInboxRepository, InboxService, LinksService, PostgresLinksStore } from '../api/src/inbox/index.js';
import { ConsentService, DrizzleMessagingPolicyRepository, MessagingPolicyService } from '../api/src/messaging-policy/index.js';
import { CallbackChannelProvider, DrizzleOmnichannelRepository, OmnichannelOutboundDispatcher, OmnichannelService } from '../api/src/omnichannel/index.js';
import { MetaWhatsAppClient } from '../api/src/whatsapp/index.js';
import { buildTestApp } from './helpers/app.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { MessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { SendDecision } from '../api/src/messaging-policy/index.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * JUNCAO-W1 (F7 onda 1): as entregas A1, A2 e A3 JUNTAS, com o app escutando numa porta local e os avisos chegando por HTTP em
 * `POST /api/webhooks/meta/whatsapp`, com a assinatura conferida no corpo cru. Banco com todas as migrações, papel da aplicação e RLS.
 *   1. aviso com assinatura errada → 401 e nada gravado;
 *   2. telefone e BSUID em avisos separados = dois contatos; os dois juntos = um só, com as conversas e o vínculo do cadastro;
 *   3. resposta sai pelo cliente da Meta para o simulador, que devolve por HTTP "lida", "entregue" e "enviada" nessa ordem → lida;
 *   4. "SAIR" bloqueia pela função e continua valendo depois da junção, nas duas ordens de criação, inclusive na rota.
 * O que ainda não tem quem chame em produção é chamado aqui pela função: ligar ao cadastro e aplicar o "SAIR" (C1) e perguntar
 * antes de enviar (B1, C5). O app de teste usa memória no atendimento; aqui recebe os repositórios de produção. A mensagem do
 * cliente é montada no formato da Meta: o simulador só devolve retorno de entrega. Dados SINTETICOS; rede só no loopback.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const APP_SECRET = MESSAGES_SIMULATOR_CREDENTIALS.whatsappAppSecret;
const OWNER: EffectiveAccess = { profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

type Person = { phone?: string; bsuid?: string };
type Row = Record<string, unknown>;

describeWithDatabase('JUNCAO-W1 da F7: atendimento pela rota HTTP no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const run = randomUUID().slice(0, 8);
  const users = { a: randomUUID(), b: randomUUID() };
  const tokens = { a: '', b: '' };
  const outside: string[] = [];
  const queues = new Map<string, string>();
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let simulator: MessagesSimulator;
  let baseUrl = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let inbox: InboxService;
  let repository: DrizzleOmnichannelRepository;
  let omnichannel: OmnichannelService;
  let dispatcher: OmnichannelOutboundDispatcher;
  let links: LinksService<DatabaseTransaction>;
  let consents: ConsentService<DatabaseTransaction>;
  let policy: MessagingPolicyService<DatabaseTransaction>;
  let sequence = 0;
  const next = (label: string) => `${label}-${run}-${String((sequence += 1)).padStart(4, '0')}`;
  const phone = () => `55119${String(60_000_000 + Number.parseInt(run.slice(0, 5), 16) * 9 + (sequence += 1)).slice(-8)}`;
  const bsuid = () => `BR.${run}${String((sequence += 1)).padStart(12, '0')}`;
  const phoneNumberIdOf = (scope: EstoqueScope) => (scope === A ? MESSAGES_SIMULATOR_CREDENTIALS.whatsappPhoneNumberId : '990000000000002');

  const rows = async (scope: EstoqueScope, text: string, ...values: unknown[]): Promise<Row[]> => {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      const result = await admin.query<Row>(text, values);
      await admin.query('COMMIT');
      return result.rows;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };
  /** Aviso no formato da Meta, por HTTP, assinado no corpo cru. */
  async function notify(scope: EstoqueScope, person: Person, body: string, options: { signature?: string; at?: number } = {}) {
    const id = next('wamid.entrada');
    const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba-SINTETICO', changes: [{ field: 'messages', value: {
      messaging_product: 'whatsapp', metadata: { display_phone_number: '551100000000', phone_number_id: phoneNumberIdOf(scope) },
      contacts: [{ profile: { name: 'Maria SINTETICA' }, ...(person.phone ? { wa_id: person.phone } : {}), ...(person.bsuid ? { user_id: person.bsuid } : {}) }],
      messages: [{ id, timestamp: String(options.at ?? Math.floor(Date.now() / 1000)), type: 'text', text: { body }, ...(person.phone ? { from: person.phone } : {}), ...(person.bsuid ? { from_user_id: person.bsuid } : {}) }],
    } }] }] });
    const response = await fetch(`${baseUrl}/api/webhooks/meta/whatsapp`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': options.signature ?? `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}` }, body: raw,
    });
    return { id, status: response.status, data: ((await response.json()) as { data: unknown }).data };
  }
  async function receive(scope: EstoqueScope, person: Person, body = 'Oi SINTETICO', at?: number) {
    const sent = await notify(scope, person, body, at === undefined ? {} : { at });
    expect(sent.status).toBe(200);
    expect(sent.data).toMatchObject({ messages: 1, dispatch: { queued: 1, failed: 0 } });
    const [row] = await rows(scope, `SELECT m.id AS message_id, c.id AS conversation_id, c.contact_id FROM public.inbox_messages m JOIN public.inbox_conversations c ON c.id = m.conversation_id
      WHERE m.provider_message_id = $1`, sent.id);
    return { messageId: String(row!.message_id), conversationId: String(row!.conversation_id), contactId: String(row!.contact_id) };
  }
  const canSend = (scope: EstoqueScope, contactId: string, over: Partial<Parameters<MessagingPolicyService<DatabaseTransaction>['canSend']>[2]> = {}): Promise<SendDecision> => context.database.withTenantScope(scope, (tx) => policy.canSend(tx, scope, {
    to: { contactId }, channel: 'meta_whatsapp', kind: 'modelo', initiative: 'empresa', category: 'utilidade', template: { name: 'aviso', language: 'pt_BR', params: [] }, ...over,
  }));
  const api = (who: 'a' | 'b', method: 'GET' | 'POST', contactId: string, payload?: object) => fetch(`${baseUrl}/api/messaging/contacts/${contactId}/consents`, {
    method, headers: { authorization: `Bearer ${tokens[who]}`, ...(payload ? { 'content-type': 'application/json' } : {}) }, ...(payload ? { body: JSON.stringify(payload) } : {}),
  });

  beforeAll(async () => {
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const target = new URL(input instanceof Request ? input.url : String(input));
      if (target.hostname === '127.0.0.1') return realFetch(input, init);
      outside.push(target.hostname);
      return Promise.reject(new Error('rede externa proibida no teste'));
    }) as typeof fetch);
    await admin.connect();
    [A, B] = (await createTenantWithCompanies(admin, 'juncao-f7-w1', 2)).scopes as [EstoqueScope, EstoqueScope];
    const stamp = '2026-12-01T00:00:00.000Z';
    for (const [actorId, scope] of [[users.a, A], [users.b, B]] as const) {
      await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Pessoa SINTETICA', 'active')", [actorId, `f7w1-${actorId}@exemplo.test`]);
      await rows(scope, "INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, 'operator', 'active')", scope.tenantId, actorId);
      await rows(scope, "INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, 'company_owner', 'active')", scope.tenantId, scope.companyId, actorId);
    }
    context = await buildTestApp({
      DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '10000', DATABASE_STATEMENT_TIMEOUT: '20000', WHATSAPP_APP_SECRET: APP_SECRET, SOFIA_ENTERPRISE_ENABLED: 'false',
    });
    const { app, database } = context;
    repository = new DrizzleOmnichannelRepository(database);
    inbox = new InboxService(new DrizzleInboxRepository(database), undefined, repository);
    omnichannel = new OmnichannelService(repository);
    dispatcher = new OmnichannelOutboundDispatcher(repository, repository, omnichannel.providers);
    links = new LinksService(new PostgresLinksStore(database));
    const messaging = new DrizzleMessagingPolicyRepository();
    consents = new ConsentService({ repository: messaging, transaction: (scope, work) => database.withTenantScope(scope, work) });
    policy = new MessagingPolicyService(messaging);
    Object.assign(app, { inbox, omnichannel, omnichannelDispatch: dispatcher });
    vi.spyOn(app.sofiaOrchestrator, 'resolveRoute').mockImplementation(async (_provider, key) => {
      const scope = [A, B].find((item) => phoneNumberIdOf(item) === key);
      return scope && { id: `rota-${scope.companyId}`, provider: 'meta_whatsapp', channelKey: key, displayName: 'SINTETICO', ...scope, project: 'dz23', qdrantCollection: 'dz23_f7w1', autoReplyEnabled: false, status: 'active', createdAt: stamp, updatedAt: stamp };
    });
    vi.spyOn(app.access, 'forRequest').mockResolvedValue(OWNER);
    for (const scope of [A, B]) {
      queues.set(scope.companyId, (await inbox.createQueue({ ...scope, actorId: 'dono', name: `Fila ${run}`, routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC' })).id);
    }
    await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = `http://127.0.0.1:${String((app.server.address() as { port: number }).port)}`;
    simulator = await startMessagesSimulator({ statusWebhookUrl: `${baseUrl}/api/webhooks/meta/whatsapp` });
    const client = new MetaWhatsAppClient({ accessToken: MESSAGES_SIMULATOR_CREDENTIALS.whatsappAccessToken, phoneNumberId: phoneNumberIdOf(A), graphApiBaseUrl: simulator.url });
    omnichannel.providers.register(new CallbackChannelProvider('meta_whatsapp', async () => ({ state: 'healthy' }), async (input) => {
      const result = await client.sendTextMessage({ to: input.recipient.phone ?? input.recipient.externalId, text: input.body, callbackData: input.idempotencyKey });
      return { providerMessageId: result.messageId, status: 'accepted' };
    }));
    const issued = Math.floor(Date.now() / 1_000);
    for (const [who, scope] of [['a', A], ['b', B]] as const) {
      tokens[who] = await new SignJWT({ tenantId: scope.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [scope] } satisfies Partial<JwtClaimsPayload>)
        .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(users[who]).setIssuedAt(issued).setExpirationTime(issued + 3_600)
        .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
    }
  });

  // Sem limpeza linha a linha: trilha e consentimento são só-inserção; o banco da integração é descartável.
  afterAll(async () => {
    await simulator?.close();
    await context?.close().catch(() => undefined);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await admin.end();
  });

  it('1. assinatura errada → 401, e nada é gravado', async () => {
    const person = { phone: phone() };
    expect((await notify(A, person, 'Oi', { signature: `sha256=${'0'.repeat(64)}` })).status).toBe(401);
    expect(await rows(A, 'SELECT 1 FROM public.inbox_contacts WHERE external_id = $1', person.phone)).toEqual([]);
  });

  it('2. telefone e BSUID separados são dois contatos; o aviso com os dois junta, leva as conversas e mantém o cadastro', async () => {
    const person = { phone: phone(), bsuid: bsuid() };
    const partyId = randomUUID();
    await rows(A, `INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, mobile, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer']::text[], 'Maria SINTETICA', $4, 'dono', 'teste:f7w1', 'teste:f7w1')`, partyId, A.tenantId, A.companyId, person.phone.slice(2));

    // A Meta manda a hora em segundos inteiros: aqui tudo cai no mesmo segundo, e um aviso chega atrasado.
    const at = Math.floor(Date.now() / 1000);
    const byBsuid = await receive(A, { bsuid: person.bsuid }, 'Oi', at);
    const byPhone = await receive(A, { phone: person.phone }, 'Oi', at);
    expect(byBsuid.contactId).not.toBe(byPhone.contactId);
    expect(await links.autoLinkContact(A, byPhone.contactId)).toMatchObject({ status: 'automatico', changed: true });

    const both = await receive(A, person, 'Oi', at);
    const after = [await receive(A, { bsuid: person.bsuid }, 'Oi', at), await receive(A, { phone: person.phone }, 'Oi', at), await receive(A, person, 'atrasada', at - 30), await receive(A, { bsuid: person.bsuid }, 'Oi', at)];
    expect(new Set([both, ...after].map((item) => item.contactId)).size).toBe(1);
    expect(new Set([both, ...after].map((item) => item.conversationId)).size).toBe(1);
    expect(await rows(A, 'SELECT DISTINCT contact_id FROM public.inbox_conversations WHERE id = ANY ($1::uuid[])', [byBsuid.conversationId, byPhone.conversationId])).toEqual([{ contact_id: both.contactId }]);
    expect(await rows(A, 'SELECT count(*)::int AS n FROM public.inbox_messages WHERE conversation_id = ANY ($1::uuid[])', [byBsuid.conversationId, byPhone.conversationId])).toEqual([{ n: 7 }]);
    expect(await rows(A, 'SELECT id, party_id FROM public.inbox_contacts WHERE id = ANY ($1::uuid[]) AND merged_into_id IS NULL', [byBsuid.contactId, byPhone.contactId])).toEqual([{ id: both.contactId, party_id: partyId }]);
    // Mesma pessoa escrevendo para a empresa B: contato próprio da B, sem o cadastro da A.
    const foreign = await receive(B, person);
    expect(await rows(B, 'SELECT party_id FROM public.inbox_contacts WHERE id = $1', foreign.contactId)).toEqual([{ party_id: null }]);
  });

  it('3. resposta enviada ao simulador da Meta: "lida", "entregue" e "enviada" chegam nessa ordem por HTTP e a mensagem fica lida', async () => {
    const person = { phone: phone(), bsuid: bsuid() };
    const inbound = await receive(A, person);
    simulator.openWindow(person.phone);
    simulator.setStatusSequence(['read', 'delivered', 'sent']);
    const message = await inbox.addMessage({ ...A, actorId: 'dono', conversationId: inbound.conversationId, body: 'Resposta SINTETICA', direction: 'outbound', idempotencyKey: next('saida') });
    const leases = await repository.claimOutbox({ scope: A, workerId: 'juncao-f7-w1', limit: 50, leaseMs: 60_000, maxAttempts: 5, now: new Date(Date.now() + 1_000), effects: ['outbound_send'] });
    expect(leases).toHaveLength(1);
    await dispatcher.dispatch({ id: leases[0]!.id, leaseToken: leases[0]!.leaseToken });
    const [sent] = simulator.sent.whatsapp;
    expect([simulator.sent.whatsapp.length, sent?.to, sent?.text]).toEqual([1, person.phone, 'Resposta SINTETICA']);
    await vi.waitFor(async () => {
      expect((await rows(A, 'SELECT status FROM public.inbox_channel_delivery_events WHERE provider_message_id = $1 ORDER BY status', sent!.id)).map((row) => row.status)).toEqual(['accepted', 'delivered', 'read', 'sent']);
    }, { timeout: 15_000, interval: 100 });
    // Um atrasado a mais, sozinho e depois de todos: não rebaixa.
    const late = simulator.statusCallbacks.at(-1)!;
    expect((await fetch(`${baseUrl}/api/webhooks/meta/whatsapp`, { method: 'POST', headers: late.headers, body: late.body })).status).toBe(200);
    expect(await rows(A, 'SELECT delivery_status, provider_message_id FROM public.inbox_messages WHERE id = $1', message.id)).toEqual([{ delivery_status: 'read', provider_message_id: sent!.id }]);
    expect(simulator.requests.every((request) => request.path.startsWith('/v27.0/'))).toBe(true);
  });

  it.each([['o BSUID', true], ['o telefone', false]])('4. "SAIR" escrito por %s bloqueia pela função e sobrevive à junção com o contato que tinha autorizado', async (_name, bsuidFirst) => {
    const person = { phone: phone(), bsuid: bsuid() };
    const leaves: Person = bsuidFirst ? { bsuid: person.bsuid } : { phone: person.phone };
    const stays: Person = bsuidFirst ? { phone: person.phone } : { bsuid: person.bsuid };
    await rows(A, `INSERT INTO public.messaging_templates (tenant_id, company_id, meta_template_id, name, language, category, status, body_text, variables, supported, synced_at)
      SELECT $1, $2, 'sintetico', 'aviso', 'pt_BR', 'utilidade', 'APPROVED', 'Oi', '[]'::jsonb, true, now()
      WHERE NOT EXISTS (SELECT 1 FROM public.messaging_templates WHERE tenant_id = $1 AND company_id = $2 AND name = 'aviso')`, A.tenantId, A.companyId);

    const granted = await receive(A, stays);
    const consent = await api('a', 'POST', granted.contactId, { action: 'concedido', purpose: 'todas', origin: 'presencial', noticeText: 'Aceito receber mensagens da Empresa SINTETICA.' });
    expect(consent.status, await consent.clone().text()).toBe(201);
    expect(await canSend(A, granted.contactId)).toEqual({ allowed: true, mode: 'modelo' });

    const goodbye = await receive(A, leaves, ' Sair. ');
    expect(goodbye.contactId).not.toBe(granted.contactId);
    const apply = () => context.database.withTenantScope(A, (tx) => consents.applyInboundMessage(tx, A, goodbye.messageId));
    expect(await apply()).toMatchObject({ optOut: true, created: true });
    expect(await apply()).toMatchObject({ optOut: true, created: false });
    expect(await canSend(A, goodbye.contactId)).toMatchObject({ allowed: false, code: 'MESSAGING_OPTED_OUT' });
    // Antes de saber que são a mesma pessoa, quem autorizou continua autorizado.
    expect(await canSend(A, granted.contactId)).toMatchObject({ allowed: true });

    const joined = await receive(A, person);
    expect(await rows(A, 'SELECT count(*)::int AS n FROM public.inbox_contacts WHERE id = ANY ($1::uuid[]) AND merged_into_id IS NULL', [granted.contactId, goodbye.contactId])).toEqual([{ n: 1 }]);
    for (const contactId of new Set([joined.contactId, granted.contactId, goodbye.contactId])) {
      expect(await canSend(A, contactId), contactId).toMatchObject({ allowed: false, code: 'MESSAGING_OPTED_OUT' });
      expect(await canSend(A, contactId, { category: 'marketing' }), contactId).toMatchObject({ allowed: false, code: 'MESSAGING_OPTED_OUT' });
    }
    const view = await api('a', 'GET', joined.contactId);
    expect(view.status).toBe(200);
    expect(((await view.json()) as { data: { status: unknown } }).data.status).toMatchObject({ utilidade: { status: 'revogado', revokedByWord: true }, marketing: { status: 'revogado' } });
    const foreign = await api('b', 'GET', joined.contactId);
    expect([foreign.status, ((await foreign.json()) as { error: { code: string } }).error.code]).toEqual([404, 'MESSAGING_CONTACT_NOT_FOUND']);
  });

  it('5. o site que o filtro da Sofia libera é o da própria empresa, lido com o papel da aplicação', async () => {
    await rows(A, "INSERT INTO public.company_settings (id, tenant_id, company_id, website, created_at, updated_at) VALUES (gen_random_uuid(), $1, $2, 'https://lojasintetica.com.br', now(), now())", A.tenantId, A.companyId);
    const settings = new CompanySettingsService(new CompanySettingsRepository(context.database), context.companies);
    expect([await settings.ownSites(A), await settings.ownSites(B)]).toEqual([['https://lojasintetica.com.br'], []]);
  });

  it('nada saiu do loopback', () => {
    expect(outside).toEqual([]);
  });
});
