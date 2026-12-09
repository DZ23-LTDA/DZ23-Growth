import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-ARRED: a migração 20261203001798 e o down (texto). O comportamento no Postgres está em
 * f3-arred.integration.test.ts (baixa só de encargos aceita, baixa zerada recusada, imputação com razão e evento).
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001798_f3_arred_baixa_de_encargos.sql';
const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const original = read(resolve(scripts, '20261203000300_f3_titulos_e_razao.sql'));
const withoutComments = (text: string) => text.replace(/--[^\n]*/gu, '');

describe(`F3-ARRED: migração ${name}`, () => {
  it('padrão do motor: lock_timeout, só o migrador, dependência (000300), search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain('DZ23_F3_ARRED_DEPENDENCY_MISSING');
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT);/mu);
  });

  it('troca só a restrição de valores da baixa: principal >= 0 e algo a baixar (principal + multa + juros >= 1)', () => {
    const code = withoutComments(sql);
    expect(code.match(/ALTER TABLE/gu)).toHaveLength(2);
    expect(code).toContain('ALTER TABLE public.fin_settlements DROP CONSTRAINT fin_settlements_amounts_check;');
    expect(code).toContain('principal_cents BETWEEN 0 AND 9007199254740991');
    expect(code).toContain('principal_cents + fine_cents + interest_cents >= 1');
    expect(code).not.toMatch(/\b(CREATE|GRANT|REVOKE|UPDATE|DELETE|INSERT|TRUNCATE|DROP TABLE|DROP COLUMN)\b/u);
    expect(code).toContain('DZ23_F3_ARRED_UP_CONSTRAINT');
  });

  it('down: recusa com baixa só de encargos e volta a restrição ao texto da 000300', () => {
    expect(down).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('DZ23_F3_ARRED_DOWN_HAS_ROWS');
    expect(down.indexOf('DZ23_F3_ARRED_DOWN_HAS_ROWS')).toBeLessThan(down.indexOf('DROP CONSTRAINT'));
    const restored = /ADD CONSTRAINT fin_settlements_amounts_check (CHECK \(.*\));/u.exec(down)?.[1];
    expect(restored).toBeDefined();
    expect(original).toContain(`CONSTRAINT fin_settlements_amounts_check ${restored}`);
    expect(down.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });
});
