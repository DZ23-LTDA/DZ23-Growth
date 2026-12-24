import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F6-A1 no Postgres real (migração 20261221000100_f6_acesso_relatorios.sql), banco descartável dz23_f6_a1:
 *   - empresa nova provisionada pela função (como dz23_app) já nasce com reports [view, create, edit, delete] "só os
 *     seus" no financeiro e no contador (matriz inteira de presets.ts); chamar duas vezes não duplica;
 *   - como dz23_app com a sessão da empresa A e p_company_id da B (de outro inquilino), nada é criado na B;
 *   - empresa existente (perfis prontos como a F5 deixou: reports [view]) ganha a troca com a migração; o resto e o
 *     perfil PERSONALIZADO com reports.view não mudam; rodar de novo não muda nada;
 *   - concessão de reports divergente num financeiro/contador pronto → a migração para antes de mudar qualquer coisa;
 *   - ciclo up → down → up (numa transação desfeita no fim): o down devolve [view] só onde a linha é a que o up gravou e
 *     volta a função ao corpo da 20261213001300; o up devolve; fora de transação o down recusa sem mudar nada;
 *   - dz23_app não alarga nem apaga a concessão do perfil pronto (42501); a empresa B não lê as concessões da A.
 * Como na F5 (setAsideForeignPresets): a conferência final do up/down vale para o banco inteiro; nas transações
 * desfeitas, perfis prontos que outras suítes deixaram no banco ficam de lado e voltam intactos com o ROLLBACK.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const tenants = { a: randomUUID(), b: randomUUID() };
const companies = { a: randomUUID(), legacy: randomUUID(), b: randomUUID() };
const tenantOf = (companyId: string) => (companyId === companies.b ? tenants.b : tenants.a);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const NAME = '20261221000100_f6_acesso_relatorios.sql';
const upSql = read(new URL(NAME, scriptsDir));
const downSql = read(new URL(`down/${NAME}`, scriptsDir));
const f5Sql = read(new URL('20261213001300_f5_catalogo_caixa_tecnico.sql', scriptsDir));
const f5Body = f5Sql.slice(f5Sql.indexOf('AS $provision$') + 'AS $provision$'.length, f5Sql.indexOf('$provision$;', f5Sql.indexOf('AS $provision$')));
const DOWN_MARKER = "SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);";
// FIX-PEND-89: a 20261222000300 (seguinte) dá service_orders [view, edit] ao atendente pronto. No ciclo, o down dela roda ANTES do
// down da F6-A1 e o up dela DEPOIS do up da F6-A1 (ordem do runbook).
const FIX_PEND_89 = '20261222000300_fix_pend_89_atendente_agenda_os.sql';
const fixPend89UpSql = read(new URL(FIX_PEND_89, scriptsDir));
const fixPend89DownSql = read(new URL(`down/${FIX_PEND_89}`, scriptsDir));

type PgError = { code?: string; message?: string };
type GrantRow = { preset_key: string; resource: string; actions: string[]; own_only: boolean };

const PROPRIOS = ['view', 'create', 'edit', 'delete'];
const isChanged = (row: { preset_key: string; resource: string }) => row.resource === 'reports' && (row.preset_key === 'financeiro' || row.preset_key === 'contador');

const sortRows = (rows: GrantRow[]) => [...rows]
  .sort((left, right) => left.preset_key.localeCompare(right.preset_key) || left.resource.localeCompare(right.resource));
const currentMatrix = (): GrantRow[] => sortRows(PRESET_PROFILE_KEYS.flatMap((key) => PRESET_PROFILES[key].grants
  .map((grant) => ({ preset_key: key, resource: grant.resource, actions: [...grant.actions], own_only: grant.ownOnly }))));
const isFixPend89 = (row: { preset_key: string; resource: string }) => row.preset_key === 'atendente' && row.resource === 'service_orders';
/** A matriz como a F6-A1 (20261221000100) deixou: a atual com service_orders [view] no atendente (antes da FIX-PEND-89). */
const a1Matrix = (): GrantRow[] => currentMatrix().map((row) => (isFixPend89(row) ? { ...row, actions: ['view'], own_only: false } : row));
/** A matriz como a F5 (20261213001300) deixou: a da F6-A1 com reports [view] sem "só os seus" no financeiro e no contador. */
const f5Matrix = (): GrantRow[] => a1Matrix().map((row) => (isChanged(row) ? { ...row, actions: ['view'], own_only: false } : row));

