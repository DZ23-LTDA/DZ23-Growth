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
 * F0-D8e item 2, no banco real: lease esgotado de um envio que JÁ tem provider_message_id
 * conclui como enviado (completed), sem reenviar e sem dead_letter OUTBOX_LEASE_EXHAUSTED.
 * Cobre a função do worker (claim_omnichannel_outbox, migração 20261128210000) e o
 * claimOutbox do Drizzle (modo api). Sem id do provedor, o comportamento da D8c continua.
 *
 * RLS_DATABASE_INTEGRATION_URL                     papel da aplicação
 * RLS_MIGRATION_DATABASE_INTEGRATION_URL           migrador (consulta e limpeza)
 * RLS_OMNICHANNEL_WORKER_DATABASE_INTEGRATION_URL  dz23_omnichannel_worker
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const workerUrl = process.env.RLS_OMNICHANNEL_WORKER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_OMNICHANNEL_WORKER_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const scopeOf = (label: string) => ({ tenantId: `omni-exh-sent-tenant-${label}-${run}`, companyId: `omni-exh-sent-company-${label}-${run}`, actorId: `omni-exh-sent-${label}` });
const scopes = { worker: scopeOf('worker'), drizzle: scopeOf('drizzle'), webhook: scopeOf('webhook'), live: scopeOf('live') };
type Scope = { tenantId: string; companyId: string };
type ClaimRow = { id: string; lease_token: string; message_id: string; attempts: number };
const effects = ['inbound_received', 'outbound_send'];

