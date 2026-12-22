import { existsSync, readFileSync } from 'node:fs';

import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import {
  accessProfileGrants,
  accessProfiles,
  accessProfileScopes,
  companyMembershipAccessProfiles,
} from '../api/src/access-control/access.schema.js';
import { ACCESS_SCOPE_TYPES } from '../api/src/access-control/access.types.js';
import {
  COMPANY_ROLE_PRESETS,
  PRESET_PROFILES,
  TENANT_ROLE_PRESETS,
} from '../api/src/access-control/presets.js';
import { ACCESS_ACTIONS } from '../shared/src/access-control.js';
import { F1_ACCESS_RESOURCES, PRE_F5_PRESET_PROFILE_KEYS, presetGrantCountsBeforeF3, presetGrantRowsBeforeF3 } from './helpers/access-matrix-history.js';

/*
 * F1-C1: migração dos perfis de acesso por empresa. Teste estático (o efeito no banco real fica
 * na evidência evidencias/F01/C1, banco descartável dz23_f1_c1). As listas de recursos, ações,
 * perfis prontos e papéis vêm do código (presets.ts e backend/shared), nunca copiadas aqui.
 * F2-A2: a F2 acrescentou recursos no fim de ACCESS_RESOURCES (migração 20261202000100); esta
 * migração gravou só a parte da F1, então compara com a matriz restrita aos recursos da F1.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261201110000_access_profiles.sql';
const upPath = new URL(name, scriptsDir);
const downPath = new URL(`down/${name}`, scriptsDir);
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(upPath);
const down = read(downPath);

const TABLES = ['access_profiles', 'access_profile_grants', 'access_profile_scopes'] as const;
const scope = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";

function quotedList(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);
}

function block(start: string, end: string): string {
  const from = sql.indexOf(start);
  const to = sql.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return sql.slice(from, to);
}

// Mesmas expressões de baseline-schema.test.ts, para a migração passar quando entrar em FORWARD_MIGRATIONS.
const policies = [...sql.matchAll(/^CREATE POLICY (\w+) ON (\w+\.\w+)([ \n][\s\S]*?);$/gmu)].map((match) => ({
  name: match[1]!,
  table: match[2]!,
  text: match[0],
}));

describe(`migração ${name} (F1-C1)`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\\/mu);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F1C1_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
    // Só a cascata de FK (filho some com o perfil); nada de DROP ... CASCADE.
    expect(sql.replace(/ON DELETE CASCADE/gu, '')).not.toMatch(/\bCASCADE\b/u);
    expect(sql).not.toMatch(/^\s*(DROP|TRUNCATE|DELETE)\b/imu);
    expect(sql).not.toMatch(/current_setting\('dz23\.[a-z_]+'::text\)/u);
  });

  it('cria as 3 tabelas por empresa com RLS ligado e forçado', () => {
    for (const table of TABLES) {
      expect(sql, table).toMatch(new RegExp(`^CREATE TABLE public\\.${table} \\(\\n`, 'mu'));
      expect(sql, table).toMatch(new RegExp(`^ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY;$`, 'mu'));
      expect(sql, table).toMatch(new RegExp(`^ALTER TABLE public\\.${table} FORCE ROW LEVEL SECURITY;$`, 'mu'));
      const create = block(`CREATE TABLE public.${table} (`, '\n);');
      expect(create, table).toContain('tenant_id text NOT NULL');
      expect(create, table).toContain('company_id text NOT NULL');
    }
  });

  it('políticas _app_ por tenant_id e company_id para dz23_app e _migrator irrestrita só para o migrador', () => {
    for (const table of TABLES) {
      const names = policies.filter((policy) => policy.table === `public.${table}`).map((policy) => policy.name).sort();
      expect(names, table).toEqual([
        `${table}_app_delete`, `${table}_app_insert`, `${table}_app_read`, `${table}_app_update`, `${table}_migrator`,
      ].sort());
      for (const policy of policies.filter((p) => p.table === `public.${table}`)) {
        if (policy.name.endsWith('_migrator')) {
          expect(policy.text).toMatch(/ TO dz23_migrator\s+USING \(true\) WITH CHECK \(true\);$/u);
          continue;
        }
        expect(policy.text, policy.name).toContain(' TO dz23_app');
        expect(policy.text, policy.name).toContain(scope);
        expect(policy.text, policy.name).not.toMatch(/\(true\)/u);
      }
    }
    // Preset do sistema não sai por DELETE do app (C4 também recusa com 409).
    const deleteProfile = policies.find((policy) => policy.name === 'access_profiles_app_delete')!;
    expect(deleteProfile.text).toContain('FOR DELETE');
    expect(deleteProfile.text).toContain('AND (NOT is_system)');
    for (const policy of policies.filter((p) => /_app_(read|insert|update|delete)$/u.test(p.name))) {
      const command = policy.name.replace(/^.*_app_/u, '');
      expect(policy.text, policy.name).toContain(`FOR ${command === 'read' ? 'SELECT' : command.toUpperCase()} TO dz23_app`);
    }
  });

  it('o check de recurso é igual aos recursos da F1 e o de ações a ACCESS_ACTIONS', () => {
    const resourceCheck = sql.match(/CONSTRAINT access_profile_grants_resource_check CHECK \(resource IN \(([^)]*)\)\)/u);
    expect(resourceCheck).not.toBeNull();
    expect(quotedList(resourceCheck![1]!)).toEqual([...F1_ACCESS_RESOURCES]);

    const actionsCheck = sql.match(/CONSTRAINT access_profile_grants_actions_check CHECK \(([^\n]*)\)/u);
    expect(actionsCheck).not.toBeNull();
    expect(actionsCheck![1]).toContain('pg_catalog.cardinality(actions) > 0');
    const allowed = actionsCheck![1]!.match(/actions OPERATOR\(pg_catalog\.<@\) ARRAY\[([^\]]*)\]::text\[\]/u);
    expect(allowed).not.toBeNull();
    expect(quotedList(allowed![1]!)).toEqual([...ACCESS_ACTIONS]);

    const presetCheck = sql.match(/CONSTRAINT access_profiles_preset_key_check CHECK \(\(preset_key IS NULL\) OR \(preset_key IN \(([^)]*)\)\)\)/u);
    expect(presetCheck).not.toBeNull();
    expect(quotedList(presetCheck![1]!)).toEqual([...PRE_F5_PRESET_PROFILE_KEYS]);

    const scopeCheck = sql.match(/CONSTRAINT access_profile_scopes_scope_type_check CHECK \(scope_type IN \(([^)]*)\)\)/u);
    expect(scopeCheck).not.toBeNull();
    expect(quotedList(scopeCheck![1]!)).toEqual([...ACCESS_SCOPE_TYPES]);
  });

  it('chaves: nome único por empresa, concessão por (perfil, recurso), escopo por (perfil, tipo, id)', () => {
    expect(sql).toContain('CONSTRAINT access_profiles_scope_name_key UNIQUE (tenant_id, company_id, name)');
    expect(sql).toContain('CONSTRAINT access_profile_grants_pkey PRIMARY KEY (profile_id, resource)');
    expect(sql).toContain('CONSTRAINT access_profile_scopes_pkey PRIMARY KEY (profile_id, scope_type, scope_id)');
  });

  it('filhos e vínculo de membro só apontam para perfil da MESMA empresa (FK composta)', () => {
    const target = 'REFERENCES public.access_profiles(tenant_id, company_id, id)';
    expect(sql).toContain('CONSTRAINT access_profiles_scope_id_key UNIQUE (tenant_id, company_id, id)');
    expect(sql).toContain(`CONSTRAINT access_profile_grants_profile_fkey FOREIGN KEY (tenant_id, company_id, profile_id) ${target} ON DELETE CASCADE`);
    expect(sql).toContain(`CONSTRAINT access_profile_scopes_profile_fkey FOREIGN KEY (tenant_id, company_id, profile_id) ${target} ON DELETE CASCADE`);
    expect(sql).toContain('ALTER TABLE public.company_memberships ADD COLUMN access_profile_id uuid;');
    expect(sql).toContain(`ADD CONSTRAINT company_memberships_access_profile_fkey FOREIGN KEY (tenant_id, company_id, access_profile_id) ${target};`);
  });

  it('privilégio mínimo: nada para PUBLIC e só SELECT, INSERT, UPDATE, DELETE para dz23_app', () => {
    for (const table of TABLES) {
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app;`);
      expect(sql, table).toContain(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.${table} TO dz23_app;`);
    }
    expect(sql).not.toMatch(/^GRANT [^\n]*(TRUNCATE|REFERENCES|TRIGGER|ALL)[^\n]*;$/mu);
    expect(sql).not.toMatch(/^GRANT [^\n]* TO PUBLIC;$/mu);
  });

  it('grava em cada empresa os 8 perfis prontos com os nomes de presets.ts', () => {
    const values = block('CROSS JOIN (VALUES', ') AS preset(preset_key, name)');
    const rows = [...values.matchAll(/\('(\w+)', '([^']+)'\)/gu)].map((match) => [match[1], match[2]]);
    expect(rows).toEqual(PRE_F5_PRESET_PROFILE_KEYS.map((key) => [key, PRESET_PROFILES[key].name]));
    // Toda empresa: as de companies e as que só aparecem em company_memberships (vínculo órfão).
    const companies = block('WITH company_scope AS (', ') AS preset(preset_key, name)');
    expect(companies).toContain('FROM public.companies AS company');
    expect(companies).toContain('FROM public.company_memberships AS membership');
  });

  it('as concessões gravadas são exatamente as de presets.ts nos recursos da F1', () => {
    const values = block('INSERT INTO public.access_profile_grants', ') AS preset_grant(preset_key, resource, actions, own_only)');
    const rows = [...values.matchAll(/\('(\w+)', '(\w+)', ARRAY\[([^\]]*)\]::text\[\], (true|false)\)/gu)]
      .map((match) => ({ key: match[1], resource: match[2], actions: quotedList(match[3]!), ownOnly: match[4] === 'true' }));
    expect(rows).toEqual(presetGrantRowsBeforeF3(F1_ACCESS_RESOURCES));
    expect(rows).toHaveLength(90);
  });

  it('liga cada membro ao perfil do papel atual, com o mapa de presets.ts e menor acesso por padrão', () => {
    const mapping = block('CASE', 'END AS preset_key');
    const whens = [...mapping.matchAll(/WHEN (tenant_membership|company_membership)\.role = '(\w+)' THEN '(\w+)'/gu)]
      .map((match) => [match[1], match[2], match[3]]);
    expect(whens).toEqual([
      ...Object.entries(TENANT_ROLE_PRESETS).map(([role, key]) => ['tenant_membership', role, key]),
      ...Object.entries(COMPANY_ROLE_PRESETS).map(([role, key]) => ['company_membership', role, key]),
    ]);
    expect(mapping).toContain("ELSE 'somente_leitura'");
    expect(sql).toContain("tenant_membership.status = 'active'");
    expect(sql).toMatch(/UPDATE public\.company_memberships AS membership\s+SET access_profile_id = profile\.id/u);
  });

  it('a conferência final roda depois de tudo e falha fechada', () => {
    const at = sql.indexOf('DO $f1c1_check$');
    expect(at).toBeGreaterThan(sql.indexOf('UPDATE public.company_memberships'));
    const check = sql.slice(at);
    for (const code of [
      'DZ23_F1C1_RLS_NOT_FORCED', 'DZ23_F1C1_POLICIES_MISSING', 'DZ23_F1C1_PUBLIC_PRIVILEGE',
      'DZ23_F1C1_APP_PRIVILEGE', 'DZ23_F1C1_PRESETS_MISSING', 'DZ23_F1C1_PRESET_GRANTS_MISMATCH',
      'DZ23_F1C1_MEMBER_WITHOUT_PROFILE',
    ]) {
      expect(check, code).toContain(`RAISE EXCEPTION '${code}`);
    }
    const counts = block('DO $f1c1_check$', ') AS expected(preset_key, grant_count)');
    const rows = [...counts.matchAll(/\('(\w+)', (\d+)\)/gu)].map((match) => [match[1], Number(match[2])]);
    expect(rows).toEqual(presetGrantCountsBeforeF3(F1_ACCESS_RESOURCES));
  });

  it('tem down/ que desfaz na ordem inversa, como migrador, e libera a reaplicação', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(down).toContain("SET LOCAL lock_timeout = '5s';");
    expect(down).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(down).not.toMatch(/\bCASCADE\b/u);
    const order = [
      'ALTER TABLE public.company_memberships DROP COLUMN IF EXISTS access_profile_id;',
      'DROP TABLE IF EXISTS public.access_profile_scopes;',
      'DROP TABLE IF EXISTS public.access_profile_grants;',
      'DROP TABLE IF EXISTS public.access_profiles;',
    ].map((statement) => down.indexOf(statement));
    expect(order.every((index) => index > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(down).toContain(`WHERE filename = '${name}'`);
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F1C1_DOWN_INCOMPLETE");
  });
});

describe('esquema Drizzle de access.schema.ts (F1-C1)', () => {
  function sqlColumns(table: string): string[] {
    return block(`CREATE TABLE public.${table} (`, '\n);').split('\n').slice(1)
      .map((line) => line.trim().match(/^([a-z_]+) /u)?.[1])
      .filter((column): column is string => Boolean(column) && column !== 'CONSTRAINT');
  }

  it.each([
    ['access_profiles', accessProfiles],
    ['access_profile_grants', accessProfileGrants],
    ['access_profile_scopes', accessProfileScopes],
  ] as const)('%s tem as mesmas colunas da migração', (table, schema) => {
    const config = getTableConfig(schema);
    expect(config.name).toBe(table);
    expect(config.columns.map((column) => column.name).sort()).toEqual(sqlColumns(table).sort());
  });

  it('company_memberships expõe access_profile_id', () => {
    const config = getTableConfig(companyMembershipAccessProfiles);
    expect(config.name).toBe('company_memberships');
    expect(config.columns.map((column) => column.name)).toContain('access_profile_id');
  });
});
