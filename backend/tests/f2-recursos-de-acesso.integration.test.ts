import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import { F2_ACCESS_RESOURCES } from './helpers/access-matrix-history.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F2-A2 no Postgres real (migração 20261202000100_f2_recursos_de_acesso.sql), banco descartável
 * dz23_f2_a2, como dz23_app:
 *   - o CHECK aceita os recursos da F2 e recusa recurso desconhecido;
 *   - provision_company_access_presets grava a matriz inteira (vendedor: comissões só as suas),
 *     é idempotente e só cria o que falta;
 *   - a função não confia na sessão: com dz23.tenant_id/company_id da empresa A e p_company_id da
 *     B (outro inquilino) NÃO cria nada na B (achado MÉDIO da F1); empresa inexistente idem;
 *   - o trecho de concessões da F2 da migração (perfis prontos já existentes) completa o que falta
 *     e não duplica.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const companies = { a: randomUUID(), b: randomUUID(), bNew: randomUUID() };
const totalGrants = PRESET_PROFILE_KEYS.reduce((sum, key) => sum + PRESET_PROFILES[key].grants.length, 0);
const f2Grants = PRESET_PROFILE_KEYS.reduce(
  (sum, key) => sum + PRESET_PROFILES[key].grants.filter((grant) => (F2_ACCESS_RESOURCES as readonly string[]).includes(grant.resource)).length,
  0,
);

const migrationPath = new URL('../api/src/database/migration/scripts/20261202000100_f2_recursos_de_acesso.sql', import.meta.url);
const migrationSql = existsSync(migrationPath) ? readFileSync(migrationPath, 'utf8').replace(/\r\n/gu, '\n') : '';

const fix18Path = new URL('../api/src/database/migration/scripts/20261202003400_f2_fix18_vendedor_credito_guardas.sql', import.meta.url);
const fix18Sql = existsSync(fix18Path) ? readFileSync(fix18Path, 'utf8').replace(/\r\n/gu, '\n') : '';
const fix18From = fix18Sql.indexOf('DELETE FROM public.access_profile_grants');
/** O DELETE da F2-FIX18 (vendedor pronto sem credit_checks), como está na migração. */
const fix18Removal = fix18From >= 0 ? fix18Sql.slice(fix18From, fix18Sql.indexOf(';', fix18From) + 1) : '';

type PgError = { code?: string; message?: string };

