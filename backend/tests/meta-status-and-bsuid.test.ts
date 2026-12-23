import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { MetaWhatsAppClient, normalizeMetaWhatsAppWebhook, verifyMetaWhatsAppSignature } from '../api/src/whatsapp/index.js';
import { handleMetaWhatsAppWebhookPost } from '../api/src/routes/webhooks/meta-whatsapp.handlers.js';
import { startMessagesSimulator } from '../scripts/simuladores/mensagens-simulador.js';
import { MESSAGES_SIMULATOR_CREDENTIALS } from '../api/src/dunning/channels/channel.port.js';
import { clienteEscreveu } from './helpers/cliente-escreveu.js';

import type { InMemoryOmnichannelRepository } from '../api/src/omnichannel/index.js';

/*
 * F7-A2 (REQ-F7-001, 010, 011 e 013): avisos da Meta só com status, contato sem telefone (BSUID) e
 * troca de identidade. Formato conferido em 22/12/2026 nas páginas oficiais da Meta (README da A2).
 * Dados SINTETICOS; nenhuma rede real.
 */
const APP_SECRET = 'segredo-app-SINTETICO';
const PHONE = '5511987654321';
const BSUID = 'BR.13491208655302741918';
const NEW_BSUID = 'BR.99887766554433221100';
const scope = { tenantId: 'tenant_1', companyId: 'company-1' };
const metaRoute = {
  id: 'route-meta', provider: 'meta_whatsapp' as const, channelKey: 'phone-number-id', displayName: 'SINTETICO',
  ...scope, project: 'dz23', qdrantCollection: 'dz23_tenant_1_sofia', autoReplyEnabled: true, status: 'active' as const,
  createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
};

type Value = Record<string, unknown>;
const payload = (...values: Value[]) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'waba-SINTETICO', changes: values.map((value) => ({
    field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '551100000000', phone_number_id: 'phone-number-id' }, ...value },
  })) }],
});
const status = (id: string, value: string, extra: Value = {}) => ({ id, status: value, timestamp: '1798000000', recipient_id: PHONE, ...extra });
const text = (id: string, extra: Value) => ({ id, timestamp: '1798000000', type: 'text', text: { body: 'Oi SINTETICO' }, ...extra });
const normalize = (...values: Value[]) => normalizeMetaWhatsAppWebhook(Buffer.from(JSON.stringify(payload(...values))));

