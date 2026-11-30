import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { withAuditTriggersDisabled } from './helpers/audit-fixture-cleanup.js';
import { buildTestApp } from './helpers/app.js';
import { DrizzleInboxRepository } from '../api/src/inbox/index.js';
import { DrizzleOmnichannelRepository, OmnichannelService } from '../api/src/omnichannel/index.js';

import type { PoolClient } from 'pg';

/*
 * F0-D8 (A06): o papel do worker dedicado da fila do omnichannel só alcança a
 * fila pelas funções SECURITY DEFINER da migração 20261128130000. Prova no banco
 * real: sem leitura direta de tabela, escopo por inquilino respeitado e lease
 * conferido pelo token.
 *
 * RLS_DATABASE_INTEGRATION_URL                     papel da aplicação (fixture)
 * RLS_MIGRATION_DATABASE_INTEGRATION_URL           migrador (catálogo e limpeza)
 * RLS_OMNICHANNEL_WORKER_DATABASE_INTEGRATION_URL  dz23_omnichannel_worker
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const workerUrl = process.env.RLS_OMNICHANNEL_WORKER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL', 'RLS_OMNICHANNEL_WORKER_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const a = { tenantId: `omni-worker-tenant-a-${run}`, companyId: `omni-worker-company-a-${run}`, actorId: 'omni-worker-a' };
const b = { tenantId: `omni-worker-tenant-b-${run}`, companyId: `omni-worker-company-b-${run}`, actorId: 'omni-worker-b' };

type ClaimRow = { id: string; tenant_id: string; company_id: string; effect: string; status: string; lease_token: string; attempts: number };

describeWithDatabase('papel dz23_omnichannel_worker no banco real (F0-D8)', () => {
  const worker = new Pool({ connectionString: workerUrl, max: 2 });
  const migrator = new Pool({ connectionString: migrationUrl, max: 2 });
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let queueId: string;
  let outboxId: string;

  beforeAll(async () => {
    context = await buildTestApp({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' });
    const inbox = new DrizzleInboxRepository(context.database);
    queueId = randomUUID();
    await inbox.createQueue({ ...a, id: queueId, name: `Worker ${queueId}`, routingMode: 'manual', maxConcurrentPerAgent: 2, timezone: 'UTC', active: true },
      { ...a, id: randomUUID(), action: 'queue.created', metadata: { queueId }, createdAt: new Date() });
    const ingested = await new OmnichannelService(new DrizzleOmnichannelRepository(context.database)).ingest(a, 'web_chat', queueId, {
      providerMessageId: `worker-provider-${run}`, idempotencyKey: `worker-idem-${run}`,
      sender: { externalId: `worker-contact-${run}` }, kind: 'text', body: 'controlled worker fixture', occurredAt: new Date(),
    });
    if (!ingested.outboxId) throw new Error('fixture without inbound outbox effect');
    outboxId = ingested.outboxId;
  });

  afterAll(async () => {
    try {
      const client = await migrator.connect();
      let committed = false;
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [a.tenantId, a.companyId]);
        await client.query('DELETE FROM inbox_channel_outbox WHERE tenant_id = $1', [a.tenantId]);
        await client.query('DELETE FROM inbox_messages WHERE tenant_id = $1', [a.tenantId]);
        await withAuditTriggersDisabled(client, () => client.query('DELETE FROM inbox_audit_events WHERE tenant_id = $1', [a.tenantId]));
        await client.query('DELETE FROM inbox_conversations WHERE tenant_id = $1', [a.tenantId]);
        await client.query('DELETE FROM inbox_contacts WHERE tenant_id = $1', [a.tenantId]);
        await client.query('DELETE FROM inbox_queues WHERE tenant_id = $1', [a.tenantId]);
        await client.query('COMMIT');
        committed = true;
      } finally {
        if (!committed) await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    } finally {
      // F0-B7 (auditoria Qwen da D8f): conexões e app fecham mesmo se a limpeza falhar.
      await Promise.allSettled([context?.close(), worker.end(), migrator.end()]);
    }
  });

  async function scoped<T>(scope: { tenantId: string; companyId: string }, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await worker.connect();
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

  async function outboxRow() {
    const client = await migrator.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [a.tenantId, a.companyId]);
      const { rows } = await client.query<{ status: string; lease_token: string | null; attempts: number }>(
        'SELECT status, lease_token, attempts FROM inbox_channel_outbox WHERE id = $1', [outboxId]);
      await client.query('COMMIT');
      return rows[0];
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  it('é NOSUPERUSER, NOBYPASSRLS, NOINHERIT e sem filiação a outro papel', async () => {
    const { rows } = await migrator.query<{ rolsuper: boolean; rolbypassrls: boolean; rolinherit: boolean; members: number }>(`
      SELECT r.rolsuper, r.rolbypassrls, r.rolinherit,
        (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS members
      FROM pg_roles r WHERE r.rolname = 'dz23_omnichannel_worker'`);
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false, rolinherit: false, members: 0 }]);
  });

  it('não lê workspace_records nem as tabelas da fila diretamente', async () => {
    for (const table of ['public.workspace_records', 'public.inbox_channel_outbox', 'public.inbox_messages', 'public.inbox_contacts']) {
      await expect(worker.query(`SELECT 1 FROM ${table} LIMIT 1`), table).rejects.toMatchObject({ code: '42501' });
    }
    await expect(worker.query('UPDATE public.inbox_channel_outbox SET status = status')).rejects.toMatchObject({ code: '42501' });
    const { rows } = await migrator.query<{ grants: number }>(`
      SELECT count(*)::int AS grants FROM information_schema.role_table_grants WHERE grantee = 'dz23_omnichannel_worker'`);
    expect(rows[0]!.grants).toBe(0);
  });

  it('só ele executa as funções da fila: PUBLIC e a aplicação não', async () => {
    const { rows } = await migrator.query<{ fn: string; worker: boolean; app: boolean; scheduler: boolean; definer: boolean; path: boolean }>(`
      SELECT p.oid::regprocedure::text AS fn,
        has_function_privilege('dz23_omnichannel_worker', p.oid, 'EXECUTE') AS worker,
        has_function_privilege('dz23_app', p.oid, 'EXECUTE') AS app,
        has_function_privilege('dz23_scheduler', p.oid, 'EXECUTE') AS scheduler,
        p.prosecdef AS definer,
        EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) cfg WHERE cfg LIKE 'search_path=%') AS path
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname IN ('claim_omnichannel_outbox', 'complete_omnichannel_outbox', 'omnichannel_outbox_backlog')
      ORDER BY 1`);
    expect(rows).toEqual([
      { fn: 'claim_omnichannel_outbox(integer,integer)', worker: true, app: false, scheduler: false, definer: true, path: true },
      // F0-D8b (20261128140000): versão com os efeitos, também só do worker.
      { fn: 'claim_omnichannel_outbox(integer,integer,text[])', worker: true, app: false, scheduler: false, definer: true, path: true },
      { fn: 'complete_omnichannel_outbox(uuid,uuid,text)', worker: true, app: false, scheduler: false, definer: true, path: true },
      { fn: 'omnichannel_outbox_backlog()', worker: true, app: false, scheduler: false, definer: true, path: true },
    ]);
  });

  it('F0-D8c: as funções novas ficam cada uma no seu papel, nenhuma para o scheduler, todas com search_path fixo', async () => {
    const { rows } = await migrator.query<{ fn: string; worker: boolean; app: boolean; scheduler: boolean; definer: boolean; path: boolean }>(`
      SELECT p.oid::regprocedure::text AS fn,
        has_function_privilege('dz23_omnichannel_worker', p.oid, 'EXECUTE') AS worker,
        has_function_privilege('dz23_app', p.oid, 'EXECUTE') AS app,
        has_function_privilege('dz23_scheduler', p.oid, 'EXECUTE') AS scheduler,
        p.prosecdef AS definer,
        EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) cfg WHERE cfg LIKE 'search_path=%') AS path
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public' AND p.proname IN ('release_omnichannel_outbox', 'release_omnichannel_outbox_dispatch',
        'mark_omnichannel_outbox_dispatch_uncertain', 'omnichannel_outbox_settle_message')
      ORDER BY 1`);
    expect(rows).toEqual([
      { fn: 'mark_omnichannel_outbox_dispatch_uncertain(uuid,uuid,text)', worker: false, app: true, scheduler: false, definer: true, path: true },
      // Ajudante interno: ninguém executa (só as funções do dono o chamam).
      { fn: 'omnichannel_outbox_settle_message(text,text,uuid,uuid,text,text,text)', worker: false, app: false, scheduler: false, definer: false, path: true },
      { fn: 'release_omnichannel_outbox(uuid,uuid,text)', worker: true, app: false, scheduler: false, definer: true, path: true },
      { fn: 'release_omnichannel_outbox_dispatch(uuid,uuid)', worker: false, app: true, scheduler: false, definer: true, path: true },
    ]);
  });

  it('reclamar no escopo de outro inquilino devolve vazio e não toma o lease', async () => {
    const fromB = await scoped(b, (client) => client.query<ClaimRow>('SELECT * FROM public.claim_omnichannel_outbox(10, 30000)'));
    expect(fromB.rows).toEqual([]);
    expect(await outboxRow()).toMatchObject({ status: 'pending', lease_token: null, attempts: 0 });
    // Escopo pela metade falha fechado.
    const client = await worker.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('dz23.tenant_id', $1, true)", [a.tenantId]);
      await expect(client.query('SELECT * FROM public.claim_omnichannel_outbox(10, 30000)')).rejects.toThrow(/OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE/u);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('o backlog é agregado, sem dado de linha, e respeita o escopo', async () => {
    const { rows, fields } = await worker.query<{ backlog: string; oldest_pending_seconds: number }>('SELECT * FROM public.omnichannel_outbox_backlog()');
    // F0-D8b: o agregado ganhou a contagem de dead_letter (20261128140000).
    expect(fields.map((field) => field.name)).toEqual(['backlog', 'oldest_pending_seconds', 'dead_letter']);
    expect(Number(rows[0]!.backlog)).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.oldest_pending_seconds).toBeGreaterThanOrEqual(0);
    const ofA = await scoped(a, (client) => client.query<{ backlog: string }>('SELECT * FROM public.omnichannel_outbox_backlog()'));
    expect(Number(ofA.rows[0]!.backlog)).toBe(1);
    const ofB = await scoped(b, (client) => client.query<{ backlog: string; oldest_pending_seconds: number }>('SELECT * FROM public.omnichannel_outbox_backlog()'));
    expect(ofB.rows).toEqual([{ backlog: '0', oldest_pending_seconds: 0, dead_letter: '0' }]);
  });

  it('valida lote e lease', async () => {
    await expect(scoped(a, (client) => client.query('SELECT * FROM public.claim_omnichannel_outbox(0, 30000)'))).rejects.toThrow(/OMNICHANNEL_OUTBOX_BATCH_INVALID/u);
    await expect(scoped(a, (client) => client.query('SELECT * FROM public.claim_omnichannel_outbox(1, 10)'))).rejects.toThrow(/OMNICHANNEL_OUTBOX_LEASE_INVALID/u);
    await expect(scoped(a, (client) => client.query("SELECT * FROM public.complete_omnichannel_outbox(gen_random_uuid(), gen_random_uuid(), 'apagar')")))
      .rejects.toThrow(/OMNICHANNEL_OUTBOX_STATUS_INVALID/u);
  });

  it('reclama no próprio escopo, não entrega o mesmo lease duas vezes e complete com token errado não altera', async () => {
    const claimed = await scoped(a, (client) => client.query<ClaimRow>('SELECT * FROM public.claim_omnichannel_outbox(10, 30000)'));
    expect(claimed.rows).toHaveLength(1);
    const lease = claimed.rows[0]!;
    expect(lease).toMatchObject({ id: outboxId, tenant_id: a.tenantId, company_id: a.companyId, effect: 'inbound_received', status: 'processing' });

    // Já com lease: outra reclamação não devolve a linha.
    const again = await scoped(a, (client) => client.query<ClaimRow>('SELECT * FROM public.claim_omnichannel_outbox(10, 30000)'));
    expect(again.rows).toEqual([]);

    const wrongToken = await worker.query("SELECT * FROM public.complete_omnichannel_outbox($1, gen_random_uuid(), 'completed')", [outboxId]);
    expect(wrongToken.rows).toEqual([]);
    expect(await outboxRow()).toMatchObject({ status: 'processing', lease_token: lease.lease_token, attempts: 0 });

    // Token certo, mas no escopo de outro inquilino: também não altera.
    const otherTenant = await scoped(b, (client) => client.query("SELECT * FROM public.complete_omnichannel_outbox($1, $2, 'completed')", [outboxId, lease.lease_token]));
    expect(otherTenant.rows).toEqual([]);
    expect(await outboxRow()).toMatchObject({ status: 'processing', lease_token: lease.lease_token });

    // Renovação mantém o mesmo token; falha devolve para a fila com tentativa contada.
    const renewed = await worker.query<{ status: string }>("SELECT * FROM public.complete_omnichannel_outbox($1, $2, 'processing')", [outboxId, lease.lease_token]);
    expect(renewed.rows).toMatchObject([{ status: 'processing' }]);
    const failed = await worker.query<{ status: string; attempts: number }>("SELECT * FROM public.complete_omnichannel_outbox($1, $2, 'failed')", [outboxId, lease.lease_token]);
    expect(failed.rows).toMatchObject([{ status: 'pending', attempts: 1 }]);
    expect(await outboxRow()).toMatchObject({ status: 'pending', lease_token: null, attempts: 1 });
    // O token antigo morreu com a falha.
    expect((await worker.query("SELECT * FROM public.complete_omnichannel_outbox($1, $2, 'completed')", [outboxId, lease.lease_token])).rows).toEqual([]);

    // Depois do backoff (2 s na 1ª falha) a linha volta a ser reclamável e conclui com o token novo.
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    const retry = await scoped(a, (client) => client.query<ClaimRow>('SELECT * FROM public.claim_omnichannel_outbox(10, 30000)'));
    expect(retry.rows).toHaveLength(1);
    expect(retry.rows[0]!.lease_token).not.toBe(lease.lease_token);
    const done = await worker.query<{ status: string }>("SELECT * FROM public.complete_omnichannel_outbox($1, $2, 'completed')", [outboxId, retry.rows[0]!.lease_token]);
    expect(done.rows).toMatchObject([{ status: 'completed' }]);
    expect(await outboxRow()).toMatchObject({ status: 'completed', lease_token: null, attempts: 1 });
  });
});
