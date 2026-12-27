import { readFileSync, readdirSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { cleanupEstoqueTenant, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { runDownAutocommitEachStatement, splitSqlStatements } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * FIX-F5-O3 (M2), Postgres real: cada um dos `down/` da F5 rodado como o `psql -f` SEM `ON_ERROR_STOP` e sem BEGIN — cada
 * comando na sua transação (autocommit), um erro não para os seguintes — sobre o banco com TODAS as migrações e com dado
 * (empresa SINTETICA com os perfis prontos da F5). A guarda recusa (fora de transação) e NADA muda: o catálogo (tabelas,
 * colunas, CHECKs, gatilhos e se estão ligados, políticas, RLS/FORCE, funções e corpos) e o conteúdo das tabelas que os downs
 * tocam ficam idênticos. Antes do FIX-F5-O3 a guarda abortava só o próprio DO e os ALTER/DROP seguintes rodavam. As voltas da F7 seguem a mesma regra.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const downDir = new URL('../api/src/database/migration/scripts/down/', import.meta.url);
const downs = readdirSync(downDir).filter((name) => /^(?:20261213\d{6}_f5|20270101\d{6}_f7)_.+\.sql$/u.test(name)).sort().reverse();

/** Retrato do catálogo de public e dz23_private + o conteúdo das tabelas de dado que os downs da F5 mudam. */
const CATALOG_SQL = `
  SELECT pg_catalog.md5(pg_catalog.string_agg(item, E'\\n' ORDER BY item)) AS hash, pg_catalog.count(*)::int AS items FROM (
    SELECT 'rel:' || n.nspname || '.' || c.relname || ':' || c.relkind::text || ':' || c.relrowsecurity || ':' || c.relforcerowsecurity
           || ':' || COALESCE(pg_catalog.array_to_string(c.relacl, ','), '') AS item
      FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public', 'dz23_private') AND c.relkind IN ('r', 'p', 'i', 'v', 'S')
    UNION ALL
    SELECT 'col:' || a.attrelid::regclass::text || '.' || a.attname || ':' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull
           || ':' || COALESCE(pg_catalog.pg_get_expr(d.adbin, d.adrelid), '')
      FROM pg_catalog.pg_attribute AS a
      JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
      LEFT JOIN pg_catalog.pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE n.nspname IN ('public', 'dz23_private') AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped
    UNION ALL
    SELECT 'con:' || con.conrelid::regclass::text || '.' || con.conname || ':' || pg_catalog.pg_get_constraintdef(con.oid)
      FROM pg_catalog.pg_constraint AS con JOIN pg_catalog.pg_namespace AS n ON n.oid = con.connamespace
     WHERE n.nspname IN ('public', 'dz23_private')
    UNION ALL
    SELECT 'trg:' || t.tgrelid::regclass::text || '.' || t.tgname || ':' || t.tgenabled::text || ':' || pg_catalog.pg_get_triggerdef(t.oid)
      FROM pg_catalog.pg_trigger AS t JOIN pg_catalog.pg_class AS c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public', 'dz23_private') AND NOT t.tgisinternal
    UNION ALL
    SELECT 'pol:' || p.polrelid::regclass::text || '.' || p.polname || ':' || COALESCE(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '')
           || ':' || COALESCE(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '')
      FROM pg_catalog.pg_policy AS p
    UNION ALL
    SELECT 'fn:' || n.nspname || '.' || p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || '):' || pg_catalog.md5(p.prosrc)
           || ':' || p.prosecdef || ':' || COALESCE(pg_catalog.array_to_string(p.proconfig, ','), '') || ':' || COALESCE(pg_catalog.array_to_string(p.proacl, ','), '')
      FROM pg_catalog.pg_proc AS p JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('public', 'dz23_private')
  ) AS catalog`;

/**
 * FIX-F5-O3b (R4): o conteúdo das tabelas por inquilino é retratado só para o inquilino DESTE teste — outra suíte gravando no
 * mesmo banco (o CI roda as integrações no mesmo `dz23_test`) não muda o retrato. A tabela global (`privacy_retention_policies`,
 * sem inquilino, que o down da 000360 mexe) e o catálogo do esquema continuam inteiros.
 */
const TENANT_DATA_TABLES = ['access_profiles', 'access_profile_grants', 'company_memberships', 'legacy_migration_reports',
  'inventory_locations', 'inventory_settings', 'pos_terminals', 'pos_settings'];
const GLOBAL_DATA_TABLES = ['privacy_retention_policies'];

describeWithDatabase('FIX-F5-O3 (M2): os down/ da F5 e da F7 em autocommit, comando a comando, não mudam nada (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let tenantId = '';
  let companyId = '';

  async function snapshot(): Promise<Record<string, string>> {
    const catalog = (await admin.query<{ hash: string; items: number }>(CATALOG_SQL)).rows[0]!;
    const result: Record<string, string> = { catalog: `${catalog.items}:${catalog.hash}` };
    for (const table of [...TENANT_DATA_TABLES, ...GLOBAL_DATA_TABLES]) {
      const present = (await admin.query<{ t: string | null }>('SELECT to_regclass($1)::text AS t', [`public.${table}`])).rows[0]!.t;
      if (!present) {
        result[table] = 'ausente';
        continue;
      }
      // O migrador vê todas as linhas destas tabelas (dono sem FORCE, ou política *_migrator USING true).
      const own = TENANT_DATA_TABLES.includes(table);
      const row = (await admin.query<{ n: number; hash: string | null }>(
        `SELECT pg_catalog.count(*)::int AS n, pg_catalog.md5(pg_catalog.string_agg(t::text, E'\\n' ORDER BY t::text)) AS hash FROM public.${table} AS t
          ${own ? 'WHERE t.tenant_id = $1' : ''}`, own ? [tenantId] : [])).rows[0]!;
      result[table] = `${row.n}:${row.hash ?? ''}`;
    }
    return result;
  }

  beforeAll(async () => {
    await admin.connect();
    const created = await createTenantWithCompanies(admin, 'fixo3-downs', 1);
    tenantId = created.tenantId;
    companyId = created.scopes[0]!.companyId;
    // Dado de verdade nas tabelas que os downs tocam: os perfis prontos da F5 (operador de caixa, técnico, estoquista) e as
    // concessões novas — o down da 000100 apagaria/trocaria tudo isso se rodasse.
    await admin.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [tenantId, companyId]);
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('DELETE FROM public.access_profile_grants WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.access_profiles WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [companyId]).catch(() => undefined);
    }
    await admin.end();
  }, 60_000);

  it('o separador de comandos respeita literal com dólar, aspas e comentário', () => {
    expect(splitSqlStatements("SELECT 1; -- a;b\nDO $x$ BEGIN PERFORM 'a;b'; END $x$;\nSELECT ';';")).toEqual([
      'SELECT 1;', " -- a;b\nDO $x$ BEGIN PERFORM 'a;b'; END $x$;", "\nSELECT ';';",
    ]);
  });

  it('FIX-F5-O3b (R4): o retrato do dado olha só o inquilino deste teste — outra suíte gravando no mesmo banco não muda o retrato', async () => {
    const before = await snapshot();
    const outsider = await createTenantWithCompanies(admin, 'fixo3b-vizinha', 1);
    try {
      // O que outra suíte faria ao mesmo tempo no banco compartilhado: perfis prontos e configurações de OUTRO inquilino.
      await admin.query('SELECT dz23_private.provision_company_access_presets($1, $2)', [outsider.tenantId, outsider.scopes[0]!.companyId]);
      expect(await snapshot()).toEqual(before);
    } finally {
      await admin.query('DELETE FROM public.access_profile_grants WHERE tenant_id = $1', [outsider.tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.access_profiles WHERE tenant_id = $1', [outsider.tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, outsider.tenantId, [outsider.scopes[0]!.companyId]).catch(() => undefined);
    }
  });

  it('há dado das empresas (perfis prontos da F5) antes de rodar os downs', async () => {
    const presets = await admin.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM public.access_profiles WHERE tenant_id = $1 AND preset_key IN ('operador_caixa', 'tecnico', 'estoquista')", [tenantId]);
    expect(presets.rows[0]!.n).toBe(3);
  });

  it.each(downs)('%s: recusa fora de transação e deixa catálogo e dado intactos', async (name) => {
    const sql = readFileSync(new URL(name, downDir), 'utf8');
    const before = await snapshot();
    const errors = await runDownAutocommitEachStatement(admin, sql);
    expect(errors.map((error) => error.message), 'a guarda recusa').toEqual([expect.stringMatching(name.includes('_f7_') ? /^DZ23_F7_[A-Z0-9_]+_DOWN_NOT_IN_TRANSACTION$/u : /^DZ23_F5_[A-Z_]+_DOWN_NOT_IN_TRANSACTION$/u)]);
    expect(await snapshot()).toEqual(before);
    expect((await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = pg_backend_pid() AND state LIKE 'idle in transaction%'")).rows[0]!.n).toBe(0);
  }, 60_000);
});
