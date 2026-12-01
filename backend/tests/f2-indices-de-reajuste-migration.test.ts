import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { INDEX_CODES, INDEX_RATE_SOURCES } from '../api/src/integrations/index-rates/index.js';

/*
 * F2-D2: migração 20261202000900_f2_indices_de_reajuste.sql (tabela GLOBAL index_rates, cache dos
 * índices IPCA/IGP-M/INPC do Banco Central). Teste estático; o efeito no banco real (app só lê e só
 * com escopo de inquilino; só o agendador grava; ninguém apaga) fica em index-rates.integration.test.ts,
 * banco dz23_f2_d2.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202000900_f2_indices_de_reajuste.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

const KNOWN_INDEXES = "index_code IN ('ipca', 'igpm', 'inpc')";

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F2_INDICES_DE_REAJUSTE_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE public|INSERT INTO|ALTER TABLE public\.(?!index_rates )/u);
  });

  it('tabela global index_rates: chave (índice, mês), percentual numeric(9,6), fonte e data da busca', () => {
    const table = block(sql, 'CREATE TABLE public.index_rates (', '\n);');
    for (const column of [
      'index_code text NOT NULL,', 'month text NOT NULL,', 'percent numeric(9,6) NOT NULL,', 'source text NOT NULL,',
      'fetched_at timestamp with time zone DEFAULT now() NOT NULL,',
    ]) expect(table).toContain(`\n    ${column}`);
    expect(table, 'sem inquilino: dado público').not.toMatch(/tenant_id|company_id/u);
    expect(table).toContain('CONSTRAINT index_rates_pkey PRIMARY KEY (index_code, month)');
    const codes = table.match(/CONSTRAINT index_rates_index_code_check CHECK \(index_code IN \(([^)]*)\)\)/u);
    expect(codes?.[1]?.split(',').map((code) => code.trim().replace(/'/gu, ''))).toEqual([...INDEX_CODES]);
    expect(table).toContain("CONSTRAINT index_rates_month_check CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')");
    const sources = table.match(/CONSTRAINT index_rates_source_check CHECK \(source IN \(([^)]*)\)\)/u);
    expect(sources?.[1]?.split(',').map((source) => source.trim().replace(/'/gu, ''))).toEqual([...INDEX_RATE_SOURCES]);
    expect(table).toContain('CONSTRAINT index_rates_percent_check CHECK (percent > -100::numeric)');
  });

  it('RLS ligado e forçado; app só LÊ e só com escopo de inquilino; agendador lê, insere e atualiza; ninguém apaga', () => {
    expect(sql).toContain('ALTER TABLE public.index_rates ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE public.index_rates FORCE ROW LEVEL SECURITY;');
    const appSelect = block(sql, 'CREATE POLICY index_rates_app_select ON public.index_rates', ';');
    expect(appSelect).toContain('FOR SELECT TO dz23_app');
    expect(appSelect).toContain("USING (COALESCE(pg_catalog.current_setting('dz23.tenant_id'::text, true), ''::text) <> ''::text)");
    expect(sql).not.toMatch(/CREATE POLICY index_rates_app_(insert|update|delete)/u);
    const schedulerSelect = block(sql, 'CREATE POLICY index_rates_scheduler_select ON public.index_rates', ';');
    expect(schedulerSelect).toContain('FOR SELECT TO dz23_scheduler');
    expect(schedulerSelect).toContain(`USING (${KNOWN_INDEXES})`);
    const schedulerInsert = block(sql, 'CREATE POLICY index_rates_scheduler_insert ON public.index_rates', ';');
    expect(schedulerInsert).toContain('FOR INSERT TO dz23_scheduler');
    expect(schedulerInsert).toContain(`WITH CHECK (${KNOWN_INDEXES} AND source IN ('bcb-sgs', 'simulador'))`);
    const schedulerUpdate = block(sql, 'CREATE POLICY index_rates_scheduler_update ON public.index_rates', ';');
    expect(schedulerUpdate).toContain('FOR UPDATE TO dz23_scheduler');
    expect(schedulerUpdate).toContain(`USING (${KNOWN_INDEXES})`);
    expect(schedulerUpdate).toContain(`WITH CHECK (${KNOWN_INDEXES} AND source IN ('bcb-sgs', 'simulador'))`);
    expect(sql).not.toMatch(/CREATE POLICY index_rates_scheduler_delete/u);
    // Nenhuma política de papel de execução libera tudo (o rls-coverage reprova USING (true)).
    for (const policy of [appSelect, schedulerSelect, schedulerInsert, schedulerUpdate]) expect(policy).not.toMatch(/\(true\)/u);
    expect(sql).toContain('CREATE POLICY index_rates_migrator ON public.index_rates TO dz23_migrator\n  USING (true) WITH CHECK (true);');
    expect(sql).toMatch(/Dado público sem inquilino/u);
  });

  it('privilégio mínimo: PUBLIC e demais papéis sem nada; dz23_app só SELECT; dz23_scheduler SELECT, INSERT, UPDATE', () => {
    expect(sql).toContain('REVOKE ALL ON TABLE public.index_rates FROM PUBLIC;');
    expect(sql).toContain('REVOKE ALL ON TABLE public.index_rates FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    const grants = [...sql.matchAll(/^GRANT (.+) ON TABLE public\.index_rates TO (\w+);$/gmu)].map((m) => `${m[1]} ${m[2]}`);
    expect(grants).toEqual(['SELECT dz23_app', 'SELECT, INSERT, UPDATE dz23_scheduler']);
    expect(sql).not.toMatch(/GRANT[^;]*(DELETE|TRUNCATE)[^;]*index_rates/u);
  });

  it('conferência final que falha fechada: RLS, políticas exatas e privilégio efetivo', () => {
    const check = block(sql, 'DO $f2_indices_de_reajuste_check$', '$f2_indices_de_reajuste_check$;');
    for (const code of [
      'DZ23_F2_INDICES_DE_REAJUSTE_RLS_MISSING',
      'DZ23_F2_INDICES_DE_REAJUSTE_POLICY_MISSING',
      'DZ23_F2_INDICES_DE_REAJUSTE_PRIVILEGE:%',
      'DZ23_F2_INDICES_DE_REAJUSTE_ACCESS_MISSING',
    ]) expect(check).toContain(code);
    for (const policy of ['index_rates_app_select', 'index_rates_scheduler_select', 'index_rates_scheduler_insert', 'index_rates_scheduler_update', 'index_rates_migrator']) {
      expect(check).toContain(`'${policy}'`);
    }
  });

  it('down: só como migrador, apaga a tabela (cache recarregável do Banco Central) e volta o search_path', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DROP TABLE public.index_rates;');
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(down).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/imu);
  });
});
