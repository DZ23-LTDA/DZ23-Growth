import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ACCESS_RESOURCES, PRESET_PROFILE_KEYS } from '../shared/src/access-control.js';
import { ADDED_IN_F5J2FIX, presetGrantRowsAtF5A1, presetGrantRowsBeforeF6, presetGrantRowsBeforeFixPend89 } from './helpers/access-matrix-history.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F5-J2-FIX no Postgres real (migração 20261213001300_f5_catalogo_caixa_tecnico.sql), banco descartável dz23_f5_j2fix:
 *   - empresa nova provisionada pela função (como dz23_app) já nasce com products [view] no operador de caixa, no técnico e no estoquista
 *     (matriz inteira de presets.ts);
 *   - empresa existente (perfis prontos como a F5-A1 deixou) ganha a concessão com a migração; os outros perfis e os perfis
 *     próprios não mudam; rodar de novo não duplica;
 *   - concessão de products divergente num perfil pronto → a migração para antes de mudar qualquer coisa;
 *   - ciclo up → down → up (numa transação desfeita no fim): o down tira só as três concessões e volta a função ao corpo
 *     da 20261213000100; o up devolve; fora de transação o down recusa sem mudar nada;
 *   - F5-J2C (T1): o down só tira a concessão exata que o up pôs ([view], sem "só os seus"); diante de uma divergente para
 *     antes de apagar qualquer coisa;
 *   - a empresa B não lê as concessões da A como dz23_app;
 *   - F5-J2C: a conferência final do up/down vale para o banco inteiro; perfil pronto fora do quadro em outra empresa faz
 *     as duas pararem sem mudar nada. Por isso, nas transações desfeitas, os perfis prontos que OUTRAS suítes deixaram no
 *     banco compartilhado ficam de lado (setAsideForeignPresets) e voltam intactos com o ROLLBACK.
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
const NAME = '20261213001300_f5_catalogo_caixa_tecnico.sql';
const upSql = read(new URL(NAME, scriptsDir));
const downSql = read(new URL(`down/${NAME}`, scriptsDir));
const f5a1Sql = read(new URL('20261213000100_f5_recursos_de_acesso.sql', scriptsDir));
// F6-A1: a 20261221000100 (depois desta) troca reports do financeiro e do contador. No ciclo, o down dela roda antes do
// desta e o up depois (ordem do runbook).
const f6AccessUpSql = read(new URL('20261221000100_f6_acesso_relatorios.sql', scriptsDir));
const f6AccessDownSql = read(new URL('down/20261221000100_f6_acesso_relatorios.sql', scriptsDir));
// FIX-PEND-89: a 20261222000300 (depois da F6-A1) dá service_orders [view, edit] ao atendente. No ciclo, o down dela roda antes
// do da F6-A1 e o up depois do up da F6-A1.
const fixPend89UpSql = read(new URL('20261222000300_fix_pend_89_atendente_agenda_os.sql', scriptsDir));
const fixPend89DownSql = read(new URL('down/20261222000300_fix_pend_89_atendente_agenda_os.sql', scriptsDir));
const f5a1Body = f5a1Sql.slice(f5a1Sql.indexOf('AS $provision$') + 'AS $provision$'.length, f5a1Sql.indexOf('$provision$;', f5a1Sql.indexOf('AS $provision$')));

type PgError = { code?: string; message?: string };
type GrantRow = { preset_key: string; resource: string; actions: string[]; own_only: boolean };

const sortRows = (rows: GrantRow[]) => [...rows]
  .sort((left, right) => left.preset_key.localeCompare(right.preset_key) || left.resource.localeCompare(right.resource));
const currentMatrix = (): GrantRow[] => sortRows(PRESET_PROFILE_KEYS.flatMap((key) => PRESET_PROFILES[key].grants
  .map((grant) => ({ preset_key: key, resource: grant.resource, actions: [...grant.actions], own_only: grant.ownOnly }))));
const f5a1Matrix = (): GrantRow[] => sortRows(presetGrantRowsAtF5A1(ACCESS_RESOURCES)
  .map((row) => ({ preset_key: row.key, resource: row.resource, actions: [...row.actions], own_only: row.ownOnly })));
/** F6-A1: a matriz como a 20261213001300 deixou (antes da troca de reports do financeiro e do contador). */
const beforeF6Matrix = (): GrantRow[] => sortRows(presetGrantRowsBeforeF6(ACCESS_RESOURCES)
  .map((row) => ({ preset_key: row.key, resource: row.resource, actions: [...row.actions], own_only: row.ownOnly })));
