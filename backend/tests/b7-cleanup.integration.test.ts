import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { runTestUserCleanupCommand } from '../scripts/test-user-cleanup.js';
import { validEnv } from './helpers/env.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F0-B7: migração 20261128270000 conferida no Postgres real.
 *   - channel_routing não aceita mais o provedor 'mobile_app' (app mobile fora do produto);
 *   - dz23_api.cleanup_operational_test_fixture não é executável pelo dz23_app (só o migrador).
 * Tudo dentro de transação com ROLLBACK: nada fica no banco, roda quantas vezes precisar.
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

type PgError = { code?: string; constraint?: string };

async function errorOf(promise: Promise<unknown>): Promise<PgError> {
  try {
    await promise;
  } catch (error) {
    return error as PgError;
  }
  return { code: 'NO_ERROR' };
}

describeWithDatabase('limpeza final da B7 no banco real', () => {
  const app = new Client({ connectionString: appUrl });
  const admin = new Client({ connectionString: migrationUrl });

  beforeAll(async () => {
    await app.connect();
    await admin.connect();
  });

  afterAll(async () => {
    await Promise.allSettled([app.end(), admin.end()]);
  });

  it('o CHECK de provedor recusa mobile_app e aceita web_chat', async () => {
    await admin.query('BEGIN');
    try {
      // F0-B8: o tenant existe de verdade; sem ele o INSERT falhava pela FK (23503) e o caso
      // "aceita web_chat" passava sem provar nada.
      const tenant = await admin.query<{ id: string }>(
        `INSERT INTO public.tenants (id, slug, name, status)
         VALUES (gen_random_uuid(), 'e2e-b7-' || substr(md5(random()::text), 1, 12), 'Tenant B7', 'active')
         RETURNING id`,
      );
      const tenantId = tenant.rows[0]?.id;
      expect(tenantId).toEqual(expect.any(String));
      const row = (provider: string) => admin.query(
        `INSERT INTO public.channel_routing (tenant_id, provider, project, qdrant_collection, channel_key)
         VALUES ($2, $1, 'dz23-b7', 'dz23_b7', 'b7-' || gen_random_uuid()::text)
         RETURNING provider`,
        [provider, tenantId],
      );
      await admin.query('SAVEPOINT antes');
      const refused = await errorOf(row('mobile_app'));
      expect(refused).toMatchObject({ code: '23514', constraint: 'chk_channel_routing_provider' });
      await admin.query('ROLLBACK TO SAVEPOINT antes');
      const accepted = await row('web_chat');
      expect(accepted.rowCount).toBe(1);
      expect(accepted.rows).toEqual([{ provider: 'web_chat' }]);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('dz23_app não executa cleanup_operational_test_fixture; o migrador executa', async () => {
    const appPrivilege = await admin.query<{ allowed: boolean }>(
      "SELECT pg_catalog.has_function_privilege('dz23_app', 'dz23_api.cleanup_operational_test_fixture(text)', 'EXECUTE') AS allowed",
    );
    expect(appPrivilege.rows[0]?.allowed).toBe(false);

    await app.query('BEGIN');
    try {
      const denied = await errorOf(app.query('SELECT * FROM dz23_api.cleanup_operational_test_fixture($1)', ['00000000-0000-4000-8000-000000000000']));
      expect(denied.code).toBe('42501');
    } finally {
      await app.query('ROLLBACK');
    }

    const migratorPrivilege = await admin.query<{ allowed: boolean }>(
      "SELECT pg_catalog.has_function_privilege(CURRENT_USER, 'dz23_api.cleanup_operational_test_fixture(text)', 'EXECUTE') AS allowed",
    );
    expect(migratorPrivilege.rows[0]?.allowed).toBe(true);
  });

  // F0-B8: o comando de limpeza busca o usuário com o dz23_app (public.lookup_user_by_email — a
  // versão em dz23_api que ele chamava não existe) e só abriria o migrador para a limpeza.
  it('test-user:cleanup busca o usuário com o papel do app no banco real', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
    const errors = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
    const opened: string[] = [];
    try {
      const code = await runTestUserCleanupCommand({
        ...validEnv(),
        NODE_ENV: 'development',
        DATABASE_SSL: 'false',
        TEST_USER_EMAIL: `e2e+b8-inexistente-${Date.now()}@dz23.com.br`,
        DATABASE_URL: appUrl,
        DATABASE_MIGRATION_URL: migrationUrl,
      }, [], { createCleanupClient: (url) => { opened.push(url); throw new Error('não deveria abrir'); } });
      expect(lines.join(' ')).toContain('"userFound": false');
      expect(code).toBe(0);
      expect(opened).toEqual([]);
    } finally {
      spy.mockRestore();
      errors.mockRestore();
    }
  });
});
