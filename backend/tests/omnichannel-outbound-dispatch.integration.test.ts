import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { withAuditTriggersDisabled } from './helpers/audit-fixture-cleanup.js';
import { buildTestApp } from './helpers/app.js';
import { clienteEscreveuNoBanco } from './helpers/cliente-escreveu.js';
import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { DrizzleOmnichannelRepository } from '../api/src/omnichannel/index.js';

import type { PoolClient } from 'pg';

/*
 * F0-D8b (DEC-51): envio `outbound_send` pelo processo dedicado, no banco real. O worker
 * reclama e conclui pelas funções do papel dz23_omnichannel_worker; a API (dz23_app) confere
 * id + lease vivo por begin/finish_omnichannel_outbox_dispatch, sem enxergar a linha de
 * outro jeito. Escopo por inquilino, idempotência e dead_letter conferidos aqui.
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
const a = { tenantId: `omni-dispatch-tenant-a-${run}`, companyId: `omni-dispatch-company-a-${run}`, actorId: 'omni-dispatch-a' };
const b = { tenantId: `omni-dispatch-tenant-b-${run}`, companyId: `omni-dispatch-company-b-${run}`, actorId: 'omni-dispatch-b' };
// F0-D8c: uma empresa por cenário novo (o claim pega o lote do escopo inteiro).
const once = (label: string) => ({ tenantId: `omni-once-tenant-${label}-${run}`, companyId: `omni-once-company-${label}-${run}`, actorId: `omni-once-${label}` });
const onceScopes = ['queda', 'fail', 'release', 'mark', 'exhaust', 'config', 'relogio'].map(once);
type Scope = { tenantId: string; companyId: string };
type ClaimRow = { id: string; tenant_id: string; company_id: string; effect: string; status: string; lease_token: string; attempts: number; correlation_id: string; message_id: string };
const effects = ['inbound_received', 'outbound_send'];

describeWithDatabase('envio outbound_send pelo worker dedicado no banco real (F0-D8b)', () => {
  const worker = new Pool({ connectionString: workerUrl, max: 2 });
  const app = new Pool({ connectionString: appUrl, max: 2 });
  const migrator = new Pool({ connectionString: migrationUrl, max: 2 });
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  const messages: Record<string, string> = {};

  async function outbound(scope: Scope & { actorId: string }, label: string) {
    const inbox = new DrizzleInboxRepository(context.database);
    const service = new InboxService(inbox, undefined, new DrizzleOmnichannelRepository(context.database));
    const queue = await service.createQueue({ ...scope, name: `Envio ${label} ${run}`, routingMode: 'manual', maxConcurrentPerAgent: 2, timezone: 'UTC' });
    const conversation = await service.create({
      ...scope, queueId: queue.id, customerName: 'Contato controlado', channel: 'web_chat',
      providerConversationId: `controlled-${label}-${run}@example.invalid`, recipient: { externalId: `controlled-${label}-${run}@example.invalid`, displayName: 'Contato controlado' },
    });
    await clienteEscreveuNoBanco(migrator, scope, conversation.id); // F7-B1: sem mensagem do cliente a política recusa.
    const message = await service.addMessage({ ...scope, conversationId: conversation.id, body: `conteudo-${label}`, direction: 'outbound', idempotencyKey: `dispatch-${label}-${run}` });
    messages[label] = message.id;
  }

  beforeAll(async () => {
    context = await buildTestApp({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' });
    await outbound(a, 'a1');
    await outbound(b, 'b1');
  });

  afterAll(async () => {
    try {
      for (const scope of [a, b, ...onceScopes]) {
        const client = await migrator.connect();
        let committed = false;
        try {
          await client.query('BEGIN');
          await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
          await client.query('DELETE FROM inbox_channel_outbox WHERE tenant_id = $1', [scope.tenantId]);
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
    id: string; status: string; attempts: number; reason_code: string | null; provider_message_id: string | null; dispatch_token: string | null; lease_token: string | null;
  }>('SELECT id, status, attempts, reason_code, provider_message_id, dispatch_token, lease_token FROM inbox_channel_outbox WHERE message_id = $1', [messageId])).rows[0]!);
  const message = (scope: Scope, messageId: string) => scoped(migrator, scope, async (client) => (await client.query<{ delivery_status: string; provider_message_id: string | null }>(
    'SELECT delivery_status, provider_message_id FROM inbox_messages WHERE id = $1', [messageId])).rows[0]!);
  const claim = (scope: Scope, leaseMs = 30_000) => scoped(worker, scope, async (client) => (await client.query<ClaimRow>(
    'SELECT * FROM public.claim_omnichannel_outbox($1::integer, $2::integer, $3::text[])', [10, leaseMs, effects])).rows);
  const begin = (id: string, token: string) => app.query<{ outcome: string; tenant_id: string; company_id: string; message_id: string; provider_message_id: string | null }>(
    'SELECT * FROM public.begin_omnichannel_outbox_dispatch($1::uuid, $2::uuid)', [id, token]);
  const outboxOf = async (messageId: string) => (await migrator.query<{ id: string }>('SELECT id FROM inbox_channel_outbox WHERE message_id = $1', [messageId])).rows[0]!.id;
  /** Sem espera fixa: adianta o próximo horário da linha (backoff) para agora. */
  const dueNow = async (messageId: string) => { await migrator.query('UPDATE inbox_channel_outbox SET next_attempt_at = now() WHERE id = $1', [await outboxOf(messageId)]); };
  /** Sem espera fixa: vence o lease da linha (como um worker que caiu). */
  const expireLease = async (id: string) => { await migrator.query("UPDATE inbox_channel_outbox SET lease_expires_at = now() - interval '1 second' WHERE id = $1 AND status = 'processing'", [id]); };
  const auditsOf = (scope: Scope, action: string) => scoped(migrator, scope, async (client) => (await client.query<{ action: string; metadata: Record<string, unknown> }>(
    'SELECT action, metadata FROM inbox_audit_events WHERE tenant_id = $1 AND action = $2 ORDER BY created_at', [scope.tenantId, action])).rows);
  const finish = (id: string, token: string, providerMessageId: string) => app.query<{ finish_omnichannel_outbox_dispatch: boolean }>(
    'SELECT public.finish_omnichannel_outbox_dispatch($1::uuid, $2::uuid, $3::text)', [id, token, providerMessageId]);

  it('as fronteiras: a API não executa as funções do worker, o worker não executa as da API nem lê tabela', async () => {
    await expect(app.query('SELECT * FROM public.claim_omnichannel_outbox(1, 30000, ARRAY[\'outbound_send\'])')).rejects.toMatchObject({ code: '42501' });
    await expect(app.query('SELECT * FROM public.fail_omnichannel_outbox(gen_random_uuid(), gen_random_uuid(), \'X\', false)')).rejects.toMatchObject({ code: '42501' });
    await expect(app.query('SELECT * FROM public.complete_omnichannel_outbox_sent(gen_random_uuid(), gen_random_uuid(), \'x\')')).rejects.toMatchObject({ code: '42501' });
    await expect(worker.query('SELECT * FROM public.begin_omnichannel_outbox_dispatch(gen_random_uuid(), gen_random_uuid())')).rejects.toMatchObject({ code: '42501' });
    await expect(worker.query('SELECT public.finish_omnichannel_outbox_dispatch(gen_random_uuid(), gen_random_uuid(), \'x\')')).rejects.toMatchObject({ code: '42501' });
    await expect(worker.query('SELECT 1 FROM public.inbox_channel_outbox LIMIT 1')).rejects.toMatchObject({ code: '42501' });
    // Sem escopo, a aplicação não vê a fila (RLS), mesmo com as colunas novas.
    expect((await app.query('SELECT provider_message_id FROM public.inbox_channel_outbox')).rows).toEqual([]);
    const { rows } = await migrator.query<{ fn: string; worker: boolean; app: boolean; definer: boolean }>(`
      SELECT p.oid::regprocedure::text AS fn, has_function_privilege('dz23_omnichannel_worker', p.oid, 'EXECUTE') AS worker,
        has_function_privilege('dz23_app', p.oid, 'EXECUTE') AS app, p.prosecdef AS definer
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname LIKE '%omnichannel_outbox%' ORDER BY 1`);
    expect(rows).toEqual([
      { fn: 'begin_omnichannel_outbox_dispatch(uuid,uuid)', worker: false, app: true, definer: true },
      { fn: 'claim_omnichannel_outbox(integer,integer)', worker: true, app: false, definer: true },
      { fn: 'claim_omnichannel_outbox(integer,integer,text[])', worker: true, app: false, definer: true },
      { fn: 'complete_omnichannel_outbox(uuid,uuid,text)', worker: true, app: false, definer: true },
      { fn: 'complete_omnichannel_outbox_sent(uuid,uuid,text)', worker: true, app: false, definer: true },
      { fn: 'fail_omnichannel_outbox(uuid,uuid,text,boolean)', worker: true, app: false, definer: true },
      { fn: 'finish_omnichannel_outbox_dispatch(uuid,uuid,text)', worker: false, app: true, definer: true },
      // F7-B7 (20270101000800): só ids das empresas com linha vencida, para a rotina de 1 minuto da API.
      { fn: 'list_due_omnichannel_outbox_scopes(integer)', worker: false, app: true, definer: true },
      // F0-D8c (20261128160000).
      { fn: 'mark_omnichannel_outbox_dispatch_uncertain(uuid,uuid,text)', worker: false, app: true, definer: true },
      { fn: 'omnichannel_outbox_backlog()', worker: true, app: false, definer: true },
      { fn: 'omnichannel_outbox_settle_message(text,text,uuid,uuid,text,text,text)', worker: false, app: false, definer: false },
      { fn: 'release_omnichannel_outbox(uuid,uuid,text)', worker: true, app: false, definer: true },
      { fn: 'release_omnichannel_outbox_dispatch(uuid,uuid)', worker: false, app: true, definer: true },
      // F0-D8f (20261128230000): liquidação de leases esgotados durante a pausa, só do worker.
      { fn: 'settle_exhausted_omnichannel_outbox(integer,text[])', worker: true, app: false, definer: true },
    ]);
  });

  it('a versão de dois argumentos do claim não toma outbound_send; a de três toma, no próprio escopo', async () => {
    const twoArgs = await scoped(worker, a, async (client) => (await client.query<ClaimRow>('SELECT * FROM public.claim_omnichannel_outbox(10, 30000)')).rows);
    expect(twoArgs).toEqual([]);
    await expect(scoped(worker, a, (client) => client.query("SELECT * FROM public.claim_omnichannel_outbox(1, 30000, ARRAY['apagar'])"))).rejects.toThrow(/OMNICHANNEL_OUTBOX_EFFECTS_INVALID/u);
    const fromB = await claim(b);
    expect(fromB).toHaveLength(1);
    expect(fromB[0]).toMatchObject({ tenant_id: b.tenantId, effect: 'outbound_send', status: 'processing' });
    // Devolve a linha de B para a fila (falha transitória) para os próximos casos.
    await worker.query("SELECT * FROM public.fail_omnichannel_outbox($1, $2, 'OUTBOUND_PROVIDER_FAILED', false)", [fromB[0]!.id, fromB[0]!.lease_token]);
  });

  it('a API confere id + lease: token de outra linha, token errado e lease vencido não devolvem nada', async () => {
    const [leaseA] = await claim(a);
    expect(leaseA).toMatchObject({ tenant_id: a.tenantId, effect: 'outbound_send', message_id: messages.a1 });
    expect((await begin(leaseA!.id, randomUUID())).rows).toEqual([]);
    // A linha de B ainda está no backoff; adianta o próximo horário e reclama para ter um token de B vivo.
    await dueNow(messages.b1!);
    const [leaseB] = await claim(b);
    expect(leaseB).toBeDefined();
    expect((await begin(leaseA!.id, leaseB!.lease_token)).rows).toEqual([]);
    expect((await begin(leaseB!.id, leaseA!.lease_token)).rows).toEqual([]);
    expect(await row(a, messages.a1!)).toMatchObject({ dispatch_token: null, provider_message_id: null });

    // Lease vencido: falha a de A e reclama com lease curto.
    await worker.query("SELECT * FROM public.fail_omnichannel_outbox($1, $2, 'OUTBOUND_PROVIDER_FAILED', false)", [leaseA!.id, leaseA!.lease_token]);
    await dueNow(messages.a1!);
    const [short] = await claim(a);
    await expireLease(short!.id);
    expect((await begin(short!.id, short!.lease_token)).rows).toEqual([]);
    // O reason_code da falha anterior ficou mesmo depois do claim normal.
    expect(await row(a, messages.a1!)).toMatchObject({ status: 'processing', reason_code: 'OUTBOUND_PROVIDER_FAILED', attempts: 1 });
    // Devolve B para a fila.
    await worker.query("SELECT * FROM public.fail_omnichannel_outbox($1, $2, 'OUTBOUND_PROVIDER_FAILED', false)", [leaseB!.id, leaseB!.lease_token]);
  });

  it('dispatch → in_progress → finish → already_sent, e o worker só conclui com o id gravado pela API', async () => {
    // O lease curto de A venceu: o claim seguinte recupera a linha com token novo.
    const [lease] = await claim(a);
    expect(lease).toMatchObject({ message_id: messages.a1, status: 'processing' });
    const first = await begin(lease!.id, lease!.lease_token);
    expect(first.rows).toEqual([expect.objectContaining({ outcome: 'dispatch', tenant_id: a.tenantId, company_id: a.companyId, message_id: messages.a1, provider_message_id: null })]);
    expect((await begin(lease!.id, lease!.lease_token)).rows[0]).toMatchObject({ outcome: 'in_progress' });

    expect((await finish(lease!.id, randomUUID(), 'EVO-A1')).rows[0]!.finish_omnichannel_outbox_dispatch).toBe(false);
    await expect(finish(lease!.id, lease!.lease_token, '')).rejects.toThrow(/OMNICHANNEL_OUTBOX_PROVIDER_MESSAGE_ID_INVALID/u);
    expect((await finish(lease!.id, lease!.lease_token, 'EVO-A1')).rows[0]!.finish_omnichannel_outbox_dispatch).toBe(true);
    expect((await finish(lease!.id, lease!.lease_token, 'EVO-OUTRO')).rows[0]!.finish_omnichannel_outbox_dispatch).toBe(false);
    expect((await begin(lease!.id, lease!.lease_token)).rows[0]).toMatchObject({ outcome: 'already_sent', provider_message_id: 'EVO-A1' });

    // O worker não declara outro id, nem no escopo de B, nem pela função antiga.
    expect((await worker.query('SELECT * FROM public.complete_omnichannel_outbox_sent($1, $2, $3)', [lease!.id, lease!.lease_token, 'EVO-FALSO'])).rows).toEqual([]);
    expect((await scoped(worker, b, (client) => client.query('SELECT * FROM public.complete_omnichannel_outbox_sent($1, $2, $3)', [lease!.id, lease!.lease_token, 'EVO-A1']))).rows).toEqual([]);
    expect((await worker.query("SELECT * FROM public.complete_omnichannel_outbox($1, $2, 'completed')", [lease!.id, lease!.lease_token])).rows).toEqual([]);
    // Renovar vale para envio.
    expect((await worker.query("SELECT * FROM public.complete_omnichannel_outbox($1, $2, 'processing')", [lease!.id, lease!.lease_token])).rows).toMatchObject([{ status: 'processing' }]);

    const done = await scoped(worker, a, (client) => client.query<{ status: string; provider_message_id: string }>(
      'SELECT * FROM public.complete_omnichannel_outbox_sent($1, $2, $3)', [lease!.id, lease!.lease_token, 'EVO-A1']));
    expect(done.rows).toMatchObject([{ status: 'completed', provider_message_id: 'EVO-A1' }]);
    // F0-D8c: concluir limpa o reason_code da falha anterior.
    expect(await row(a, messages.a1!)).toMatchObject({ status: 'completed', provider_message_id: 'EVO-A1', dispatch_token: null, lease_token: null, reason_code: null });
    // Depois de concluída, o mesmo id + token não serve mais para nada.
    expect((await begin(lease!.id, lease!.lease_token)).rows).toEqual([]);
  });

  it('falha permanente vai para dead_letter, marca a mensagem failed e audita, só na Empresa B', async () => {
    await dueNow(messages.b1!);
    const [lease] = await claim(b);
    expect(lease).toMatchObject({ tenant_id: b.tenantId, message_id: messages.b1 });
    await expect(worker.query("SELECT * FROM public.fail_omnichannel_outbox($1, $2, 'minusculo', true)", [lease!.id, lease!.lease_token])).rejects.toThrow(/OMNICHANNEL_OUTBOX_REASON_INVALID/u);
    // Escopo de A não alcança a linha de B.
    expect((await scoped(worker, a, (client) => client.query("SELECT * FROM public.fail_omnichannel_outbox($1, $2, 'OUTBOUND_PROVIDER_REJECTED', true)", [lease!.id, lease!.lease_token]))).rows).toEqual([]);
    const failed = await worker.query<{ status: string; reason_code: string }>("SELECT * FROM public.fail_omnichannel_outbox($1, $2, 'OUTBOUND_PROVIDER_REJECTED', true)", [lease!.id, lease!.lease_token]);
    expect(failed.rows).toMatchObject([{ status: 'dead_letter', reason_code: 'OUTBOUND_PROVIDER_REJECTED' }]);
    expect(await message(b, messages.b1!)).toMatchObject({ delivery_status: 'failed', provider_message_id: null });
    const audits = await scoped(migrator, b, (client) => client.query<{ action: string; metadata: Record<string, unknown> }>(
      "SELECT action, metadata FROM inbox_audit_events WHERE tenant_id = $1 AND action = 'channel.message.failed'", [b.tenantId]));
    expect(audits.rows).toEqual([{ action: 'channel.message.failed', metadata: { deliveryStatus: 'failed', outboxId: lease!.id, reasonCode: 'OUTBOUND_PROVIDER_REJECTED' } }]);
    // A mensagem de A seguiu intacta.
    // A mensagem de A seguiu intacta: ainda `queued` (a correlação é da API, fora deste teste).
    expect(await message(a, messages.a1!)).toMatchObject({ delivery_status: 'queued', provider_message_id: null });
  });

  it('o backlog conta dead_letter no escopo e recusa escopo pela metade', async () => {
    const ofB = await scoped(worker, b, async (client) => (await client.query<{ backlog: string; dead_letter: string }>('SELECT * FROM public.omnichannel_outbox_backlog()')).rows);
    expect(ofB).toEqual([{ backlog: '0', oldest_pending_seconds: 0, dead_letter: '1' }]);
    const ofA = await scoped(worker, a, async (client) => (await client.query<{ backlog: string; dead_letter: string }>('SELECT * FROM public.omnichannel_outbox_backlog()')).rows);
    expect(ofA).toEqual([{ backlog: '0', oldest_pending_seconds: 0, dead_letter: '0' }]);
    const client = await worker.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.company_id', $1, true)", [a.companyId]);
      await expect(client.query('SELECT * FROM public.omnichannel_outbox_backlog()')).rejects.toThrow(/OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE/u);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  // ---------------- F0-D8c (DEC-52): no máximo uma vez ----------------
  const releaseDispatch = (id: string, token: string) => app.query<{ release_omnichannel_outbox_dispatch: boolean }>(
    'SELECT public.release_omnichannel_outbox_dispatch($1::uuid, $2::uuid)', [id, token]);
  const markUncertain = (id: string, token: string, cause: string) => app.query<{ mark_omnichannel_outbox_dispatch_uncertain: boolean }>(
    'SELECT public.mark_omnichannel_outbox_dispatch_uncertain($1::uuid, $2::uuid, $3::text)', [id, token, cause]);
  const bRow = () => row(b, messages.b1!);

  it('queda entre o envio ao provedor e o finish: o lease recuperado não envia; a linha fica incerta, a mensagem `uncertain`, auditada; finish tardio reconcilia', async () => {
    const scope = onceScopes[0]!;
    const before = await bRow();
    await outbound(scope, 'queda');
    const [lease] = await claim(scope);
    expect((await begin(lease!.id, lease!.lease_token)).rows[0]).toMatchObject({ outcome: 'dispatch' });
    // O provedor aceitou, o processo caiu antes do finish; o lease vence.
    await expireLease(lease!.id);
    const [recovered] = await claim(scope);
    expect(recovered!.lease_token).not.toBe(lease!.lease_token);
    expect((await begin(recovered!.id, recovered!.lease_token)).rows).toEqual([expect.objectContaining({ outcome: 'uncertain', provider_message_id: null })]);
    expect(await row(scope, messages.queda!)).toMatchObject({ status: 'dead_letter', reason_code: 'OMNICHANNEL_DISPATCH_UNCERTAIN', dispatch_token: lease!.lease_token, lease_token: null });
    expect(await message(scope, messages.queda!)).toEqual({ delivery_status: 'uncertain', provider_message_id: null });
    expect(await auditsOf(scope, 'channel.message.uncertain')).toEqual([{ action: 'channel.message.uncertain', metadata: {
      deliveryStatus: 'uncertain', outboxId: lease!.id, reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN', cause: 'OUTBOX_DISPATCH_RECOVERED' } }]);
    // Nem o claim nem o begin com o token novo tocam a linha de novo.
    expect(await claim(scope)).toEqual([]);
    expect((await begin(recovered!.id, recovered!.lease_token)).rows).toEqual([]);
    // O envio antigo termina e grava o id: a linha conclui (prova de envio único).
    expect((await finish(lease!.id, recovered!.lease_token, 'EVO-OUTRO')).rows[0]!.finish_omnichannel_outbox_dispatch).toBe(false);
    expect((await finish(lease!.id, lease!.lease_token, 'EVO-TARDIO')).rows[0]!.finish_omnichannel_outbox_dispatch).toBe(true);
    expect(await row(scope, messages.queda!)).toMatchObject({ status: 'completed', reason_code: null, provider_message_id: 'EVO-TARDIO' });
    // A Empresa B não foi tocada.
    expect(await bRow()).toEqual(before);
    expect(await auditsOf(b, 'channel.message.uncertain')).toEqual([]);
  });

  it('fail de linha com envio iniciado vira incerta (não pending) e não zera o token', async () => {
    const scope = onceScopes[1]!;
    await outbound(scope, 'fail');
    const [lease] = await claim(scope);
    await begin(lease!.id, lease!.lease_token);
    const failed = await worker.query<{ status: string; reason_code: string }>("SELECT * FROM public.fail_omnichannel_outbox($1, $2, 'OUTBOX_DISPATCH_TIMEOUT', false)", [lease!.id, lease!.lease_token]);
    expect(failed.rows).toMatchObject([{ status: 'dead_letter', reason_code: 'OMNICHANNEL_DISPATCH_UNCERTAIN' }]);
    expect(await row(scope, messages.fail!)).toMatchObject({ dispatch_token: lease!.lease_token, status: 'dead_letter' });
    expect(await message(scope, messages.fail!)).toMatchObject({ delivery_status: 'uncertain' });
    expect(await auditsOf(scope, 'channel.message.uncertain')).toEqual([{ action: 'channel.message.uncertain', metadata: {
      deliveryStatus: 'uncertain', outboxId: lease!.id, reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN', cause: 'OUTBOX_DISPATCH_TIMEOUT' } }]);
  });

  it('provedor não chamado: a API libera o token e o retry é seguro; o worker não libera nada', async () => {
    const scope = onceScopes[2]!;
    await outbound(scope, 'release');
    const [lease] = await claim(scope);
    await begin(lease!.id, lease!.lease_token);
    await expect(worker.query('SELECT public.release_omnichannel_outbox_dispatch($1::uuid, $2::uuid)', [lease!.id, lease!.lease_token])).rejects.toMatchObject({ code: '42501' });
    expect((await releaseDispatch(lease!.id, randomUUID())).rows[0]!.release_omnichannel_outbox_dispatch).toBe(false);
    expect((await releaseDispatch(lease!.id, lease!.lease_token)).rows[0]!.release_omnichannel_outbox_dispatch).toBe(true);
    expect(await row(scope, messages.release!)).toMatchObject({ dispatch_token: null, status: 'processing' });
    const failed = await worker.query<{ status: string }>("SELECT * FROM public.fail_omnichannel_outbox($1, $2, 'OUTBOUND_PROVIDER_NOT_ATTEMPTED', false)", [lease!.id, lease!.lease_token]);
    expect(failed.rows).toMatchObject([{ status: 'pending' }]);
    await dueNow(messages.release!);
    const [next] = await claim(scope);
    expect((await begin(next!.id, next!.lease_token)).rows[0]).toMatchObject({ outcome: 'dispatch' });
  });

  it('resultado desconhecido na API: marca incerto na hora, idempotente, só a aplicação', async () => {
    const scope = onceScopes[3]!;
    await outbound(scope, 'mark');
    const [lease] = await claim(scope);
    await begin(lease!.id, lease!.lease_token);
    await expect(worker.query("SELECT public.mark_omnichannel_outbox_dispatch_uncertain($1::uuid, $2::uuid, 'X')", [lease!.id, lease!.lease_token])).rejects.toMatchObject({ code: '42501' });
    await expect(markUncertain(lease!.id, lease!.lease_token, 'minusculo')).rejects.toThrow(/OMNICHANNEL_OUTBOX_REASON_INVALID/u);
    expect((await markUncertain(lease!.id, lease!.lease_token, 'SOFIA_CHANNEL_SEND_TIMEOUT')).rows[0]!.mark_omnichannel_outbox_dispatch_uncertain).toBe(true);
    expect((await markUncertain(lease!.id, lease!.lease_token, 'SOFIA_CHANNEL_SEND_TIMEOUT')).rows[0]!.mark_omnichannel_outbox_dispatch_uncertain).toBe(true);
    expect(await row(scope, messages.mark!)).toMatchObject({ status: 'dead_letter', reason_code: 'OMNICHANNEL_DISPATCH_UNCERTAIN', lease_token: null });
    expect(await message(scope, messages.mark!)).toMatchObject({ delivery_status: 'uncertain' });
    expect(await auditsOf(scope, 'channel.message.uncertain')).toHaveLength(1);
  });

  it('lease esgotado no claim marca a mensagem e audita: failed sem envio iniciado, uncertain com envio iniciado', async () => {
    const scope = onceScopes[4]!;
    await outbound(scope, 'esgotada');
    await outbound(scope, 'esgotadaIniciada');
    const leases = await claim(scope);
    expect(leases).toHaveLength(2);
    const started = leases.find((item) => item.message_id === messages.esgotadaIniciada)!;
    await begin(started.id, started.lease_token);
    for (const item of leases) {
      await migrator.query("UPDATE inbox_channel_outbox SET attempts = 4, lease_expires_at = now() - interval '1 second' WHERE id = $1", [item.id]);
    }
    expect(await claim(scope)).toEqual([]);
    expect(await row(scope, messages.esgotada!)).toMatchObject({ status: 'dead_letter', reason_code: 'OUTBOX_LEASE_EXHAUSTED', attempts: 5 });
    expect(await row(scope, messages.esgotadaIniciada!)).toMatchObject({ status: 'dead_letter', reason_code: 'OMNICHANNEL_DISPATCH_UNCERTAIN', attempts: 5 });
    expect(await message(scope, messages.esgotada!)).toMatchObject({ delivery_status: 'failed' });
    expect(await message(scope, messages.esgotadaIniciada!)).toMatchObject({ delivery_status: 'uncertain' });
    expect(await auditsOf(scope, 'channel.message.failed')).toEqual([{ action: 'channel.message.failed', metadata: expect.objectContaining({ reasonCode: 'OUTBOX_LEASE_EXHAUSTED', cause: 'OUTBOX_LEASE_EXHAUSTED' }) }]);
    expect(await auditsOf(scope, 'channel.message.uncertain')).toEqual([{ action: 'channel.message.uncertain', metadata: expect.objectContaining({ reasonCode: 'OMNICHANNEL_DISPATCH_UNCERTAIN', cause: 'OUTBOX_LEASE_EXHAUSTED' }) }]);
  });

  it('erro de configuração: o worker devolve a linha sem gastar tentativa; não com envio iniciado', async () => {
    const scope = onceScopes[5]!;
    await outbound(scope, 'config');
    const [lease] = await claim(scope);
    await expect(app.query("SELECT * FROM public.release_omnichannel_outbox($1::uuid, $2::uuid, 'INTERNAL_SERVICE_INVALID_TOKEN')", [lease!.id, lease!.lease_token])).rejects.toMatchObject({ code: '42501' });
    const released = await worker.query<{ status: string; attempts: number; reason_code: string }>("SELECT * FROM public.release_omnichannel_outbox($1, $2, 'INTERNAL_SERVICE_INVALID_TOKEN')", [lease!.id, lease!.lease_token]);
    expect(released.rows).toMatchObject([{ status: 'pending', attempts: 0, reason_code: 'INTERNAL_SERVICE_INVALID_TOKEN' }]);
    await dueNow(messages.config!);
    const [next] = await claim(scope);
    await begin(next!.id, next!.lease_token);
    expect((await worker.query("SELECT * FROM public.release_omnichannel_outbox($1, $2, 'INTERNAL_SERVICE_INVALID_TOKEN')", [next!.id, next!.lease_token])).rows).toEqual([]);
  });

  // F0-B8 (flake da B7 na reexecução): a mensagem nasce com next_attempt_at do relógio da API e o
  // claim do worker compara com o relógio do banco. Com a API adiantada (contêiner atrasado), a
  // linha recém-criada ficava "no futuro" e o claim voltava vazio. A fila precisa nascer vencida
  // nos dois relógios.
  it('relógio da API adiantado em relação ao banco: a mensagem nova é reclamada na hora', async () => {
    const scope = onceScopes[6]!;
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 120_000 });
    try {
      await outbound(scope, 'relogio');
    } finally {
      vi.useRealTimers();
    }
    const leases = await claim(scope);
    expect(leases.map((lease) => lease.message_id)).toEqual([messages.relogio]);
  });
});
