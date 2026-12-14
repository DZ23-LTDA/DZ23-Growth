import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import { ADDED_IN_F4A1, CHANGED_IN_F4A1, F4_ACCESS_RESOURCES } from './helpers/access-matrix-history.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F4-A1 no Postgres real (migração 20261210000100_f4_recursos_de_acesso.sql), banco descartável
 * dz23_f4_a1, como dz23_app:
 *   - o CHECK aceita fiscal_setup e fiscal_received e recusa recurso desconhecido;
 *   - provision_company_access_presets grava a matriz inteira (vendedor: fiscal só as suas, sem emitir),
 *     é idempotente e só cria o que falta;
 *   - a função continua sem confiar na sessão: com a sessão da empresa A e p_company_id da B não cria
 *     nada na B; dono dz23_migrator, search_path fixo, só dz23_app executa;
 *   - o trecho da migração para perfis já existentes leva o `fiscal` da F3 ao quadro da F4, completa o
 *     que falta e não duplica;
 *   - o app não muda concessão fiscal em perfil pronto.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const companies = { a: randomUUID(), b: randomUUID(), bNew: randomUUID() };
const totalGrants = PRESET_PROFILE_KEYS.reduce((sum, key) => sum + PRESET_PROFILES[key].grants.length, 0);
const isF4Addition = (key: string, resource: string) => (F4_ACCESS_RESOURCES as readonly string[]).includes(resource)
  || ADDED_IN_F4A1.some((added) => added.key === key && added.resource === resource);
const f4Grants = PRESET_PROFILE_KEYS.reduce(
  (sum, key) => sum + PRESET_PROFILES[key].grants.filter((grant) => isF4Addition(key, grant.resource)).length,
  0,
);

const migrationPath = new URL('../api/src/database/migration/scripts/20261210000100_f4_recursos_de_acesso.sql', import.meta.url);
const migrationSql = existsSync(migrationPath) ? readFileSync(migrationPath, 'utf8').replace(/\r\n/gu, '\n') : '';

type PgError = { code?: string; message?: string };
type GrantRow = { preset_key: string; resource: string; actions: string[]; own_only: boolean };

