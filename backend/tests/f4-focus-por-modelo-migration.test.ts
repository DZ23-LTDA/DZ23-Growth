import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FISCAL_PROVIDER_MODELS } from '../api/src/fiscal/profile/index.js';
import { DOCUMENT_KINDS } from '../api/src/fiscal/providers/fiscal-provider.port.js';

/*
 * F4-FOCUS-PONTE: migração 20261210001200_f4_focus_por_modelo.sql (teste estático; o efeito no banco fica em
 * f4-focus-ponte.integration.test.ts, banco descartável dz23_f4_focus).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001200_f4_focus_por_modelo.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F4-FOCUS-PONTE: migração da Focus por modelo (estático)', () => {
  it('existe com o down/, vem depois da G2 (001100), confere papel e dependência, devolve o search_path', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210001100_f4_envios_fiscais.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_FOCUS_POR_MODELO_MIGRATION_ROLE:%'");
    expect(code).toContain("'public.fiscal_profile_versions'");
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(downCode.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('a lista de modelos do banco é a mesma do TS (catálogo dos modelos com motor), sem repetição e só com a Focus ligada', () => {
    const list = /p_models <@ ARRAY\[([^\]]+)\]/u.exec(code)?.[1] ?? '';
    const models = [...list.matchAll(/'([a-z_]+)'/gu)].map((match) => match[1]!);
    expect([...models].sort()).toEqual([...FISCAL_PROVIDER_MODELS].sort());
    expect([...models].sort()).toEqual([...DOCUMENT_KINDS].sort());
    expect(code).toContain('pg_catalog.count(DISTINCT model)');
    expect(code).toContain("(fiscal_provider_models IS NULL) OR (fiscal_provider_override = 'focus_nfe'::text)");
    expect(code).toContain('ADD COLUMN fiscal_provider_models text[];');
  });

  it('a função da regra é IMMUTABLE, do migrador, fora do PUBLIC; o bloco final falha fechado', () => {
    expect(code).toContain('LANGUAGE sql IMMUTABLE');
    expect(code).toContain('OWNER TO dz23_migrator');
    expect(code).toContain('REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_provider_models_is_valid(text[]) FROM PUBLIC;');
    for (const check of ['coluna', 'regra', 'funcao', 'funcao_publica']) expect(code).toContain(`DZ23_F4_FOCUS_POR_MODELO_CHECK:${check}`);
  });

  it('o down recusa com lista gravada e desfaz coluna, regra e função', () => {
    expect(downCode).toContain('DZ23_F4_FOCUS_POR_MODELO_DOWN_HAS_ROWS');
    expect(downCode).toContain('DROP CONSTRAINT fiscal_profile_versions_provider_models_check');
    expect(downCode).toContain('DROP COLUMN fiscal_provider_models');
    expect(downCode).toContain('DROP FUNCTION dz23_private.f4_fiscal_provider_models_is_valid(text[])');
  });
});
