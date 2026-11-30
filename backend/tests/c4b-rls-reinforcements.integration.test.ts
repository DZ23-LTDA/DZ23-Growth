import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { DrizzleSofiaOrchestratorRepository } from '../api/src/ai/sofia/orchestrator/sofia-orchestrator.database-client.js';
import { buildTestApp } from './helpers/app.js';

/*
 * F0-C4b: reforços de RLS conferidos no Postgres real (papel dz23_app, RLS forçado).
 *   item 2      curinga de empresa: operador da empresa X não lê a Y do mesmo inquilino;
 *   itens 4/9   dedup da Sofia presa ao inquilino;
 *   itens 3/10  billing_onboarding_requests: escrita por chave só da sessão do checkout e
 *               inquilino imutável depois de provisionado;
 *   item 12     convite/reivindicação: pelo hash só SELECT/UPDATE, criar exige inquilino, sem trocar inquilino;
 *   item 11     funções de plataforma exigem dz23.platform_actor_id;
 *   item 14     cleanup_operational_test_user fora do dz23_app;
 *   item 15     recusa de chave anônima legível só no escopo de plataforma;
 *   item 16     purge de estado OAuth recusa corte futuro;
 *   item 13     privilégio sem política revogado.
 *
 * Precisa de RLS_DATABASE_INTEGRATION_URL (dz23_app) e RLS_MIGRATION_DATABASE_INTEGRATION_URL
 * (dz23_migrator: preparo e limpeza).
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const tenantA = randomUUID();
const tenantB = randomUUID();
const companyX = randomUUID();
const companyY = randomUUID();
const companyB = randomUUID();

type PgError = { code?: string; message?: string };

describeWithDatabase('reforços de RLS da C4b no banco real', () => {
  const app = new Client({ connectionString: appUrl });
  const admin = new Client({ connectionString: migrationUrl });
  let context: Awaited<ReturnType<typeof buildTestApp>>;

  async function inAppTransaction<T>(settings: Record<string, string>, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      for (const [name, value] of Object.entries(settings)) await app.query('SELECT set_config($1, $2, true)', [name, value]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR', message: 'a operação passou' };
  }

  beforeAll(async () => {
    await app.connect();
    await admin.connect();
    await admin.query(
      `INSERT INTO public.tenants (id, slug, name, status) VALUES ($1, $2, 'C4b A', 'active'), ($3, $4, 'C4b B', 'active')`,
      [tenantA, `c4b-a-${run}`, tenantB, `c4b-b-${run}`],
    );
    await admin.query(
      `INSERT INTO public.companies (id, tenant_id, slug, name, status) VALUES
         ($1, $4, $5, 'C4b X', 'active'), ($2, $4, $6, 'C4b Y', 'active'), ($3, $7, $8, 'C4b B', 'active')`,
      [companyX, companyY, companyB, tenantA, `c4b-x-${run}`, `c4b-y-${run}`, tenantB, `c4b-b-${run}`],
    );
    context = await buildTestApp({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' });
  });

  afterAll(async () => {
    try {
      await admin.query('DELETE FROM public.sofia_conversation_log WHERE tenant_id IN ($1, $2)', [tenantA, tenantB]);
      await admin.query('DELETE FROM public.billing_onboarding_requests WHERE checkout_session_id LIKE $1', [`cs_c4b_${run}%`]);
      await admin.query('DELETE FROM public.auth_claim_tokens WHERE token_hash LIKE $1', [`c4b-${run}-%`]);
      await admin.query('DELETE FROM public.auth_team_invitations WHERE token_hash LIKE $1', [`c4b-${run}-%`]);
      await admin.query('DELETE FROM public.companies WHERE id IN ($1, $2, $3)', [companyX, companyY, companyB]);
      await admin.query('DELETE FROM public.tenants WHERE id IN ($1, $2)', [tenantA, tenantB]);
    } finally {
      // F0-B7 (auditoria Qwen da C4b): conexões e app fecham mesmo se a limpeza falhar.
      await Promise.allSettled([admin.end(), app.end(), context?.close()]);
    }
  });

  describe('item 2: curinga de empresa nas leituras', () => {
    const tables = [
      { table: 'public.ai_memory_audit_events', insert: `INSERT INTO public.ai_memory_audit_events (id, tenant_id, company_id, action, status, module, sensitivity) VALUES (gen_random_uuid(), $1, $2, 'memory_search_completed', 'success', 'documents', 'internal')` },
      { table: 'public.storage_audit_events', insert: `INSERT INTO public.storage_audit_events (id, tenant_id, company_id, action, status, module) VALUES (gen_random_uuid(), $1, $2, 'upload', 'success', 'documents')` },
      { table: 'public.sofia_conversation_log', insert: `INSERT INTO public.sofia_conversation_log (tenant_id, company_id, project, contact_wa_id, direction, message_id) VALUES ($1::uuid, $2::uuid, 'dz23', '5511999999999', 'in', gen_random_uuid()::text)` },
      { table: 'public.sofia_human_queue', insert: `INSERT INTO public.sofia_human_queue (tenant_id, company_id, project, contact_wa_id, message_id, reason) VALUES ($1::uuid, $2::uuid, 'dz23', '5511999999999', gen_random_uuid()::text, 'manual_review')` },
      { table: 'public.channel_routing', insert: `INSERT INTO public.channel_routing (tenant_id, company_id, project, qdrant_collection, channel_key, provider) VALUES ($1::uuid, $2::uuid, 'dz23', 'c4b', gen_random_uuid()::text, 'web_chat')` },
    ];

    it.each(tables)('$table: escopo da empresa X não mostra linha da Y; só o curinga mostra as duas', async ({ table, insert }) => {
      await inAppTransaction({}, async () => {
        const scope = async (companyId: string) => {
          await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantA, companyId]);
        };
        await scope(companyX);
        await app.query(insert, [tenantA, companyX]);
        await scope(companyY);
        await app.query(insert, [tenantA, companyY]);
        const visible = async () => (await app.query<{ company_id: string }>(
          `SELECT company_id::text FROM ${table} WHERE tenant_id::text = $1 ORDER BY 1`, [tenantA],
        )).rows.map((row) => row.company_id);
        await scope(companyX);
        expect(await visible()).toEqual([companyX]);
        await scope(companyY);
        expect(await visible()).toEqual([companyY]);
        await scope('');
        expect((await visible()).sort()).toEqual([companyX, companyY].sort());
      });
    });
  });

  describe('itens 4 e 9: dedup da Sofia presa ao inquilino', () => {
    it('mesmo message_id em outro inquilino: recusa o log e "já registrado" responde por inquilino', async () => {
      const repository = new DrizzleSofiaOrchestratorRepository(context.database);
      const messageId = `wamid.c4b-${run}`;
      const base = { project: 'dz23', contactWaId: '5511999999999', direction: 'in' as const, messageId };
      await expect(repository.logConversation({ ...base, tenantId: tenantA, companyId: companyX })).resolves.toMatchObject({ tenantId: tenantA });
      await expect(repository.logConversation({ ...base, tenantId: tenantA, companyId: companyX })).resolves.toMatchObject({ tenantId: tenantA });
      await expect(repository.logConversation({ ...base, tenantId: tenantB, companyId: companyB })).rejects.toMatchObject({ code: 'SOFIA_MESSAGE_SCOPE_MISMATCH', statusCode: 409 });
      await expect(repository.logConversation({ ...base, tenantId: tenantA, companyId: companyY })).rejects.toMatchObject({ code: 'SOFIA_MESSAGE_SCOPE_MISMATCH', statusCode: 409 });
      await expect(repository.hasConversationLog(messageId, 'in', tenantA)).resolves.toBe(true);
      await expect(repository.hasConversationLog(messageId, 'in', tenantB)).resolves.toBe(false);
    });
  });

  describe('itens 3 e 10: billing_onboarding_requests', () => {
    const checkout = `cs_c4b_${run}_1`;
    const email = `c4b-${run}@example.test`;
    const setupHash = `c4b-${run}-setup`;
    const keys = (values: { checkout?: string; email?: string; setup?: string; tenantId?: string; companyId?: string }) => ({
      'dz23.onboarding_checkout_session_id': values.checkout ?? '',
      'dz23.onboarding_owner_email': values.email ?? '',
      'dz23.onboarding_setup_token_hash': values.setup ?? '',
      'dz23.tenant_id': values.tenantId ?? '',
      'dz23.company_id': values.companyId ?? '',
    });
    const insertOnboarding = (session: string) => app.query(
      `INSERT INTO public.billing_onboarding_requests (id, checkout_session_id, owner_email, owner_name, company_name, tenant_slug, company_slug, plan_code, "interval", status)
       VALUES (gen_random_uuid(), $1, $2, 'Dona', 'Empresa', 'slug-t', 'slug-c', 'starter', 'monthly', 'pending')`, [session, email],
    );

    beforeAll(async () => {
      await admin.query(
        `INSERT INTO public.billing_onboarding_requests (id, checkout_session_id, owner_email, owner_name, company_name, tenant_slug, company_slug, plan_code, "interval", status, setup_token_hash)
         VALUES (gen_random_uuid(), $1, $2, 'Dona', 'Empresa', 'slug-t', 'slug-c', 'starter', 'monthly', 'pending', $3)`,
        [checkout, email, setupHash],
      );
    });

    it('e-mail do dono e token de configuração só leem; não escrevem', async () => {
      for (const only of [{ email }, { setup: setupHash }]) {
        await inAppTransaction(keys(only), async () => {
          expect((await app.query('SELECT id FROM public.billing_onboarding_requests WHERE checkout_session_id = $1', [checkout])).rowCount).toBe(1);
          expect((await app.query("UPDATE public.billing_onboarding_requests SET owner_name = 'Outra' WHERE checkout_session_id = $1", [checkout])).rowCount).toBe(0);
          expect((await errorOf(insertOnboarding(`cs_c4b_${run}_x`))).code).toBe('42501');
        });
      }
    });

    it('a sessão do checkout cria e provisiona; depois o inquilino não muda nem pela chave', async () => {
      await inAppTransaction(keys({ checkout: `cs_c4b_${run}_2` }), async () => {
        expect((await insertOnboarding(`cs_c4b_${run}_2`)).rowCount).toBe(1);
        expect((await errorOf(insertOnboarding(`cs_c4b_${run}_3`))).code).toBe('42501');
      });
      await inAppTransaction(keys({ checkout }), async () => {
        const provisioned = await app.query(
          "UPDATE public.billing_onboarding_requests SET status = 'provisioned', tenant_id = $2, company_id = $3 WHERE checkout_session_id = $1",
          [checkout, tenantA, companyX],
        );
        expect(provisioned.rowCount).toBe(1);
        expect((await app.query("UPDATE public.billing_onboarding_requests SET status = 'email_sent' WHERE checkout_session_id = $1", [checkout])).rowCount).toBe(1);
        const moved = await errorOf(app.query('UPDATE public.billing_onboarding_requests SET tenant_id = $2 WHERE checkout_session_id = $1', [checkout, tenantB]));
        expect(moved).toMatchObject({ code: '42501', message: expect.stringContaining('DZ23_TENANT_SCOPE_IMMUTABLE') });
      });
    });

    it('no escopo do inquilino, a linha provisionada não troca de empresa', async () => {
      await admin.query('UPDATE public.billing_onboarding_requests SET tenant_id = $2, company_id = $3 WHERE checkout_session_id = $1', [checkout, tenantA, companyX]);
      await inAppTransaction(keys({ tenantId: tenantA, companyId: companyX }), async () => {
        const moved = await errorOf(app.query('UPDATE public.billing_onboarding_requests SET company_id = $2 WHERE checkout_session_id = $1', [checkout, companyY]));
        expect(moved.code).toBe('42501');
      });
    });
  });

  describe('item 12: convite e reivindicação', () => {
    const tables = [
      {
        table: 'public.auth_claim_tokens',
        insert: `INSERT INTO public.auth_claim_tokens (id, token_hash, tenant_id, company_id, company_name, status, expires_at)
                 VALUES (gen_random_uuid(), $1, $2, $3, 'Empresa', 'pending', now() + interval '1 day')`,
        upsert: `INSERT INTO public.auth_claim_tokens (id, token_hash, tenant_id, company_id, company_name, status, expires_at)
                 VALUES (gen_random_uuid(), $1, $2, $3, 'Empresa', 'pending', now() + interval '1 day')
                 ON CONFLICT (token_hash) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, company_id = EXCLUDED.company_id`,
      },
      {
        table: 'public.auth_team_invitations',
        insert: `INSERT INTO public.auth_team_invitations (id, token_hash, tenant_id, company_id, user_id, invited_email_hash, invited_by_user_id, role, status, expires_at)
                 VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'email', gen_random_uuid(), 'member', 'pending', now() + interval '1 day')`,
        upsert: `INSERT INTO public.auth_team_invitations (id, token_hash, tenant_id, company_id, user_id, invited_email_hash, invited_by_user_id, role, status, expires_at)
                 VALUES (gen_random_uuid(), $1, $2, $3, gen_random_uuid(), 'email', gen_random_uuid(), 'member', 'pending', now() + interval '1 day')
                 ON CONFLICT (token_hash) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, company_id = EXCLUDED.company_id`,
      },
    ];

    it.each(tables)('$table: o hash lê e aceita; não cria, não apaga, não troca de inquilino', async ({ table, insert, upsert }) => {
      const existing = `c4b-${run}-${table}-1`;
      const created = `c4b-${run}-${table}-2`;
      await admin.query(insert, [existing, tenantA, companyX]);
      const token = (hash: string, tenantId = '', companyId = '') => ({
        'dz23.account_flow_token_hash': hash, 'dz23.tenant_id': tenantId, 'dz23.company_id': companyId,
      });

      await inAppTransaction(token(existing), async () => {
        expect((await app.query(`SELECT 1 FROM ${table} WHERE token_hash = $1`, [existing])).rowCount).toBe(1);
        expect((await app.query(`UPDATE ${table} SET status = 'accepted' WHERE token_hash = $1`, [existing])).rowCount).toBe(1);
        expect((await app.query(`DELETE FROM ${table} WHERE token_hash = $1`, [existing])).rowCount).toBe(0);
        const moved = await errorOf(app.query(`UPDATE ${table} SET tenant_id = $2, company_id = $3 WHERE token_hash = $1`, [existing, tenantB, companyB]));
        expect(moved.code).toBe('42501');
      });
      await inAppTransaction(token(created), async () => {
        expect((await errorOf(app.query(insert, [created, tenantA, companyX]))).code).toBe('42501');
      });
      await inAppTransaction(token(created, tenantA, companyX), async () => {
        expect((await app.query(insert, [created, tenantA, companyX])).rowCount).toBe(1);
      });
      // Colisão de hash vinda de outro inquilino: o upsert não leva a linha para ele.
      await inAppTransaction(token(existing, tenantB, companyB), async () => {
        const hijack = await errorOf(app.query(upsert, [existing, tenantB, companyB]));
        expect(hijack.code).toBe('42501');
      });
      const after = await admin.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${table} WHERE token_hash = $1`, [existing]);
      expect(after.rows).toEqual([{ tenant_id: tenantA }]);
    });
  });

  describe('item 11: funções de plataforma exigem o escopo de plataforma', () => {
    const calls = [
      'SELECT * FROM dz23_api.list_platform_evolution_instances()',
      'SELECT * FROM dz23_api.platform_ai_memory_audit_summary()',
      'SELECT * FROM dz23_api.platform_ai_memory_audit_modules(10)',
      'SELECT * FROM dz23_api.platform_ai_memory_audit_recent(10)',
      // F0-G (B1, migração 20261128290000): o inventário de inquilinos ganhou a mesma guarda.
      'SELECT * FROM dz23_api.list_platform_tenant_inventory()',
    ];

    it.each(calls)('%s recusa sem dz23.platform_actor_id e responde com ele', async (call) => {
      await inAppTransaction({}, async () => {
        expect(await errorOf(app.query(call))).toMatchObject({ code: '42501', message: expect.stringContaining('DZ23_PLATFORM_SCOPE_REQUIRED') });
      });
      await inAppTransaction({ 'dz23.platform_actor_id': '   ' }, async () => {
        expect((await errorOf(app.query(call))).code).toBe('42501');
      });
      await inAppTransaction({ 'dz23.platform_actor_id': 'platform-owner-c4b' }, async () => {
        await expect(app.query(call)).resolves.toBeDefined();
      });
    });

    it('DatabaseService.withPlatformScope abre o escopo para o handler do Admin Master', async () => {
      const result = await context.database.withPlatformScope('platform-owner-c4b', (transaction) => transaction.execute(sql`SELECT total_events FROM dz23_api.platform_ai_memory_audit_summary()`));
      expect(result.rows).toHaveLength(1);
    });
  });

  it('item 15: recusa de chave anônima só aparece no escopo de plataforma', async () => {
    const requestId = `c4b-${run}-anon`;
    await inAppTransaction({}, async () => {
      await app.query(
        `INSERT INTO public.developer_api_key_audit_events (id, action, outcome, request_id, occurred_at) VALUES (gen_random_uuid(), 'key.denied', 'denied', $1, now())`,
        [requestId],
      );
      const count = async () => (await app.query('SELECT 1 FROM public.developer_api_key_audit_events WHERE request_id = $1', [requestId])).rowCount;
      expect(await count()).toBe(0);
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantA, companyX]);
      expect(await count()).toBe(0);
      await app.query("SELECT set_config('dz23.platform_actor_id', 'platform-owner-c4b', true)");
      expect(await count()).toBe(1);
    });
  });

  it('item 14: dz23_app não executa a limpeza do usuário E2E', async () => {
    await inAppTransaction({}, async () => {
      expect((await errorOf(app.query('SELECT * FROM public.cleanup_operational_test_user($1)', [randomUUID()]))).code).toBe('42501');
    });
  });

  it('item 16: purge de estado OAuth recusa corte futuro ou nulo e aceita corte passado', async () => {
    for (const cutoff of ["now() + interval '1 day'", 'NULL']) {
      await inAppTransaction({}, async () => {
        const refused = await errorOf(app.query(`SELECT dz23_api.purge_expired_integration_oauth_states((${cutoff})::timestamptz)`));
        expect(refused).toMatchObject({ code: '22023', message: expect.stringContaining('OAUTH_STATE_PURGE_CUTOFF_INVALID') });
      });
    }
    await inAppTransaction({}, async () => {
      const purged = await app.query<{ removed: number }>("SELECT dz23_api.purge_expired_integration_oauth_states(now() - interval '1 day') AS removed");
      expect(purged.rows[0]!.removed).toBeGreaterThanOrEqual(0);
    });
  });

  it('item 13: privilégio sem política foi revogado (a recusa é explícita, não silenciosa)', async () => {
    for (const statement of [
      'DELETE FROM public.tenants WHERE false',
      "INSERT INTO public.tenants (id, slug, name, status) VALUES (gen_random_uuid(), 'nunca', 'Nunca', 'active')",
      'DELETE FROM public.companies WHERE false',
      'DELETE FROM public.tenant_memberships WHERE false',
      'DELETE FROM public.company_memberships WHERE false',
      'DELETE FROM public.user_credentials WHERE false',
      'UPDATE public.auth_login_attempts SET status = status WHERE false',
    ]) {
      await inAppTransaction({}, async () => {
        expect((await errorOf(app.query(statement))).code, statement).toBe('42501');
      });
    }
  });
});
