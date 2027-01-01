import { randomUUID } from 'node:crypto';
import type { InboxScope } from '../inbox/index.js';
import type { OmnichannelRepository } from './omnichannel.repository.js';
import { OmnichannelError } from './omnichannel.types.js';
import type { ChannelDeliveryStatus, ChannelInboundMessage, ChannelKind, ChannelProvider, OmnichannelIngestResult } from './omnichannel.types.js';

export class ChannelProviderRegistry {
  private readonly providers = new Map<ChannelKind, ChannelProvider>();

  register(provider: ChannelProvider): void {
    if (this.providers.has(provider.channel)) throw new OmnichannelError('CHANNEL_PROVIDER_DUPLICATE', `Provider already registered for ${provider.channel}.`, 409);
    this.providers.set(provider.channel, provider);
  }

  require(channel: ChannelKind): ChannelProvider {
    const provider = this.providers.get(channel);
    if (!provider) throw new OmnichannelError('CHANNEL_PROVIDER_BLOCKED_EXTERNAL', `${channel} has no operational provider.`, 503);
    return provider;
  }

  async health(scope: InboxScope, channels: readonly ChannelKind[]) {
    return Promise.all(channels.map(async (channel) => {
      const provider = this.providers.get(channel);
      return provider
        ? { channel, ...(await provider.health(scope)) }
        : { channel, state: 'never_configured' as const, reasonCode: 'BLOCKED_EXTERNAL' };
    }));
  }
}

export class OmnichannelService {
  constructor(
    private readonly repository: OmnichannelRepository,
    readonly providers = new ChannelProviderRegistry(),
    private readonly ids: () => string = randomUUID,
  ) {}

  async ingest(scope: InboxScope, channel: ChannelKind, queueId: string, message: ChannelInboundMessage): Promise<OmnichannelIngestResult> {
    validateScope(scope);
    if (!queueId) throw new OmnichannelError('CHANNEL_QUEUE_REQUIRED', 'A canonical Inbox queue is required.', 400);
    validateInbound(message);
    const result = await this.repository.ingest({
      scope, channel, queueId, message,
      contactId: this.ids(), conversationId: this.ids(), canonicalMessageId: this.ids(), outboxId: this.ids(),
    });
    return {
      duplicate: result.duplicate, contactId: result.contact.id,
      conversationId: result.conversation.id, messageId: result.message.id,
      ...(result.outbox ? { outboxId: result.outbox.id } : {}),
    };
  }

  /** A equipe disse que o número da conversa mudou de dono: o histórico fica separado de quem usa o número hoje. */
  async numberChanged(scope: InboxScope, conversationId: string, actorId: string) {
    validateScope(scope);
    return this.repository.numberChanged({ scope, conversationId, actorId, now: new Date() });
  }

  async undoNumberChange(scope: InboxScope, conversationId: string, actorId: string) {
    validateScope(scope);
    return this.repository.undoNumberChange({ scope, conversationId, actorId, now: new Date() });
  }

  async listNumberChanges(scope: InboxScope) {
    validateScope(scope);
    return this.repository.listNumberChanges({ scope, now: new Date() });
  }

  async recordDelivery(scope: InboxScope, channel: ChannelKind, providerMessageId: string, status: ChannelDeliveryStatus, occurredAt = new Date()) {
    validateScope(scope);
    if (!providerMessageId) throw new OmnichannelError('CHANNEL_PROVIDER_MESSAGE_ID_REQUIRED', 'Provider message id is required.', 400);
    const changed = await this.repository.updateDelivery({ scope, channel, providerMessageId, status, occurredAt });
    if (!changed) throw new OmnichannelError('CHANNEL_MESSAGE_NOT_FOUND', 'Canonical message was not found.', 404);
    return { changed: true };
  }
}

function validateScope(scope: InboxScope) {
  if (!scope.tenantId || !scope.companyId) throw new OmnichannelError('CHANNEL_SCOPE_REQUIRED', 'Tenant and company scope are required.', 400);
}

function validateInbound(message: ChannelInboundMessage) {
  if (!message.providerMessageId || !message.idempotencyKey || !message.sender.externalId)
    throw new OmnichannelError('CHANNEL_MESSAGE_INVALID', 'Provider id, idempotency key and sender are required.', 400);
  if (message.body.length > 100_000) throw new OmnichannelError('CHANNEL_MESSAGE_TOO_LARGE', 'Message body is too large.', 413);
  if (message.media?.sizeBytes !== undefined && (message.media.sizeBytes < 0 || message.media.sizeBytes > 25 * 1024 * 1024))
    throw new OmnichannelError('CHANNEL_MEDIA_TOO_LARGE', 'Channel media exceeds the 25 MiB limit.', 413);
}
