import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F0-E1 (DEC-54): migração 20261128280000 conferida no Postgres real. As tabelas do app de
 * celular (apple_auth_identities e mobile_push_tokens) não existem mais; a do push do navegador
 * (push_subscriptions) continua, com RLS forçado. Só leitura do catálogo: roda quantas vezes precisar.
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('tabelas do app de celular removidas (E1) no banco real', () => {
  const app = new Client({ connectionString: appUrl });
  const admin = new Client({ connectionString: migrationUrl });

  beforeAll(async () => {
    await app.connect();
    await admin.connect();
  });

  afterAll(async () => {
    await Promise.allSettled([app.end(), admin.end()]);
  });

  it('apple_auth_identities e mobile_push_tokens não existem; push_subscriptions existe com RLS forçado', async () => {
    const result = await admin.query<{ apple: string | null; mobile: string | null; web: string | null; forced: boolean | null }>(
      `SELECT pg_catalog.to_regclass('public.apple_auth_identities')::text AS apple,
              pg_catalog.to_regclass('public.mobile_push_tokens')::text AS mobile,
              pg_catalog.to_regclass('public.push_subscriptions')::text AS web,
              (SELECT relforcerowsecurity FROM pg_catalog.pg_class
                WHERE oid = pg_catalog.to_regclass('public.push_subscriptions')) AS forced`,
    );
    expect(result.rows[0]).toEqual({ apple: null, mobile: null, web: 'push_subscriptions', forced: true });
  });

  it('o dz23_app recebe 42P01 ao tocar nas tabelas removidas', async () => {
    for (const table of ['public.apple_auth_identities', 'public.mobile_push_tokens']) {
      await expect(app.query(`SELECT 1 FROM ${table} LIMIT 1`)).rejects.toMatchObject({ code: '42P01' });
    }
  });
});
