import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BUSINESS_TIME_ZONE_PATTERN, DEFAULT_BUSINESS_TIME_ZONE } from '../shared/src/business-date.js';

/*
 * F3-FUSO: a migração 20261203001799 e o down (texto). O comportamento no Postgres (padrão, CHECK, lista do worker,
 * recusa do down com dado) está em f3-fuso.integration.test.ts; o ciclo up → down → up em migration-cycle.integration.test.ts.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001799_f3_fuso_empresa.sql';
const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const withoutComments = (text: string) => text.replace(/--[^\n]*/gu, '');

describe(`F3-FUSO: migração ${name}`, () => {
  it('padrão do motor: lock_timeout, só o migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('DZ23_F3_FUSO_DEPENDENCY_MISSING');
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/mu);
  });

  it('coluna timezone na empresa: NOT NULL, padrão America/Sao_Paulo, CHECK de nome IANA válido', () => {
    const code = withoutComments(sql);
    expect(code).toContain(`ADD COLUMN timezone text DEFAULT '${DEFAULT_BUSINESS_TIME_ZONE}'::text NOT NULL`);
    expect(code).toContain('ADD CONSTRAINT companies_timezone_check CHECK (dz23_private.is_business_time_zone(timezone))');
    // O mesmo padrão do TypeScript (backend/shared/src/business-date.ts).
    expect(code).toContain(`'${BUSINESS_TIME_ZONE_PATTERN.source.replace(/\(\?:/gu, '(').replaceAll('\\/', '/')}'`);
    expect(code).toMatch(/pg_catalog\.timezone\(p_zone, '2000-01-01 00:00:00\+00'::timestamp with time zone\)/u);
    expect(code).not.toMatch(/\b(UPDATE|DELETE|INSERT|TRUNCATE|DROP TABLE|DROP COLUMN)\b/u);
  });

  it('lista do worker com o fuso: SECURITY DEFINER, só para dz23_scheduler (nunca dz23_app nem PUBLIC)', () => {
    const code = withoutComments(sql);
    expect(code).toContain('CREATE FUNCTION dz23_private.finance_worker_company_zones()');
    expect(code).toContain('RETURNS TABLE (tenant_id text, company_id text, timezone text)');
    expect(code).toContain('SECURITY DEFINER');
    expect(code).toContain('REVOKE ALL ON FUNCTION dz23_private.finance_worker_company_zones() FROM PUBLIC;');
    expect(code).toContain('REVOKE ALL ON FUNCTION dz23_private.finance_worker_company_zones() FROM dz23_app;');
    expect(code).toContain('GRANT EXECUTE ON FUNCTION dz23_private.finance_worker_company_zones() TO dz23_scheduler;');
    expect(code).toContain('DZ23_F3_FUSO_UP_CHECK');
  });

  it('down: recusa (à prova de RLS) se alguma empresa tem fuso diferente do padrão, antes de mudar qualquer coisa', () => {
    expect(down).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    const code = withoutComments(down);
    const lock = code.indexOf('LOCK TABLE public.companies IN ACCESS EXCLUSIVE MODE;');
    const noForce = code.indexOf('ALTER TABLE public.companies NO FORCE ROW LEVEL SECURITY;');
    const rowSecurity = code.indexOf("SELECT pg_catalog.set_config('row_security', 'off', true);");
    const refusal = code.indexOf('DZ23_F3_FUSO_DOWN_HAS_ROWS');
    const force = code.indexOf('ALTER TABLE public.companies FORCE ROW LEVEL SECURITY;');
    const drop = code.indexOf('DROP COLUMN timezone');
    expect([lock, noForce, rowSecurity, refusal, force, drop].every((index) => index > 0)).toBe(true);
    expect(lock).toBeLessThan(noForce);
    expect(noForce).toBeLessThan(rowSecurity);
    expect(rowSecurity).toBeLessThan(refusal);
    expect(refusal).toBeLessThan(force);
    expect(force).toBeLessThan(drop);
    expect(down).toContain(`timezone <> '${DEFAULT_BUSINESS_TIME_ZONE}'`);
    expect(down).toContain('DROP FUNCTION dz23_private.finance_worker_company_zones();');
    expect(down).toContain('DROP FUNCTION dz23_private.is_business_time_zone(text);');
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