/** FIX-PEND-89: a matriz como a 20261221000100 (F6-A1) deixou (antes do Editar das OS no atendente). */
const beforeFixPend89Matrix = (): GrantRow[] => sortRows(presetGrantRowsBeforeFixPend89(ACCESS_RESOURCES)
  .map((row) => ({ preset_key: row.key, resource: row.resource, actions: [...row.actions], own_only: row.ownOnly })));
const withoutAdded = (rows: GrantRow[]) => rows.filter((row) => !ADDED_IN_F5J2FIX.some((added) => added.key === row.preset_key && added.resource === row.resource));

describeWithDatabase('F5-J2-FIX: operador de caixa, técnico e estoquista prontos veem o catálogo (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    await cleanup();
    for (const [key, tenantId] of Object.entries(tenants)) {
      await admin.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inquilino SINTETICO F5-J2-FIX', 'active')", [tenantId, `tenant-f5j2fix-${key}-${tenantId}`]);
    }
    for (const [key, companyId] of Object.entries(companies)) {
      await admin.query(
        "INSERT INTO companies (id, tenant_id, slug, name, status, type) VALUES ($1, $2, $3, 'Empresa SINTETICO F5-J2-FIX', 'active', 'services')",
        [companyId, tenantOf(companyId), `company-f5j2fix-${key}-${companyId}`],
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

  /** Provisiona como dz23_app, com a sessão da própria empresa, e confirma. */
  async function provision(companyId: string): Promise<number> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantOf(companyId), companyId]);
      const { rows } = await app.query<{ created: number }>('SELECT dz23_private.provision_company_access_presets($1, $2) AS created', [tenantOf(companyId), companyId]);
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

  /**
   * F5-J2C: a conferência final do up e do down vale para o BANCO INTEIRO (falha fechada: qualquer perfil pronto fora do
   * quadro faz a migração parar). No banco compartilhado da cópia limpa, outras suítes deixam perfis prontos montados à
   * mão como fixture (ex.: audit-trail-endpoint cria "Dono"/"Contador"/"Vendedor" prontos só com customers [view]), que
   * nenhuma migração produz. Dentro da transação deste teste (sempre desfeita no fim), esses perfis de OUTRAS empresas
   * viram perfis próprios por um instante, para a conferência olhar só as empresas deste teste. O ROLLBACK os devolve;
   * a parada da migração diante de um perfil pronto fora do quadro é provada à parte, num teste próprio.
   */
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

  /**
   * Deixa a empresa como a F5-A1 deixou: os 11 perfis prontos sem products no operador de caixa, no técnico e no estoquista
   * (F6-A1: e com reports [view] sem "só os seus" no financeiro e no contador, como antes da 20261221000100; FIX-PEND-89: e com
   * service_orders [view] no atendente, como antes da 20261222000300).
   */
  async function asLeftByF5A1(companyId: string): Promise<void> {
    await admin.query(
      `UPDATE access_profile_grants AS g SET actions = ARRAY['view'], own_only = false FROM access_profiles AS p
        WHERE g.profile_id = p.id AND p.company_id = $1 AND p.is_system AND p.preset_key = 'atendente' AND g.resource = 'service_orders'`,
      [companyId],
    );
    await admin.query(
      `UPDATE access_profile_grants AS g SET actions = ARRAY['view'], own_only = false FROM access_profiles AS p
        WHERE g.profile_id = p.id AND p.company_id = $1 AND p.is_system AND p.preset_key IN ('financeiro', 'contador') AND g.resource = 'reports'`,
      [companyId],
    );
    await admin.query(
      `DELETE FROM access_profile_grants AS g USING access_profiles AS p
        WHERE g.profile_id = p.id AND p.company_id = $1 AND p.is_system AND p.preset_key IN ('operador_caixa', 'tecnico', 'estoquista') AND g.resource = 'products'`,
      [companyId],
    );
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
  });

  it('empresa nova provisionada pela função já nasce com products [view] no operador de caixa, no técnico e no estoquista (matriz inteira)', async () => {
    expect(await provision(companies.a)).toBe(11);
    const rows = await matrix(companies.a);
    expect(rows).toEqual(currentMatrix());
    expect(rows).toContainEqual({ preset_key: 'operador_caixa', resource: 'products', actions: ['view'], own_only: false });
    expect(rows).toContainEqual({ preset_key: 'tecnico', resource: 'products', actions: ['view'], own_only: false });
    expect(rows).toContainEqual({ preset_key: 'estoquista', resource: 'products', actions: ['view'], own_only: false });
    // Nada de fiscal nem de outra ação nos três.
    expect(rows.filter((row) => row.preset_key === 'operador_caixa').map((row) => row.resource).sort()).toEqual(['inventory', 'pos', 'products']);
    expect(rows.filter((row) => row.preset_key === 'tecnico').map((row) => row.resource).sort()).toEqual(['calendar', 'inventory', 'products', 'service_orders']);
    expect(rows.filter((row) => row.preset_key === 'estoquista').map((row) => row.resource).sort()).toEqual(['inventory', 'products', 'purchases']);
    // Idempotente: chamar de novo não cria nada.
    expect(await provision(companies.a)).toBe(0);
    expect(await matrix(companies.a)).toEqual(currentMatrix());
  });

  it('empresa existente (como a F5-A1 deixou) ganha a concessão com a migração; o resto e o perfil próprio não mudam; sem duplicar', async () => {
    expect(await provision(companies.legacy)).toBe(11);
    await asLeftByF5A1(companies.legacy);
    expect(await matrix(companies.legacy)).toEqual(f5a1Matrix());
    const custom = (await admin.query<{ id: string }>(
      "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Caixa próprio F5-J2-FIX') RETURNING id::text", [tenants.a, companies.legacy],
    )).rows[0]!.id;
    await admin.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, 'pos', ARRAY['view', 'create'], true)",
      [custom, tenants.a, companies.legacy],
    );
    const foreignBefore = await foreignPresetCount();
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      await admin.query(upSql);
      await admin.query(upSql);
      const after = await matrix(companies.legacy);
      // F6-A1: esta migração sozinha leva à matriz de antes da F6; a 20261221000100 completa a atual.
      expect(after).toEqual(beforeF6Matrix());
      // Só as três concessões entram; tudo o mais fica exatamente como estava.
      expect(withoutAdded(after)).toEqual(f5a1Matrix());
      await admin.query(f6AccessUpSql);
      expect(await matrix(companies.legacy)).toEqual(beforeFixPend89Matrix());
      await admin.query(fixPend89UpSql);
      expect(await matrix(companies.legacy)).toEqual(currentMatrix());
      const own = await admin.query<{ resource: string; actions: string[]; own_only: boolean }>(
        'SELECT resource, actions, own_only FROM access_profile_grants WHERE profile_id = $1', [custom],
      );
      expect(own.rows).toEqual([{ resource: 'pos', actions: ['view', 'create'], own_only: true }]);
      // A empresa que já tinha a concessão (provisionada pela função nova) não duplica.
      expect(await matrix(companies.a)).toEqual(currentMatrix());
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await matrix(companies.legacy)).toEqual(f5a1Matrix());
    // O que as outras suítes deixaram voltou intacto com o ROLLBACK.
    expect(await foreignPresetCount()).toBe(foreignBefore);
  });

  it('concessão de products divergente num perfil pronto: a migração para antes de mudar qualquer coisa (mensagem clara)', async () => {
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      await asLeftByF5A1(companies.legacy);
      const caixa = (await admin.query<{ id: string }>(
        "SELECT id::text FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key = 'operador_caixa'", [companies.legacy],
      )).rows[0]!.id;
      await admin.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, 'products', ARRAY['view', 'create'], false)",
        [caixa, tenants.a, companies.legacy],
      );
      const before = { matrix: await matrix(companies.legacy), fn: await functionSource() };
      await admin.query('SAVEPOINT tentativa_up');
      const error = await errorOf(admin.query(upSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_up');
      expect(error.code).toBe('P0001');
      expect(error.message).toMatch(/^DZ23_F5_CATALOGO_CAIXA_TECNICO_GRANT_DIVERGENTE/u);
      expect(error.message).toContain('a migração parou sem mudar nada');
      expect(error.message).toContain('1 perfil(is)');
      expect({ matrix: await matrix(companies.legacy), fn: await functionSource() }).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('perfil pronto fora do quadro (montado à mão, como as fixtures de outras suítes) em outra empresa: o up e o down param sem mudar nada', async () => {
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      // A empresa B ganha um "Dono" pronto só com customers [view] — o que nenhuma migração nem a função produzem.
      const dono = (await admin.query<{ id: string }>(
        "INSERT INTO access_profiles (tenant_id, company_id, name, preset_key, is_system) VALUES ($1, $2, 'Dono', 'dono', true) RETURNING id::text",
        [tenants.b, companies.b],
      )).rows[0]!.id;
      await admin.query(
        "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions) VALUES ($1, $2, $3, 'customers', ARRAY['view'])",
        [dono, tenants.b, companies.b],
      );
      const before = { matrix: await matrix(companies.a), fn: await functionSource() };
      await admin.query('SAVEPOINT tentativa_up');
      const up = await errorOf(admin.query(upSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_up');
      expect(up).toMatchObject({ code: 'P0001', message: 'DZ23_F5_CATALOGO_CAIXA_TECNICO_GRANTS_MISMATCH:1' });
      expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual(before);
      await admin.query('SAVEPOINT tentativa_down');
      const down = await errorOf(admin.query(downSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_down');
      expect(down).toMatchObject({ code: 'P0001', message: 'DZ23_F5_CATALOGO_CAIXA_TECNICO_DOWN_GRANTS_MISMATCH:1' });
      expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await matrix(companies.b)).toEqual([]);
  });

  it('ciclo up → down → up: o down tira só as três concessões e volta a função ao corpo da 20261213000100; o up devolve', async () => {
    const custom = (await admin.query<{ id: string }>(
      "INSERT INTO access_profiles (tenant_id, company_id, name) VALUES ($1, $2, 'Técnico próprio F5-J2-FIX') RETURNING id::text", [tenants.a, companies.a],
    )).rows[0]!.id;
    await admin.query(
      "INSERT INTO access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only) VALUES ($1, $2, $3, 'products', ARRAY['view'], false)",
      [custom, tenants.a, companies.a],
    );
    const ownGrants = async () => (await admin.query<{ resource: string }>('SELECT resource FROM access_profile_grants WHERE profile_id = $1', [custom])).rows;
    const foreignBefore = await foreignPresetCount();
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      // F6-A1: ordem inversa do runbook — primeiro o down da 20261221000100. A conferência dele vale para o banco inteiro: a
      // empresa "legacy" ficou montada à mão no quadro da F5-A1 (estado que nenhuma migração real deixa depois da F5-J2-FIX)
      // e sai nesta transação (desfeita no fim).
      await admin.query('DELETE FROM access_profiles WHERE company_id = $1', [companies.legacy]);
      await admin.query(fixPend89DownSql);
      // FIX-REV2: a linha dela sai do ledger, como manda o runbook; sem isso o down da 20261221000100 recusa por ordem inversa.
      await admin.query("DELETE FROM public.schema_migrations WHERE filename = '20261222000300_fix_pend_89_atendente_agenda_os.sql'");
      expect(await matrix(companies.a)).toEqual(beforeFixPend89Matrix());
      await admin.query(f6AccessDownSql);
      expect(await matrix(companies.a)).toEqual(beforeF6Matrix());
      await admin.query(downSql);
      expect(await matrix(companies.a)).toEqual(f5a1Matrix());
      const source = await functionSource();
      expect(source).toBe(f5a1Body);
      expect(source).not.toContain("('operador_caixa', 'products'");
      expect(source).not.toContain("('estoquista', 'products'");
      // Perfil próprio com products não é tocado.
      expect(await ownGrants()).toEqual([{ resource: 'products' }]);
      // Empresa provisionada com a função antiga nasce sem a concessão (como na F5-A1). Chamada pelo migrador (dono da
      // função), DENTRO desta transação: o app, noutra conexão, ainda veria a função confirmada.
      const created = await admin.query<{ created: number }>('SELECT dz23_private.provision_company_access_presets($1, $2) AS created', [tenants.b, companies.b]);
      expect(created.rows[0]!.created).toBe(11);
      expect(await matrix(companies.b)).toEqual(f5a1Matrix());

      await admin.query(upSql);
      expect(await matrix(companies.a)).toEqual(beforeF6Matrix());
      expect(await matrix(companies.b)).toEqual(beforeF6Matrix());
      await admin.query(f6AccessUpSql);
      expect(await matrix(companies.a)).toEqual(beforeFixPend89Matrix());
      expect(await matrix(companies.b)).toEqual(beforeFixPend89Matrix());
      await admin.query(fixPend89UpSql);
      expect(await matrix(companies.a)).toEqual(currentMatrix());
      expect(await matrix(companies.b)).toEqual(currentMatrix());
      expect(await functionSource()).toContain("('tecnico', 'products', ARRAY['view']::text[], false)");
      expect(await functionSource()).toContain("('estoquista', 'products', ARRAY['view']::text[], false)");
      expect(await ownGrants()).toEqual([{ resource: 'products' }]);
    } finally {
      await admin.query('ROLLBACK');
    }
    // A transação foi desfeita: a B ficou sem perfis e a A e a função como antes do ciclo.
    expect(await matrix(companies.b)).toEqual([]);
    expect(await matrix(companies.a)).toEqual(currentMatrix());
    expect(await functionSource()).toContain("('operador_caixa', 'products', ARRAY['view']::text[], false)");
    expect(await foreignPresetCount()).toBe(foreignBefore);
  });

  it('down com concessão de products divergente num perfil pronto: para antes de apagar qualquer coisa (só tira a que o up pôs)', async () => {
    const caixa = (await admin.query<{ id: string }>(
      "SELECT id::text FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key = 'operador_caixa'", [companies.a],
    )).rows[0]!.id;
    await admin.query('BEGIN');
    try {
      await setAsideForeignPresets();
      // Concessão alargada à mão (fora das migrações): o down não pode apagá-la em silêncio.
      await admin.query("UPDATE access_profile_grants SET actions = ARRAY['view', 'create'] WHERE profile_id = $1 AND resource = 'products'", [caixa]);
      const before = { matrix: await matrix(companies.a), fn: await functionSource() };
      await admin.query('SAVEPOINT tentativa_down');
      const error = await errorOf(admin.query(downSql));
      await admin.query('ROLLBACK TO SAVEPOINT tentativa_down');
      expect(error.code).toBe('P0001');
      expect(error.message).toMatch(/^DZ23_F5_CATALOGO_CAIXA_TECNICO_DOWN_GRANT_DIVERGENTE/u);
      expect(error.message).toContain('1 perfil(is)');
      expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await matrix(companies.a)).toEqual(currentMatrix());
  });

  it('down fora de transação explícita (psql sem BEGIN, comando a comando) recusa antes de mudar qualquer coisa', async () => {
    const before = { matrix: await matrix(companies.a), fn: await functionSource() };
    const error = await runDownStatementByStatement(admin, downSql);
    expect(error.message).toBe('DZ23_F5_CATALOGO_CAIXA_TECNICO_DOWN_NOT_IN_TRANSACTION');
    expect({ matrix: await matrix(companies.a), fn: await functionSource() }).toEqual(before);
  });

  it('dz23_app não tira nem alarga a concessão nova do perfil pronto; a empresa B não lê as concessões da A', async () => {
    const caixa = (await admin.query<{ id: string }>(
      "SELECT id::text FROM access_profiles WHERE company_id = $1 AND is_system AND preset_key = 'operador_caixa'", [companies.a],
    )).rows[0]!.id;
    const asA = async (sql: string) => {
      await app.query('BEGIN');
      try {
        await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenants.a, companies.a]);
        return await app.query(sql, [caixa]);
      } finally {
        await app.query('ROLLBACK');
      }
    };
    const widen = await errorOf(asA("UPDATE access_profile_grants SET actions = ARRAY['view', 'create', 'edit'] WHERE profile_id = $1 AND resource = 'products'"));
    expect(widen).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
    const remove = await errorOf(asA("DELETE FROM access_profile_grants WHERE profile_id = $1 AND resource = 'products'"));
    // F5-J2C (T6): o guarda é BEFORE DELETE ... FOR EACH ROW e a linha é visível ao app (o UPDATE acima chegou nela): tem de recusar.
    expect(remove).toMatchObject({ code: '42501', message: 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' });
    expect(await matrix(companies.a)).toEqual(currentMatrix());

    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenants.b, companies.b]);
      const seen = await app.query<{ grants: string }>('SELECT count(*) AS grants FROM access_profile_grants WHERE company_id = $1', [companies.a]);
      expect(seen.rows[0]).toEqual({ grants: '0' });
    } finally {
      await app.query('ROLLBACK');
    }
  });
});
