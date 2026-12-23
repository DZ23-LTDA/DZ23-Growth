import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { withAuditTriggersDisabled } from './helpers/audit-fixture-cleanup.js';
import { buildTestApp } from './helpers/app.js';
import { clienteEscreveuNoBanco } from './helpers/cliente-escreveu.js';
import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { DrizzleOmnichannelRepository, FunctionOmnichannelOutboxLeaseStore } from '../api/src/omnichannel/index.js';

import type { PoolClient } from 'pg';

/*
 * F0-D8f item 2, no banco real: durante a pausa da rota interna o worker não reclama
 * outbound_send, mas liquida (sem despachar) os leases de envio ESGOTADOS pela função
 * settle_exhausted_omnichannel_outbox (migração 20261128230000) — e o modo api pelo
 * settleExhaustedOutbox do Drizzle. Mesmo desfecho do passo de esgotamento do claim.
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
const scopeOf = (label: string) => ({ tenantId: `omni-pause-tenant-${label}-${run}`, companyId: `omni-pause-company-${label}-${run}`, actorId: `omni-pause-${label}` });
const scopes = { sent: scopeOf('sent'), uncertain: scopeOf('uncertain'), untouched: scopeOf('untouched'), drizzle: scopeOf('drizzle') };
type Scope = { tenantId: string; companyId: string };
type ClaimRow = { id: string; lease_token: string; message_id: string; attempts: number };

describeWithDatabase('liquidação de leases outbound esgotados durante a pausa, no banco real (F0-D8f item 2)', () => {
  const worker = new Pool({ connectionString: workerUrl, max: 2 });
  const app = new Pool({ connectionString: appUrl, max: 2 });
  const migrator = new Pool({ connectionString: migrationUrl, max: 2 });
  let context: Awaited<ReturnType<typeof buildTestApp>>;

  async function outbound(scope: Scope & { actorId: string }, label: string): Promise<string> {
    const inbox = new DrizzleInboxRepository(context.database);
    const service = new InboxService(inbox, undefined, new DrizzleOmnichannelRepository(context.database));
    const queue = await service.createQueue({ ...scope, name: `Pausa ${label} ${run}`, routingMode: 'manual', maxConcurrentPerAgent: 2, timezone: 'UTC', active: true });
    const conversation = await service.create({
      ...scope, queueId: queue.id, customerName: 'Contato controlado', channel: 'web_chat',
      providerConversationId: `pause-${label}-${run}@example.invalid`, recipient: { externalId: `pause-${label}-${run}@example.invalid` },
    });
    await clienteEscreveuNoBanco(migrator, scope, conversation.id); // F7-B1: sem mensagem do cliente a política recusa.
    return (await service.addMessage({ ...scope, conversationId: conversation.id, body: `conteudo-${label}`, direction: 'outbound', idempotencyKey: `pause-settle-${label}-${run}` })).id;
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

  const plain = (scope: Scope) => ({ tenantId: scope.tenantId, companyId: scope.companyId });
  const row = (scope: Scope, messageId: string) => scoped(migrator, scope, async (client) => (await client.query<{
    status: string; attempts: number; reason_code: string | null; provider_message_id: string | null; dispatch_token: string | null; lease_token: string | null;
  }>('SELECT status, attempts, reason_code, provider_message_id, dispatch_token, lease_token FROM inbox_channel_outbox WHERE message_id = $1', [messageId])).rows[0]!);
  const message = (scope: Scope, messageId: string) => scoped(migrator, scope, async (client) => (await client.query<{ delivery_status: string; provider_message_id: string | null }>(
    'SELECT delivery_status, provider_message_id FROM inbox_messages WHERE id = $1', [messageId])).rows[0]!);
  const audits = (scope: Scope) => scoped(migrator, scope, async (client) => (await client.query<{ action: string; metadata: Record<string, unknown> }>(
    "SELECT action, metadata FROM inbox_audit_events WHERE tenant_id = $1 AND action LIKE 'channel.message.%' ORDER BY created_at", [scope.tenantId])).rows);
  const claim = (scope: Scope) => scoped(worker, scope, async (client) => (await client.query<ClaimRow>(
    'SELECT * FROM public.claim_omnichannel_outbox($1::integer, $2::integer, $3::text[])', [10, 30_000, ['inbound_received', 'outbound_send']])).rows);
  const settle = (scope: Scope, effects: string[] = ['outbound_send']) => scoped(worker, scope, async (client) => Number((await client.query<{ settled: number }>(
    'SELECT public.settle_exhausted_omnichannel_outbox($1::integer, $2::text[]) AS settled', [25, effects])).rows[0]!.settled));
  const begin = (id: string, token: string) => app.query<{ outcome: string }>('SELECT * FROM public.begin_omnichannel_outbox_dispatch($1::uuid, $2::uuid)', [id, token]);
  const finish = (id: string, token: string, providerMessageId: string) => app.query('SELECT public.finish_omnichannel_outbox_dispatch($1::uuid, $2::uuid, $3::text)', [id, token, providerMessageId]);
  const exhaust = (id: string, attempts = 4) => migrator.query("UPDATE inbox_channel_outbox SET attempts = $2, lease_expires_at = now() - interval '1 second' WHERE id = $1", [id, attempts]);

  it('função do worker: envio com id do provedor e lease esgotado conclui como enviado, sem reclamar nada', async () => {
    const scope = scopes.sent;
    const messageId = await outbound(scope, 'sent');
    const [lease] = await claim(scope);
    expect((await begin(lease!.id, lease!.lease_token)).rows[0]).toMatchObject({ outcome: 'dispatch' });
    await finish(lease!.id, lease!.lease_token, `wamid.pause-sent-${run}`);
    await exhaust(lease!.id);

    // Pela loja das funções do papel (o mesmo caminho do worker dedicado pausado).
    const store = new FunctionOmnichannelOutboxLeaseStore(worker, { effects: ['inbound_received', 'outbound_send'] });
    expect(await store.settleExhaustedOutbox({ scope: plain(scope), limit: 25, maxAttempts: 5, now: new Date(), effects: ['outbound_send'] })).toBe(1);
    expect(await row(scope, messageId)).toMatchObject({ status: 'completed', attempts: 5, reason_code: null, dispatch_token: null, lease_token: null, provider_message_id: `wamid.pause-sent-${run}` });
    expect(await message(scope, messageId)).toEqual({ delivery_status: 'accepted', provider_message_id: `wamid.pause-sent-${run}` });
    const events = await audits(scope);
    expect(events.map((item) => item.action)).toEqual(['channel.message.dispatched']);
    expect(events[0]!.metadata).toMatchObject({ status: 'accepted', cause: 'OUTBOX_LEASE_EXHAUSTED' });
    // Idempotente: nada mais a liquidar.
    expect(await settle(scope)).toBe(0);
  });

  it('função do worker: envio começado sem id do provedor vira dead_letter incerto; a mensagem fica incerta', async () => {
    const scope = scopes.uncertain;
    const messageId = await outbound(scope, 'uncertain');
    const [lease] = await claim(scope);
    await begin(lease!.id, lease!.lease_token);
    await exhaust(lease!.id);
    expect(await settle(scope)).toBe(1);
    expect(await row(scope, messageId)).toMatchObject({ status: 'dead_letter', attempts: 5, reason_code: 'OMNICHANNEL_DISPATCH_UNCERTAIN', lease_token: null });
    expect((await message(scope, messageId)).delivery_status).toBe('uncertain');
    expect((await audits(scope)).map((item) => item.action)).toEqual(['channel.message.uncertain']);
  });

  it('não toca em lease vencido com tentativas sobrando, nem em outro escopo, nem em efeito não pedido; não reclama', async () => {
    const scope = scopes.untouched;
    const messageId = await outbound(scope, 'untouched');
    const [lease] = await claim(scope);
    await exhaust(lease!.id, 0); // vencido, tentativas sobrando: é recuperação do claim normal
    expect(await settle(scope)).toBe(0);
    await exhaust(lease!.id, 4);
    expect(await settle(scope, ['inbound_received'])).toBe(0);
    expect(await settle(scopes.sent)).toBe(0);
    const current = await row(scope, messageId);
    expect(current).toMatchObject({ status: 'processing', attempts: 4 });
    expect(current.lease_token).toBe(lease!.lease_token);
  });

  it('fronteiras: a aplicação não executa; efeitos inválidos e escopo pela metade falham fechado', async () => {
    await expect(app.query("SELECT public.settle_exhausted_omnichannel_outbox(1, ARRAY['outbound_send'])")).rejects.toMatchObject({ code: '42501' });
    await expect(settle(scopes.untouched, ['outbound_send', 'outra_coisa'])).rejects.toMatchObject({ code: '22023' });
    await expect(settle(scopes.untouched, [])).rejects.toMatchObject({ code: '22023' });
    const client = await worker.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', 'so-tenant', true)");
      await expect(client.query("SELECT public.settle_exhausted_omnichannel_outbox(1, ARRAY['outbound_send'])")).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('Drizzle (modo api): settleExhaustedOutbox com o mesmo contrato', async () => {
    const scope = scopes.drizzle;
    const messageId = await outbound(scope, 'drizzle');
    const [lease] = await claim(scope);
    await begin(lease!.id, lease!.lease_token);
    await finish(lease!.id, lease!.lease_token, `wamid.pause-drizzle-${run}`);
    await exhaust(lease!.id);
    const repository = new DrizzleOmnichannelRepository(context.database);
    expect(await repository.settleExhaustedOutbox({ scope: plain(scope), limit: 25, maxAttempts: 5, now: new Date(), effects: ['inbound_received'] })).toBe(0);
    expect(await repository.settleExhaustedOutbox({ scope: plain(scope), limit: 25, maxAttempts: 5, now: new Date(), effects: ['outbound_send'] })).toBe(1);
    expect(await row(scope, messageId)).toMatchObject({ status: 'completed', attempts: 5, reason_code: null, lease_token: null });
    expect(await message(scope, messageId)).toEqual({ delivery_status: 'accepted', provider_message_id: `wamid.pause-drizzle-${run}` });
  });
});
