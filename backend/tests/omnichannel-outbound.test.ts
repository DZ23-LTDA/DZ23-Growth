import { describe, expect, it, vi } from 'vitest';
import { InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';
import { ChannelProviderRegistry, createOmnichannelOutboxProcessor, InMemoryOmnichannelRepository, OmnichannelOutboxWorker } from '../api/src/omnichannel/index.js';
import { clienteEscreveu } from './helpers/cliente-escreveu.js';

const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
const otherScope = { tenantId: 'tenant-b', companyId: 'company-b' };
const now = new Date('2026-09-09T09:00:00Z');

async function fixture() {
  const inbox = new InMemoryInboxRepository();
  inbox.queues.push({ ...scope, id: 'queue-a', name: 'QA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
  const repository = clienteEscreveu(new InMemoryOmnichannelRepository(inbox));
  const service = new InboxService(inbox, () => now, repository);
  const conversation = await service.create({
    ...scope,
    actorId: 'qa-actor',
    queueId: 'queue-a',
    customerName: 'Controlled QA',
    channel: 'web_chat',
    // F0-B7 (auditoria da B6): o chat web identifica o visitante pela sessão, não por e-mail (canal removido).
    providerConversationId: 'session-controlled-qa',
    recipient: { externalId: 'visitor-controlled-qa', displayName: 'Controlled QA' },
  });
  return { inbox, repository, service, conversation };
}

describe('transactional outbound delivery', () => {
  it('enqueues one scoped effect without copying content or recipient into the outbox', async () => {
    const { inbox, repository, service, conversation } = await fixture();
    const input = { ...scope, actorId: 'qa-actor', conversationId: conversation.id, body: 'controlled fixture', direction: 'outbound' as const, idempotencyKey: 'controlled-outbound-0001' };
    const [first, retry] = await Promise.all([service.addMessage(input), service.addMessage(input)]);
    expect(retry.id).toBe(first.id);
    expect(inbox.messages).toHaveLength(1);
    expect(repository.outbox).toHaveLength(1);
    expect(repository.outbox[0]).toMatchObject({ messageId: first.id, effect: 'outbound_send', status: 'pending' });
    expect(JSON.stringify(repository.outbox[0])).not.toContain('controlled fixture');
    expect(JSON.stringify(repository.outbox[0])).not.toContain('visitor-controlled-qa');
  });

  it('resolves recipients only inside the owning scope', async () => {
    const { repository, service, conversation } = await fixture();
    const message = await service.addMessage({ ...scope, actorId: 'qa-actor', conversationId: conversation.id, body: 'scope test', direction: 'outbound', idempotencyKey: 'controlled-outbound-0002' });
    const outbox = repository.outbox[0]!;
    await expect(repository.loadOutboundDispatch({ scope: otherScope, id: outbox.id, messageId: message.id })).resolves.toBeUndefined();
    await expect(repository.loadOutboundDispatch({ scope, id: outbox.id, messageId: message.id })).resolves.toMatchObject({ channel: 'web_chat', recipient: { externalId: 'visitor-controlled-qa' } });
  });

  it('dispatches end-to-end through a controlled provider with stable correlation and no real contact', async () => {
    const { inbox, repository, service, conversation } = await fixture();
    await service.addMessage({ ...scope, actorId: 'qa-actor', conversationId: conversation.id, body: 'safe E2E fixture', direction: 'outbound', idempotencyKey: 'controlled-outbound-0003' });
    const send = vi.fn(async (input: { idempotencyKey: string }) => ({ providerMessageId: `controlled:${input.idempotencyKey}`, status: 'sent' as const }));
    const providers = new ChannelProviderRegistry();
    providers.register({ channel: 'web_chat', health: async () => ({ state: 'healthy' }), send });
    const worker = new OmnichannelOutboxWorker(repository, createOmnichannelOutboxProcessor(repository, providers, () => now), { workerId: 'controlled-worker', now: () => now });
    await expect(worker.runOnce(scope)).resolves.toMatchObject({ claimed: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].idempotencyKey).toBe(repository.outbox[0]!.correlationId);
    expect(inbox.messages[0]).toMatchObject({ deliveryStatus: 'sent' });
    expect(repository.deliveryEvents).toHaveLength(1);
    expect(repository.outbox[0]).toMatchObject({ status: 'completed' });
  });

  it('keeps provider acceptance distinct from device delivery', async () => {
    const { inbox, repository, service, conversation } = await fixture();
    await service.addMessage({ ...scope, actorId: 'qa-actor', conversationId: conversation.id, body: 'accepted by provider', direction: 'outbound', idempotencyKey: 'controlled-outbound-accepted' });
    const providers = new ChannelProviderRegistry();
    providers.register({ channel: 'web_chat', health: async () => ({ state: 'healthy' }), send: async () => ({ providerMessageId: 'provider-accepted-1', status: 'accepted' }) });
    const worker = new OmnichannelOutboxWorker(repository, createOmnichannelOutboxProcessor(repository, providers, () => now), { workerId: 'accepted-worker', now: () => now });

    await expect(worker.runOnce(scope)).resolves.toMatchObject({ claimed: 1 });
    expect(inbox.messages[0]).toMatchObject({ deliveryStatus: 'accepted' });
    expect(repository.deliveryEvents[0]).toMatchObject({ providerMessageId: 'provider-accepted-1', status: 'accepted' });
  });

  it('a partial correlation failure never resends: the next lease completes as already_sent (F0-D8c)', async () => {
    const { repository, service, conversation } = await fixture();
    await service.addMessage({ ...scope, actorId: 'qa-actor', conversationId: conversation.id, body: 'partial failure', direction: 'outbound', idempotencyKey: 'controlled-outbound-0004' });
    const keys: string[] = [];
    const providers = new ChannelProviderRegistry();
    providers.register({ channel: 'web_chat', health: async () => ({ state: 'healthy' }), send: async (input) => { keys.push(input.idempotencyKey); return { providerMessageId: `controlled:${input.idempotencyKey}`, status: 'sent' }; } });
    const original = repository.recordOutboundDispatch.bind(repository);
    let failOnce = true;
    repository.recordOutboundDispatch = async (input) => failOnce ? (failOnce = false) : original(input);
    let clock = now;
    const worker = new OmnichannelOutboxWorker(repository, createOmnichannelOutboxProcessor(repository, providers, () => clock), { workerId: 'retry-worker', now: () => clock });
    await worker.runOnce(scope);
    // F0-D8c (DEC-52): a linha já tem o id do provedor; a correlação que falhou não reenvia.
    // O worker aguarda o lease vencer e o próximo begin conclui como already_sent.
    clock = new Date(now.getTime() + 3_000);
    await worker.runOnce(scope);
    expect(keys).toHaveLength(1);
    clock = new Date(now.getTime() + 31_000);
    await worker.runOnce(scope);
    expect(keys).toHaveLength(1);
    expect(repository.outbox[0]).toMatchObject({ status: 'completed', attempts: 1 });
    expect(repository.deliveryEvents).toHaveLength(1);
  });
});
