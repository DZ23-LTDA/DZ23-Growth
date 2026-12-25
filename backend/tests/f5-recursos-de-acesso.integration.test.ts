import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import {
  F5_PRESET_PROFILE_KEYS,
  PRE_F5_ACCESS_RESOURCES,
  PRE_F5_PRESET_PROFILE_KEYS,
  presetGrantRowsAtF5A1,
  presetGrantRowsBeforeF5,
} from './helpers/access-matrix-history.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F5-A1 no Postgres real (migração 20261213000100_f5_recursos_de_acesso.sql), banco descartável dz23_f5_a1, como dz23_app:
 *   - o CHECK aceita service_orders e recusa recurso desconhecido; o de preset_key aceita os 3 presets novos;
 *   - provision_company_access_presets grava os 11 perfis e a matriz inteira (técnico: service_orders só as suas), é
 *     idempotente e só cria o que falta; nome ocupado por perfil próprio → sufixo " (perfil pronto)";
 *   - a função continua sem confiar na sessão: com a sessão da empresa A e p_company_id da B não cria nada na B;
 *   - o trecho da migração para empresas que já têm os 8 perfis da F4 leva ao quadro da F5, cria os presets novos e não
 *     duplica; não mexe em perfil próprio;
 *   - o app não muda concessão de preset novo; a empresa B não lê as concessões da A;
 *   - ciclo up → down → up (numa transação desfeita no fim): o down volta à F4 (8 perfis, CHECKs, matriz da F4) e manda
 *     quem tinha preset novo para o "Somente leitura"; o up volta à F5.
 * F5-J2-FIX: a 20261213001300 (depois desta) dá products [view] ao operador de caixa, ao técnico e ao estoquista e recria a função. O que
 * esta migração SOZINHA produz (trecho de dados, ciclo) é a matriz como a F5-A1 gravou (f5a1Matrix); o que a função do banco
 * produz é a matriz atual (currentMatrix). No ciclo, o down da 001300 roda antes do desta (ordem inversa do runbook).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const companies = { a: randomUUID(), b: randomUUID(), bNew: randomUUID(), legacy: randomUUID() };
const member = { user: randomUUID(), membership: randomUUID() };
// FIX-F5-O0: mais duas pessoas, uma em cada preset novo restante (operador de caixa e estoquista), para o down.
const others = { caixa: { user: randomUUID(), membership: randomUUID() }, estoquista: { user: randomUUID(), membership: randomUUID() } };
const totalGrants = PRESET_PROFILE_KEYS.reduce((sum, key) => sum + PRESET_PROFILES[key].grants.length, 0);
// F5-J2-FIX: quantas concessões a 20261213000100 sozinha grava (sem as da 20261213001300).
const totalGrantsAtF5A1 = presetGrantRowsAtF5A1(ACCESS_RESOURCES).length;

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
// FIX-F5-O1: arquivo sumido FALHA (antes virava '' e o teste rodava sem a migração).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000100_f5_recursos_de_acesso.sql', scriptsDir));
const downSql = read(new URL('down/20261213000100_f5_recursos_de_acesso.sql', scriptsDir));
// F5-J2-FIX: a migração seguinte que mexe no mesmo quadro; o down dela roda antes do desta no ciclo.
const catalogFixDownSql = read(new URL('down/20261213001300_f5_catalogo_caixa_tecnico.sql', scriptsDir));
// F6-A1: a 20261221000100 (depois da 001300) troca reports do financeiro e do contador; o down dela roda antes de todos.
const f6AccessDownSql = read(new URL('down/20261221000100_f6_acesso_relatorios.sql', scriptsDir));
// FIX-PEND-89: a 20261222000300 (depois da F6-A1) dá service_orders [view, edit] ao atendente; o down dela roda antes de todos.
const fixPend89DownSql = read(new URL('down/20261222000300_fix_pend_89_atendente_agenda_os.sql', scriptsDir));

type PgError = { code?: string; message?: string };
type GrantRow = { preset_key: string; resource: string; actions: string[]; own_only: boolean };

