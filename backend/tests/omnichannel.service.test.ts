import { describe, expect, it } from 'vitest';
import { ChannelProviderRegistry, InMemoryOmnichannelRepository, OmnichannelError, OmnichannelService } from '../api/src/omnichannel/index.js';
import type { ChannelProvider } from '../api/src/omnichannel/index.js';

const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
const inbound = {
  providerMessageId: 'wamid.1', idempotencyKey: 'meta:wamid.1',
  sender: { externalId: '5511999999999', displayName: 'Cliente' },
  kind: 'text' as const, body: 'Olá', occurredAt: new Date('2026-09-09T07:00:00Z'),
};

describe('canonical omnichannel service', () => {
  it('correlates contact, conversation and message and deduplicates provider retries', async () => {
    const repository = new InMemoryOmnichannelRepository();
    let sequence = 0;
    const service = new OmnichannelService(repository, undefined, () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`);
    const first = await service.ingest(scope, 'meta_whatsapp', 'queue-1', inbound);
    const retry = await service.ingest(scope, 'meta_whatsapp', 'queue-1', inbound);
    expect(first).toMatchObject({ duplicate: false });
    expect(retry).toEqual({ duplicate: true, contactId: first.contactId, conversationId: first.conversationId, messageId: first.messageId });
    expect(repository.contacts).toHaveLength(1);
    expect(repository.conversations).toHaveLength(1);
    expect(repository.messages).toHaveLength(1);
    expect(repository.outbox).toHaveLength(1);
  });

  it('does not deduplicate the same provider identifier across tenant boundaries', async () => {
    const repository = new InMemoryOmnichannelRepository();
    const service = new OmnichannelService(repository);
    await service.ingest(scope, 'meta_whatsapp', 'queue-1', inbound);
    await expect(service.ingest({ tenantId: 'tenant-b', companyId: 'company-b' }, 'meta_whatsapp', 'queue-2', inbound))
      .resolves.toMatchObject({ duplicate: false });
    expect(repository.messages).toHaveLength(2);
  });

  it('tracks delivery only inside the owning scope', async () => {
    const repository = new InMemoryOmnichannelRepository();
    const service = new OmnichannelService(repository);
    await service.ingest(scope, 'evolution', 'queue-1', inbound);
    await expect(service.recordDelivery({ tenantId: 'tenant-x', companyId: 'company-x' }, 'evolution', 'wamid.1', 'delivered'))
      .rejects.toMatchObject({ code: 'CHANNEL_MESSAGE_NOT_FOUND', statusCode: 404 });
    await expect(service.recordDelivery(scope, 'meta_whatsapp', 'wamid.1', 'delivered'))
      .rejects.toMatchObject({ code: 'CHANNEL_MESSAGE_NOT_FOUND', statusCode: 404 });
    await expect(service.recordDelivery(scope, 'meta_whatsapp', 'wamid.1', 'delivered'))
      .rejects.toMatchObject({ code: 'CHANNEL_MESSAGE_NOT_FOUND', statusCode: 404 });
    await expect(service.recordDelivery(scope, 'evolution', 'wamid.1', 'delivered')).resolves.toEqual({ changed: true });
  });

  // F0-G (B2): failOutbox (sem lease, sem dispatch_token, sem conferir status) saiu. Falha de
  // envio só passa por failClaimedOutbox, com o lease vivo (omnichannel-outbox-worker/d8e/d8f).
  it('has no unleased failOutbox path left on the service or the repositories', () => {
    const repository = new InMemoryOmnichannelRepository();
    const service = new OmnichannelService(repository);
    expect('failOutbox' in service).toBe(false);
    expect('failOutbox' in repository).toBe(false);
    expect(typeof repository.failClaimedOutbox).toBe('function');
  });

  it('rejects oversized media before persistence', async () => {
    const repository = new InMemoryOmnichannelRepository();
    const service = new OmnichannelService(repository);
    await expect(service.ingest(scope, 'web_chat', 'queue-1', { ...inbound, media: { sizeBytes: 25 * 1024 * 1024 + 1 } }))
      .rejects.toMatchObject({ code: 'CHANNEL_MEDIA_TOO_LARGE', statusCode: 413 });
    expect(repository.messages).toHaveLength(0);
  });
});

describe('channel provider registry health', () => {
  it('reports absent integrations honestly and operational providers independently', async () => {
    const registry = new ChannelProviderRegistry();
    const provider: ChannelProvider = {
      channel: 'web_chat',
      health: async () => ({ state: 'healthy', lastEventAt: new Date('2026-09-09T07:00:00Z') }),
      send: async () => ({ providerMessageId: 'web-1', status: 'accepted' }),
    };
    registry.register(provider);
    await expect(registry.health(scope, ['web_chat', 'meta_whatsapp'])).resolves.toEqual([
      { channel: 'web_chat', state: 'healthy', lastEventAt: new Date('2026-09-09T07:00:00Z') },
      { channel: 'meta_whatsapp', state: 'never_configured', reasonCode: 'BLOCKED_EXTERNAL' },
    ]);
    expect(() => registry.require('slack' as never)).toThrowError(OmnichannelError);
  });
});
