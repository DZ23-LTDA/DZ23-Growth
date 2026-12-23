import { describe, expect, it, vi } from 'vitest';
import { InboxService, InMemoryInboxRepository } from '../api/src/inbox/index.js';
import { InMemoryOmnichannelRepository, OmnichannelOutboxWorker, OmnichannelService } from '../api/src/omnichannel/index.js';
import { clienteEscreveu } from './helpers/cliente-escreveu.js';

const scope = { tenantId: 'tenant-a', companyId: 'company-a' };
const inbound = { providerMessageId: 'provider-1', idempotencyKey: 'idem-1', sender: { externalId: 'contact-1' },
  kind: 'text' as const, body: 'controlled fixture', occurredAt: new Date('2026-09-09T08:00:00Z') };

async function fixture() {
  const repository = new InMemoryOmnichannelRepository();
  await new OmnichannelService(repository).ingest(scope, 'web_chat', 'queue-1', inbound);
  return repository;
}

describe('omnichannel outbox worker', () => {
  it('claims a due effect only once across concurrent workers', async () => {
    const repository = await fixture();
    const processed: string[] = [];
    const options = { leaseMs: 30_000, now: () => new Date('2026-09-09T08:00:01Z') };
    const first = new OmnichannelOutboxWorker(repository, async (record) => { processed.push(record.id); }, { ...options, workerId: 'worker-a' });
    const second = new OmnichannelOutboxWorker(repository, async (record) => { processed.push(record.id); }, { ...options, workerId: 'worker-b' });
    const results = await Promise.all([first.runOnce(scope), second.runOnce(scope)]);
    expect(results.map((value) => value.claimed).sort()).toEqual([0, 1]);
    expect(processed).toHaveLength(1);
    expect(repository.outbox[0]).toMatchObject({ status: 'completed', attempts: 0 });
  });

  it('recovers an expired lease and fences the stale worker completion', async () => {
    const repository = await fixture();
    const original = (await repository.claimOutbox({ scope, workerId: 'dead-worker', limit: 1, leaseMs: 1_000, maxAttempts: 5, now: new Date('2026-09-09T08:00:00Z') }))[0]!;
    const originalLeaseToken = original.leaseToken;
    const recovered = (await repository.claimOutbox({ scope, workerId: 'recovery-worker', limit: 1, leaseMs: 30_000, maxAttempts: 5, now: new Date('2026-09-09T08:00:02Z') }))[0]!;
    expect(recovered.leaseToken).not.toBe(originalLeaseToken);
    await expect(repository.completeOutbox({ scope, id: original.id, leaseToken: originalLeaseToken, now: new Date('2026-09-09T08:00:03Z') })).resolves.toBe(false);
    await expect(repository.completeOutbox({ scope, id: recovered.id, leaseToken: recovered.leaseToken, now: new Date('2026-09-09T08:00:03Z') })).resolves.toBe(true);
  });

  it('retries with a ceiling, sends poison effects to DLQ and emits safe correlation logs', async () => {
    const repository = await fixture();
    const warn = vi.fn(); const logger = { warn };
    let now = new Date('2026-09-09T08:00:01Z');
    // F0-B8: o worker só aceita o máximo suportado (OMNICHANNEL_OUTBOX_MAX_ATTEMPTS = 5).
    const worker = new OmnichannelOutboxWorker(repository, async () => { throw new Error('secret token=must-not-leak'); },
      { workerId: 'worker-a', logger, now: () => now });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await worker.runOnce(scope);
      now = new Date(now.getTime() + 3_600_000);
    }
    expect(repository.outbox[0]).toMatchObject({ status: 'dead_letter', attempts: 5, reasonCode: 'OUTBOX_ERROR' });
    expect(worker.metrics).toMatchObject({ claimed: 5, failed: 5, retried: 4, deadLettered: 1, leaseLost: 0 });
    expect(JSON.stringify(warn.mock.calls)).toContain(repository.outbox[0]!.correlationId);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('must-not-leak');
  });

  it('marks outbound messages failed only when retries reach the dead-letter ceiling', async () => {
    const inbox = new InMemoryInboxRepository();
    inbox.queues.push({ ...scope, id: 'queue-outbound', name: 'QA', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'UTC', active: true });
    const repository = clienteEscreveu(new InMemoryOmnichannelRepository(inbox));
    const service = new InboxService(inbox, () => new Date('2026-09-09T08:00:00Z'), repository);
    const conversation = await service.create({ ...scope, actorId: 'qa-actor', queueId: 'queue-outbound', customerName: 'Controlled QA', channel: 'web_chat', providerConversationId: 'controlled@example.invalid', recipient: { externalId: 'controlled@example.invalid', email: 'controlled@example.invalid' } });
    await service.addMessage({ ...scope, actorId: 'qa-actor', conversationId: conversation.id, body: 'controlled failure', direction: 'outbound', idempotencyKey: 'controlled-outbound-failure-0001' });
    let now = new Date('2026-09-09T08:00:01Z');
    const worker = new OmnichannelOutboxWorker(repository, async () => { throw new Error('provider unavailable'); }, { workerId: 'failure-worker', now: () => now });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await worker.runOnce(scope);
      expect(inbox.messages[0]?.deliveryStatus).toBe('queued');
      now = new Date(now.getTime() + 3_600_000);
    }
    await worker.runOnce(scope);
    expect(inbox.messages[0]?.deliveryStatus).toBe('failed');
    expect(inbox.audit.at(-1)).toMatchObject({ action: 'channel.message.failed', metadata: { deliveryStatus: 'failed', reasonCode: 'OUTBOX_ERROR' } });
  });

  it('does not acknowledge a side effect after its lease expires', async () => {
    const repository = await fixture();
    let now = new Date('2026-09-09T08:00:01Z');
    const worker = new OmnichannelOutboxWorker(repository, async () => { now = new Date('2026-09-09T08:00:03Z'); },
      { workerId: 'slow-worker', leaseMs: 1_000, batchSize: 1, now: () => now });
    await worker.runOnce(scope);
    expect(worker.metrics.leaseLost).toBe(1);
    expect(repository.outbox[0]!.status).toBe('processing');
  });

  it('passes a stable idempotency key to the side-effect processor', async () => {
    const repository = await fixture(); let seen: string | undefined;
    const worker = new OmnichannelOutboxWorker(repository, async (_record, context) => { seen = context.idempotencyKey; },
      { workerId: 'worker-a', now: () => new Date('2026-09-09T08:00:01Z') });
    await worker.runOnce(scope);
    expect(seen).toBe(repository.outbox[0]!.correlationId);
  });

  it('counts abandoned leases and moves repeatedly crashing work to DLQ', async () => {
    const repository = await fixture();
    await repository.claimOutbox({ scope, workerId: 'crash-1', limit: 1, leaseMs: 1_000, maxAttempts: 2, now: new Date('2026-09-09T08:00:00Z') });
    const recovered = await repository.claimOutbox({ scope, workerId: 'crash-2', limit: 1, leaseMs: 1_000, maxAttempts: 2, now: new Date('2026-09-09T08:00:02Z') });
    expect(recovered).toHaveLength(1);
    const exhausted = await repository.claimOutbox({ scope, workerId: 'crash-3', limit: 1, leaseMs: 1_000, maxAttempts: 2, now: new Date('2026-09-09T08:00:04Z') });
    expect(exhausted).toHaveLength(0);
    expect(repository.outbox[0]).toMatchObject({ status: 'dead_letter', attempts: 2, reasonCode: 'OUTBOX_LEASE_EXHAUSTED' });
  });

  it('rejects unsafe worker limits at construction', () => {
    const repository = new InMemoryOmnichannelRepository();
    expect(() => new OmnichannelOutboxWorker(repository, async () => undefined, { workerId: '', leaseMs: 30_000 })).toThrow('OUTBOX_WORKER_ID_REQUIRED');
    expect(() => new OmnichannelOutboxWorker(repository, async () => undefined, { workerId: 'w', leaseMs: 0 })).toThrow('OUTBOX_LEASE_INVALID');
    expect(() => new OmnichannelOutboxWorker(repository, async () => undefined, { workerId: 'w', maxAttempts: 101 })).toThrow('OUTBOX_MAX_ATTEMPTS_INVALID');
    expect(() => new OmnichannelOutboxWorker(repository, async () => undefined, { workerId: 'w', maxAttempts: 2 })).toThrow('OUTBOX_MAX_ATTEMPTS_INVALID');
  });
});
