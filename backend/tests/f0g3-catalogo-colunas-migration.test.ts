import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-G3 (auditoria DeepSeek flash da F0-G2, item a): a 20261128300000 conferia só o privilégio
 * de TABELA (has_table_privilege). Um GRANT por COLUNA (GRANT UPDATE (name) ON plans TO dz23_app)
 * passava sem ser visto. Migração NOVA (a 290000 e a 300000 têm checksum fixo): REVOKE por coluna
 * de INSERT, UPDATE e REFERENCES do dz23_app e de PUBLIC, e conferência final também com
 * has_any_column_privilege. O efeito no banco real está em rls-coverage.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261128310000_f0g3_catalogo_privilegio_coluna.sql';
const path = new URL(name, scriptsDir);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';

describe(`migração ${name} (F0-G3)`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE|DROP)\b/imu);
    expect(sql).not.toMatch(/\bCASCADE\b/u);
    expect(sql).not.toMatch(/^\s*GRANT [^;]*(INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER)/imu);
  });

  it('revoga por coluna INSERT, UPDATE e REFERENCES do dz23_app e de PUBLIC nas duas tabelas', () => {
    expect(sql).toMatch(/REVOKE INSERT \(%I\), UPDATE \(%I\), REFERENCES \(%I\) ON TABLE %s FROM dz23_app/u);
    expect(sql).toMatch(/REVOKE INSERT \(%I\), UPDATE \(%I\), REFERENCES \(%I\) ON TABLE %s FROM PUBLIC/u);
    expect(sql).toContain("ARRAY['public.plans', 'public.plan_features']");
    expect(sql).toMatch(/attnum > 0/u);
    expect(sql).toMatch(/NOT attribute\.attisdropped/u);
  });

  it('a conferência final cobre coluna e tabela, pelo privilégio efetivo, falhando fechado', () => {
    const check = sql.slice(sql.indexOf('DO $f0g3_check$'));
    expect(sql.indexOf('DO $f0g3_check$')).toBeGreaterThan(sql.indexOf('REVOKE INSERT ('));
    expect(check).toContain("pg_catalog.has_any_column_privilege('dz23_app', catalog_table, 'INSERT,UPDATE,REFERENCES')");
    expect(check).toContain("pg_catalog.has_table_privilege('dz23_app', catalog_table, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')");
    expect(check).toContain("pg_catalog.has_table_privilege('dz23_app', catalog_table, 'SELECT')");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F0G3_PLAN_CATALOG_COLUMN_WRITABLE:%'");
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F0G3_PLAN_CATALOG_NOT_READABLE'");
  });

  it('a 290000 e a 300000 não foram alteradas (checksum aplicado é fixo)', () => {
    const hash = (file: string) => createHash('sha256').update(readFileSync(new URL(file, scriptsDir))).digest('hex');
    expect(hash('20261128290000_f0g_plataforma_e_catalogo.sql')).toBe('797ccd17c651ef52aa57a1e772156e183c4e880d1d461d504eb1923675100d07');
    expect(hash('20261128300000_f0g2_catalogo_somente_leitura.sql')).toBe(HASH_300000);
  });
});

const HASH_300000 = '705a292da122c5840fe4db8a3f5f5f891fe4772b0913d3e0ee742b96d603370e';