const sortRows = (rows: GrantRow[]) => [...rows]
  .sort((left, right) => left.preset_key.localeCompare(right.preset_key) || left.resource.localeCompare(right.resource));

const currentMatrix = (): GrantRow[] => sortRows(PRESET_PROFILE_KEYS.flatMap((key) => PRESET_PROFILES[key].grants
  .map((grant) => ({ preset_key: key, resource: grant.resource, actions: [...grant.actions], own_only: grant.ownOnly }))));

const f5a1Matrix = (): GrantRow[] => sortRows(presetGrantRowsAtF5A1(ACCESS_RESOURCES)
  .map((row) => ({ preset_key: row.key, resource: row.resource, actions: [...row.actions], own_only: row.ownOnly })));

const f4Matrix = (): GrantRow[] => sortRows(presetGrantRowsBeforeF5(PRE_F5_ACCESS_RESOURCES)
  .map((row) => ({ preset_key: row.key, resource: row.resource, actions: [...row.actions], own_only: row.ownOnly })));

function section(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

describeWithDatabase('F5-A1: ordens de serviço e presets de caixa, técnico e estoquista', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await cleanup();
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F5-A1', 'active')", [tenantId, `tenant-f5a1-${key}-${tenantId}`]);
    }
    for (const [key, companyId] of Object.entries(companies)) {
      const tenantId = key === 'a' || key === 'legacy' ? tenants.a : tenants.b;
      await admin.query(
        "INSERT INTO companies (id, tenant_id, slug, name, status, type) VALUES ($1, $2, $3, 'Empresa SINTETICO F5-A1', 'active', 'services')",
        [companyId, tenantId, `company-f5a1-${key}-${companyId}`],
      );
    }
    await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'Técnico SINTETICO F5-A1', 'active')", [member.user, `${member.user}@example.com`]);
    for (const other of Object.values(others)) {
      await admin.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, 'Pessoa SINTETICO FIX-F5-O0', 'active')", [other.user, `${other.user}@example.com`]);
    }
  });

  afterAll(async () => {
    await cleanup().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  async function cleanup(): Promise<void> {
    for (const tenantId of Object.values(tenants)) {
      await admin.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM access_profiles WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
    }
    for (const userId of [member.user, ...Object.values(others).map((other) => other.user)]) {
      await admin.query('DELETE FROM users WHERE id::text = $1', [userId]);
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
              (SELECT count(*) FROM access_profile_grants AS g JOIN access_profiles AS p ON p.id = g.profile_id
                WHERE g.company_id = $1 AND p.is_system) AS grants`,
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
    return sortRows(rows);
  }

  async function checkList(table: string, constraint: string): Promise<string[]> {
    const { rows } = await admin.query<{ definition: string }>(
      'SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = $1::regclass AND conname = $2',
      [table, constraint],
    );
    return [...rows[0]!.definition.matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1]!);
  }

  /** Deixa a empresa como a F4 deixou (8 perfis prontos com a matriz da F4), como migrador (dono da tabela). */
  async function revertToF4(companyId: string): Promise<void> {
    await admin.query('DELETE FROM access_profiles WHERE company_id = $1', [companyId]);
    const tenantId = companyId === companies.legacy || companyId === companies.a ? tenants.a : tenants.b;
    for (const key of PRE_F5_PRESET_PROFILE_KEYS) {
      const profile = await admin.query<{ id: string }>(
        'INSERT INTO access_profiles (tenant_id, company_id, name, preset_key, is_system) VALUES ($1, $2, $3, $4, true) RETURNING id::text',
        [tenantId, companyId, PRESET_PROFILES[key].name, key],
      );
      for (const row of f4Matrix().filter((item) => item.preset_key === key)) {
        await admin.query(
          'INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, $4, $5::text[], $6)',
          [profile.rows[0]!.id, tenantId, companyId, row.resource, row.actions, row.own_only],
        );
      }
    }
  }

  it('o app roda como dz23_app; a função: dono dz23_migrator, search_path fixo, sem current_setting, só dz23_app executa', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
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

  it('empresa A: grava os 11 perfis e a matriz inteira; preset "técnico" com service_orders.own_only = true', async () => {
    const first = await asApp({ tenantId: tenants.a, companyId: companies.a }, () => provision(tenants.a, companies.a), true);
    expect(first.rows[0]!.created).toBe(11);
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants });
    const rows = await matrix(companies.a);
    expect(rows).toEqual(currentMatrix());
    expect(rows).toContainEqual({ preset_key: 'tecnico', resource: 'service_orders', actions: ['view', 'edit'], own_only: true });
    expect(rows).toContainEqual({ preset_key: 'operador_caixa', resource: 'pos', actions: ['view', 'create', 'edit'], own_only: true });
    expect(rows).toContainEqual({ preset_key: 'comprador', resource: 'purchases', actions: ['view', 'create', 'edit', 'delete'], own_only: false });
    expect(rows.filter((row) => row.preset_key === 'estoquista' && row.resource === 'inventory')[0]!.actions).not.toContain('approve');
    const names = await admin.query<{ preset_key: string; name: string }>(
      'SELECT preset_key, name FROM access_profiles WHERE company_id = $1 AND preset_key = ANY($2::text[]) ORDER BY preset_key',
      [companies.a, [...F5_PRESET_PROFILE_KEYS]],
    );
    expect(names.rows).toEqual([
      { preset_key: 'estoquista', name: 'Estoquista' },
      { preset_key: 'operador_caixa', name: 'Operador de caixa' },
      { preset_key: 'tecnico', name: 'Técnico' },
    ]);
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

  it('só cria o que falta: concessões e preset novo apagados voltam sem mexer no resto', async () => {
    await asApp({ tenantId: tenants.b, companyId: companies.b }, () => provision(tenants.b, companies.b), true);
    await admin.query("DELETE FROM access_profile_grants WHERE company_id = $1 AND resource = 'service_orders'", [companies.b]);
    await admin.query("DELETE FROM access_profiles WHERE company_id = $1 AND preset_key = 'estoquista'", [companies.b]);
    const refill = await asApp({ tenantId: tenants.b, companyId: companies.b }, () => provision(tenants.b, companies.b), true);
    expect(refill.rows[0]!.created).toBe(1);
    expect(await counts(companies.b)).toEqual({ presets: 11, grants: totalGrants });
    expect(await matrix(companies.b)).toEqual(currentMatrix());
  });

  it('nome ocupado por perfil próprio: o preset nasce com o sufixo e o perfil da empresa fica como está', async () => {
    await asApp({ tenantId: tenants.b, companyId: companies.bNew }, async () => {
      await app.query("INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Técnico')", [tenants.b, companies.bNew]);
      const created = await provision(tenants.b, companies.bNew);
      expect(created.rows[0]!.created).toBe(11);
    }, true);
    const { rows } = await admin.query<{ name: string; preset_key: string | null; is_system: boolean }>(
      "SELECT name, preset_key, is_system FROM access_profiles WHERE company_id = $1 AND name LIKE 'Técnico%' ORDER BY name",
      [companies.bNew],
    );
    expect(rows).toEqual([
      { name: 'Técnico', preset_key: null, is_system: false },
      { name: 'Técnico (perfil pronto)', preset_key: 'tecnico', is_system: true },
    ]);
    expect(await counts(companies.bNew)).toEqual({ presets: 11, grants: totalGrants });
  });

  it('trecho da migração para empresas com os 8 perfis da F4: leva ao quadro da F5, cria os presets novos e não duplica', async () => {
    const backfill = section(upSql, '-- 2a.', '-- 3.');
    await revertToF4(companies.legacy);
    expect(await counts(companies.legacy)).toEqual({ presets: 8, grants: f4Matrix().length });
    expect(await matrix(companies.legacy)).toEqual(f4Matrix());
    // O trecho vale para o banco inteiro: roda numa transação desfeita no fim (não mexe no que outras suítes deixaram).
    await admin.query('BEGIN');
    try {
      await admin.query(backfill);
      await admin.query(backfill);
      // F5-J2-FIX: o trecho desta migração leva ao quadro da F5-A1 (products do caixa e do técnico vêm da 20261213001300).
      expect(await counts(companies.legacy)).toEqual({ presets: 11, grants: totalGrantsAtF5A1 });
      expect(await matrix(companies.legacy)).toEqual(f5a1Matrix());
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await counts(companies.legacy)).toEqual({ presets: 8, grants: f4Matrix().length });
  });

  it('o trecho da migração não mexe em perfil próprio (a empresa decide o que ele tem)', async () => {
    const backfill = section(upSql, '-- 2a.', '-- 3.');
    const custom = await asApp({ tenantId: tenants.a, companyId: companies.a }, async () => {
      const profile = await app.query<{ id: string }>(
        "INSERT INTO access_profiles (tenant_id, company_id, name, preset_key) VALUES ($1, $2, 'Comprador próprio F5-A1', NULL) RETURNING id::text",
        [tenants.a, companies.a],
      );
      await app.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'purchases', ARRAY['view', 'create', 'edit'])",
        [profile.rows[0]!.id, tenants.a, companies.a],
      );
      return profile.rows[0]!.id;
    }, true);
    await admin.query('BEGIN');
    try {
      await admin.query(backfill);
      const { rows } = await admin.query<{ resource: string; actions: string[] }>(
        'SELECT resource, actions FROM access_profile_grants WHERE profile_id = $1 ORDER BY resource', [custom],
      );
      expect(rows).toEqual([{ resource: 'purchases', actions: ['view', 'create', 'edit'] }]);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('CHECKs: perfil próprio aceita service_orders e recusa recurso desconhecido; preset_key aceita só os 11', async () => {
    await asApp({ tenantId: tenants.a, companyId: companies.a }, async () => {
      const custom = await app.query<{ id: string }>(
        "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'OS F5-A1') RETURNING id::text", [tenants.a, companies.a],
      );
      await app.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, 'service_orders', ARRAY['view', 'edit'], true)",
        [custom.rows[0]!.id, tenants.a, companies.a],
      );
      const unknown = await errorOf(app.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'nao_existe', ARRAY['view'])",
        [custom.rows[0]!.id, tenants.a, companies.a],
      ));
      expect(unknown).toMatchObject({ code: '23514' });
    });
    expect(await checkList('access_profile_grants', 'access_profile_grants_resource_check')).toEqual([...ACCESS_RESOURCES]);
    expect(await checkList('access_profiles', 'access_profiles_preset_key_check')).toEqual([...PRESET_PROFILE_KEYS]);
    await admin.query('BEGIN');
    try {
      const badKey = await errorOf(admin.query(
        "INSERT INTO access_profiles (tenant_id, company_id, name, preset_key, is_system) VALUES ($1, $2, 'Inválido F5-A1', 'nao_existe', true)",
        [tenants.a, companies.a],
      ));
      expect(badKey).toMatchObject({ code: '23514' });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('o app não muda concessão de preset novo (nem tira o "só os seus" do técnico, nem dá approve ao caixa)', async () => {
    const { rows } = await admin.query<{ id: string; preset_key: string }>(
      "SELECT id::text, preset_key FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key IN ('tecnico', 'operador_caixa')", [companies.a],
    );
    const tecnico = rows.find((row) => row.preset_key === 'tecnico')!.id;
    const caixa = rows.find((row) => row.preset_key === 'operador_caixa')!.id;
    const ownOnly = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => app.query(
      "UPDATE access_profile_grants SET own_only = false WHERE profile_id = $1 AND resource = 'service_orders'", [tecnico],
    )));
    expect(ownOnly).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
    const approve = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => app.query(
      "UPDATE access_profile_grants SET actions = ARRAY['view', 'create', 'edit', 'approve'] WHERE profile_id = $1 AND resource = 'pos'", [caixa],
    )));
    expect(approve).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
    const removePreset = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => app.query(
      'DELETE FROM access_profiles WHERE id = $1', [tecnico],
    )));
    // A política de DELETE já esconde o perfil pronto (nada apagado) ou o guarda recusa: o preset continua lá.
    expect(['NO_ERROR', '42501']).toContain(removePreset.code);
    expect((await admin.query('SELECT count(*)::int AS total FROM access_profiles WHERE id = $1', [tecnico])).rows[0]!.total).toBe(1);
  });

  it('empresa B não lê as concessões nem os perfis da A como dz23_app (RLS)', async () => {
    const seen = await asApp({ tenantId: tenants.b, companyId: companies.b }, () => app.query<{ grants: string; profiles: string }>(
      `SELECT (SELECT count(*) FROM access_profile_grants WHERE company_id = $1) AS grants,
              (SELECT count(*) FROM access_profiles WHERE company_id = $1) AS profiles`, [companies.a],
    ));
    expect(seen.rows[0]).toEqual({ grants: '0', profiles: '0' });
  });

  it('ciclo up → down → up: o down volta à F4 (quem tinha preset novo vai para "Somente leitura") e o up volta à F5', async () => {
    const tecnico = await admin.query<{ id: string }>(
      "SELECT id::text FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key = 'tecnico'", [companies.a],
    );
    await admin.query(
      "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, 'operator', 'active', $5)",
      [member.membership, tenants.a, companies.a, member.user, tecnico.rows[0]!.id],
    );
    const memberPreset = async () => (await admin.query<{ preset_key: string }>(
      `SELECT profile.preset_key FROM company_memberships AS membership JOIN access_profiles AS profile ON profile.id = membership.access_profile_id
        WHERE membership.id = $1`, [member.membership],
    )).rows[0]?.preset_key;
    expect(await memberPreset()).toBe('tecnico');

    await admin.query('BEGIN');
    try {
      // A migração confere o banco INTEIRO (falha fechada). Outras suítes do mesmo banco deixam perfis "prontos" montados à
      // mão, com concessões parciais, que nenhuma migração real produz. Dentro desta transação (desfeita no fim) os perfis
      // prontos de outros inquilinos saem, para o ciclo medir só a migração.
      const ours = Object.values(tenants);
      await admin.query(
        `UPDATE company_memberships AS membership SET access_profile_id = NULL
           FROM access_profiles AS profile
          WHERE membership.access_profile_id = profile.id AND profile.is_system AND NOT (profile.tenant_id = ANY($1::text[]))`,
        [ours],
      );
      await admin.query('DELETE FROM access_profiles WHERE is_system AND NOT (tenant_id = ANY($1::text[]))', [ours]);
      // F5-J2-FIX: ordem inversa do runbook — primeiro o down da 20261213001300, que volta ao quadro da F5-A1. A conferência
      // dele vale para o banco inteiro: a empresa "legacy" deste arquivo ficou montada à mão no quadro da F4 (estado que
      // nenhuma migração real deixa depois da F5-A1) e sai nesta transação (desfeita no fim).
      await admin.query('DELETE FROM access_profiles WHERE company_id = $1', [companies.legacy]);
      await admin.query(fixPend89DownSql);
      // FIX-REV2: a linha dela sai do ledger, como manda o runbook; sem isso o down da 20261221000100 recusa por ordem inversa.
      await admin.query("DELETE FROM public.schema_migrations WHERE filename = '20261222000300_fix_pend_89_atendente_agenda_os.sql'");
      await admin.query(f6AccessDownSql);
      await admin.query(catalogFixDownSql);
      expect(await matrix(companies.a)).toEqual(f5a1Matrix());
      await admin.query(downSql);
      expect(await checkList('access_profile_grants', 'access_profile_grants_resource_check')).toEqual([...PRE_F5_ACCESS_RESOURCES]);
      expect(await checkList('access_profiles', 'access_profiles_preset_key_check')).toEqual([...PRE_F5_PRESET_PROFILE_KEYS]);
      expect(await counts(companies.a)).toEqual({ presets: 8, grants: f4Matrix().length });
      expect(await matrix(companies.a)).toEqual(f4Matrix());
      expect(await memberPreset()).toBe('somente_leitura');
      const f4Function = (await admin.query<{ source: string }>(
        "SELECT prosrc AS source FROM pg_proc WHERE oid = 'dz23_private.provision_company_access_presets(text, text)'::regprocedure",
      )).rows[0]!.source;
      expect(f4Function).toContain('IF presets <> 8 THEN');
      expect(f4Function).not.toContain('service_orders');

      await admin.query(upSql);
      expect(await checkList('access_profile_grants', 'access_profile_grants_resource_check')).toEqual([...ACCESS_RESOURCES]);
      expect(await checkList('access_profiles', 'access_profiles_preset_key_check')).toEqual([...PRESET_PROFILE_KEYS]);
      // F5-J2-FIX: esta up sozinha volta ao quadro da F5-A1 (a 20261213001300 não foi reaplicada nesta transação).
      expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrantsAtF5A1 });
      expect(await matrix(companies.a)).toEqual(f5a1Matrix());
      expect(await memberPreset()).toBe('somente_leitura');
    } finally {
      await admin.query('ROLLBACK');
    }
    // A transação foi desfeita: tudo como antes do ciclo.
    expect(await memberPreset()).toBe('tecnico');
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants });
  });

  /** Dentro de uma transação do migrador: tira os perfis prontos de outros inquilinos (ver o ciclo acima). */
  async function keepOnlyOurPresets(): Promise<void> {
    const ours = Object.values(tenants);
    await admin.query(
      `UPDATE company_memberships AS membership SET access_profile_id = NULL
         FROM access_profiles AS profile
        WHERE membership.access_profile_id = profile.id AND profile.is_system AND NOT (profile.tenant_id = ANY($1::text[]))`,
      [ours],
    );
    await admin.query('DELETE FROM access_profiles WHERE is_system AND NOT (tenant_id = ANY($1::text[]))', [ours]);
  }

  async function presetIdOf(companyId: string, presetKey: string): Promise<string> {
    const { rows } = await admin.query<{ id: string }>(
      'SELECT id::text FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key = $2', [companyId, presetKey],
    );
    return rows[0]!.id;
  }

  async function presetOfMembership(membershipId: string): Promise<string | null | undefined> {
    const { rows } = await admin.query<{ preset_key: string | null }>(
      `SELECT profile.preset_key FROM company_memberships AS membership
         LEFT JOIN access_profiles AS profile ON profile.id = membership.access_profile_id
        WHERE membership.id = $1`, [membershipId],
    );
    return rows[0]?.preset_key;
  }

  it('FIX-F5-O0 down: cada pessoa num preset novo (técnico, caixa, estoquista) vai para "Somente leitura"; perfil próprio perde só service_orders', async () => {
    await admin.query('BEGIN');
    try {
      await keepOnlyOurPresets();
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, 'operator', 'active', $5)",
        [others.caixa.membership, tenants.a, companies.a, others.caixa.user, await presetIdOf(companies.a, 'operador_caixa')],
      );
      await admin.query(
        "INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status, access_profile_id) VALUES ($1, $2, $3, $4, 'operator', 'active', $5)",
        [others.estoquista.membership, tenants.a, companies.a, others.estoquista.user, await presetIdOf(companies.a, 'estoquista')],
      );
      // Perfil próprio com service_orders e mais duas concessões que existiam na F4.
      const custom = await admin.query<{ id: string }>(
        "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Próprio com OS FIX-F5-O0') RETURNING id::text", [tenants.a, companies.a],
      );
      const customId = custom.rows[0]!.id;
      for (const [resource, actions, ownOnly] of [
        ['service_orders', ['view', 'edit'], true], ['customers', ['view', 'create'], false], ['pos', ['view'], false],
      ] as const) {
        await admin.query(
          'INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, $4, $5::text[], $6)',
          [customId, tenants.a, companies.a, resource, [...actions], ownOnly],
        );
      }
      expect(await presetOfMembership(member.membership)).toBe('tecnico');
      expect(await presetOfMembership(others.caixa.membership)).toBe('operador_caixa');
      expect(await presetOfMembership(others.estoquista.membership)).toBe('estoquista');

      await admin.query(downSql);

      for (const membershipId of [member.membership, others.caixa.membership, others.estoquista.membership]) {
        expect(await presetOfMembership(membershipId), membershipId).toBe('somente_leitura');
      }
      const left = await admin.query<{ resource: string; actions: string[]; own_only: boolean }>(
        'SELECT resource, actions, own_only FROM access_profile_grants WHERE profile_id = $1 ORDER BY resource', [customId],
      );
      // Perfil próprio: só a concessão de service_orders sai; o resto fica exatamente como estava.
      expect(left.rows).toEqual([
        { resource: 'customers', actions: ['view', 'create'], own_only: false },
        { resource: 'pos', actions: ['view'], own_only: false },
      ]);
      const profile = await admin.query<{ total: number }>('SELECT count(*)::int AS total FROM access_profiles WHERE id = $1', [customId]);
      expect(profile.rows[0]!.total).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await presetOfMembership(member.membership)).toBe('tecnico');
    expect(await presetOfMembership(others.caixa.membership)).toBeUndefined();
  });

  it('FIX-F5-O0 down: empresa sem o preset "Somente leitura" com alguém num preset novo → aborta com mensagem clara e nada muda', async () => {
    await admin.query('BEGIN');
    try {
      await keepOnlyOurPresets();
      // A empresa A perde o "Somente leitura" pronto (como migrador, dono da tabela) e o técnico continua no preset novo.
      await admin.query("DELETE FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key = 'somente_leitura'", [companies.a]);
      const before = { counts: await counts(companies.a), matrix: await matrix(companies.a), member: await presetOfMembership(member.membership) };
      expect(before.member).toBe('tecnico');

      await admin.query('SAVEPOINT tentativa_down');
      const error = await errorOf(admin.query(downSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_down');
      // Antes era um 23503 (violação de chave estrangeira) no DELETE dos presets. Agora a conferência para antes de mudar
      // qualquer coisa, com o código do DZ23 e o texto em português.
      expect(error.code).toBe('P0001');
      expect(error.message).toMatch(/^DZ23_F5_ACESSO_DOWN_SEM_SOMENTE_LEITURA/u);
      expect(error.message).toContain('a reversão parou sem mudar nada');
      expect(error.message).toContain('1 pessoa(s)');
      expect(await checkList('access_profile_grants', 'access_profile_grants_resource_check')).toEqual([...ACCESS_RESOURCES]);
      expect(await checkList('access_profiles', 'access_profiles_preset_key_check')).toEqual([...PRESET_PROFILE_KEYS]);
      expect({ counts: await counts(companies.a), matrix: await matrix(companies.a), member: await presetOfMembership(member.membership) }).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await counts(companies.a)).toEqual({ presets: 11, grants: totalGrants });
  });

  it('FIX-F5-O1 down: fora de transação explícita (psql sem BEGIN, comando a comando) recusa antes de mudar qualquer coisa', async () => {
    const before = { counts: await counts(companies.a), member: await presetOfMembership(member.membership) };
    // FIX-F5-O2 (item 9): a guarda não usa mais o relógio; "fora de transação" = comando a comando (o marcador numa transação
    // e o resto noutra). O arquivo inteiro numa mensagem só é uma transação e passa (provado em f5-juncao-o2.integration).
    const error = await runDownStatementByStatement(admin, downSql);
    expect(error.message).toBe('DZ23_F5_ACESSO_DOWN_NOT_IN_TRANSACTION');
    expect(await checkList('access_profile_grants', 'access_profile_grants_resource_check')).toEqual([...ACCESS_RESOURCES]);
    expect({ counts: await counts(companies.a), member: await presetOfMembership(member.membership) }).toEqual(before);
  });

  it('FIX-F5-O0: dz23_app não cria nem muda concessão de preset de sistema, nem grava concessão de outra empresa', async () => {
    const caixa = await presetIdOf(companies.a, 'operador_caixa');
    const insertSystem = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => app.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'customers', ARRAY['view'])",
      [caixa, tenants.a, companies.a],
    )));
    expect(insertSystem).toMatchObject({ code: '42501' });
    const updateSystem = await errorOf(asApp({ tenantId: tenants.a, companyId: companies.a }, () => app.query(
      "UPDATE access_profile_grants SET actions = ARRAY['view', 'create', 'edit', 'delete'] WHERE profile_id = $1 AND resource = 'pos'", [caixa],
    )));
    expect(updateSystem).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });

    // Perfil próprio da A; a sessão é da B.
    const ownA = await asApp({ tenantId: tenants.a, companyId: companies.a }, async () => (await app.query<{ id: string }>(
      "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Próprio da A FIX-F5-O0') RETURNING id::text", [tenants.a, companies.a],
    )).rows[0]!.id, true);
    await asApp({ tenantId: tenants.a, companyId: companies.a }, () => app.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'customers', ARRAY['view'])",
      [ownA, tenants.a, companies.a],
    ), true);
    const crossInsert = await errorOf(asApp({ tenantId: tenants.b, companyId: companies.b }, () => app.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'service_orders', ARRAY['view', 'create', 'edit', 'delete', 'approve'])",
      [ownA, tenants.a, companies.a],
    )));
    expect(crossInsert).toMatchObject({ code: '42501' });
    const crossUpdate = await asApp({ tenantId: tenants.b, companyId: companies.b }, () => app.query(
      "UPDATE access_profile_grants SET actions = ARRAY['view', 'create', 'edit', 'delete', 'approve'] WHERE profile_id = $1", [ownA],
    ), true);
    expect(crossUpdate.rowCount).toBe(0);
    const crossDelete = await asApp({ tenantId: tenants.b, companyId: companies.b }, () => app.query(
      'DELETE FROM access_profile_grants WHERE profile_id = $1', [ownA],
    ), true);
    expect(crossDelete.rowCount).toBe(0);
    // Nada mudou: a concessão da A continua só com ver; o preset do caixa continua com o quadro de presets.ts.
    const { rows } = await admin.query<{ resource: string; actions: string[] }>(
      'SELECT resource, actions FROM access_profile_grants WHERE profile_id = $1 ORDER BY resource', [ownA],
    );
    expect(rows).toEqual([{ resource: 'customers', actions: ['view'] }]);
    const caixaGrants = await admin.query<{ resource: string; actions: string[]; own_only: boolean }>(
      'SELECT resource, actions, own_only FROM access_profile_grants WHERE profile_id = $1 ORDER BY resource', [caixa],
    );
    expect(caixaGrants.rows).toEqual([
      { resource: 'inventory', actions: ['view'], own_only: false },
      { resource: 'pos', actions: ['view', 'create', 'edit'], own_only: true },
      // F5-J2-FIX (20261213001300): o caixa vê o catálogo (leitor de código).
      { resource: 'products', actions: ['view'], own_only: false },
    ]);
  });

  it('R-F5-06 no banco: o vendedor pronto tem pos ver/criar/editar só os seus (fecha o próprio turno)', async () => {
    const vendedor = await presetIdOf(companies.a, 'vendedor');
    const { rows } = await admin.query<{ actions: string[]; own_only: boolean }>(
      "SELECT actions, own_only FROM access_profile_grants WHERE profile_id = $1 AND resource = 'pos'", [vendedor],
    );
    expect(rows).toEqual([{ actions: ['view', 'create', 'edit'], own_only: true }]);
  });
});
