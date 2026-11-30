import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F0-E1b (auditoria Codex da E1, ALTO): a trava "falha se houver linha" das migrações
 * 20261128280000 (E1) e 20261128270000 (B7) precisa VER as linhas. As tabelas têm FORCE ROW LEVEL
 * SECURITY e o dz23_migrator é NOBYPASSRLS: sem política que mostre as linhas a ele, um
 * EXISTS (SELECT 1 FROM tabela) dá falso com linha presente e o DROP apaga dado em silêncio.
 *
 * Como confere, no Postgres real e como dz23_migrator (o papel do motor):
 *   - recria, numa transação, o estado de ANTES da migração (as tabelas do app de celular com o
 *     DDL exato da baseline; o CHECK de provedor da baseline, que aceitava mobile_app);
 *   - grava uma linha de exemplo "por fora", como faria um admin: o dono tira o FORCE só para o
 *     INSERT e o devolve em seguida (o banco de integração não tem URL de superusuário, como no CI).
 *     O estado final é o mesmo: linha gravada, FORCE ligado, nenhuma política que a mostre;
 *   - roda o texto da migração e exige o código de erro dela; sem linha, exige que ela aplique.
 * Tudo termina em ROLLBACK: nada fica no banco, roda quantas vezes precisar.
 */
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readScript = (file: string) => readFileSync(new URL(file, scriptsDir), 'utf8').replace(/\r\n/gu, '\n');
const e1Sql = readScript('20261128280000_e1_remove_tabelas_app_celular.sql');
const b7Sql = readScript('20261128270000_b7_limpeza_final.sql');

const mobileTables = /\bpublic\.(apple_auth_identities|mobile_push_tokens)\b/u;

