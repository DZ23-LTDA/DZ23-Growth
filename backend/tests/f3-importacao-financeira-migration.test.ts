import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { IMPORT_TARGETS } from '../api/src/imports/import.types.js';

/*
 * F3-C7: a migração 20261203001060 (texto). O comportamento no Postgres está em
 * finance-titles-import.integration.test.ts (banco descartável dz23_f3_c7).
 *   - só troca a regra data_import_batches_target_check: os seis destinos (a lista do código), criada
 *     NOT VALID e validada em seguida;
 *   - nada de tabela, coluna, privilégio ou função nova;
 *   - bloco final: regra validada, RLS e políticas do lote, target sem UPDATE para os papéis de execução
 *     e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001060_f3_importacao_financeira.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));

describe(`F3-C7: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_IMPORTACAO_FINANCEIRA_MIGRATION_ROLE");
    for (const table of ['data_import_batches', 'fin_documents', 'fin_settlements']) {
      expect(sql).toContain(`pg_catalog.to_regclass('public.${table}') IS NULL`);
    }
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
  });

  it('a regra nova tem exatamente os destinos do código, NOT VALID e validada em seguida', () => {
    const match = /ADD CONSTRAINT data_import_batches_target_check\s+CHECK \(target IN \(([^)]*)\)\) NOT VALID;/u.exec(sql);
    expect(match).not.toBeNull();
    const listed = match![1]!.split(',').map((item) => item.trim().replace(/^'|'$/gu, ''));
    expect(listed).toEqual([...IMPORT_TARGETS]);
    const drop = sql.indexOf('DROP CONSTRAINT data_import_batches_target_check;');
    const add = sql.indexOf('ADD CONSTRAINT data_import_batches_target_check');
    const validate = sql.indexOf('VALIDATE CONSTRAINT data_import_batches_target_check;');
    expect(drop).toBeGreaterThan(0);
    expect(add).toBeGreaterThan(drop);
    expect(validate).toBeGreaterThan(add);
  });

  it('não cria tabela, coluna, função nem privilégio', () => {
    expect(sql).not.toMatch(/\b(CREATE (TABLE|FUNCTION|OR REPLACE FUNCTION|INDEX|POLICY)|ADD COLUMN|GRANT |REVOKE )/u);
  });

  it('bloco final falha fechada: regra validada, RLS e políticas, target imutável e dono das SECURITY DEFINER', () => {
    const check = sql.slice(sql.indexOf('DO $f3c7_check$'));
    expect(check).toContain('DZ23_F3_IMPORTACAO_FINANCEIRA_TARGET_CHECK');
    expect(check).toContain('c.convalidated');
    expect(check).toContain('relforcerowsecurity');
    expect(check).toContain('DZ23_F3_IMPORTACAO_FINANCEIRA_POLICY_MISSING');
    expect(check).toContain("pg_catalog.has_column_privilege(v_role, 'public.data_import_batches', 'target', 'UPDATE')");
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('DZ23_F3_IMPORTACAO_FINANCEIRA_SECURITY_DEFINER_OWNER');
  });

  it('down: só como migrador, recusa se já há lote dos destinos novos e volta a regra da F2', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain("WHERE target IN ('finance-titles', 'bank-opening-balances')");
    expect(down).toContain("CHECK (target IN ('clientes', 'fornecedores', 'produtos', 'servicos'))");
    expect(down).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
  });
});
