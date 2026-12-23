import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { withAuditTriggersDisabled } from './helpers/audit-fixture-cleanup.js';
import { buildTestApp } from './helpers/app.js';
import { clienteEscreveuNoBanco } from './helpers/cliente-escreveu.js';
import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { DrizzleOmnichannelRepository } from '../api/src/omnichannel/index.js';

const databaseUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const schedulerDatabaseUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);
const a = { tenantId: 'inbox-rls-tenant-a', companyId: 'inbox-rls-company-a', actorId: 'rls-a' };
const b = { tenantId: 'inbox-rls-tenant-b', companyId: 'inbox-rls-company-b', actorId: 'rls-b' };

describeWithDatabase('PostgreSQL Inbox RLS and concurrency', () => {
  it('proves forced isolation, atomic CAS and concurrent idempotency', async () => {
    const context = await buildTestApp({ DATABASE_URL: databaseUrl, DATABASE_SCHEDULER_URL: schedulerDatabaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' });
    const repository = new DrizzleInboxRepository(context.database);
    const omnichannel = new DrizzleOmnichannelRepository(context.database);
    const service = new InboxService(repository, undefined, omnichannel);
    const queueId = randomUUID();
    try {
      await repository.createQueue({ ...a, id: queueId, name: `RLS ${queueId}`, routingMode: 'manual', maxConcurrentPerAgent: 2, timezone: 'UTC', active: true }, audit('queue.created'));
      const conversation = await service.create({
        ...a,
        queueId,
        customerName: 'Concurrent',
        channel: 'web_chat',
        providerConversationId: 'controlled-rls-session',
        recipient: { externalId: 'controlled-rls-recipient', displayName: 'Controlled' },
      });
      expect(conversation).toMatchObject({
        recipient: { externalId: 'controlled-rls-recipient', displayName: 'Controlled' },
        providerConversationId: 'controlled-rls-session',
      });
      expect(await service.list(b)).toEqual([]);
      const unscoped = await context.database.getClient().execute(sql`SELECT id FROM inbox_conversations WHERE id = ${conversation.id}::uuid`);
      expect(unscoped.rows).toEqual([]);
      await expect(context.database.withTenantScope(a, (tx) => tx.execute(sql`INSERT INTO inbox_labels(id, tenant_id, company_id, name, color) VALUES (${randomUUID()}::uuid, ${b.tenantId}, ${b.companyId}, 'cross', '#000000')`))).rejects.toMatchObject({ cause: { code: '42501' } });

      const writes = await Promise.allSettled([
        service.update({ ...a, id: conversation.id, expectedVersion: 1, priority: 'urgent' }),
        service.update({ ...a, id: conversation.id, expectedVersion: 1, status: 'resolved' }),
      ]);
      expect(writes.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
      expect(writes.filter((item) => item.status === 'rejected')).toHaveLength(1);

      const message = { ...a, conversationId: conversation.id, body: 'once', direction: 'internal' as const, idempotencyKey: `concurrent-${randomUUID()}` };
      const [first, second] = await Promise.all([service.addMessage(message), service.addMessage(message)]);
      expect(second.id).toBe(first.id);
      expect((await repository.listMessages(a, conversation.id)).filter((item) => item.idempotencyKey === message.idempotencyKey)).toHaveLength(1);
      const conflictKey = `conflict-${randomUUID()}`;
      const conflicts = await Promise.allSettled([service.addMessage({ ...message, body: 'alpha', idempotencyKey: conflictKey }), service.addMessage({ ...message, body: 'beta', idempotencyKey: conflictKey })]);
      const conflictStatuses = conflicts.map((item) => item.status).sort();
      expect(conflictStatuses, conflicts.map((item) => item.status === 'rejected' ? String(item.reason) : 'fulfilled').join(' | ')).toEqual(['fulfilled', 'rejected']);

      const customer = new Pool({ connectionString: migrationDatabaseUrl });
      await clienteEscreveuNoBanco(customer, a, conversation.id).finally(() => customer.end()); // F7-B1
      const outbound = { ...a, conversationId: conversation.id, body: 'controlled outbound', direction: 'outbound' as const, idempotencyKey: `outbound-${randomUUID()}` };
      const outboundWrites = await Promise.all([service.addMessage(outbound), service.addMessage(outbound)]);
      expect(outboundWrites[1]!.id).toBe(outboundWrites[0]!.id);
      const effects = await context.database.withTenantScope(a, (tx) => tx.execute(sql`SELECT id, message_id, effect, status FROM inbox_channel_outbox WHERE message_id = ${outboundWrites[0]!.id}::uuid`));
      expect(effects.rows).toHaveLength(1);
      expect(effects.rows[0]).toMatchObject({ effect: 'outbound_send', status: 'pending' });
      await expect(omnichannel.loadOutboundDispatch({ scope: b, id: String(effects.rows[0]!.id), messageId: outboundWrites[0]!.id })).resolves.toBeUndefined();

      const policies = await context.database.getClient().execute(sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'inbox_conversations'`);
      expect(policies.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    } finally {
      const migrationPool = new Pool({ connectionString: migrationDatabaseUrl });
      const migrationClient = await migrationPool.connect();
      let cleanupCommitted = false;
      try {
        await migrationClient.query('BEGIN');
        await migrationClient.query("SELECT set_config('dz23.tenant_id', $1, true)", [a.tenantId]);
        await migrationClient.query("SELECT set_config('dz23.company_id', $1, true)", [a.companyId]);
        await migrationClient.query('DELETE FROM inbox_channel_outbox WHERE message_id IN (SELECT id FROM inbox_messages WHERE conversation_id IN (SELECT id FROM inbox_conversations WHERE queue_id = $1::uuid))', [queueId]);
        await migrationClient.query('DELETE FROM inbox_messages WHERE conversation_id IN (SELECT id FROM inbox_conversations WHERE queue_id = $1::uuid)', [queueId]);
        // inbox_audit_events é append-only (F0-C4): só a limpeza de fixture, como dono, desliga o gatilho.
        await withAuditTriggersDisabled(migrationClient, () => migrationClient.query("DELETE FROM inbox_audit_events WHERE conversation_id IN (SELECT id FROM inbox_conversations WHERE queue_id = $1::uuid) OR metadata->>'queueId' = $2", [queueId, queueId]));
        await migrationClient.query('DELETE FROM inbox_conversations WHERE queue_id = $1::uuid', [queueId]);
        await migrationClient.query("DELETE FROM inbox_contacts WHERE external_id = 'controlled-rls-recipient'");
        await migrationClient.query('DELETE FROM inbox_queues WHERE id = $1::uuid', [queueId]);
        await migrationClient.query('COMMIT');
        cleanupCommitted = true;
      } finally {
        if (!cleanupCommitted) await migrationClient.query('ROLLBACK').catch(() => undefined);
        migrationClient.release();
        await migrationPool.end();
      }
      await context.close();
    }
  });
});

function audit(action: string) { return { ...a, id: randomUUID(), action, metadata: {}, createdAt: new Date() }; }
