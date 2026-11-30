import { describe, expect, it } from 'vitest';
import { InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';
import { InMemoryOmnichannelRepository } from '../api/src/omnichannel/index.js';

const scope = { tenantId: 'tenant-a', companyId: 'company-a', actorId: 'owner-a' };

class CountingInboxRepository extends InMemoryInboxRepository {
  singleMessageLoads = 0;
  bulkMessageLoads = 0;

  override async listMessages(...args: Parameters<InMemoryInboxRepository['listMessages']>) {
    this.singleMessageLoads += 1;
    return super.listMessages(...args);
  }

  override async listMessagesByConversationIds(...args: Parameters<InMemoryInboxRepository['listMessagesByConversationIds']>) {
    this.bulkMessageLoads += 1;
    return super.listMessagesByConversationIds(...args);
  }
}

class CountingOmnichannelRepository extends InMemoryOmnichannelRepository {
  singleRecipientLoads = 0;
  bulkRecipientLoads = 0;

  override async findConversationRecipient(...args: Parameters<InMemoryOmnichannelRepository['findConversationRecipient']>) {
    this.singleRecipientLoads += 1;
    return super.findConversationRecipient(...args);
  }

  override async findConversationRecipients(...args: Parameters<InMemoryOmnichannelRepository['findConversationRecipients']>) {
    this.bulkRecipientLoads += 1;
    return super.findConversationRecipients(...args);
  }
}

describe('inbox list performance contract', () => {
  it('loads message and recipient data in bulk instead of one query per conversation', async () => {
    const repository = new CountingInboxRepository();
    const omnichannel = new CountingOmnichannelRepository(repository);
    const service = new InboxService(repository, undefined, omnichannel);
    repository.queues.push({
      ...scope,
      id: 'queue-a',
      name: 'Support',
      routingMode: 'manual',
      maxConcurrentPerAgent: 10,
      timezone: 'UTC',
      active: true,
    });

    for (const customerName of ['One', 'Two', 'Three']) {
      await service.create({ ...scope, queueId: 'queue-a', customerName, channel: 'web_chat' });
    }

    repository.singleMessageLoads = 0;
    repository.bulkMessageLoads = 0;
    omnichannel.singleRecipientLoads = 0;
    omnichannel.bulkRecipientLoads = 0;

    const listed = await service.list(scope);

    expect(listed).toHaveLength(3);
    expect(listed.every((conversation) => conversation.messages.length === 0)).toBe(true);
    expect(repository.singleMessageLoads).toBe(0);
    expect(repository.bulkMessageLoads).toBe(1);
    expect(omnichannel.singleRecipientLoads).toBe(0);
    expect(omnichannel.bulkRecipientLoads).toBe(1);
  });
});