async function fixture() {
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ messages: [{ id: `wamid.resposta-${fetchMock.mock.calls.length}` }] }));
  vi.stubGlobal('fetch', fetchMock);
  const context = await buildTestApp({
    WHATSAPP_APP_SECRET: APP_SECRET, WHATSAPP_ACCESS_TOKEN: 'token-SINTETICO', WHATSAPP_PHONE_NUMBER_ID: 'phone-number-id',
  }, { billing: cobrancaComPlano(), sofiaOrchestratorFallbackData: { routes: [metaRoute] } });
  const { app } = context;
  const repository = clienteEscreveu(app.omnichannelDispatch.repository as InMemoryOmnichannelRepository);
  const actor = { ...scope, actorId: 'atendente-SINTETICO' };
  const queue = await app.inbox.createQueue({ ...actor, name: 'Fila SINTETICA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC' });
  const conversationTo = (externalId: string) => app.inbox.create({
    ...actor, queueId: queue.id, customerName: 'Cliente SINTETICO', channel: 'meta_whatsapp', recipient: { externalId, displayName: 'Cliente SINTETICO' },
  });
  let sequence = 0;
  const outbound = async (conversationId: string) => {
    sequence += 1;
    const message = await app.inbox.addMessage({ ...actor, conversationId, body: 'mensagem SINTETICA', direction: 'outbound', idempotencyKey: `sintetico-saida-${String(sequence).padStart(6, '0')}` });
    return { message, outbox: repository.outbox.find((item) => item.messageId === message.id)! };
  };
  const sent = async (conversationId: string, providerMessageId: string) => {
    const { message, outbox } = await outbound(conversationId);
    await repository.recordOutboundDispatch({ scope, id: outbox.id, messageId: message.id, channel: 'meta_whatsapp', providerMessageId, status: 'accepted', occurredAt: new Date() });
    return message;
  };
  const post = async (body: unknown) => {
    const raw = JSON.stringify(body);
    return app.inject({
      method: 'POST', url: '/api/webhooks/meta/whatsapp', payload: raw,
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}` },
    });
  };
  const shown = async (messageId: string) => (await app.inbox.list(scope)).flatMap((item) => item.messages).find((item) => item.id === messageId)?.deliveryStatus;
  const close = async () => { await new Promise((resolve) => setTimeout(resolve, 20)); await context.close(); vi.unstubAllGlobals(); };
  return { app, actor, repository, queue, conversationTo, outbound, sent, post, shown, fetchMock, close };
}

describe('F7-A2: assinatura do corpo cru', () => {
  it('confere o valor conhecido e recusa corpo ou segredo trocado', () => {
    const body = Buffer.from('{"id":"evt_1"}');
    const signature = 'sha256=102d625a38afaf0c733a1836a4791fd9c0f14f9b0fb544a95e207cc75e452471';
    expect(verifyMetaWhatsAppSignature(body, signature, APP_SECRET)).toBe(true);
    expect(verifyMetaWhatsAppSignature(Buffer.from('{"id":"evt_2"}'), signature, APP_SECRET)).toBe(false);
    expect(verifyMetaWhatsAppSignature(body, signature, 'outro-segredo')).toBe(false);
    expect(verifyMetaWhatsAppSignature(body, undefined, APP_SECRET)).toBe(false);
  });
});

describe('F7-A2 D-1: aviso só com status', () => {
  it('aviso só com status é gravado: a falha de entrega chega à mensagem, com o código do provedor na trilha', async () => {
    const f = await fixture();
    try {
      const message = await f.sent((await f.conversationTo(PHONE)).id, 'wamid.falha');
      const response = await f.post(payload({ statuses: [status('wamid.falha', 'failed', { errors: [{ code: 131047, title: 'texto cru do provedor', error_data: { details: 'detalhe cru' } }] })] }));
      expect(response.statusCode).toBe(200);
      expect(await f.shown(message.id)).toBe('failed');
      expect(response.json().data).toMatchObject({ dispatch: { queued: 0, skipped: 0, failed: 0 }, statuses: { recorded: 1, unmatched: 0, ignored: 0 } });
      expect(f.repository.deliveryEvents.filter((item) => item.status === 'failed')).toHaveLength(1);
      const [audit] = await f.app.inbox.listAudit(scope, { action: 'channel.message.failed' });
      expect(audit?.metadata).toMatchObject({ deliveryStatus: 'failed', reasonCode: 'META_131047' });
      expect(JSON.stringify(audit)).not.toMatch(/cru|5511987654321/u);
    } finally { await f.close(); }
  });

  it('o mesmo aviso 3 vezes vira 1 evento e 1 linha de trilha', async () => {
    const f = await fixture();
    try {
      await f.sent((await f.conversationTo(PHONE)).id, 'wamid.repetido');
      for (let i = 0; i < 3; i += 1) await f.post(payload({ statuses: [status('wamid.repetido', 'failed')] }));
      expect(f.repository.deliveryEvents.filter((item) => item.status === 'failed')).toHaveLength(1);
      expect(await f.app.inbox.listAudit(scope, { action: 'channel.message.failed' })).toHaveLength(1);
    } finally { await f.close(); }
  });

  it('funciona sem fila ativa, aceita "played" como lida e não quebra com hora inválida nem com status desconhecido', async () => {
    const f = await fixture();
    try {
      const message = await f.sent((await f.conversationTo(PHONE)).id, 'wamid.audio');
      await f.app.inbox.deleteQueue({ ...f.actor, id: f.queue.id });
      const response = await f.post(payload({ statuses: [status('wamid.audio', 'played', { timestamp: 'nao-e-hora' }), status('wamid.audio', 'status_novo'), { status: 'sent' }] }));
      expect(response.statusCode).toBe(200);
      expect(await f.shown(message.id)).toBe('read');
      expect(response.json().data.statuses).toEqual({ recorded: 1, unmatched: 0, ignored: 2 });
    } finally { await f.close(); }
  });

  it('aviso que chega antes de o envio ser gravado não se perde', async () => {
    const f = await fixture();
    try {
      const { message, outbox } = await f.outbound((await f.conversationTo(PHONE)).id);
      const response = await f.post(payload({ statuses: [status('wamid.adiantado', 'delivered')] }));
      expect(response.json().data.statuses).toEqual({ recorded: 0, unmatched: 1, ignored: 0 });
      await f.repository.recordOutboundDispatch({ scope, id: outbox.id, messageId: message.id, channel: 'meta_whatsapp', providerMessageId: 'wamid.adiantado', status: 'accepted', occurredAt: new Date() });
      expect(await f.shown(message.id)).toBe('delivered');
    } finally { await f.close(); }
  });

  it('conexão da própria empresa, sem rota da Sofia: o retorno de entrega é gravado do mesmo jeito', async () => {
    const f = await fixture();
    try {
      const message = await f.sent((await f.conversationTo(PHONE)).id, 'wamid.gerenciada');
      vi.spyOn(f.app.sofiaOrchestrator, 'resolveRouteForScope').mockResolvedValue(undefined);
      const raw = Buffer.from(JSON.stringify(payload({ statuses: [status('wamid.gerenciada', 'delivered')] })));
      const request = { id: 'req-SINTETICO', rawBody: raw, log: f.app.log, headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}` } };
      const response = await handleMetaWhatsAppWebhookPost(request as never, f.app, { ...scope, phoneNumberId: 'phone-number-id', verifyToken: 'v', appSecret: APP_SECRET });
      expect(response.data).toMatchObject({ dispatch: { skipped: 0 }, statuses: { recorded: 1 } });
      expect(await f.shown(message.id)).toBe('delivered');
      // Número de outra empresa na mesma conexão: nada é gravado.
      const other = await handleMetaWhatsAppWebhookPost(request as never, f.app, { ...scope, phoneNumberId: 'outro-numero', verifyToken: 'v', appSecret: APP_SECRET });
      expect(other.data).toMatchObject({ dispatch: { skipped: 1 }, statuses: { recorded: 0 } });
    } finally { await f.close(); }
  });

  it('envio incerto é resolvido pelo aviso que devolve a chave da linha, sem reenviar', async () => {
    const f = await fixture();
    try {
      const { message, outbox } = await f.outbound((await f.conversationTo(PHONE)).id);
      const [lease] = await f.repository.claimOutbox({ scope, workerId: 'w', limit: 1, leaseMs: 60_000, maxAttempts: 5, now: new Date() });
      await f.repository.beginOutboundDispatch({ id: outbox.id, leaseToken: lease!.leaseToken, now: new Date() });
      await f.repository.markOutboundDispatchUncertain({ id: outbox.id, leaseToken: lease!.leaseToken, cause: 'TIMEOUT' });
      expect(await f.shown(message.id)).toBe('uncertain');
      await f.post(payload({ statuses: [status('wamid.incerto', 'sent', { biz_opaque_callback_data: outbox.correlationId })] }));
      expect(await f.shown(message.id)).toBe('sent');
      expect(outbox).toMatchObject({ status: 'completed', providerMessageId: 'wamid.incerto' });
      await expect(f.app.inbox.resendUncertainMessage({ ...f.actor, conversationId: message.conversationId, messageId: message.id, idempotencyKey: 'sintetico-reenvio-0001' }))
        .rejects.toMatchObject({ code: 'INBOX_MESSAGE_NOT_UNCERTAIN' });
    } finally { await f.close(); }
  });
});

