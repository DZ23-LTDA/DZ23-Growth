import { describe, expect, it, vi } from 'vitest';

import { InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';
import { ChannelProviderRegistry, createOmnichannelOutboxProcessor, InMemoryOmnichannelRepository, OmnichannelOutboxWorker } from '../api/src/omnichannel/index.js';
import { metaFailure, outboundReason, deliveryLabel, reasonFromWebhook } from '../api/src/omnichannel/provider-reasons.js';

import type { ChannelProvider } from '../api/src/omnichannel/index.js';

/*
 * F7-B1 (REQ-F7-008, 010, 011; R-F7-05): a política da A3 decide ao enfileirar e de novo na hora de enviar; ordem por conversa;
 * espera do provedor; o que não saiu nunca aparece como enviado. Em memória; o Postgres está em f7-saida-mensagens.integration.
 * Dados SINTETICOS.
 */
const throttleOf = (code: string) => { const failure = metaFailure(code); return failure?.outcome === 'not_attempted' ? failure.throttle : undefined; };
const scope = { tenantId: 'tenant-SINTETICO', companyId: 'empresa-a' };
const actor = { ...scope, actorId: 'atendente-SINTETICO' };
const PHONE = '5511987654321';
type Send = ChannelProvider['send'];

async function fixture(startsAt = '2027-01-05T11:59:00Z') {
  let clock = new Date(startsAt);
  const inbox = new InMemoryInboxRepository();
  inbox.queues.push({ ...scope, id: 'fila-a', name: 'Fila SINTETICA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const repository = new InMemoryOmnichannelRepository(inbox, { now: () => clock });
  const service = new InboxService(inbox, () => clock, repository);
  const send = vi.fn<Send>(async (input) => ({ providerMessageId: `wamid.${input.idempotencyKey}`, status: 'accepted' }));
  const providers = new ChannelProviderRegistry();
  for (const channel of ['meta_whatsapp', 'evolution', 'web_chat'] as const) providers.register({ channel, health: async () => ({ state: 'healthy' }), send });
  const worker = new OmnichannelOutboxWorker(repository, createOmnichannelOutboxProcessor(repository, providers, () => clock), { workerId: 'worker-SINTETICO', now: () => clock });
  let sequence = 0;
  const conversation = async (phone = PHONE, channel: 'meta_whatsapp' | 'evolution' | 'web_chat' = 'meta_whatsapp') => service.create({ ...actor, queueId: 'fila-a', customerName: 'Cliente SINTETICO', channel, recipient: { externalId: phone, displayName: 'Cliente SINTETICO', phone } });
  const receive = async (at: string, phone = PHONE, channel: 'meta_whatsapp' | 'evolution' | 'web_chat' = 'meta_whatsapp') => {
    sequence += 1;
    await repository.ingest({ scope, channel, queueId: 'fila-a', contactId: `c-${sequence}`, conversationId: `v-${sequence}`, canonicalMessageId: `m-${sequence}`, outboxId: `o-${sequence}`,
      message: { providerMessageId: `wamid.in-${sequence}`, idempotencyKey: `entrada-SINTETICA-${sequence}`, sender: { externalId: phone, phone }, kind: 'text', body: 'Oi', occurredAt: new Date(at) } });
  };
  const write = async (conversationId: string, over: Partial<Parameters<InboxService['addMessage']>[0]> = {}) => {
    sequence += 1;
    return service.addMessage({ ...actor, conversationId, body: 'Resposta SINTETICA', direction: 'outbound', idempotencyKey: `saida-SINTETICA-${String(sequence).padStart(4, '0')}`, ...over });
  };
  const contactOf = (conversationId: string) => repository.conversations.find((item) => item.id === conversationId)!.contactId;
  const shown = (id: string) => inbox.messages.find((item) => item.id === id)!;
  const row = (messageId: string) => repository.outbox.find((item) => item.messageId === messageId)!;
  return { inbox, repository, service, send, providers, worker, conversation, receive, write, contactOf, shown, row, now: () => clock, at: (value: string) => { clock = new Date(value); }, later: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
}
const TEMPLATE = { name: 'aviso_pagamento', language: 'pt_BR', category: 'utilidade' as const, bodyText: 'Oi {{1}}, vence em {{2}}.', variables: ['1', '2'], supported: true, status: 'APPROVED' };

describe('F7-B1: a política decide ao enfileirar', () => {
  it('sem mensagem do cliente, texto livre na Meta é recusado com o que fazer, e nada entra na fila', async () => {
    const f = await fixture();
    const { id } = await f.conversation();
    await expect(f.write(id)).rejects.toMatchObject({ code: 'MESSAGING_WINDOW_CLOSED', statusCode: 409, message: expect.stringMatching(/24 horas.*modelo/su) });
    expect([f.inbox.messages.length, f.repository.outbox.length]).toEqual([0, 0]);
  });

  it.each(['evolution', 'web_chat'] as const)('%s fora da janela e sem consentimento é recusado; com mensagem recebida, sai', async (channel) => {
    const f = await fixture();
    const { id } = await f.conversation(PHONE, channel);
    await expect(f.write(id)).rejects.toMatchObject({ code: 'MESSAGING_CONSENT_REQUIRED' });
    await f.receive('2027-01-05T11:00:00Z', PHONE, channel);
    const message = await f.write(id);
    await f.worker.runOnce(scope);
    expect(f.shown(message.id)).toMatchObject({ deliveryStatus: 'accepted' });
  });

  it('nota interna não é envio: não pergunta nada', async () => {
    const f = await fixture();
    const { id } = await f.conversation();
    await expect(f.write(id, { direction: 'internal' })).resolves.toMatchObject({ direction: 'internal' });
  });

  it('modelo aprovado com consentimento sai fora da janela, com o texto montado no servidor e a categoria do modelo', async () => {
    const f = await fixture();
    const { id } = await f.conversation();
    f.repository.templates.push({ ...scope, ...TEMPLATE });
    await expect(f.write(id, { body: '', template: { name: TEMPLATE.name, language: 'pt_BR', params: ['Maria', '10/01'] } })).rejects.toMatchObject({ code: 'MESSAGING_CONSENT_REQUIRED' });
    f.repository.consents.set(f.contactOf(id), 'concedido');
    const message = await f.write(id, { body: '', template: { name: TEMPLATE.name, language: 'pt_BR', params: ['Maria', '10/01'] } });
    expect(message).toMatchObject({ body: 'Oi Maria, vence em 10/01.', deliveryStatus: 'queued', category: 'utilidade' });
    await f.worker.runOnce(scope);
    expect(f.send.mock.calls[0]![0].template).toEqual({ name: TEMPLATE.name, language: 'pt_BR', params: ['Maria', '10/01'], parameterNames: null });
  });

  it('modelo pausado ou com variável a menos é recusado antes da fila', async () => {
    const f = await fixture();
    const { id } = await f.conversation();
    f.repository.consents.set(f.contactOf(id), 'concedido');
    f.repository.templates.push({ ...scope, ...TEMPLATE });
    await expect(f.write(id, { body: '', template: { name: TEMPLATE.name, language: 'pt_BR', params: ['Maria'] } })).rejects.toMatchObject({ code: 'MESSAGING_TEMPLATE_PARAMS_INVALID', statusCode: 422 });
    f.repository.templates[0]!.status = 'PAUSED';
    await expect(f.write(id, { body: '', template: { name: TEMPLATE.name, language: 'pt_BR', params: ['Maria', '10/01'] } })).rejects.toMatchObject({ code: 'MESSAGING_TEMPLATE_NOT_APPROVED' });
    expect(f.repository.outbox).toEqual([]);
  });
});

describe('F7-B1: a política decide de novo na hora de enviar', () => {
  it('enfileirada às 11:59:00Z e despachada às 12:00:01Z, com a janela fechada às 12:00:00Z → failed com o motivo, 0 chamadas', async () => {
    const f = await fixture('2027-01-05T11:59:00Z');
    const { id } = await f.conversation();
    await f.receive('2027-01-04T12:00:00Z');
    const message = await f.write(id);
    f.at('2027-01-05T12:00:01Z');
    await f.worker.runOnce(scope);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.shown(message.id)).toMatchObject({ deliveryStatus: 'failed', reasonCode: 'MESSAGING_WINDOW_CLOSED' });
    expect(f.row(message.id)).toMatchObject({ status: 'dead_letter', reasonCode: 'MESSAGING_WINDOW_CLOSED' });
  });

  it('pedido de sair que chega com a mensagem na fila impede o envio', async () => {
    const f = await fixture();
    const { id } = await f.conversation();
    await f.receive('2027-01-05T11:00:00Z');
    const message = await f.write(id);
    f.repository.consents.set(f.contactOf(id), 'revogado');
    await f.worker.runOnce(scope);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.shown(message.id)).toMatchObject({ deliveryStatus: 'failed', reasonCode: 'MESSAGING_OPTED_OUT' });
  });

  it('quem prepara o envio recebe uma última conferência: bloqueio que chega enquanto o canal é preparado também impede', async () => {
    const f = await fixture();
    const { id } = await f.conversation();
    await f.receive('2027-01-05T11:00:00Z');
    const message = await f.write(id);
    let posted = 0;
    f.send.mockImplementation(async (input) => {
      f.repository.consents.set(f.contactOf(id), 'revogado');
      await input.confirm!();
      posted += 1;
      return { providerMessageId: 'nunca', status: 'accepted' };
    });
    await f.worker.runOnce(scope);
    expect(posted).toBe(0);
    expect(f.shown(message.id)).toMatchObject({ deliveryStatus: 'failed', reasonCode: 'MESSAGING_OPTED_OUT' });
  });

  it('não consegue ler a política → não envia e tenta depois', async () => {
    const f = await fixture();
    const { id } = await f.conversation();
    await f.receive('2027-01-05T11:00:00Z');
    const message = await f.write(id);
    const down = vi.spyOn(f.repository, 'checkOutboundPolicy').mockRejectedValueOnce(new Error('banco fora'));
    await f.worker.runOnce(scope);
    expect(down).toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(f.row(message.id)).toMatchObject({ status: 'pending', attempts: 1 });
    f.later(10_000);
    await f.worker.runOnce(scope);
    expect(f.send).toHaveBeenCalledTimes(1);
  });
});

describe('F7-B1: ordem por conversa e limite do provedor', () => {
  const limit = (code: string) => Object.assign(new Error('limite'), { code: 'WHATSAPP_RATE_LIMITED', dispatchOutcome: 'not_attempted', throttle: throttleOf(code) });

  it('a segunda mensagem espera a primeira, mesmo quando a primeira volta para a fila', async () => {
    const f = await fixture();
    const { id } = await f.conversation();
    await f.receive('2027-01-05T11:00:00Z');
    for (const body of ['um', 'dois', 'três']) await f.write(id, { body });
    f.send.mockRejectedValueOnce(Object.assign(new Error('fora'), { code: 'CHANNEL_SEND_NOT_ATTEMPTED', dispatchOutcome: 'not_attempted' }));
    await f.worker.runOnce(scope);
    expect(f.send.mock.calls.map(([input]) => input.body)).toEqual(['um']);
    f.later(5_000);
    await f.worker.runOnce(scope);
    expect(f.send.mock.calls.map(([input]) => input.body)).toEqual(['um', 'um', 'dois', 'três']);
  });

  it('130429: o canal inteiro espera, sem gastar tentativa; passada a espera, tudo sai', async () => {
    const f = await fixture();
    const [first, second] = [await f.conversation(), await f.conversation('5511987650000')];
    await f.receive('2027-01-05T11:00:00Z');
    await f.receive('2027-01-05T11:00:00Z', '5511987650000');
    const [one, two] = [await f.write(first.id, { body: 'um' }), await f.write(second.id, { body: 'dois' })];
    f.send.mockRejectedValueOnce(limit('130429'));
    await f.worker.runOnce(scope);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.row(one.id)).toMatchObject({ status: 'pending', attempts: 0, reasonCode: 'WHATSAPP_RATE_LIMITED' });
    expect(f.row(one.id).dispatchToken).toBeUndefined();
    expect(f.shown(two.id)).toMatchObject({ deliveryStatus: 'queued' });
    f.later(1_100);
    await f.worker.runOnce(scope);
    expect(f.send.mock.calls.map(([input]) => input.body).sort()).toEqual(['dois', 'um', 'um']);
    expect(f.shown(one.id).reasonCode).toBeUndefined();
  });

  it('FIX-F7-W2 (R-F7-55): cada mensagem na fila diz o que espera: a da frente, o limite do canal, nova tentativa ou a vez', async () => {
    const f = await fixture();
    const [first, second] = [await f.conversation(), await f.conversation('5511987650000')];
    await f.receive('2027-01-05T11:00:00Z');
    await f.receive('2027-01-05T11:00:00Z', '5511987650000');
    const [one, two, other] = [await f.write(first.id, { body: 'um' }), await f.write(first.id, { body: 'dois' }), await f.write(second.id, { body: 'outra' })];
    const ids = [one.id, two.id, other.id];
    const reasons = async (target = scope) => { const found = await f.repository.waitingReasons({ scope: target, messageIds: ids, now: f.now() }); return ids.map((id) => found.get(id)); };
    expect(await reasons()).toEqual(['MESSAGE_WAITING_TURN', 'MESSAGE_WAITING_PREVIOUS', 'MESSAGE_WAITING_TURN']);
    expect(await reasons({ ...scope, companyId: 'empresa-b' })).toEqual([undefined, undefined, undefined]);
    f.send.mockRejectedValueOnce(Object.assign(new Error('fora'), { code: 'CHANNEL_SEND_NOT_ATTEMPTED', dispatchOutcome: 'not_attempted' }));
    await f.worker.runOnce(scope);
    expect(await reasons()).toEqual(['MESSAGE_RETRY_SCHEDULED', 'MESSAGE_WAITING_PREVIOUS', undefined]);
    f.later(5_000);
    f.send.mockRejectedValueOnce(limit('130429'));
    await f.worker.runOnce(scope);
    expect(await reasons()).toEqual(['WHATSAPP_RATE_LIMITED', 'WHATSAPP_RATE_LIMITED', undefined]);
    for (const code of ['MESSAGE_WAITING_TURN', 'MESSAGE_WAITING_PREVIOUS', 'MESSAGE_RETRY_SCHEDULED']) expect(outboundReason(code)).toMatchObject({ code });
  });

  it('131056: só aquela conversa espera', async () => {
    const f = await fixture();
    const [first, second] = [await f.conversation(), await f.conversation('5511987650000')];
    await f.receive('2027-01-05T11:00:00Z');
    await f.receive('2027-01-05T11:00:00Z', '5511987650000');
    await f.write(first.id, { body: 'um' });
    await f.write(second.id, { body: 'dois' });
    f.send.mockRejectedValueOnce(limit('131056'));
    await f.worker.runOnce(scope);
    expect(f.send.mock.calls.map(([input]) => input.body)).toEqual(['um', 'dois']);
  });

  it('um dia inteiro no limite: para de tentar e diz por quê', async () => {
    const f = await fixture();
    const { id } = await f.conversation(PHONE);
    f.repository.consents.set(f.contactOf(id), 'concedido');
    f.repository.templates.push({ ...scope, ...TEMPLATE });
    const message = await f.write(id, { body: '', template: { name: TEMPLATE.name, language: 'pt_BR', params: ['Maria', '10/01'] } });
    f.at('2027-01-06T12:00:00Z');
    f.send.mockRejectedValueOnce(limit('131056'));
    await f.worker.runOnce(scope);
    expect(f.shown(message.id)).toMatchObject({ deliveryStatus: 'failed', reasonCode: 'WHATSAPP_RATE_LIMITED' });
  });
});

describe('F7-B1: motivos e rótulos públicos', () => {
  it('códigos da Meta viram códigos nossos; o que ela diz para repetir depois espera, o resto falha ou fica incerto', () => {
    expect(Object.fromEntries(['4', '80007', '130429'].map((code) => [code, throttleOf(code)]))).toEqual({ 4: 'numero', 80007: 'numero', 130429: 'numero' });
    expect(metaFailure('131056')).toMatchObject({ code: 'WHATSAPP_RATE_LIMITED', throttle: 'conversa' });
    expect(metaFailure('131042')).toEqual({ code: 'WHATSAPP_PAYMENT_METHOD_REQUIRED', outcome: 'rejected' });
    expect(metaFailure('131047')).toEqual({ code: 'MESSAGING_WINDOW_CLOSED', outcome: 'rejected' });
    expect(metaFailure('190')).toEqual({ code: 'WHATSAPP_CONNECTION_INVALID', outcome: 'rejected' });
    for (const code of ['131000', '131016', '1', '2', undefined]) expect(metaFailure(code), String(code)).toBeUndefined();
  });

  it('o aviso de falha da Meta também vira motivo público', () => {
    expect([reasonFromWebhook('META_131042'), reasonFromWebhook('META_131026'), reasonFromWebhook('META_999999'), reasonFromWebhook(undefined)])
      .toEqual(['WHATSAPP_PAYMENT_METHOD_REQUIRED', 'WHATSAPP_RECIPIENT_UNREACHABLE', 'WHATSAPP_PROVIDER_REJECTED', 'CHANNEL_DELIVERY_FAILED']);
  });

  it('todo motivo tem texto em português e o próximo passo; código desconhecido não vaza', () => {
    for (const code of ['WHATSAPP_PAYMENT_METHOD_REQUIRED', 'MESSAGING_OPTED_OUT', 'OMNICHANNEL_DISPATCH_UNCERTAIN', 'BILLING_LICENSE_REQUIRED', 'WHATSAPP_EVOLUTION_NOT_ALLOWED']) {
      const reason = outboundReason(code)!;
      expect(reason.message.length > 20 && reason.nextStep.length > 10, code).toBe(true);
      expect(`${reason.message} ${reason.nextStep}`).not.toMatch(/\b(provider|dispatch|failed)\b/iu);
    }
    expect(outboundReason('SOFIA_EVOLUTION_SEND_FAILED_HTTP_400')).toMatchObject({ code: 'CHANNEL_DELIVERY_FAILED' });
    expect(outboundReason(undefined)).toBeUndefined();
  });

  it('na fila, aceita, incerta e falhou nunca têm o rótulo "Enviada"', () => {
    for (const status of ['queued', 'accepted', 'uncertain', 'failed'] as const) expect(deliveryLabel(status), status).not.toMatch(/^Enviada|^Entregue|^Lida/u);
    expect((['sent', 'delivered', 'read'] as const).map(deliveryLabel)).toEqual(['Enviada', 'Entregue', 'Lida']);
  });

  it('reenviar uma incerta repete modelo e categoria e passa de novo pela política', async () => {
    const f = await fixture();
    const { id } = await f.conversation();
    f.repository.consents.set(f.contactOf(id), 'concedido');
    f.repository.templates.push({ ...scope, ...TEMPLATE });
    const template = { name: TEMPLATE.name, language: 'pt_BR', params: ['Maria', '10/01'] };
    const message = await f.write(id, { body: '', template });
    f.send.mockRejectedValueOnce(new Error('sem resposta'));
    await f.worker.runOnce(scope);
    expect(f.shown(message.id)).toMatchObject({ deliveryStatus: 'uncertain', reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN' });
    for (let round = 0; round < 3; round += 1) { f.later(60_000); await f.worker.runOnce(scope); }
    expect(f.send).toHaveBeenCalledTimes(1);
    f.repository.consents.set(f.contactOf(id), 'revogado');
    await expect(f.service.resendUncertainMessage({ ...actor, conversationId: id, messageId: message.id, idempotencyKey: 'reenvio-SINTETICO-0001' })).rejects.toMatchObject({ code: 'MESSAGING_OPTED_OUT' });
    f.repository.consents.set(f.contactOf(id), 'concedido');
    const again = await f.service.resendUncertainMessage({ ...actor, conversationId: id, messageId: message.id, idempotencyKey: 'reenvio-SINTETICO-0002' });
    expect(again).toMatchObject({ template, category: 'utilidade', resendOfMessageId: message.id });
  });
});