describeWithDatabase('F2-A2: recursos de acesso da F2 e provisionamento sem confiar na sessão', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await cleanup();
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino A2', 'active')", [tenantId, `tenant-a2-${key}-${tenantId}`]);
    }
    for (const [key, companyId] of Object.entries(companies)) {
      const tenantId = key === 'a' ? tenants.a : tenants.b;
      await admin.query(
        "INSERT INTO companies (id, tenant_id, slug, name, status, type) VALUES ($1, $2, $3, 'Empresa A2', 'active', 'services')",
        [companyId, tenantId, `company-a2-${key}-${companyId}`],
      );
    }
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    for (const tenantId of Object.values(tenants)) {
      await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    }
  }

  async function errorOf(promise: Promise<unknown>): Promise<PgError> {
    try {
      await promise;
    } catch (error) {
      return error as PgError;
    }
    return { code: 'NO_ERROR' };
  }

  /** Transação do app com o escopo de sessão dado (o que o dz23_app pode definir à vontade). */
  async function asApp<T>(scope: { tenantId: string; companyId: string }, work: () => Promise<T>, commit = false): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      const result = await work();
      await app.query(commit ? 'COMMIT' : 'ROLLBACK');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  const provision = (tenantId: string, companyId: string) => app.query<{ created: number }>(
    'SELECT dz23_private.provision_company_access_presets($1, $2) AS created', [tenantId, companyId],
  );

  async function counts(companyId: string): Promise<{ presets: number; grants: number }> {
    const { rows } = await admin.query<{ presets: string; grants: string }>(
      `SELECT (SELECT count(*) FROM access_profiles WHERE company_id = $1 AND is_system) AS presets,
              (SELECT count(*) FROM access_profile_grants WHERE company_id = $1) AS grants`,
      [companyId],
    );
    return { presets: Number(rows[0]!.presets), grants: Number(rows[0]!.grants) };
  }

  it('o app roda como dz23_app; a função não lê current_setting e PUBLIC não executa', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query<{ source: string; definer: boolean; pub: boolean; app: boolean }>(
      `SELECT prosrc AS source, prosecdef AS definer,
              has_function_privilege('public', oid, 'EXECUTE') AS pub,
              has_function_privilege('dz23_app', oid, 'EXECUTE') AS app
         FROM pg_proc WHERE oid = 'dz23_private.provision_company_access_presets(text, text)'::regprocedure`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).not.toContain('current_setting');
    expect(rows[0]).toMatchObject({ definer: true, pub: false, app: true });
  });

  it('empresa A: grava os 11 perfis e a matriz inteira; vendedor tem comissões só as suas', async () => {
    const first = await asApp({ tenantId: tenants.a, companyId: companies.a }, () => provision(tenants.a, companies.a), true);
    expect(first.rows[0]!.created).toBe(11); // F5-A1: 11 perfis prontos (8 até a F4)
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants });
    const { rows } = await admin.query<{ preset_key: string; resource: string; actions: string[]; own_only: boolean }>(
      `SELECT profile.preset_key, grants.resource, grants.actions, grants.own_only
         FROM access_profile_grants AS grants JOIN access_profiles AS profile ON profile.id = grants.profile_id
        WHERE profile.company_id = $1 AND grants.resource = ANY($2::text[])
        ORDER BY profile.preset_key, grants.resource`,
      [companies.a, [...F2_ACCESS_RESOURCES]],
    );
    const expected = PRESET_PROFILE_KEYS.flatMap((key) => PRESET_PROFILES[key].grants
      .filter((grant) => (F2_ACCESS_RESOURCES as readonly string[]).includes(grant.resource))
      .map((grant) => ({ preset_key: key, resource: grant.resource, actions: [...grant.actions], own_only: grant.ownOnly })))
      .sort((left, right) => left.preset_key.localeCompare(right.preset_key) || left.resource.localeCompare(right.resource));
    expect(rows).toEqual(expected);
    expect(rows).toContainEqual({ preset_key: 'vendedor', resource: 'commissions', actions: ['view'], own_only: true });
    expect(rows.filter((row) => row.preset_key === 'somente_leitura').map((row) => row.resource).sort())
      .toEqual(['commissions', 'data_imports', 'suppliers']);
  });

  it('chamar duas vezes não duplica', async () => {
    const again = await asApp({ tenantId: tenants.a, companyId: companies.a }, () => provision(tenants.a, companies.a), true);
    expect(again.rows[0]!.created).toBe(0);
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants });
  });

  it('sessão da empresa A e p_company_id da B (outro inquilino): recusa e não cria nada na B', async () => {
    const error = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => provision(tenants.a, companies.bNew), true));
    expect(error).toMatchObject({ code: '42501', message: 'ACCESS_PRESETS_SCOPE_MISMATCH' });
    expect(await counts(companies.bNew)).toEqual({ presets: 0, grants: 0 });
    // Mesmo com a sessão "trocada" para a B pelo próprio app: o inquilino passado (A) não é o da B.
    const forged = await errorOf(asApp({ tenantId: tenants.b, companyId: companies.bNew }, () => provision(tenants.a, companies.bNew), true));
    expect(forged).toMatchObject({ code: '42501', message: 'ACCESS_PRESETS_SCOPE_MISMATCH' });
    expect(await counts(companies.bNew)).toEqual({ presets: 0, grants: 0 });
  });

  it('empresa inexistente ou parâmetros vazios: recusa', async () => {
    for (const [tenantId, companyId] of [[tenants.a, randomUUID()], [tenants.a, ''], ['', companies.a]] as const) {
      const error = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => provision(tenantId, companyId)));
      expect(error, `${tenantId}/${companyId}`).toMatchObject({ code: '42501', message: 'ACCESS_PRESETS_SCOPE_MISMATCH' });
    }
  });

  it('só cria o que falta: concessões da F2 apagadas voltam sem mexer no resto', async () => {
    await asApp({ tenantId: tenants.b, companyId: companies.b }, () => provision(tenants.b, companies.b), true);
    // O migrador (dono da tabela) pode apagar concessão de perfil pronto; o app não.
    await admin.query('DELETE FROM access_profile_grants WHERE company_id = $1 AND resource = ANY($2::text[])', [companies.b, [...F2_ACCESS_RESOURCES]]);
    expect(await counts(companies.b)).toEqual({ presets: 11, grants: totalGrants - f2Grants });
    const refill = await asApp({ tenantId: tenants.b, companyId: companies.b }, () => provision(tenants.b, companies.b), true);
    expect(refill.rows[0]!.created).toBe(0);
    expect(await counts(companies.b)).toEqual({ presets: 11, grants: totalGrants });
  });

  it('trecho da migração para perfis já existentes: completa a F2 e não duplica', async () => {
    const from = migrationSql.indexOf('-- 2. Concessões da F2');
    const to = migrationSql.indexOf('-- 3.', from);
    expect(from).toBeGreaterThan(-1);
    const backfill = migrationSql.slice(from, to);
    await admin.query('DELETE FROM access_profile_grants WHERE company_id = $1 AND resource = ANY($2::text[])', [companies.a, [...F2_ACCESS_RESOURCES]]);
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants - f2Grants });
    await admin.query('BEGIN');
    try {
      await admin.query(backfill);
      await admin.query(backfill);
      // F2-FIX18: a 20261202003400 tira credit_checks do vendedor pronto logo depois (o trecho da 000100 é
      // a matriz de então); a sequência das duas dá a matriz atual de presets.ts.
      expect(fix18Removal).toContain("profile.preset_key = 'vendedor'");
      await admin.query(fix18Removal);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants });
  });

  it('CHECK: perfil próprio aceita recurso da F2 e recusa recurso desconhecido', async () => {
    await asApp({ tenantId: tenants.a, companyId: companies.a }, async () => {
      const custom = await app.query<{ id: string }>(
        "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Compras A2') RETURNING id::text", [tenants.a, companies.a],
      );
      for (const resource of F2_ACCESS_RESOURCES) {
        await app.query(
          "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, $4, ARRAY['view'])",
          [custom.rows[0]!.id, tenants.a, companies.a, resource],
        );
      }
      const unknown = await errorOf(app.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'nao_existe', ARRAY['view'])",
        [custom.rows[0]!.id, tenants.a, companies.a],
      ));
      expect(unknown).toMatchObject({ code: '23514' });
    });
    const { rows } = await admin.query<{ definition: string }>(
      "SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conname = 'access_profile_grants_resource_check'",
    );
    const listed = [...rows[0]!.definition.matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1]);
    expect(listed).toEqual([...ACCESS_RESOURCES]);
  });

  it('o app não muda concessão da F2 em perfil pronto', async () => {
    const { rows } = await admin.query<{ id: string }>(
      "SELECT id::text FROM access_profiles WHERE company_id = $1 AND preset_key = 'vendedor'", [companies.a],
    );
    const error = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => app.query(
      "UPDATE access_profile_grants SET own_only = false WHERE profile_id = $1 AND resource = 'commissions'", [rows[0]!.id],
    )));
    expect(error).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
  });
});