describe('F7-A2 D-2: contato sem telefone', () => {
  const contacts = [{ profile: { name: 'Pessoa SINTETICA', username: 'pessoa.sintetica' }, user_id: BSUID }];

  it('sem from, com from_user_id: 1 mensagem e 1 contato com identidade bsuid', async () => {
    const f = await fixture();
    try {
      const response = await f.post(payload({ contacts, messages: [text('wamid.sem-telefone', { from_user_id: BSUID })] }));
      expect(response.json().data).toMatchObject({ messages: 1, invalid: 0, dispatch: { queued: 1, skipped: 0 } });
      expect(f.repository.messages).toHaveLength(1);
      expect(f.repository.contacts).toHaveLength(1);
      expect(f.repository.contacts[0]).toMatchObject({ externalId: BSUID, displayName: 'Pessoa SINTETICA', identities: [{ kind: 'bsuid', value: BSUID }, { kind: 'usuario', value: 'pessoa.sintetica' }] });
      expect(f.repository.contacts[0]).not.toHaveProperty('phone');
      // Pode ser respondido: a resposta da Sofia usa `recipient` com o BSUID, nunca `to`.
      await vi.waitFor(() => expect(f.fetchMock.mock.calls.some(([url]) => String(url).endsWith('/phone-number-id/messages'))).toBe(true));
      const sentBody = JSON.parse(String(f.fetchMock.mock.calls.find(([url]) => String(url).endsWith('/messages'))![1]!.body)) as Value;
      expect(sentBody.recipient).toBe(BSUID);
      expect(sentBody).not.toHaveProperty('to');
    } finally { await f.close(); }
  });

  it('com telefone, continua a chave de hoje (telefone) e guarda o BSUID como segunda identidade', async () => {
    const f = await fixture();
    try {
      await f.post(payload({ contacts: [{ ...contacts[0], wa_id: PHONE }], messages: [text('wamid.com-telefone', { from: PHONE, from_user_id: BSUID })] }));
      expect(f.repository.contacts[0]).toMatchObject({ externalId: PHONE, phone: PHONE, identities: [{ kind: 'telefone', value: PHONE }, { kind: 'bsuid', value: BSUID }, { kind: 'usuario', value: 'pessoa.sintetica' }] });
    } finally { await f.close(); }
  });

  it('sem as duas identidades (ou sem id) o aviso é contado como inválido, nunca some', async () => {
    const f = await fixture();
    try {
      const response = await f.post(payload({ messages: [text('wamid.sem-dono', {}), { from: PHONE, type: 'text' }] }));
      expect(response.statusCode).toBe(200);
      expect(response.json().data).toMatchObject({ messages: 0, invalid: 2, dispatch: { queued: 0, skipped: 1, failed: 0 } });
      expect(f.repository.messages).toHaveLength(0);
    } finally { await f.close(); }
  });

  it('duas pessoas no mesmo aviso: cada mensagem fica com a sua identidade', () => {
    const events = normalize({
      contacts: [{ wa_id: PHONE, user_id: BSUID, profile: { name: 'Primeira' } }, { user_id: NEW_BSUID, profile: { name: 'Segunda' } }],
      messages: [text('wamid.1', { from: PHONE, from_user_id: BSUID }), text('wamid.2', { from_user_id: NEW_BSUID })],
      statuses: [status('wamid.x', 'sent')],
    });
    expect(events.map((event) => ({ who: event.contactWaId ?? event.messages[0]?.from, name: event.contactName, user: event.senderUserId, ids: event.messages.map((item) => item.messageId), statuses: event.statuses.length }))).toEqual([
      { who: PHONE, name: 'Primeira', user: BSUID, ids: ['wamid.1'], statuses: 1 },
      { who: NEW_BSUID, name: 'Segunda', user: NEW_BSUID, ids: ['wamid.2'], statuses: 0 },
    ]);
  });
});