describeWithDatabase('lease esgotado com provider_message_id conclui como enviado no banco real (F0-D8e item 2)', () => {
  const worker = new Pool({ connectionString: workerUrl, max: 2 });
  const app = new Pool({ connectionString: appUrl, max: 2 });
  const migrator = new Pool({ connectionString: migrationUrl, max: 2 });
  let context: Awaited<ReturnType<typeof buildTestApp>>;

  async function outbound(scope: Scope & { actorId: string }, label: string): Promise<string> {
    const inbox = new DrizzleInboxRepository(context.database);
    const service = new InboxService(inbox, undefined, new DrizzleOmnichannelRepository(context.database));
    const queue = await service.createQueue({ ...scope, name: `Esgotado ${label} ${run}`, routingMode: 'manual', maxConcurrentPerAgent: 2, timezone: 'UTC', active: true });
    const conversation = await service.create({
      ...scope, queueId: queue.id, customerName: 'Contato controlado', channel: 'web_chat',
      providerConversationId: `exh-${label}-${run}@example.invalid`, recipient: { externalId: `exh-${label}-${run}@example.invalid` },
    });
    await clienteEscreveuNoBanco(migrator, scope, conversation.id); // F7-B1: sem mensagem do cliente a política recusa.
    return (await service.addMessage({ ...scope, conversationId: conversation.id, body: `conteudo-${label}`, direction: 'outbound', idempotencyKey: `exh-sent-${label}-${run}` })).id;
  }

  beforeAll(async () => {
    context = await buildTestApp({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' });
  });

  afterAll(async () => {
    try {
      for (const scope of Object.values(scopes)) {
        const client = await migrator.connect();
        let committed = false;
        try {
          await client.query('BEGIN');
          await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
          await client.query('DELETE FROM inbox_channel_outbox WHERE tenant_id = $1', [scope.tenantId]);
          await client.query('DELETE FROM inbox_channel_delivery_events WHERE tenant_id = $1', [scope.tenantId]);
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
      await Promise.allSettled([context?.close(), worker.end(), app.end(), migrator.end()]);
    }
  });

  async function scoped<T>(pool: Pool, scope: Scope, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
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

  const row = (scope: Scope, messageId: string) => scoped(migrator, scope, async (client) => (await client.query<{
    status: string; attempts: number; reason_code: string | null; provider_message_id: string | null; dispatch_token: string | null; lease_token: string | null; completed_at: Date | null;
  }>('SELECT status, attempts, reason_code, provider_message_id, dispatch_token, lease_token, completed_at FROM inbox_channel_outbox WHERE message_id = $1', [messageId])).rows[0]!);
  const message = (scope: Scope, messageId: string) => scoped(migrator, scope, async (client) => (await client.query<{ delivery_status: string; provider_message_id: string | null }>(
    'SELECT delivery_status, provider_message_id FROM inbox_messages WHERE id = $1', [messageId])).rows[0]!);
  const audits = (scope: Scope) => scoped(migrator, scope, async (client) => (await client.query<{ action: string; metadata: Record<string, unknown> }>(
    "SELECT action, metadata FROM inbox_audit_events WHERE tenant_id = $1 AND action LIKE 'channel.message.%' ORDER BY created_at", [scope.tenantId])).rows);
  const claim = (scope: Scope) => scoped(worker, scope, async (client) => (await client.query<ClaimRow>(
    'SELECT * FROM public.claim_omnichannel_outbox($1::integer, $2::integer, $3::text[])', [10, 30_000, effects])).rows);
  const begin = (id: string, token: string) => app.query<{ outcome: string }>('SELECT * FROM public.begin_omnichannel_outbox_dispatch($1::uuid, $2::uuid)', [id, token]);
  const finish = (id: string, token: string, providerMessageId: string) => app.query('SELECT public.finish_omnichannel_outbox_dispatch($1::uuid, $2::uuid, $3::text)', [id, token, providerMessageId]);
  /** Lease vencido na última tentativa (como um worker que caiu depois do finish). */
  const exhaust = (id: string) => migrator.query("UPDATE inbox_channel_outbox SET attempts = 4, lease_expires_at = now() - interval '1 second' WHERE id = $1", [id]);

  async function sentThenWorkerDied(scope: Scope & { actorId: string }, label: string, providerMessageId: string) {
    const messageId = await outbound(scope, label);
    const [lease] = await claim(scope);
    expect(lease!.message_id).toBe(messageId);
    expect((await begin(lease!.id, lease!.lease_token)).rows[0]).toMatchObject({ outcome: 'dispatch' });
    await finish(lease!.id, lease!.lease_token, providerMessageId);
    await exhaust(lease!.id);
    return { messageId, outboxId: lease!.id };
  }

  it('função do worker: conclui como enviado, correlaciona a mensagem e não devolve a linha', async () => {
    const scope = scopes.worker;
    const { messageId } = await sentThenWorkerDied(scope, 'worker', `wamid.exh-worker-${run}`);
    expect(await claim(scope)).toEqual([]);
    const outbox = await row(scope, messageId);
    expect(outbox).toMatchObject({ status: 'completed', attempts: 5, reason_code: null, provider_message_id: `wamid.exh-worker-${run}`, dispatch_token: null, lease_token: null });
    expect(outbox.completed_at).toBeInstanceOf(Date);
    expect(await message(scope, messageId)).toEqual({ delivery_status: 'accepted', provider_message_id: `wamid.exh-worker-${run}` });
    const events = await audits(scope);
    expect(events.map((item) => item.action)).toEqual(['channel.message.dispatched']);
    expect(events[0]!.metadata).toMatchObject({ status: 'accepted', cause: 'OUTBOX_LEASE_EXHAUSTED', channel: 'web_chat' });
    expect(JSON.stringify(events)).not.toContain(`wamid.exh-worker-${run}`);
    // Nada reabre: claims seguintes não devolvem a linha concluída.
    expect(await claim(scope)).toEqual([]);
    expect((await row(scope, messageId)).status).toBe('completed');
  });

  it('webhook já correlacionou (status delivered): conclui a linha sem rebaixar a mensagem nem auditar de novo', async () => {
    const scope = scopes.webhook;
    const providerMessageId = `wamid.exh-webhook-${run}`;
    const messageId = await outbound(scope, 'webhook');
    const [lease] = await claim(scope);
    await begin(lease!.id, lease!.lease_token);
    await finish(lease!.id, lease!.lease_token, providerMessageId);
    await scoped(migrator, scope, (client) => client.query("UPDATE inbox_messages SET provider_message_id = $2, delivery_status = 'delivered' WHERE id = $1", [messageId, providerMessageId]));
    await exhaust(lease!.id);
    expect(await claim(scope)).toEqual([]);
    expect(await row(scope, messageId)).toMatchObject({ status: 'completed', reason_code: null });
    expect(await message(scope, messageId)).toEqual({ delivery_status: 'delivered', provider_message_id: providerMessageId });
    expect(await audits(scope)).toEqual([]);
  });

  it('Drizzle (modo api) no banco real: claim, renovação e falha transitória com data tipada (bug de interval)', async () => {
    // F0-D8e: `${now} + interval` sem tipo fazia o Postgres inferir interval para o parâmetro
    // (coluna timestamptz recebia interval) e o claim do worker interno falhava sempre.
    const scope = scopes.live;
    const messageId = await outbound(scope, 'live');
    const repository = new DrizzleOmnichannelRepository(context.database);
    const plain = { tenantId: scope.tenantId, companyId: scope.companyId };
    const [claimed] = await repository.claimOutbox({ scope: plain, workerId: 'api-worker', limit: 10, leaseMs: 30_000, maxAttempts: 5, now: new Date() });
    expect(claimed).toMatchObject({ messageId, status: 'processing', attempts: 0 });
    expect(claimed!.leaseExpiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await repository.renewOutbox({ scope: plain, id: claimed!.id, leaseToken: claimed!.leaseToken, leaseMs: 30_000, now: new Date() })).toBe(true);
    const failed = await repository.failClaimedOutbox({ scope: plain, id: claimed!.id, leaseToken: claimed!.leaseToken, maxAttempts: 5, reasonCode: 'OUTBOUND_PROVIDER_NOT_ATTEMPTED', now: new Date() });
    expect(failed).toMatchObject({ status: 'pending', attempts: 1, reasonCode: 'OUTBOUND_PROVIDER_NOT_ATTEMPTED' });
    expect(failed!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('claimOutbox do Drizzle (modo api): mesmo contrato', async () => {
    const scope = scopes.drizzle;
    const { messageId } = await sentThenWorkerDied(scope, 'drizzle', `wamid.exh-drizzle-${run}`);
    const repository = new DrizzleOmnichannelRepository(context.database);
    const claimed = await repository.claimOutbox({ scope: { tenantId: scope.tenantId, companyId: scope.companyId }, workerId: 'api-worker', limit: 10, leaseMs: 30_000, maxAttempts: 5, now: new Date() });
    expect(claimed).toEqual([]);
    expect(await row(scope, messageId)).toMatchObject({ status: 'completed', attempts: 5, reason_code: null, dispatch_token: null, lease_token: null });
    expect(await message(scope, messageId)).toEqual({ delivery_status: 'accepted', provider_message_id: `wamid.exh-drizzle-${run}` });
    expect((await audits(scope)).map((item) => item.action)).toEqual(['channel.message.dispatched']);
  });
});