/** Os comandos da baseline sobre as duas tabelas do app de celular, na ordem da baseline. */
function baselineMobileTableDdl(): string[] {
  const baseline = readScript('20261128100000_baseline_dz23_v1.sql');
  return baseline
    .split(/;\n/u)
    .map((chunk) => chunk.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n').trim())
    .filter((statement) => statement.length > 0 && mobileTables.test(statement));
}

type PgError = { code?: string; message?: string };

async function errorOf(promise: Promise<unknown>): Promise<PgError> {
  try {
    await promise;
  } catch (error) {
    return error as PgError;
  }
  return { code: 'NO_ERROR', message: 'NO_ERROR' };
}

describeWithDatabase('travas "falha se houver linha" das migrações E1 e B7 enxergam linhas sob FORCE RLS', () => {
  const admin = new Client({ connectionString: migrationUrl });

  beforeAll(async () => {
    await admin.connect();
    const who = await admin.query<{ role: string; bypass: boolean; superuser: boolean }>(
      `SELECT CURRENT_USER AS role, rolbypassrls AS bypass, rolsuper AS superuser
       FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER`,
    );
    // A prova só vale com o papel real do motor: dono das tabelas, sem BYPASSRLS.
    expect(who.rows[0]).toEqual({ role: 'dz23_migrator', bypass: false, superuser: false });
  });

  afterAll(async () => {
    await admin.end().catch(() => undefined);
  });

  async function newTenantAndCompany(): Promise<{ tenantId: string; companyId: string }> {
    const tenant = await admin.query<{ id: string }>(
      `INSERT INTO public.tenants (id, slug, name, status)
       VALUES (gen_random_uuid(), 'e2e-e1b-' || substr(md5(random()::text), 1, 12), 'Tenant E1b', 'active')
       RETURNING id`,
    );
    const tenantId = tenant.rows[0]!.id;
    const company = await admin.query<{ id: string }>(
      `INSERT INTO public.companies (id, tenant_id, slug, name, status)
       VALUES (gen_random_uuid(), $1, 'e2e-e1b-' || substr(md5(random()::text), 1, 12), 'Empresa E1b', 'active')
       RETURNING id`,
      [tenantId],
    );
    return { tenantId, companyId: company.rows[0]!.id };
  }

  /** Grava "por fora" (como admin): o dono tira o FORCE só para o INSERT e o religa. */
  async function insertAsOutsider(table: string, insertSql: string, params: unknown[]): Promise<void> {
    await admin.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    await admin.query(insertSql, params);
    await admin.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
  }

  async function forced(table: string): Promise<boolean | null> {
    const result = await admin.query<{ forced: boolean | null }>(
      'SELECT relforcerowsecurity AS forced FROM pg_catalog.pg_class WHERE oid = pg_catalog.to_regclass($1)',
      [table],
    );
    return result.rows[0]?.forced ?? null;
  }

  async function visibleRows(table: string): Promise<number> {
    const result = await admin.query<{ total: string }>(`SELECT count(*)::text AS total FROM ${table}`);
    return Number(result.rows[0]!.total);
  }

  describe('E1 (20261128280000): apple_auth_identities e mobile_push_tokens', () => {
    async function recreatePreE1Tables(): Promise<void> {
      const ddl = baselineMobileTableDdl();
      // 11 comandos por tabela na baseline (CREATE, FORCE, chaves, índices, gatilho, RLS, políticas, ACL).
      expect(ddl).toHaveLength(22);
      for (const statement of ddl) await admin.query(statement);
      expect(await forced('public.apple_auth_identities')).toBe(true);
      expect(await forced('public.mobile_push_tokens')).toBe(true);
    }

    async function insertAppleIdentity(): Promise<void> {
      await insertAsOutsider(
        'public.apple_auth_identities',
        `INSERT INTO public.apple_auth_identities (id, user_id, subject, email)
         VALUES (gen_random_uuid(), gen_random_uuid(), 'e1b-' || gen_random_uuid()::text, 'e1b@dz23.invalid')`,
        [],
      );
    }

    async function insertMobilePushToken(): Promise<void> {
      const { tenantId, companyId } = await newTenantAndCompany();
      await insertAsOutsider(
        'public.mobile_push_tokens',
        `INSERT INTO public.mobile_push_tokens (tenant_id, company_id, user_id, token, platform)
         VALUES ($1, $2, 'e1b-user', 'e1b-token-' || gen_random_uuid()::text, 'android')`,
        [tenantId, companyId],
      );
    }

    async function runE1WithRow(insertRow: () => Promise<void>, table: string): Promise<PgError> {
      await admin.query('BEGIN');
      try {
        await recreatePreE1Tables();
        await insertRow();
        // A armadilha: a linha existe, mas o migrador, sob FORCE RLS, não a vê.
        expect(await forced(table)).toBe(true);
        expect(await visibleRows(table)).toBe(0);
        await admin.query('SAVEPOINT antes_e1');
        const failure = await errorOf(admin.query(e1Sql));
        await admin.query('ROLLBACK TO SAVEPOINT antes_e1');
        // Nada some: a tabela continua lá, com FORCE.
        expect(await forced(table)).toBe(true);
        return failure;
      } finally {
        await admin.query('ROLLBACK');
      }
    }

    it('com identidade Apple gravada, a migração falha com DZ23_E1_APPLE_IDENTITIES_EXIST (não derruba a tabela)', async () => {
      const failure = await runE1WithRow(insertAppleIdentity, 'public.apple_auth_identities');
      expect(failure.message).toBe('DZ23_E1_APPLE_IDENTITIES_EXIST');
    });

    it('com token de push do app gravado, a migração falha com DZ23_E1_MOBILE_PUSH_TOKENS_EXIST (não derruba a tabela)', async () => {
      const failure = await runE1WithRow(insertMobilePushToken, 'public.mobile_push_tokens');
      expect(failure.message).toBe('DZ23_E1_MOBILE_PUSH_TOKENS_EXIST');
    });

    it('sem linhas, a migração aplica: as duas tabelas somem e push_subscriptions fica com FORCE', async () => {
      await admin.query('BEGIN');
      try {
        await recreatePreE1Tables();
        await admin.query(e1Sql);
        const result = await admin.query<{ apple: string | null; mobile: string | null }>(
          `SELECT pg_catalog.to_regclass('public.apple_auth_identities')::text AS apple,
                  pg_catalog.to_regclass('public.mobile_push_tokens')::text AS mobile`,
        );
        expect(result.rows[0]).toEqual({ apple: null, mobile: null });
        expect(await forced('public.push_subscriptions')).toBe(true);
        const rowSecurity = await admin.query<{ value: string }>("SELECT pg_catalog.current_setting('row_security') AS value");
        expect(rowSecurity.rows[0]?.value).toBe('on');
      } finally {
        await admin.query('ROLLBACK');
      }
    });
  });

  describe('B7 (20261128270000): channel_routing com provider mobile_app', () => {
    const preB7Check = "ADD CONSTRAINT chk_channel_routing_provider CHECK ((provider = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text, 'web_chat'::text, 'mobile_app'::text, 'public_api'::text])))";

    async function restorePreB7AndInsertMobileRoute(): Promise<void> {
      await admin.query('ALTER TABLE public.channel_routing DROP CONSTRAINT chk_channel_routing_provider');
      await admin.query(`ALTER TABLE public.channel_routing ${preB7Check}`);
      const { tenantId } = await newTenantAndCompany();
      await insertAsOutsider(
        'public.channel_routing',
        `INSERT INTO public.channel_routing (tenant_id, provider, project, qdrant_collection, channel_key)
         VALUES ($1, 'mobile_app', 'dz23-e1b', 'dz23_e1b', 'e1b-' || gen_random_uuid()::text)`,
        [tenantId],
      );
      expect(await forced('public.channel_routing')).toBe(true);
    }

    async function runB7(): Promise<PgError> {
      await admin.query('SAVEPOINT antes_b7');
      const failure = await errorOf(admin.query(b7Sql));
      await admin.query('ROLLBACK TO SAVEPOINT antes_b7');
      return failure;
    }

    it('com rota mobile_app gravada, a migração falha com DZ23_B7_MOBILE_APP_ROUTES_EXIST', async () => {
      await admin.query('BEGIN');
      try {
        await restorePreB7AndInsertMobileRoute();
        const failure = await runB7();
        expect(failure.message).toBe('DZ23_B7_MOBILE_APP_ROUTES_EXIST');
      } finally {
        await admin.query('ROLLBACK');
      }
    });

    it('a trava não depende da política channel_routing_migrator: sem ela, ainda falha com o código da B7', async () => {
      await admin.query('BEGIN');
      try {
        await restorePreB7AndInsertMobileRoute();
        await admin.query('DROP POLICY channel_routing_migrator ON public.channel_routing');
        expect(await visibleRows('public.channel_routing')).toBe(0);
        const failure = await runB7();
        expect(failure.message).toBe('DZ23_B7_MOBILE_APP_ROUTES_EXIST');
      } finally {
        await admin.query('ROLLBACK');
      }
    });

    it('sem rota mobile_app, a migração aplica e channel_routing termina com FORCE RLS', async () => {
      await admin.query('BEGIN');
      try {
        await admin.query('ALTER TABLE public.channel_routing DROP CONSTRAINT chk_channel_routing_provider');
        await admin.query(`ALTER TABLE public.channel_routing ${preB7Check}`);
        await admin.query(b7Sql);
        const check = await admin.query<{ def: string }>(
          `SELECT pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint
           WHERE conrelid = 'public.channel_routing'::pg_catalog.regclass AND conname = 'chk_channel_routing_provider'`,
        );
        expect(check.rows[0]?.def).not.toContain('mobile_app');
        expect(await forced('public.channel_routing')).toBe(true);
        const rowSecurity = await admin.query<{ value: string }>("SELECT pg_catalog.current_setting('row_security') AS value");
        expect(rowSecurity.rows[0]?.value).toBe('on');
      } finally {
        await admin.query('ROLLBACK');
      }
    });
  });
});
