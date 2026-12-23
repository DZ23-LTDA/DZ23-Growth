import { describe, expect, it } from 'vitest';
import { addBusinessMinutes, InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';
import { InMemoryOmnichannelRepository } from '../api/src/omnichannel/index.js';
import { clienteEscreveu } from './helpers/cliente-escreveu.js';

const a = { tenantId: 'tenant-a', companyId: 'company-a', actorId: 'owner-a' };
const b = { tenantId: 'tenant-b', companyId: 'company-b', actorId: 'owner-b' };
const now = new Date('2026-09-04T19:00:00.000Z'); // Friday 16:00 Sao Paulo
function setup() {
  const repository = new InMemoryInboxRepository();
  repository.queues.push({ ...a, id: 'queue-a', name: 'Support', routingMode: 'least_loaded', maxConcurrentPerAgent: 2, timezone: 'America/Sao_Paulo', active: true });
  repository.queues.push({ ...b, id: 'queue-b', name: 'Other', routingMode: 'manual', maxConcurrentPerAgent: 10, timezone: 'UTC', active: true });
  repository.members.push({ ...a, id: 'member-a', teamId: 'team-a', queueId: 'queue-a', actorId: 'agent-a', capacity: 1, availability: 'online' });
  repository.teams.push({ ...a, id: 'team-a', queueId: 'queue-a', name: 'Support', active: true });
  const omnichannel = clienteEscreveu(new InMemoryOmnichannelRepository(repository));
  return { repository, omnichannel, service: new InboxService(repository, () => now, omnichannel) };
}

describe('canonical inbox operations', () => {
  it('isolates conversations and audit records across tenants and companies', async () => {
    const { repository, service } = setup();
    const created = await service.create({ ...a, queueId: 'queue-a', customerName: 'Cliente A', channel: 'web_chat' });
    expect(await service.list(a)).toHaveLength(1);
    expect(await service.list(b)).toEqual([]);
    await expect(service.update({ ...b, id: created.id, expectedVersion: 1, status: 'resolved' })).rejects.toMatchObject({ code: 'INBOX_CONVERSATION_NOT_FOUND', statusCode: 404 });
    expect(repository.audit).toHaveLength(1);
    expect(repository.audit[0]).toMatchObject({ tenantId: a.tenantId, companyId: a.companyId, action: 'conversation.created' });
  });

  it('creates and reuses a scoped outbound recipient without losing it on reload', async () => {
    const { omnichannel, service } = setup();
    const first = await service.create({
      ...a, queueId: 'queue-a', customerName: 'Recipient A', channel: 'web_chat',
      recipient: { externalId: 'visitor-a', displayName: 'Recipient A' },
      providerConversationId: 'session-a',
    });
    const replay = await service.create({
      ...a, queueId: 'queue-a', customerName: 'Recipient A', channel: 'web_chat',
      recipient: { externalId: 'visitor-a', displayName: 'Recipient A' },
      providerConversationId: 'session-a',
    });

    expect(replay.id).toBe(first.id);
    expect(omnichannel.contacts).toHaveLength(1);
    expect(omnichannel.conversations).toHaveLength(1);
    await expect(service.list(a)).resolves.toEqual([
      expect.objectContaining({
        id: first.id,
        recipient: { externalId: 'visitor-a', displayName: 'Recipient A' },
        providerConversationId: 'session-a',
      }),
    ]);
    await expect(service.list(b)).resolves.toEqual([]);
    await expect(service.addMessage({
      ...a, conversationId: first.id, body: 'Persisted outbound', direction: 'outbound',
      idempotencyKey: 'recipient-outbound-0001',
    })).resolves.toMatchObject({ deliveryStatus: 'queued' });
    expect(omnichannel.outbox).toHaveLength(1);
  });

  it('auto-assigns only available agents below capacity and rejects manual over-capacity assignment', async () => {
    const { repository, service } = setup();
    const first = await service.create({ ...a, queueId: 'queue-a', customerName: 'One', channel: 'web_chat' });
    expect(first).toMatchObject({ assigneeActorId: 'agent-a', status: 'assigned' });
    const second = await service.create({ ...a, queueId: 'queue-a', customerName: 'Two', channel: 'web_chat' });
    expect(second.assigneeActorId).toBeUndefined();
    await expect(service.update({ ...a, id: second.id, expectedVersion: 1, assigneeActorId: 'agent-a' })).rejects.toMatchObject({ code: 'INBOX_ASSIGNEE_AT_CAPACITY' });
    expect(repository.conversations).toHaveLength(2);
  });

  it('uses compare-and-swap to reject stale writers without losing the winning update', async () => {
    const { service } = setup();
    const created = await service.create({ ...a, queueId: 'queue-a', customerName: 'CAS', channel: 'web_chat' });
    await expect(service.update({ ...a, id: created.id, expectedVersion: 1, priority: 'urgent' })).resolves.toMatchObject({ version: 2, priority: 'urgent' });
    await expect(service.update({ ...a, id: created.id, expectedVersion: 1, status: 'resolved' })).rejects.toMatchObject({ code: 'INBOX_VERSION_CONFLICT', statusCode: 409 });
    expect((await service.list(a))[0]).toMatchObject({ priority: 'urgent', status: 'assigned' });
  });

  it('deduplicates identical message retries and rejects reuse with another payload', async () => {
    const { repository, omnichannel, service } = setup();
    const conversation = await service.create({ ...a, queueId: 'queue-a', customerName: 'Idempotent', channel: 'web_chat' });
    omnichannel.contacts.push({ ...a, id: 'contact-a', channel: 'web_chat', externalId: 'qa@example.invalid', displayName: 'QA' });
    omnichannel.conversations.push({ ...a, id: conversation.id, queueId: 'queue-a', contactId: 'contact-a', channel: 'web_chat', providerConversationId: 'qa@example.invalid' });
    omnichannel.inboundAt.set('contact-a', new Date()); // F7-B1: o cliente escreveu agora.
    const input = { ...a, conversationId: conversation.id, body: 'Resposta segura', direction: 'outbound' as const, idempotencyKey: 'message-request-0001' };
    const first = await service.addMessage(input);
    expect(await service.addMessage(input)).toEqual(first);
    expect(repository.messages).toHaveLength(1);
    expect(omnichannel.outbox).toHaveLength(1);
    expect(omnichannel.outbox[0]).not.toHaveProperty('body');
    await expect(service.addMessage({ ...input, body: 'Payload diferente' })).rejects.toMatchObject({ code: 'INBOX_IDEMPOTENCY_CONFLICT' });
  });

  it('calculates SLA only inside queue timezone business hours and skips holidays/weekends', () => {
    const due = addBusinessMinutes({ start: now, minutes: 120, timezone: 'America/Sao_Paulo', windows: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, opensAt: '09:00', closesAt: '17:00' })), holidays: ['2026-09-07'] });
    expect(due.toISOString()).toBe('2026-09-08T13:00:00.000Z');
  });

  it('validates structured mention ranges and records mentioned actor ids in audit metadata', async () => {
    const { repository, service } = setup();
    const conversation = await service.create({ ...a, queueId: 'queue-a', customerName: 'Mention', channel: 'web_chat' });
    await expect(service.addMessage({ ...a, conversationId: conversation.id, body: '@agent confira', direction: 'internal', idempotencyKey: 'mention-request-0001', mentions: [{ actorId: 'agent-a', offset: 0, length: 6 }] })).resolves.toMatchObject({ mentions: [{ actorId: 'agent-a' }] });
    expect(repository.audit.at(-1)?.metadata).toEqual({ mentionedActorIds: ['agent-a'] });
    await expect(service.addMessage({ ...a, conversationId: conversation.id, body: 'curto', direction: 'internal', idempotencyKey: 'mention-request-0002', mentions: [{ actorId: 'agent-a', offset: 4, length: 8 }] })).rejects.toMatchObject({ code: 'INBOX_MENTION_INVALID' });
  });
});
