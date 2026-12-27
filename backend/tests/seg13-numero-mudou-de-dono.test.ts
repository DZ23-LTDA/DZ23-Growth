import { describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { findCustomerByChannelPhone } from '../api/src/commercial-context/channel-customer.js';
import { InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';
import { ChannelProviderRegistry, InMemoryOmnichannelRepository, OmnichannelOutboxWorker, OmnichannelService, createOmnichannelOutboxProcessor } from '../api/src/omnichannel/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';

/*
 * SEG-13: a equipe diz que o número mudou de dono. O histórico fica guardado e separado: quem usa o número hoje começa uma conversa nova, a
 * Sofia não o chama pelo cadastro de quem o tinha, e nada do que estava na fila para o dono anterior chega a ele.
 */
const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
const number = '5511988776655';
const access = { isOwner: true, grants: PRESET_PROFILES.dono.grants, profileId: 'dono' } as unknown as EffectiveAccess;

async function office() {
  const inbox = new InMemoryInboxRepository();
  inbox.queues.push({ ...scope, id: 'fila', name: 'Atendimento', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const repository = new InMemoryOmnichannelRepository(inbox);
  const send = vi.fn(async () => ({ providerMessageId: 'enviada', status: 'sent' as const }));
  const providers = new ChannelProviderRegistry();
  for (const channel of ['meta_whatsapp', 'web_chat'] as const) providers.register({ channel, health: async () => ({ state: 'healthy' }), send });
  const channels = new OmnichannelService(repository, providers);
  const service = new InboxService(inbox, undefined, repository);
  const receive = (id: string, displayName: string, from = number) => channels.ingest(scope, 'meta_whatsapp', 'fila', {
    providerMessageId: id, idempotencyKey: `chave-${id}-0000000000`, sender: { externalId: from, displayName }, kind: 'text', body: `mensagem ${id}`, occurredAt: new Date(),
  });
  const open = (customerName: string) => service.create({ ...scope, actorId: 'ana', queueId: 'fila', customerName, channel: 'meta_whatsapp', recipient: { externalId: number, displayName: customerName, phone: `+${number}` } });
  const reply = (conversationId: string, body: string) => service.addMessage({ ...scope, actorId: 'ana', conversationId, body, direction: 'outbound', idempotencyKey: `resposta-${body.length}-0000000000` });
  const runQueue = () => new OmnichannelOutboxWorker(repository, createOmnichannelOutboxProcessor(repository, providers), { workerId: 'teste' }).runOnce(scope);
  return { inbox, repository, channels, service, send, receive, open, reply, runQueue };
}

describe('SEG-13: número que mudou de dono', () => {
  it('a próxima mensagem do número abre contato e conversa novos, com o nome de quem escreve hoje', async () => {
    const { channels, repository, service, receive, open } = await office();
    const before = await open('Marina');
    const other = await receive('m1', 'Rosa', '5521977776666');
    expect((await receive('m2', 'Marina')).conversationId).toBe(before.id);
    await expect(channels.numberChanged(scope, before.id, 'ana')).resolves.toEqual({ conversations: 1, unsentMessages: 0, partiesWithNumber: [] });
    const after = await receive('m3', 'João');
    expect(after.conversationId).not.toBe(before.id);
    expect(repository.contacts.find((item) => item.id === after.contactId)).toMatchObject({ displayName: 'João', externalId: number });
    const [shown] = await service.list(scope);
    expect(shown).toMatchObject({ id: before.id, customerName: 'Marina', status: 'resolved' });
    expect(JSON.stringify(shown!.recipient)).not.toContain(number);
    expect((await open('João')).id).not.toBe(before.id);
    expect((await receive('m4', 'Rosa', '5521977776666')).conversationId).toBe(other.conversationId);
  });

  it('o que esperava na fila para o dono anterior não sai, e a conversa antiga não envia mais nada', async () => {
    const { channels, repository, inbox, open, reply, runQueue, send } = await office();
    const { id: conversationId } = await open('Marina');
    const waiting = await reply(conversationId, 'segue o boleto da Marina');
    await expect(channels.numberChanged(scope, conversationId, 'ana')).resolves.toMatchObject({ unsentMessages: 1 });
    await runQueue();
    const queued = repository.outbox.find((item) => item.messageId === waiting.id)!;
    await expect(repository.loadOutboundDispatch({ scope, id: queued.id, messageId: waiting.id })).resolves.toBeUndefined();
    await expect(reply(conversationId, 'oi')).rejects.toMatchObject({ code: 'INBOX_NUMBER_CHANGED', statusCode: 409 });
    expect(send).not.toHaveBeenCalled();
    const event = inbox.audit.find((item) => item.action === 'conversation.number_changed')!;
    expect(event).toMatchObject({ conversationId, actorId: 'ana', metadata: { conversations: 1, unsent: 1 } });
    expect(JSON.stringify(event)).not.toContain(number);
  });

  it('repetir não muda nada, e conversa que não é de um número de WhatsApp não tem número para mudar', async () => {
    const { channels, receive } = await office();
    const { conversationId } = await receive('m1', 'Marina');
    await channels.numberChanged(scope, conversationId, 'ana');
    await expect(channels.numberChanged(scope, conversationId, 'ana')).rejects.toMatchObject({ code: 'INBOX_NUMBER_CHANGED' });
    const group = await receive('m2', 'Grupo', '120363041234567890@g.us');
    await expect(channels.numberChanged(scope, group.conversationId, 'ana')).rejects.toMatchObject({ code: 'INBOX_NUMBER_REQUIRED' });
    await expect(channels.numberChanged({ ...scope, companyId: 'outra' }, conversationId, 'ana')).rejects.toMatchObject({ code: 'INBOX_NUMBER_REQUIRED' });
  });

  it('o cadastro de quem tinha o número não identifica quem escreve por ele hoje, mesmo que ainda traga o número', async () => {
    const parties = new InMemoryPartiesRepository();
    const marina = await parties.create(undefined, scope, { kind: 'pf', roles: ['customer'], name: 'Marina', phone: '(11) 98877-6655' }, 'dona');
    const find = (former: string[]) => findCustomerByChannelPhone({ parties: { list: (target, query) => parties.list(target, query) }, formerOwners: async () => former }, { scope, actorId: 'dona', access, contactId: number });
    await expect(find([])).resolves.toMatchObject({ name: 'Marina' });
    await expect(find([marina.id])).resolves.toBeNull();
    const joao = await parties.create(undefined, scope, { kind: 'pf', roles: ['customer'], name: 'João', phone: '(11) 98877-6655' }, 'dona');
    await expect(find([])).resolves.toBeNull();
    await expect(find([marina.id])).resolves.toMatchObject({ id: joao.id });
  });

  it('sem conseguir conferir quem já teve o número, a Sofia não identifica ninguém', async () => {
    const parties = new InMemoryPartiesRepository();
    await parties.create(undefined, scope, { kind: 'pf', roles: ['customer'], name: 'Marina', phone: '(11) 98877-6655' }, 'dona');
    await expect(findCustomerByChannelPhone({ parties: { list: (target, query) => parties.list(target, query) }, formerOwners: async () => { throw new Error('banco fora do ar'); } },
      { scope, actorId: 'dona', access, contactId: number })).rejects.toThrow();
  });
});
