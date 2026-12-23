import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { withAuditTriggersDisabled } from './helpers/audit-fixture-cleanup.js';
import { buildTestApp } from './helpers/app.js';
import { clienteEscreveuNoBanco } from './helpers/cliente-escreveu.js';
import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { DrizzleOmnichannelRepository } from '../api/src/omnichannel/index.js';

import type { PoolClient } from 'pg';

/*
 * F0-D8d item 2: reenvio manual no máximo uma vez por mensagem original, no banco real. A
 * coluna inbox_messages.resend_of_message_id tem índice único por empresa: dois reenvios
 * simultâneos com chaves diferentes criam UMA mensagem nova (o outro recebe 409).
 *
 * RLS_DATABASE_INTEGRATION_URL             papel da aplicação
 * RLS_MIGRATION_DATABASE_INTEGRATION_URL   migrador (preparo e limpeza)
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const a = { tenantId: `omni-resend-tenant-a-${run}`, companyId: `omni-resend-company-a-${run}`, actorId: 'omni-resend-a' };
const b = { tenantId: `omni-resend-tenant-b-${run}`, companyId: `omni-resend-company-b-${run}`, actorId: 'omni-resend-b' };
const insertResend = `INSERT INTO inbox_messages (tenant_id, company_id, id, conversation_id, direction, kind, body, delivery_status, idempotency_key, resend_of_message_id)
  VALUES ($1, $2, gen_random_uuid(), $3, 'outbound', 'text', 'x', 'queued', $4, $5)`;

describeWithDatabase('reenvio manual uma vez por original no banco real (F0-D8d)', () => {
  const migrator = new Pool({ connectionString: migrationUrl, max: 2 });
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let service: InboxService;
  const conversations: Record<string, string> = {};

  async function uncertain(scope: typeof a, label: string) {
    const queue = await service.createQueue({ ...scope, name: `Reenvio ${label} ${run}`, routingMode: 'manual', maxConcurrentPerAgent: 2, timezone: 'UTC', active: true });
    const conversation = await service.create({
      ...scope, queueId: queue.id, customerName: 'Contato controlado', channel: 'web_chat',
      providerConversationId: `resend-${label}-${run}@example.invalid`, recipient: { externalId: `resend-${label}-${run}@example.invalid` },
    });
    conversations[label] = conversation.id;
    await clienteEscreveuNoBanco(migrator, scope, conversation.id); // F7-B1: sem mensagem do cliente a política recusa.
    const message = await service.addMessage({ ...scope, conversationId: conversation.id, body: `conteudo-${label}`, direction: 'outbound', idempotencyKey: `resend-orig-${label}-${run}`,
      mentions: [{ actorId: 'ana', offset: 0, length: 8 }] });
    await scoped(scope, (client) => client.query("UPDATE inbox_messages SET delivery_status = 'uncertain' WHERE id = $1", [message.id]));
    return message;
  }

  async function scoped<T>(scope: { tenantId: string; companyId: string }, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await migrator.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    context = await buildTestApp({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' });
    service = new InboxService(new DrizzleInboxRepository(context.database), undefined, new DrizzleOmnichannelRepository(context.database));
  });

  afterAll(async () => {
    try {
      for (const scope of [a, b]) {
        const client = await migrator.connect();
        let committed = false;
        try {
          await client.query('BEGIN');
          await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
          await client.query('DELETE FROM inbox_channel_outbox WHERE tenant_id = $1', [scope.tenantId]);
          await client.query('DELETE FROM inbox_messages WHERE tenant_id = $1 AND resend_of_message_id IS NOT NULL', [scope.tenantId]);
          await client.query('DELETE FROM inbox_messages WHERE tenant_id = $1', [scope.tenantId]);
          await withAuditTriggersDisabled(client, () => client.query('DELETE FROM inbox_audit_events WHERE tenant_id = $1', [scope.tenantId]));
          await client.query('DELETE FROM inbox_conversations WHERE tenant_id = $1', [scope.tenantId]);
          await client.query('DELETE FROM inbox_contacts WHERE tenant_id = $1', [scope.tenantId]);
          await client.query('DELETE FROM inbox_queues WHERE tenant_id = $1', [scope.tenantId]);
          await client.query('COMMIT');
          committed = true;
        } finally {
          if (!committed) await client.query('ROLLBACK').catch(() => undefined);
          client.release();
        }
      }
    } finally {
      // F0-B7 (auditoria Qwen da D8f): conexões e app fecham mesmo se a limpeza falhar.
      await Promise.allSettled([context?.close(), migrator.end()]);
    }
  });

  it('dois reenvios simultâneos com chaves diferentes: uma mensagem nova, o outro 409; menções preservadas', async () => {
    const original = await uncertain(a, 'race');
    const resend = (key: string) => service.resendUncertainMessage({ ...a, conversationId: conversations.race!, messageId: original.id, idempotencyKey: key });
    const results = await Promise.allSettled([resend(`resend-race-1-${run}`), resend(`resend-race-2-${run}`)]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { code: 'INBOX_MESSAGE_ALREADY_RESENT', statusCode: 409 } });
    const rows = await scoped(a, async (client) => (await client.query<{ id: string; mentions: unknown; idempotency_key: string }>(
      'SELECT id, mentions, idempotency_key FROM inbox_messages WHERE resend_of_message_id = $1', [original.id])).rows);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.mentions).toEqual([{ actorId: 'ana', offset: 0, length: 8 }]);
    const created = (fulfilled[0] as PromiseFulfilledResult<{ id: string; resendOfMessageId?: string }>).value;
    expect(created).toMatchObject({ id: rows[0]!.id, resendOfMessageId: original.id });
    // Replay da chave vencedora: a mesma mensagem, sem nova linha na fila.
    await expect(resend(rows[0]!.idempotency_key)).resolves.toMatchObject({ id: created.id });
    const outbox = await scoped(a, async (client) => (await client.query('SELECT 1 FROM inbox_channel_outbox WHERE message_id = $1', [created.id])).rowCount);
    expect(outbox).toBe(1);
  });

  it('o banco recusa um segundo reenvio da mesma original e uma ligação para outra empresa', async () => {
    const original = await uncertain(b, 'db');
    const first = await service.resendUncertainMessage({ ...b, conversationId: conversations.db!, messageId: original.id, idempotencyKey: `resend-db-1-${run}` });
    expect(first.resendOfMessageId).toBe(original.id);
    await expect(scoped(b, (client) => client.query(insertResend, [b.tenantId, b.companyId, conversations.db, `resend-db-2-${run}`, original.id])))
      .rejects.toMatchObject({ code: '23505' });
    await expect(scoped(a, (client) => client.query(insertResend, [a.tenantId, a.companyId, conversations.race, `resend-db-3-${run}`, original.id])))
      .rejects.toMatchObject({ code: '23503' });
  });
});