describeWithDatabase('F6-A1: relatórios próprios para financeiro e contador (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await cleanup();
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F6-A1', 'active')", [tenantId, `tenant-f6a1-${key}-${tenantId}`]);
    }
    for (const [key, companyId] of Object.entries(companies)) {
      await admin.query(
        "INSERT INTO companies (id, tenant_id, slug, name, status, type) VALUES ($1, $2, $3, 'Empresa SINTETICO F6-A1', 'active', 'services')",
        [companyId, tenantOf(companyId), `company-f6a1-${key}-${companyId}`],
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

  /** FIX-REV2: como manda o runbook, o down da 20261222000300 e a linha dela em schema_migrations (numa transação desfeita no fim). */
  async function undoFixPend89(): Promise<void> {
    await admin.query(fixPend89DownSql);
    await admin.query('DELETE FROM public.schema_migrations WHERE filename = $1', [FIX_PEND_89]);
  }

  /** Provisiona como dz23_app, com a sessão de `sessionCompany`, e confirma. */
  async function provision(companyId: string, sessionCompany = companyId, tenantId = tenantOf(companyId)): Promise<number> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantOf(sessionCompany), sessionCompany]);
      const { rows } = await app.query<{ created: number }>('SELECT dz23_private.provision_company_access_presets($1, $2) AS created', [tenantId, companyId]);
      await app.query('COMMIT');
      return rows[0]!.created;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  async function matrix(companyId: string): Promise<GrantRow[]> {
    const { rows } = await admin.query<GrantRow>(
      `SELECT profile.preset_key, grants.resource, grants.actions, grants.own_only
         FROM access_profile_grants AS grants JOIN access_profiles AS profile ON profile.id = grants.profile_id
        WHERE profile.company_id = $1 AND profile.is_system`,
      [companyId],
    );
    return sortRows(rows);
  }

  async function functionSource(): Promise<string> {
    return (await admin.query<{ source: string }>(
      "SELECT prosrc AS source FROM pg_proc WHERE oid = 'dz23_private.provision_company_access_presets(text, text)'::regprocedure",
    )).rows[0]!.source;
  }

  async function setAsideForeignPresets(): Promise<void> {
    await admin.query(
      'UPDATE access_profiles SET is_system = false, preset_key = NULL WHERE is_system AND company_id <> ALL($1::text[])',
      [Object.values(companies)],
    );
  }

  async function foreignPresetCount(): Promise<number> {
    const { rows } = await admin.query<{ total: string }>(
      'SELECT count(*) AS total FROM access_profiles WHERE is_system AND company_id <> ALL($1::text[])', [Object.values(companies)],
    );
    return Number(rows[0]!.total);
  }

  /** Deixa a empresa como a F5 deixou: financeiro e contador prontos com reports [view] sem "só os seus" (e, FIX-PEND-89, o atendente com service_orders [view]). */
  async function asLeftByF5(companyId: string): Promise<void> {
    await admin.query(
      `UPDATE access_profile_grants AS g SET actions = ARRAY['view'], own_only = false
         FROM access_profiles AS p
        WHERE g.profile_id = p.id AND p.company_id = $1 AND p.is_system AND p.preset_key = 'atendente' AND g.resource = 'service_orders'`,
      [companyId],
    );
    await admin.query(
      `UPDATE access_profile_grants AS g SET actions = ARRAY['view'], own_only = false
         FROM access_profiles AS p
        WHERE g.profile_id = p.id AND p.company_id = $1 AND p.is_system AND p.preset_key IN ('financeiro', 'contador') AND g.resource = 'reports'`,
      [companyId],
    );
  }

  async function presetId(companyId: string, presetKey: string): Promise<string> {
    return (await admin.query<{ id: string }>(
      'SELECT id::text FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key = $2', [companyId, presetKey],
    )).rows[0]!.id;
  }

  it('o app roda como dz23_app; a função continua SECURITY DEFINER, dono dz23_migrator, search_path fixo, só dz23_app executa', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
    const { rows } = await admin.query<{ definer: boolean; owner: string; config: string[]; pub: boolean; app: boolean }>(
      `SELECT prosecdef AS definer, pg_get_userbyid(proowner) AS owner, proconfig AS config,
              has_function_privilege('public', oid, 'EXECUTE') AS pub, has_function_privilege('dz23_app', oid, 'EXECUTE') AS app
         FROM pg_proc WHERE oid = 'dz23_private.provision_company_access_presets(text, text)'::regprocedure`,
    );
    expect(rows).toEqual([{ definer: true, owner: 'dz23_migrator', config: ['search_path=pg_catalog'], pub: false, app: true }]);
    expect(await functionSource()).not.toContain('current_setting');
    // O CHECK de recursos é o da F5 (sem recurso novo).
    const check = await admin.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'access_profile_grants_resource_check'",
    );
    expect(check.rows[0]!.def).toContain("'reports'::text");
    expect(check.rows[0]!.def).toContain("'service_orders'::text");
  });

  it('preset financeiro da empresa A com reports create "só os seus"; chamar a função duas vezes não duplica', async () => {
    expect(await provision(companies.a)).toBe(11);
    const rows = await matrix(companies.a);
    expect(rows).toEqual(currentMatrix());
    expect(rows).toContainEqual({ preset_key: 'financeiro', resource: 'reports', actions: PROPRIOS, own_only: true });
    expect(rows).toContainEqual({ preset_key: 'contador', resource: 'reports', actions: PROPRIOS, own_only: true });
    expect(rows).toContainEqual({ preset_key: 'dono', resource: 'reports', actions: ['view', 'create', 'edit', 'delete', 'approve'], own_only: false });
    expect(rows.filter((row) => row.resource === 'reports').map((row) => row.preset_key).sort())
      .toEqual(['administrador', 'contador', 'dono', 'financeiro', 'somente_leitura']);
    expect(await provision(companies.a)).toBe(0);
    expect(await matrix(companies.a)).toEqual(currentMatrix());
  });

  it('como dz23_app com sessão da A e p_company_id da B, nada é criado na B', async () => {
    const error = await errorOf(provision(companies.b, companies.a, tenants.a));
    expect(error).toMatchObject({ code: '42501', message: 'ACCESS_PRESETS_SCOPE_MISMATCH' });
    expect(await matrix(companies.b)).toEqual([]);
    const profiles = await admin.query<{ total: string }>('SELECT count(*) AS total FROM access_profiles WHERE company_id = $1', [companies.b]);
    expect(profiles.rows[0]).toEqual({ total: '0' });
  });

  it('empresa existente (como a F5 deixou) ganha a troca com a migração; perfil personalizado com reports.view não muda; sem duplicar', async () => {
    expect(await provision(companies.legacy)).toBe(11);
    await asLeftByF5(companies.legacy);
    expect(await matrix(companies.legacy)).toEqual(f5Matrix());
    const custom = (await admin.query<{ id: string }>(
      "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Financeiro próprio SINTETICO F6-A1') RETURNING id::text", [tenants.a, companies.legacy],
    )).rows[0]!.id;
    await admin.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, 'reports', ARRAY['view'], false)",
      [custom, tenants.a, companies.legacy],
    );
    const foreignBefore = await foreignPresetCount();
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      await admin.query(upSql);
      await admin.query(upSql);
      const after = await matrix(companies.legacy);
      // FIX-PEND-89: a F6-A1 sozinha leva à matriz de antes da FIX-PEND-89 (o atendente continua só vendo as OS).
      expect(after).toEqual(a1Matrix());
      // Só as duas concessões mudam; tudo o mais fica exatamente como estava.
      expect(after.filter((row) => !isChanged(row))).toEqual(f5Matrix().filter((row) => !isChanged(row)));
      const own = await admin.query<{ resource: string; actions: string[]; own_only: boolean }>(
        'SELECT resource, actions, own_only FROM access_profile_grants WHERE profile_id = $1', [custom],
      );
      expect(own.rows).toEqual([{ resource: 'reports', actions: ['view'], own_only: false }]);
      expect(await matrix(companies.a)).toEqual(currentMatrix());
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await matrix(companies.legacy)).toEqual(f5Matrix());
    expect(await foreignPresetCount()).toBe(foreignBefore);
  });

  it('concessão de reports divergente num financeiro pronto: a migração para antes de mudar qualquer coisa (mensagem clara)', async () => {
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      await asLeftByF5(companies.legacy);
      const financeiro = await presetId(companies.legacy, 'financeiro');
      await admin.query("UPDATE access_profile_grants SET actions = ARRAY['view', 'approve'] WHERE profile_id = $1 AND resource = 'reports'", [financeiro]);
      const before = { matrix: await matrix(companies.legacy), fn: await functionSource() };
      await admin.query('SAVEPOINT tentativa_up');
      const error = await errorOf(admin.query(upSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_up');
      expect(error.code).toBe('P0001');
      expect(error.message).toMatch(/^DZ23_F6_ACESSO_RELATORIOS_GRANT_DIVERGENTE/u);
      expect(error.message).toContain('a migração parou sem mudar nada');
      expect(error.message).toContain('1 perfil(is)');
      expect({ matrix: await matrix(companies.legacy), fn: await functionSource() }).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('ciclo up → down → up: o down devolve [view] e volta a função ao corpo da 20261213001300; o up devolve', async () => {
    const custom = (await admin.query<{ id: string }>(
      "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Contador próprio SINTETICO F6-A1') RETURNING id::text", [tenants.a, companies.a],
    )).rows[0]!.id;
    await admin.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, 'reports', ARRAY['view', 'create', 'edit', 'delete'], true)",
      [custom, tenants.a, companies.a],
    );
    const ownGrants = async () => (await admin.query<{ resource: string; actions: string[]; own_only: boolean }>(
      'SELECT resource, actions, own_only FROM access_profile_grants WHERE profile_id = $1', [custom],
    )).rows;
    const foreignBefore = await foreignPresetCount();
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      // FIX-PEND-89: o down da 20261222000300 (seguinte) roda antes.
      await undoFixPend89();
      expect(await matrix(companies.a)).toEqual(a1Matrix());
      await admin.query(downSql);
      expect(await matrix(companies.a)).toEqual(f5Matrix());
      expect(await functionSource()).toBe(f5Body);
      // Perfil próprio igual ao preset novo não é tocado pelo down (só perfil pronto).
      expect(await ownGrants()).toEqual([{ resource: 'reports', actions: PROPRIOS, own_only: true }]);
      // Empresa provisionada com a função antiga nasce como na F5. Chamada pelo migrador (dono da função), DENTRO desta
      // transação: o app, noutra conexão, ainda veria a função confirmada.
      const created = await admin.query<{ created: number }>('SELECT dz23_private.provision_company_access_presets($1, $2) AS created', [tenants.b, companies.b]);
      expect(created.rows[0]!.created).toBe(11);
      expect(await matrix(companies.b)).toEqual(f5Matrix());

      await admin.query(upSql);
      expect(await matrix(companies.a)).toEqual(a1Matrix());
      expect(await matrix(companies.b)).toEqual(a1Matrix());
      expect(await functionSource()).toContain("('financeiro', 'reports', ARRAY['view', 'create', 'edit', 'delete']::text[], true)");
      expect(await functionSource()).toContain("('contador', 'reports', ARRAY['view', 'create', 'edit', 'delete']::text[], true)");
      expect(await ownGrants()).toEqual([{ resource: 'reports', actions: PROPRIOS, own_only: true }]);
      // FIX-PEND-89: o up da 20261222000300 devolve a matriz atual.
      await admin.query(fixPend89UpSql);
      expect(await matrix(companies.a)).toEqual(currentMatrix());
      expect(await matrix(companies.b)).toEqual(currentMatrix());
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await matrix(companies.b)).toEqual([]);
    expect(await matrix(companies.a)).toEqual(currentMatrix());
    expect(await foreignPresetCount()).toBe(foreignBefore);
  });

  it('FIX-REV2 (REV2-D1): com a 20261222000300 aplicada o down recusa e nada muda; na ordem inversa volta à F5 e sobe de novo', async () => {
    const applied = async () => (await admin.query<{ filename: string }>(
      'SELECT filename FROM public.schema_migrations WHERE filename = ANY($1::text[]) ORDER BY filename', [[NAME, FIX_PEND_89]],
    )).rows.map((row) => row.filename);
    const state = async () => ({ matrix: await matrix(companies.a), fn: await functionSource(), applied: await applied() });
    const foreignBefore = await foreignPresetCount();
    const top = await state();
    expect(top.applied).toEqual([NAME, FIX_PEND_89]);
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      await admin.query('SAVEPOINT tentativa_down');
      const error = await errorOf(admin.query(downSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_down');
      expect(error.code).toBe('P0001');
      expect(error.message).toMatch(/^DZ23_F6_ACESSO_RELATORIOS_DOWN_DEPENDENT_MIGRATION:20261222000300_fix_pend_89_atendente_agenda_os\.sql: /u);
      expect(error.message).toContain('o down parou sem mudar nada');
      expect(await state()).toEqual(top);

      // Ordem do runbook: o down da 20261222000300 e a linha dela; só então o da 20261221000100 e a linha dela.
      await undoFixPend89();
      expect(await applied()).toEqual([NAME]);
      await admin.query(downSql);
      await admin.query('DELETE FROM public.schema_migrations WHERE filename = $1', [NAME]);
      expect(await state()).toEqual({ matrix: f5Matrix(), fn: f5Body, applied: [] });
      // O sintoma do achado: empresa criada DEPOIS do down nasce inteira no quadro da F5.
      await admin.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenants.b, companies.b]);
      expect(await matrix(companies.b)).toEqual(f5Matrix());

      await admin.query(upSql);
      await admin.query(fixPend89UpSql);
      expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual({ matrix: top.matrix, fn: top.fn });
      expect(await matrix(companies.b)).toEqual(currentMatrix());
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await state()).toEqual(top);
    expect(await foreignPresetCount()).toBe(foreignBefore);
  });

  it('FIX-W10: dependente só com FALHA registrada não prende o down; a mesma linha como aplicada volta a recusar', async () => {
    const before = await functionSource();
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      await admin.query(fixPend89DownSql);
      // O motor grava 'failed' quando a migração não entrou: nada dela está no banco.
      await admin.query("UPDATE public.schema_migrations SET status = 'failed', error = 'SINTETICO' WHERE filename = $1", [FIX_PEND_89]);

      await admin.query('SAVEPOINT tentativa_down');
      await admin.query("UPDATE public.schema_migrations SET status = 'applied', error = NULL WHERE filename = $1", [FIX_PEND_89]);
      const refused = await errorOf(admin.query(downSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_down');
      expect(refused.code).toBe('P0001');
      expect(refused.message).toMatch(/^DZ23_F6_ACESSO_RELATORIOS_DOWN_DEPENDENT_MIGRATION:20261222000300_/u);

      expect(await errorOf(admin.query(downSql))).toEqual({ code: 'NO_ERROR' });
      expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual({ matrix: f5Matrix(), fn: f5Body });
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await functionSource()).toBe(before);
  });

  it('down com concessão de reports divergente num contador pronto: para antes de mudar qualquer coisa (só volta a que o up pôs)', async () => {
    const contador = await presetId(companies.a, 'contador');
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      // FIX-REV2: com a 20261222000300 aplicada o down recusa antes, por ordem inversa; aqui só se testa a recusa pela concessão.
      await undoFixPend89();
      await admin.query("UPDATE access_profile_grants SET actions = ARRAY['view', 'create'] WHERE profile_id = $1 AND resource = 'reports'", [contador]);
      const before = { matrix: await matrix(companies.a), fn: await functionSource() };
      await admin.query('SAVEPOINT tentativa_down');
      const error = await errorOf(admin.query(downSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_down');
      expect(error.code).toBe('P0001');
      expect(error.message).toMatch(/^DZ23_F6_ACESSO_RELATORIOS_DOWN_GRANT_DIVERGENTE/u);
      expect(error.message).toContain('1 perfil(is)');
      expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await matrix(companies.a)).toEqual(currentMatrix());
  });

  it('down fora de transação explícita (psql sem BEGIN, comando a comando) recusa antes de mudar qualquer coisa', async () => {
    const before = { matrix: await matrix(companies.a), fn: await functionSource() };
    const at = downSql.indexOf(DOWN_MARKER);
    expect(at).toBeGreaterThan(-1);
    await admin.query(downSql.slice(0, at + DOWN_MARKER.length));
    const error = await errorOf(admin.query(downSql.slice(at + DOWN_MARKER.length)));
    expect(error.message).toBe('DZ23_F6_ACESSO_RELATORIOS_DOWN_NOT_IN_TRANSACTION');
    expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual(before);
  });

  it('dz23_app não alarga nem apaga a concessão do perfil pronto (42501); a empresa B não lê as concessões da A', async () => {
    const financeiro = await presetId(companies.a, 'financeiro');
    const asA = async (sql: string) => {
      await app.query('BEGIN');
      try {
        await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenants.a, companies.a]);
        return await app.query(sql, [financeiro]);
      } finally {
        await app.query('ROLLBACK');
      }
    };
    const widen = await errorOf(asA("UPDATE access_profile_grants SET actions = ARRAY['view', 'create', 'edit', 'delete', 'approve'], own_only = false WHERE profile_id = $1 AND resource = 'reports'"));
    expect(widen).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
    const remove = await errorOf(asA("DELETE FROM access_profile_grants WHERE profile_id = $1 AND resource = 'reports'"));
    expect(remove).toMatchObject({ code: '42501' });
    expect(await matrix(companies.a)).toEqual(currentMatrix());

    await provision(companies.b);
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenants.b, companies.b]);
      const seen = await app.query<{ grants: string }>('SELECT count(*) AS grants FROM access_profile_grants WHERE company_id = $1', [companies.a]);
      expect(seen.rows[0]).toEqual({ grants: '0' });
      // A empresa B não grava concessão na A (RLS).
      const insert = await errorOf(app.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, 'reports', ARRAY['view'], false)",
        [financeiro, tenants.a, companies.a],
      ));
      expect(insert.code).toBe('42501');
    } finally {
      await app.query('ROLLBACK');
    }
    expect(await matrix(companies.a)).toEqual(currentMatrix());
  });
});