describe('FIX-F7-W1: aviso com duas pessoas e um contato só', () => {
  const who = (value: Value) => normalize(value).map((event) => ({ who: event.contactWaId ?? event.messages[0]?.from, name: event.contactName, user: event.messages[0]?.senderUserId }));

  it('a mensagem de quem não está na lista não leva o telefone nem o nome do outro', () => {
    const contacts = [{ wa_id: PHONE, profile: { name: 'Primeira' } }];
    const other = '5511911112222';
    expect(who({ contacts, messages: [text('wamid.1', { from: PHONE }), text('wamid.2', { from: other, from_user_id: BSUID })] })).toEqual([
      { who: PHONE, name: 'Primeira', user: undefined }, { who: other, name: undefined, user: BSUID },
    ]);
  });

  it('uma pessoa só: o contato vale mesmo escrito de outro jeito (celular sem o nono dígito)', () => {
    expect(who({ contacts: [{ wa_id: '556181003000', profile: { name: 'Primeira' } }], messages: [text('wamid.1', { from: '5561981003000' }), text('wamid.2', { from: '5561981003000' })] })).toEqual([
      { who: '556181003000', name: 'Primeira', user: undefined },
    ]);
  });
});

describe('F7-A2: troca de número ou de BSUID (aviso de sistema)', () => {
  const change = (id: string, type: string, extra: Value, from?: string) => ({ messages: [{ id, timestamp: '1798000000', type: 'system', ...(from ? { from } : {}), system: { body: `User changed from ${PHONE} to 5511900000000`, type, ...extra } }] });

  it('o evento normalizado traz a troca, sem o texto livre', () => {
    const [event] = normalize(change('wamid.troca', 'user_changed_user_id', { user_id: NEW_BSUID, previous_user_id: BSUID }));
    expect(event).toMatchObject({ messages: [], systemEvent: { eventId: 'wamid.troca', type: 'user_changed_user_id', userId: NEW_BSUID, previousUserId: BSUID } });
    expect(JSON.stringify(event)).not.toContain('User changed');
  });

  it('contato só com BSUID passa para o novo BSUID, na mesma conversa; repetir não muda nada', async () => {
    const f = await fixture();
    try {
      await f.post(payload({ messages: [text('wamid.antes', { from_user_id: BSUID })] }));
      const body = payload(change('wamid.troca', 'user_changed_user_id', { user_id: NEW_BSUID, previous_user_id: BSUID }));
      for (let i = 0; i < 2; i += 1) expect((await f.post(body)).statusCode).toBe(200);
      await f.post(payload({ messages: [text('wamid.depois', { from_user_id: NEW_BSUID })] }));
      expect(f.repository.contacts).toHaveLength(1);
      expect(f.repository.conversations).toHaveLength(1);
      expect(f.repository.contacts[0]?.externalId).toBe(NEW_BSUID);
      expect(f.repository.channelEvents).toHaveLength(1);
      // Aviso de sistema não é mensagem do cliente: não vira texto vazio nem chama a Sofia.
      expect(f.repository.messages.map((item) => item.providerMessageId)).toEqual(['wamid.antes', 'wamid.depois']);
    } finally { await f.close(); }
  });

  it('contato com telefone: a troca fica registrada e o telefone não é trocado sozinho', async () => {
    const f = await fixture();
    try {
      await f.post(payload({ messages: [text('wamid.antes', { from: PHONE, from_user_id: BSUID })] }));
      await f.post(payload(change('wamid.numero', 'user_changed_number', { wa_id: '5511900000000', user_id: NEW_BSUID, previous_user_id: BSUID }, PHONE)));
      expect(f.repository.contacts).toHaveLength(1);
      expect(f.repository.contacts[0]).toMatchObject({ externalId: PHONE, phone: PHONE });
      expect(f.repository.channelEvents).toMatchObject([{ providerEventId: 'wamid.numero', eventType: 'user_changed_number', reasonCode: 'CHANNEL_IDENTITY_REVIEW_REQUIRED' }]);
      expect(JSON.stringify(f.repository.channelEvents)).not.toMatch(/55119/u);
    } finally { await f.close(); }
  });
});