describeWithDatabase('F4-A1: recursos de acesso fiscais e presets', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await cleanup();
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F4-A1', 'active')", [tenantId, `tenant-f4a1-${key}-${tenantId}`]);
    }
    for (const [key, companyId] of Object.entries(companies)) {
      const tenantId = key === 'a' ? tenants.a : tenants.b;
      await admin.query(
        "INSERT INTO companies (id, tenant_id, slug, name, status, type) VALUES ($1, $2, $3, 'Empresa SINTETICO F4-A1', 'active', 'services')",
        [companyId, tenantId, `company-f4a1-${key}-${companyId}`],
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

  async function matrix(companyId: string): Promise<GrantRow[]> {
    const { rows } = await admin.query<GrantRow>(
      `SELECT profile.preset_key, grants.resource, grants.actions, grants.own_only
         FROM access_profile_grants AS grants JOIN access_profiles AS profile ON profile.id = grants.profile_id
        WHERE profile.company_id = $1 AND profile.is_system
        ORDER BY profile.preset_key, grants.resource`,
      [companyId],
    );
    return rows;
  }

  /** Volta (como migrador, dono da tabela) os perfis prontos da empresa à matriz da F3. */
  async function revertToF3(companyId: string): Promise<void> {
    await admin.query('DELETE FROM access_profile_grants WHERE company_id = $1 AND resource = ANY($2::text[])', [companyId, [...F4_ACCESS_RESOURCES]]);
    for (const added of ADDED_IN_F4A1) {
      await admin.query(
        `DELETE FROM access_profile_grants AS grant_row USING access_profiles AS profile
          WHERE grant_row.profile_id = profile.id AND profile.company_id = $1 AND profile.is_system
            AND profile.preset_key = $2 AND grant_row.resource = $3`,
        [companyId, added.key, added.resource],
      );
    }
    for (const change of CHANGED_IN_F4A1) {
      await admin.query(
        `UPDATE access_profile_grants AS grant_row SET actions = $4::text[] FROM access_profiles AS profile
          WHERE grant_row.profile_id = profile.id AND profile.company_id = $1 AND profile.is_system
            AND profile.preset_key = $2 AND grant_row.resource = $3`,
        [companyId, change.key, change.resource, change.before],
      );
    }
  }

  it('o app roda como dz23_app; a função: dono dz23_migrator, search_path fixo, sem current_setting, só dz23_app executa', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    const { rows } = await admin.query<{ source: string; definer: boolean; owner: string; config: string[]; pub: boolean; app: boolean }>(
      `SELECT prosrc AS source, prosecdef AS definer, pg_get_userbyid(proowner) AS owner, proconfig AS config,
              has_function_privilege('public', oid, 'EXECUTE') AS pub,
              has_function_privilege('dz23_app', oid, 'EXECUTE') AS app
         FROM pg_proc WHERE oid = 'dz23_private.provision_company_access_presets(text, text)'::regprocedure`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source).not.toContain('current_setting');
    expect(rows[0]).toMatchObject({ definer: true, owner: 'dz23_migrator', config: ['search_path=pg_catalog'], pub: false, app: true });
  });

  it('empresa A: grava os 11 perfis e a matriz inteira; perfil "vendedor" com fiscal.own_only = true e sem emitir', async () => {
    const first = await asApp({ tenantId: tenants.a, companyId: companies.a }, () => provision(tenants.a, companies.a), true);
    expect(first.rows[0]!.created).toBe(11); // F5-A1: 11 perfis prontos (8 até a F4)
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants });
    const expected = PRESET_PROFILE_KEYS.flatMap((key) => PRESET_PROFILES[key].grants
      .map((grant) => ({ preset_key: key, resource: grant.resource, actions: [...grant.actions], own_only: grant.ownOnly })))
      .sort((left, right) => left.preset_key.localeCompare(right.preset_key) || left.resource.localeCompare(right.resource));
    const rows = await matrix(companies.a);
    expect(rows).toEqual(expected);
    expect(rows).toContainEqual({ preset_key: 'vendedor', resource: 'fiscal', actions: ['view'], own_only: true });
    expect(rows).toContainEqual({ preset_key: 'contador', resource: 'fiscal_setup', actions: ['view', 'edit'], own_only: false });
    expect(rows).toContainEqual({ preset_key: 'financeiro', resource: 'fiscal', actions: ['view', 'create', 'edit'], own_only: false });
    expect(rows.filter((row) => row.preset_key === 'atendente' && row.resource.startsWith('fiscal'))).toEqual([]);
    expect(rows.filter((row) => row.preset_key === 'somente_leitura' && row.resource === 'fiscal_setup')).toEqual([]);
  });

  it('chamar a função duas vezes não duplica', async () => {
    const again = await asApp({ tenantId: tenants.a, companyId: companies.a }, () => provision(tenants.a, companies.a), true);
    expect(again.rows[0]!.created).toBe(0);
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants });
  });

  it('como dz23_app com sessão da A e p_company_id da B: recusa e nada é criado na B', async () => {
    const error = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => provision(tenants.a, companies.bNew), true));
    expect(error).toMatchObject({ code: '42501', message: 'ACCESS_PRESETS_SCOPE_MISMATCH' });
    expect(await counts(companies.bNew)).toEqual({ presets: 0, grants: 0 });
    const forged = await errorOf(asApp({ tenantId: tenants.b, companyId: companies.bNew }, () => provision(tenants.a, companies.bNew), true));
    expect(forged).toMatchObject({ code: '42501', message: 'ACCESS_PRESETS_SCOPE_MISMATCH' });
    expect(await counts(companies.bNew)).toEqual({ presets: 0, grants: 0 });
  });

  it('só cria o que falta: concessões da F4 apagadas voltam sem mexer no resto', async () => {
    await asApp({ tenantId: tenants.b, companyId: companies.b }, () => provision(tenants.b, companies.b), true);
    await admin.query('DELETE FROM access_profile_grants WHERE company_id = $1 AND resource = ANY($2::text[])', [companies.b, [...F4_ACCESS_RESOURCES]]);
    const refill = await asApp({ tenantId: tenants.b, companyId: companies.b }, () => provision(tenants.b, companies.b), true);
    expect(refill.rows[0]!.created).toBe(0);
    expect(await counts(companies.b)).toEqual({ presets: 11, grants: totalGrants });
  });

  it('trecho da migração para perfis já existentes: leva a matriz da F3 ao quadro da F4 e não duplica', async () => {
    const from = migrationSql.indexOf('-- 2a.');
    const to = migrationSql.indexOf('-- 3.', from);
    expect(from).toBeGreaterThan(-1);
    const backfill = migrationSql.slice(from, to);
    const before = await matrix(companies.a);
    await revertToF3(companies.a);
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants - f4Grants });
    const reverted = await matrix(companies.a);
    expect(reverted).toContainEqual({ preset_key: 'financeiro', resource: 'fiscal', actions: ['view'], own_only: false });
    expect(reverted.filter((row) => row.preset_key === 'vendedor' && row.resource === 'fiscal')).toEqual([]);
    await admin.query('BEGIN');
    try {
      await admin.query(backfill);
      await admin.query(backfill);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants });
    expect(await matrix(companies.a)).toEqual(before);
  });

  it('o trecho da migração não mexe em perfil próprio (a empresa decide o que ele tem)', async () => {
    const from = migrationSql.indexOf('-- 2a.');
    const backfill = migrationSql.slice(from, migrationSql.indexOf('-- 3.', from));
    const custom = await asApp({ tenantId: tenants.a, companyId: companies.a }, async () => {
      const profile = await app.query<{ id: string }>(
        "INSERT INTO access_profiles (tenant_id, company_id, name, preset_key) VALUES ($1, $2, 'Financeiro próprio F4-A1', NULL) RETURNING id::text",
        [tenants.a, companies.a],
      );
      await app.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'fiscal', ARRAY['view'])",
        [profile.rows[0]!.id, tenants.a, companies.a],
      );
      return profile.rows[0]!.id;
    }, true);
    await admin.query(backfill);
    const { rows } = await admin.query<{ resource: string; actions: string[] }>(
      'SELECT resource, actions FROM access_profile_grants WHERE profile_id = $1 ORDER BY resource', [custom],
    );
    expect(rows).toEqual([{ resource: 'fiscal', actions: ['view'] }]);
  });

  it('CHECK: perfil próprio aceita os recursos da F4 e recusa recurso desconhecido', async () => {
    await asApp({ tenantId: tenants.a, companyId: companies.a }, async () => {
      const custom = await app.query<{ id: string }>(
        "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Fiscal F4-A1') RETURNING id::text", [tenants.a, companies.a],
      );
      for (const resource of F4_ACCESS_RESOURCES) {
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

  it('o app não muda concessão fiscal em perfil pronto (nem tira o "só os seus" do vendedor, nem dá approve ao contador)', async () => {
    const { rows } = await admin.query<{ id: string; preset_key: string }>(
      "SELECT id::text, preset_key FROM access_profiles WHERE company_id = $1 AND preset_key IN ('vendedor', 'contador')", [companies.a],
    );
    const vendedor = rows.find((row) => row.preset_key === 'vendedor')!.id;
    const contador = rows.find((row) => row.preset_key === 'contador')!.id;
    const ownOnly = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => app.query(
      "UPDATE access_profile_grants SET own_only = false WHERE profile_id = $1 AND resource = 'fiscal'", [vendedor],
    )));
    expect(ownOnly).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
    const approve = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => app.query(
      "UPDATE access_profile_grants SET actions = ARRAY['view', 'edit', 'approve'] WHERE profile_id = $1 AND resource = 'fiscal_setup'", [contador],
    )));
    expect(approve).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
  });

  it('empresa B não lê as concessões da A como dz23_app (RLS)', async () => {
    const seen = await asApp({ tenantId: tenants.b, companyId: companies.b }, () => app.query<{ total: string }>(
      'SELECT count(*) AS total FROM access_profile_grants WHERE company_id = $1', [companies.a],
    ));
    expect(Number(seen.rows[0]!.total)).toBe(0);
  });
});
