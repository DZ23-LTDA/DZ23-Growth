import { describe, expect, it } from 'vitest';

import { InMemoryInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { InMemoryOmnichannelRepository, OmnichannelService } from '../api/src/omnichannel/index.js';
import { clienteEscreveu } from './helpers/cliente-escreveu.js';

import type { ChannelDeliveryStatus } from '../api/src/omnichannel/index.js';

/* F7-A2 D-3 (REQ-F7-011): o status da mensagem nunca é rebaixado, em qualquer ordem de chegada. */
const scope = { tenantId: 'tenant-SINTETICO', companyId: 'company-SINTETICO' };
const now = new Date('2027-01-04T12:00:00Z');

async function outbound(start?: 'uncertain', recorded = true) {
  const inbox = new InMemoryInboxRepository();
  inbox.queues.push({ ...scope, id: 'fila', name: 'SINTETICO', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const repository = clienteEscreveu(new InMemoryOmnichannelRepository(inbox));
  const service = new InboxService(inbox, () => now, repository);
  const actor = { ...scope, actorId: 'atendente' };
  const conversation = await service.create({ ...actor, queueId: 'fila', customerName: 'SINTETICO', channel: 'meta_whatsapp', recipient: { externalId: '5511987654321', displayName: 'SINTETICO' } });
  const message = await service.addMessage({ ...actor, conversationId: conversation.id, body: 'SINTETICO', direction: 'outbound', idempotencyKey: 'sintetico-ordem-000001' });
  const outbox = repository.outbox[0]!;
  const correlate = (providerMessageId = 'wamid.ordem') => repository.recordOutboundDispatch({ scope, id: outbox.id, messageId: message.id, channel: 'meta_whatsapp', providerMessageId, status: 'accepted', occurredAt: now });
  if (recorded) await correlate();
  if (start) {
    repository.messages[0]!.deliveryStatus = start;
    inbox.messages[0]!.deliveryStatus = start;
  }
  const omnichannel = new OmnichannelService(repository);
  const receive = (status: ChannelDeliveryStatus) => omnichannel.recordDelivery(scope, 'meta_whatsapp', 'wamid.ordem', status, now);
  return { inbox, repository, receive, correlate, shown: () => inbox.messages[0]!.deliveryStatus };
}

const sequences: Array<[ChannelDeliveryStatus[], ChannelDeliveryStatus, 'uncertain'?]> = [
  [['read', 'delivered', 'sent'], 'read'],
  [['sent', 'failed'], 'failed'],
  [['delivered', 'failed'], 'delivered'],
  [['failed', 'delivered'], 'delivered'],
  [['failed', 'sent'], 'failed'],
  [['sent', 'accepted'], 'sent'],
  [['sent'], 'sent', 'uncertain'],
  [['failed'], 'failed', 'uncertain'],
];

describe('F7-A2 D-3: ordem dos avisos de entrega', () => {
  it.each(sequences)('%j termina em %s', async (incoming, expected, start) => {
    const context = await outbound(start);
    for (const status of incoming) await context.receive(status);
    expect(context.shown()).toBe(expected);
    expect(context.repository.messages[0]!.deliveryStatus).toBe(expected);
    // Todo aviso fica guardado, inclusive o que não mudou a mensagem.
    const stored = context.repository.deliveryEvents.map((event) => event.status);
    for (const status of incoming) expect(stored).toContain(status);
  });

  it('o mesmo aviso 3 vezes vira 1 evento', async () => {
    const context = await outbound();
    for (let i = 0; i < 3; i += 1) await context.receive('delivered');
    expect(context.repository.deliveryEvents.filter((event) => event.status === 'delivered')).toHaveLength(1);
  });

  it('FIX-F7-W2: a falha que chega antes de o envio ser gravado mostra o motivo da Meta, não o geral', async () => {
    const context = await outbound(undefined, false);
    await context.repository.updateDelivery({ scope, channel: 'meta_whatsapp', providerMessageId: 'wamid.ordem', status: 'failed', occurredAt: now, reasonCode: 'META_131042' });
    await context.correlate();
    expect(context.inbox.messages[0]).toMatchObject({ deliveryStatus: 'failed', reasonCode: 'WHATSAPP_PAYMENT_METHOD_REQUIRED' });
    expect(context.inbox.audit.at(-1)).toMatchObject({ action: 'channel.message.failed', metadata: { reasonCode: 'META_131042' } });
  });

  it('gravar o envio de novo, com o mesmo id, não rebaixa o que já chegou', async () => {
    const context = await outbound();
    await context.receive('read');
    await expect(context.correlate()).resolves.toBe(true);
    expect(context.shown()).toBe('read');
  });
});

describe('F7-A2: nextDeliveryStatus', () => {
  it('cobre todos os pares: nunca desce, falha só antes da entrega, incerto só sai com resposta do provedor', async () => {
    const { nextDeliveryStatus } = await import('../api/src/omnichannel/delivery-status.js');
    const all: ChannelDeliveryStatus[] = ['queued', 'accepted', 'sent', 'delivered', 'read', 'failed', 'uncertain'];
    // Linha = atual; coluna = aviso, na ordem de `all`.
    const expected: Record<string, string> = {
      queued: 'queued accepted sent delivered read failed uncertain',
      accepted: 'accepted accepted sent delivered read failed accepted',
      sent: 'sent sent sent delivered read failed sent',
      delivered: 'delivered delivered delivered delivered read delivered delivered',
      read: 'read read read read read read read',
      failed: 'failed failed failed delivered read failed failed',
      uncertain: 'uncertain accepted sent delivered read failed uncertain',
    };
    for (const current of all) expect(all.map((incoming) => nextDeliveryStatus(current, incoming)).join(' ')).toBe(expected[current]);
  });
});