describe('F7-A2 D-4: cliente que volta', () => {
  it('conversa resolvida que recebe mensagem volta a aberta, com reopened na trilha; aviso repetido não reabre', async () => {
    const f = await fixture();
    try {
      const conversation = await f.conversationTo(PHONE);
      await f.app.inbox.update({ ...f.actor, id: conversation.id, expectedVersion: 1, status: 'resolved' });
      const body = payload({ contacts: [{ wa_id: PHONE }], messages: [text('wamid.voltou', { from: PHONE })] });
      await f.post(body);
      const reopened = await f.app.inbox.findConversation(scope, conversation.id);
      expect(reopened).toMatchObject({ status: 'open', version: 3, unreadCount: 1 });
      expect(reopened).not.toHaveProperty('resolvedAt');
      const audits = await f.app.inbox.listAudit(scope, { conversationId: conversation.id, action: 'conversation.reopened' });
      expect(audits).toMatchObject([{ expectedVersion: 2, resultingVersion: 3, metadata: { fromStatus: 'resolved', toStatus: 'open', trigger: 'inbound_message' } }]);
      await f.app.inbox.update({ ...f.actor, id: conversation.id, expectedVersion: 3, status: 'resolved' });
      await f.post(body);
      expect(await f.app.inbox.findConversation(scope, conversation.id)).toMatchObject({ status: 'resolved' });
    } finally { await f.close(); }
  });

  it('saída nova para quem tem conversa resolvida reaproveita a mesma conversa', async () => {
    const f = await fixture();
    try {
      const first = await f.conversationTo(PHONE);
      await f.app.inbox.update({ ...f.actor, id: first.id, expectedVersion: 1, status: 'resolved' });
      const again = await f.conversationTo(PHONE);
      expect(again).toMatchObject({ id: first.id, status: 'open', version: 3 });
      expect(await f.app.inbox.list(scope)).toHaveLength(1);
      expect(await f.app.inbox.listAudit(scope, { action: 'conversation.reopened' })).toMatchObject([{ actorId: f.actor.actorId, metadata: { trigger: 'outbound_started' } }]);
    } finally { await f.close(); }
  });
});

