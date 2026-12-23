import { createHmac, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { withAuditTriggersDisabled } from './helpers/audit-fixture-cleanup.js';
import { buildTestApp } from './helpers/app.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { clienteEscreveuNoBanco } from './helpers/cliente-escreveu.js';
import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { DrizzleOmnichannelRepository, OmnichannelOutboundDispatcher, OmnichannelService } from '../api/src/omnichannel/index.js';
import { handleMetaWhatsAppWebhookPost } from '../api/src/routes/webhooks/meta-whatsapp.handlers.js';

import type { ChannelDeliveryStatus } from '../api/src/omnichannel/index.js';

/*
 * F7-A2 (REQ-F7-001, 010, 011 e 013) no Postgres real, com o papel da aplicação e RLS forçado: o
 * aviso assinado da Meta entra pelo tratador da rota e grava pelos repositórios de produção.
 * Dados SINTETICOS; o fetch global é trocado, nenhuma rede real.
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

const APP_SECRET = 'segredo-app-SINTETICO';
const run = randomUUID().slice(0, 8);
type Scope = { tenantId: string; companyId: string };
const a: Scope = { tenantId: `f7a2-tenant-a-${run}`, companyId: `f7a2-company-a-${run}` };
const b: Scope = { tenantId: `f7a2-tenant-b-${run}`, companyId: `f7a2-company-b-${run}` };
const phoneNumberId = (scope: Scope) => `phone-${scope.companyId}`;
const routeOf = (scope: Scope) => ({
  id: `route-${scope.companyId}`, provider: 'meta_whatsapp' as const, channelKey: phoneNumberId(scope), displayName: 'SINTETICO', ...scope,
  project: 'dz23', qdrantCollection: 'dz23_f7a2', autoReplyEnabled: true, status: 'active' as const,
  createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
});

describeWithDatabase('F7-A2: entrada e retornos da Meta no banco real', () => {
  const migrator = new Pool({ connectionString: migrationUrl, max: 2 });
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let repository: DrizzleOmnichannelRepository;
  let inbox: InboxService;
  let omnichannel: OmnichannelService;
  let app: Awaited<ReturnType<typeof buildTestApp>>['app'];
  const queues = new Map<string, string>();
  let sequence = 0;
  const next = (label: string) => `${label}-${run}-${String((sequence += 1)).padStart(4, '0')}`;
  const phone = () => `55119${String(10_000_000 + (sequence += 1))}`;
  const bsuid = () => `BR.${run.replace(/[^0-9a-z]/giu, '')}${String((sequence += 1)).padStart(12, '0')}`;
  const actor = (scope: Scope) => ({ ...scope, actorId: 'atendente-SINTETICO' });

  beforeAll(async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ messages: [{ id: 'wamid.SINTETICO' }] })));
    context = await buildTestApp({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000', WHATSAPP_APP_SECRET: APP_SECRET });
    repository = new DrizzleOmnichannelRepository(context.database);
    inbox = new InboxService(new DrizzleInboxRepository(context.database), undefined, repository);
    omnichannel = new OmnichannelService(repository);
    // O app de teste usa memória no atendimento; aqui o tratador recebe os repositórios de produção. A
    // rota da Sofia é fixa: a resposta dela não faz parte desta suíte.
    const routes = [routeOf(a), routeOf(b)];
    app = Object.create(context.app, {
      sofiaOrchestrator: { value: { resolveRoute: async (_provider: string, key: string) => routes.find((route) => route.channelKey === key) } },
      inbox: { value: inbox }, omnichannel: { value: omnichannel },
      omnichannelDispatch: { value: new OmnichannelOutboundDispatcher(repository, repository, omnichannel.providers) },
    }) as typeof app;
    for (const scope of [a, b]) {
      const queue = await inbox.createQueue({ ...actor(scope), name: `Fila ${run}`, routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC' });
      queues.set(scope.companyId, queue.id);
    }
  });

  afterAll(async () => {
    try {
      for (const scope of [a, b]) await scoped(scope, async (query) => {
        for (const table of ['inbox_channel_delivery_events', 'inbox_channel_events', 'inbox_channel_outbox', 'inbox_messages']) await query(`DELETE FROM ${table} WHERE tenant_id = $1`, [scope.tenantId]);
        await withAuditTriggersDisabled({ query } as never, () => query('DELETE FROM inbox_audit_events WHERE tenant_id = $1', [scope.tenantId]) as never);
        for (const table of ['inbox_conversations', 'inbox_contacts', 'inbox_team_members', 'inbox_teams', 'inbox_business_hours', 'inbox_holidays', 'inbox_queues', 'company_memberships', 'tenant_memberships']) await query(`DELETE FROM ${table} WHERE tenant_id = $1`, [scope.tenantId]);
      });
    } finally {
      vi.unstubAllGlobals();
      await Promise.allSettled([context?.close(), migrator.end()]);
    }
  });

  type Query = (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  async function scoped<T>(scope: Scope, work: (query: Query) => Promise<T>): Promise<T> {
    const client = await migrator.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work((text, values) => client.query(text, values));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally { client.release(); }
  }
  const rows = (scope: Scope, text: string, ...values: unknown[]) => scoped(scope, async (query) => (await query(text, values)).rows);
  const statusOf = async (scope: Scope, id: string) => (await rows(scope, 'SELECT delivery_status FROM inbox_messages WHERE id = $1', id))[0]?.delivery_status;
  const eventsOf = async (scope: Scope, providerMessageId: string) => (await rows(scope, 'SELECT status FROM inbox_channel_delivery_events WHERE provider_message_id = $1 ORDER BY status', providerMessageId)).map((row) => row.status);

  async function post(scope: Scope, value: Record<string, unknown>) {
    const raw = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba-SINTETICO', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId(scope) }, ...value } }] }] }));
    const request = { id: next('req'), rawBody: raw, body: undefined, log: context.app.log, headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}` } };
    return (await handleMetaWhatsAppWebhookPost(request as never, app)).data;
  }
  const status = (id: string, value: string, extra: Record<string, unknown> = {}) => ({ id, status: value, timestamp: '1798000000', ...extra });
  const text = (id: string, extra: Record<string, unknown>) => ({ id, timestamp: '1798000000', type: 'text', text: { body: 'Oi SINTETICO' }, ...extra });
  const conversationTo = (scope: Scope, externalId: string) => inbox.create({ ...actor(scope), queueId: queues.get(scope.companyId)!, customerName: 'Cliente SINTETICO', channel: 'meta_whatsapp', recipient: { externalId, displayName: 'Cliente SINTETICO' } });
  async function outbound(scope: Scope, to = phone()) {
    const conversation = await conversationTo(scope, to);
    await clienteEscreveuNoBanco(migrator, scope, conversation.id); // F7-B1: sem mensagem do cliente a política recusa.
    const message = await inbox.addMessage({ ...actor(scope), conversationId: conversation.id, body: 'SINTETICO', direction: 'outbound', idempotencyKey: next('sintetico-saida') });
    const [outbox] = await rows(scope, 'SELECT id, correlation_id FROM inbox_channel_outbox WHERE message_id = $1', message.id);
    return { conversation, message, outboxId: String(outbox!.id), correlationId: String(outbox!.correlation_id) };
  }
  const correlate = (scope: Scope, sent: { outboxId: string; message: { id: string } }, providerMessageId: string) => repository.recordOutboundDispatch({
    scope, id: sent.outboxId, messageId: sent.message.id, channel: 'meta_whatsapp', providerMessageId, status: 'accepted', occurredAt: new Date(),
  });

  it('D-1: aviso assinado só com failed marca a mensagem, guarda o evento e o código; repetido 3 vezes = 1 evento', async () => {
    const sent = await outbound(a);
    const id = next('wamid.falha');
    await correlate(a, sent, id);
    await Promise.all([1, 2, 3].map(() => post(a, { statuses: [status(id, 'failed', { errors: [{ code: 131047, title: 'texto cru' }] })] })));
    expect(await statusOf(a, sent.message.id)).toBe('failed');
    expect(await eventsOf(a, id)).toEqual(['accepted', 'failed']);
    const audits = await rows(a, "SELECT metadata FROM inbox_audit_events WHERE conversation_id = $1 AND action = 'channel.message.failed'", sent.conversation.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.metadata).toMatchObject({ deliveryStatus: 'failed', reasonCode: 'META_131047' });
    expect(JSON.stringify(audits)).not.toContain('cru');
  });

  it('D-2: sem from, com BSUID: 1 mensagem e 1 contato, sem telefone inventado', async () => {
    const user = bsuid();
    const id = next('wamid.bsuid');
    const result = await post(a, { contacts: [{ user_id: user, profile: { name: 'Pessoa SINTETICA' } }], messages: [text(id, { from_user_id: user })] });
    expect(result).toMatchObject({ messages: 1, dispatch: { queued: 1 } });
    expect(await rows(a, 'SELECT external_id, phone, display_name FROM inbox_contacts WHERE external_id = $1', user)).toEqual([{ external_id: user, phone: null, display_name: 'Pessoa SINTETICA' }]);
    expect(await rows(a, 'SELECT direction FROM inbox_messages WHERE provider_message_id = $1', id)).toEqual([{ direction: 'inbound' }]);
  });

  it.each<[ChannelDeliveryStatus[], string, boolean?]>([
    [['read', 'delivered', 'sent'], 'read'],
    [['sent', 'failed'], 'failed'],
    [['delivered', 'failed'], 'delivered'],
    [['failed', 'delivered'], 'delivered'],
    [['sent'], 'sent', true],
  ])('D-3: %j termina em %s', async (incoming, expected, uncertain) => {
    const sent = await outbound(a);
    const id = next('wamid.ordem');
    await correlate(a, sent, id);
    if (uncertain) await rows(a, "UPDATE inbox_messages SET delivery_status = 'uncertain' WHERE id = $1", sent.message.id);
    for (const value of incoming) await post(a, { statuses: [status(id, value)] });
    expect(await statusOf(a, sent.message.id)).toBe(expected);
    expect(await eventsOf(a, id)).toEqual(['accepted', ...incoming].sort());
  });

  it('D-3: direto pelo serviço (o caminho que a Evolution também usa), o status fora de ordem não rebaixa', async () => {
    const sent = await outbound(a);
    const id = next('wamid.direto');
    await correlate(a, sent, id);
    for (const value of ['read', 'delivered', 'sent'] as const) await omnichannel.recordDelivery(a, 'meta_whatsapp', id, value);
    expect(await statusOf(a, sent.message.id)).toBe('read');
  });

  it('D-3: avisos simultâneos em qualquer ordem terminam em lida', async () => {
    const sent = await outbound(a);
    const id = next('wamid.junto');
    await correlate(a, sent, id);
    await Promise.all(['sent', 'read', 'delivered', 'sent', 'failed'].map((value) => post(a, { statuses: [status(id, value)] })));
    expect(await statusOf(a, sent.message.id)).toBe('read');
  });

  it('o aviso que disputa com a gravação do envio nunca se perde', async () => {
    for (let round = 0; round < 8; round += 1) {
      const sent = await outbound(a);
      const id = next('wamid.disputa');
      await Promise.all(round % 2 === 0
        ? [post(a, { statuses: [status(id, 'delivered')] }), correlate(a, sent, id)]
        : [correlate(a, sent, id), post(a, { statuses: [status(id, 'delivered')] })]);
      expect(await statusOf(a, sent.message.id)).toBe('delivered');
    }
  });

  it('FIX-F7-W2: a falha que chega antes de o envio ser gravado guarda o motivo da Meta, só na empresa dela', async () => {
    const [sent, other] = [await outbound(a), await outbound(b)];
    const id = next('wamid.falha-antes');
    await Promise.all([1, 2].map(() => post(a, { statuses: [status(id, 'failed', { errors: [{ code: 131042, title: 'texto cru' }] })] })));
    await correlate(a, sent, id);
    await correlate(b, other, id);
    const shown = (scope: Scope, message: string) => rows(scope, 'SELECT delivery_status, reason_code FROM inbox_messages WHERE id = $1', message);
    expect(await shown(a, sent.message.id)).toEqual([{ delivery_status: 'failed', reason_code: 'WHATSAPP_PAYMENT_METHOD_REQUIRED' }]);
    expect(await shown(b, other.message.id)).toEqual([{ delivery_status: 'accepted', reason_code: null }]);
    const audits = await rows(a, "SELECT metadata FROM inbox_audit_events WHERE conversation_id = $1 AND action = 'channel.message.failed'", sent.conversation.id);
    expect(audits).toEqual([{ metadata: expect.objectContaining({ reasonCode: 'META_131042' }) }]);
    // A entrega que chega depois da falha guardada continua valendo mais.
    await post(a, { statuses: [status(id, 'delivered')] });
    expect(await shown(a, sent.message.id)).toEqual([{ delivery_status: 'delivered', reason_code: null }]);
  });

  it('envio incerto é resolvido pela chave devolvida no aviso; a linha conclui e nada é reenviado', async () => {
    const sent = await outbound(a);
    const id = next('wamid.incerto');
    const leases = await repository.claimOutbox({ scope: a, workerId: 'w', limit: 50, leaseMs: 60_000, maxAttempts: 5, now: new Date(Date.now() + 1000), effects: ['outbound_send'] });
    const lease = leases.find((item) => item.id === sent.outboxId)!;
    await repository.beginOutboundDispatch({ id: lease.id, leaseToken: lease.leaseToken, now: new Date() });
    await repository.markOutboundDispatchUncertain({ id: lease.id, leaseToken: lease.leaseToken, cause: 'TIMEOUT' });
    expect(await statusOf(a, sent.message.id)).toBe('uncertain');
    // A empresa B não resolve a linha da A, mesmo com a chave certa.
    await post(b, { statuses: [status(id, 'sent', { biz_opaque_callback_data: sent.correlationId })] });
    expect(await statusOf(a, sent.message.id)).toBe('uncertain');
    await post(a, { statuses: [status(id, 'sent', { biz_opaque_callback_data: sent.correlationId })] });
    expect(await statusOf(a, sent.message.id)).toBe('sent');
    expect(await rows(a, 'SELECT status, reason_code, provider_message_id FROM inbox_channel_outbox WHERE id = $1', sent.outboxId)).toEqual([{ status: 'completed', reason_code: null, provider_message_id: id }]);
  });

  it('aviso que chega com o envio ainda em curso: a resposta do provedor chega depois, conclui e não rebaixa', async () => {
    const sent = await outbound(a);
    const id = next('wamid.em-curso');
    const leases = await repository.claimOutbox({ scope: a, workerId: 'w', limit: 50, leaseMs: 60_000, maxAttempts: 5, now: new Date(Date.now() + 1000), effects: ['outbound_send'] });
    const lease = leases.find((item) => item.id === sent.outboxId)!;
    await repository.beginOutboundDispatch({ id: lease.id, leaseToken: lease.leaseToken, now: new Date() });
    await post(a, { statuses: [status(id, 'delivered', { biz_opaque_callback_data: sent.correlationId })] });
    expect(await statusOf(a, sent.message.id)).toBe('delivered');
    await expect(repository.finishOutboundDispatch({ id: lease.id, leaseToken: lease.leaseToken, providerMessageId: id })).resolves.toBe(true);
    await expect(correlate(a, sent, id)).resolves.toBe(true);
    await expect(repository.completeOutbox({ scope: a, id: lease.id, leaseToken: lease.leaseToken, now: new Date() })).resolves.toBe(true);
    expect(await statusOf(a, sent.message.id)).toBe('delivered');
  });

  it('endereço que já é de outro contato: erro claro, sem devolver a conversa da outra pessoa', async () => {
    const taken = phone();
    await conversationTo(a, taken);
    await expect(inbox.create({ ...actor(a), queueId: queues.get(a.companyId)!, customerName: 'Outra SINTETICA', channel: 'meta_whatsapp', providerConversationId: taken, recipient: { externalId: phone(), displayName: 'Outra SINTETICA' } }))
      .rejects.toMatchObject({ code: 'INBOX_PROVIDER_CONVERSATION_TAKEN', statusCode: 409 });
  });

  it('D-4: conversa resolvida reabre com a mensagem nova, e a saída nova reaproveita a mesma conversa', async () => {
    const to = phone();
    const conversation = await conversationTo(a, to);
    await inbox.update({ ...actor(a), id: conversation.id, expectedVersion: 1, status: 'resolved' });
    await post(a, { contacts: [{ wa_id: to }], messages: [text(next('wamid.voltou'), { from: to })] });
    expect(await rows(a, 'SELECT id, status, version::int AS version, unread_count, resolved_at FROM inbox_conversations WHERE provider_conversation_id = $1', to))
      .toEqual([{ id: conversation.id, status: 'open', version: 3, unread_count: 1, resolved_at: null }]);
    await inbox.update({ ...actor(a), id: conversation.id, expectedVersion: 3, status: 'resolved' });
    const again = await Promise.all([conversationTo(a, to), conversationTo(a, to)]);
    expect(again.map((item) => [item.id, item.status])).toEqual([[conversation.id, 'open'], [conversation.id, 'open']]);
    expect(await rows(a, "SELECT expected_version::int AS expected, resulting_version::int AS resulting, metadata->>'trigger' AS trigger FROM inbox_audit_events WHERE conversation_id = $1 AND action = 'conversation.reopened' ORDER BY resulting_version", conversation.id))
      .toEqual([{ expected: 2, resulting: 3, trigger: 'inbound_message' }, { expected: 4, resulting: 5, trigger: 'outbound_started' }]);
  });

  it('D-4: saída nova para quem só tem conversa resolvida não bate na chave única', async () => {
    const to = phone();
    const conversation = await conversationTo(a, to);
    await inbox.update({ ...actor(a), id: conversation.id, expectedVersion: 1, status: 'resolved' });
    await expect(conversationTo(a, to)).resolves.toMatchObject({ id: conversation.id, status: 'open', version: 3 });
  });

  it('R-F7-20: reabre fora do horário com prazo novo; responsável que saiu da empresa é retirado, quem ficou é mantido', async () => {
    const zone = 'America/Sao_Paulo';
    const queue = await inbox.createQueue({ ...actor(a), name: `Fila com horário ${run}`, routingMode: 'manual', maxConcurrentPerAgent: 50, timezone: zone });
    const windows = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opensAt: '09:00', closesAt: '18:00' }));
    await inbox.replaceBusinessHours({ ...actor(a), queueId: queue.id, windows });
    await inbox.createHoliday({ ...actor(a), queueId: queue.id, holidayDate: '2027-01-11', name: 'SINTETICO' });
    const team = await inbox.createTeam({ ...actor(a), queueId: queue.id, name: 'SINTETICA' });
    const people = { fica: randomUUID(), saiu: randomUUID() };
    for (const person of Object.values(people)) {
      await rows(a, "INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'Pessoa SINTETICA', 'active')", person, `${person}@exemplo.test`);
      await inbox.saveMember({ ...actor(a), teamId: team.id, queueId: queue.id, actorIdMember: person, capacity: 50, availability: 'online' });
      await rows(a, "INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, 'operator', 'active')", a.tenantId, person);
      await rows(a, "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES (gen_random_uuid(), $1, $2, $3, 'operator', $4)", a.tenantId, a.companyId, person, person === people.saiu ? 'suspended' : 'active');
    }
    const at = new Date('2027-01-08T23:00:00Z'); // sexta, 20:00; segunda é feriado
    for (const person of Object.values(people)) {
      const to = phone();
      const conversation = await inbox.create({ ...actor(a), queueId: queue.id, customerName: 'SINTETICO', channel: 'meta_whatsapp', recipient: { externalId: to, displayName: 'SINTETICO' } });
      await rows(a, `UPDATE inbox_conversations SET created_at = '2027-01-04T13:00:00Z', first_response_due_at = '2027-01-04T13:30:00Z', first_responded_at = '2027-01-04T13:10:00Z', assignee_actor_id = $2 WHERE id = $1`, conversation.id, person);
      await inbox.update({ ...actor(a), id: conversation.id, expectedVersion: 1, status: 'resolved' });
      await omnichannel.ingest(a, 'meta_whatsapp', queue.id, { providerMessageId: next('wamid.prazo'), idempotencyKey: next('meta:prazo'), providerConversationId: to, sender: { externalId: to }, kind: 'text', body: 'SINTETICO', occurredAt: at });
      const [row] = await rows(a, 'SELECT status, assignee_actor_id, first_response_due_at, first_responded_at FROM inbox_conversations WHERE id = $1', conversation.id);
      expect(row).toEqual({ status: 'open', assignee_actor_id: person === people.fica ? person : null, first_response_due_at: new Date('2027-01-12T12:30:00Z'), first_responded_at: null });
      const [audit] = await rows(a, "SELECT metadata FROM inbox_audit_events WHERE conversation_id = $1 AND action = 'conversation.reopened'", conversation.id);
      expect(audit!.metadata).toMatchObject({ previousFirstResponseDueAt: '2027-01-04T13:30:00.000Z', previousFirstRespondedAt: '2027-01-04T13:10:00.000Z', firstResponseMinutes: 30 });
    }
  });

  it('troca de BSUID: mesmo contato e mesma conversa; BSUID novo que já tem contato não é juntado', async () => {
    const [before, after, taken] = [bsuid(), bsuid(), bsuid()];
    const change = (id: string, from: string, to: string) => ({ messages: [{ id, timestamp: '1798000000', type: 'system', system: { type: 'user_changed_user_id', user_id: to, previous_user_id: from, body: 'texto cru' } }] });
    await post(a, { messages: [text(next('wamid.antes'), { from_user_id: before })] });
    const first = next('wamid.troca');
    await Promise.all([post(a, change(first, before, after)), post(a, change(first, before, after))]);
    await post(a, { messages: [text(next('wamid.depois'), { from_user_id: after })] });
    expect(await rows(a, 'SELECT external_id FROM inbox_contacts WHERE external_id = ANY($1)', [before, after])).toEqual([{ external_id: after }]);
    expect(await rows(a, 'SELECT count(*)::int AS total FROM inbox_messages m JOIN inbox_conversations c ON c.id = m.conversation_id WHERE c.provider_conversation_id = $1', after)).toEqual([{ total: 2 }]);
    await post(a, { messages: [text(next('wamid.outro'), { from_user_id: taken })] });
    const second = next('wamid.troca');
    await post(a, change(second, after, taken));
    expect(await rows(a, 'SELECT external_id FROM inbox_contacts WHERE external_id = ANY($1)', [after, taken])).toHaveLength(2);
    expect(await rows(a, 'SELECT event_type, reason_code FROM inbox_channel_events WHERE provider_event_id = ANY($1) ORDER BY reason_code NULLS FIRST', [first, second]))
      .toEqual([{ event_type: 'user_changed_user_id', reason_code: null }, { event_type: 'user_changed_user_id', reason_code: 'CHANNEL_IDENTITY_REVIEW_REQUIRED' }]);
  });

  it('empresa B: o mesmo id do provedor não muda a mensagem da A, e a B não lê os eventos da A', async () => {
    const sent = await outbound(a);
    const id = next('wamid.isolado');
    await correlate(a, sent, id);
    expect(await post(b, { statuses: [status(id, 'read')] })).toMatchObject({ statuses: { recorded: 0, unmatched: 1 } });
    expect(await statusOf(a, sent.message.id)).toBe('accepted');
    expect(await eventsOf(a, id)).toEqual(['accepted']);
    expect(await eventsOf(b, id)).toEqual(['read']);
  });
});