describe('F7-A2: cliente e simulador da Meta', () => {
  const credentials = MESSAGES_SIMULATOR_CREDENTIALS;
  const client = (url: string) => new MetaWhatsAppClient({ accessToken: credentials.whatsappAccessToken, phoneNumberId: credentials.whatsappPhoneNumberId, graphApiBaseUrl: url });

  it('texto só passa na janela; BSUID vai em recipient; erro por código sai com o código, sem o texto do provedor', async () => {
    const simulator = await startMessagesSimulator();
    try {
      await expect(client(simulator.url).sendTextMessage({ to: PHONE, text: 'SINTETICO' })).rejects.toMatchObject({ code: 'WHATSAPP_GRAPH_REQUEST_FAILED', providerCode: '131047' });
      simulator.openWindow(PHONE);
      simulator.openWindow(BSUID);
      await expect(client(simulator.url).sendTextMessage({ to: PHONE, text: 'SINTETICO' })).resolves.toMatchObject({ contactWaId: PHONE });
      expect(simulator.requests.at(-1)?.path).toMatch(/^\/v27\.0\//u);
      await expect(client(simulator.url).sendTextMessage({ to: BSUID, text: 'SINTETICO' })).resolves.toMatchObject({ contactUserId: BSUID });
      expect(simulator.requests.at(-1)?.json).toMatchObject({ recipient: BSUID });
      expect(simulator.requests.at(-1)?.json).not.toHaveProperty('to');
      await expect(client(simulator.url).sendTemplateMessage({ to: BSUID, name: 'modelo_sintetico', languageCode: 'pt_BR' })).resolves.toMatchObject({ contactUserId: BSUID });
      simulator.failNextWithCode(131042);
      const failure = await client(simulator.url).sendTextMessage({ to: PHONE, text: 'SINTETICO' }).catch((error: unknown) => error);
      expect(failure).toMatchObject({ providerCode: '131042' });
      expect(String((failure as Error).message)).not.toContain('Falha simulada');
      simulator.closeWindow(PHONE);
      await expect(client(simulator.url).sendTextMessage({ to: PHONE, text: 'SINTETICO' })).rejects.toMatchObject({ providerCode: '131047' });
    } finally { await simulator.close(); }
  });

  it('avisos de status fora de ordem e com falha saem assinados e no formato oficial', async () => {
    const simulator = await startMessagesSimulator();
    try {
      simulator.openWindow(BSUID);
      simulator.setStatusSequence(['read', 'delivered', 'sent', { status: 'failed', code: 131026 }]);
      const { messageId } = await client(simulator.url).sendTextMessage({ to: BSUID, text: 'SINTETICO', callbackData: 'chave-SINTETICA' });
      await vi.waitFor(() => expect(simulator.statusCallbacks).toHaveLength(4));
      const events = simulator.statusCallbacks.map((callback) => {
        expect(verifyMetaWhatsAppSignature(Buffer.from(callback.body), callback.headers['x-hub-signature-256'], credentials.whatsappAppSecret)).toBe(true);
        return normalizeMetaWhatsAppWebhook(Buffer.from(callback.body))[0]!.statuses[0]!;
      });
      expect(events.map((event) => event.status)).toEqual(['read', 'delivered', 'sent', 'failed']);
      expect(events[0]).toMatchObject({ messageId, recipientUserId: BSUID, callbackData: 'chave-SINTETICA' });
      expect(events[0]).not.toHaveProperty('recipientId');
      expect(events[3]).toMatchObject({ errorCode: '131026' });
    } finally { await simulator.close(); }
  });
});
