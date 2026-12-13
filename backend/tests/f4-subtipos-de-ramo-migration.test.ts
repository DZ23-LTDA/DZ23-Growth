import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { BRANCH_SUBTYPES } from '../shared/src/business-branch.js';

/*
 * F4-M7: migração 20261210000615_f4_subtipos_de_ramo.sql (teste estático; o efeito no banco fica em
 * f4-subtipos-de-ramo.integration.test.ts, banco descartável dz23_f4_m7).
 * A CHECK company_settings_business_subtype_check repete a tabela BRANCH_SUBTYPES; a migração a troca pela lista de hoje.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000615_f4_subtipos_de_ramo.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

const quotedList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(', ');
const NEW_SUBTYPES = ['transporte_carga', 'transporte_passageiros', 'telecom', 'gas_canalizado'];

describe('F4-M7: migração dos subtipos de ramo (estático)', () => {
  it('existe com o down/, ordena depois da D6 (000560) e antes da 000620 de M1 e M4, e roda como o migrador', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000560_f4_certificados_e_segredos.sql').toBe(true);
    expect(name < '20261210000620').toBe(true);
    expect(name > '20261210000600').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_SUBTIPOS_MIGRATION_ROLE:%'");
    expect(code).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(code).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|\bCASCADE\b/u);
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('não mexe em dado nem em política: só troca a CHECK do subtipo', () => {
    expect(code).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE)\b/imu);
    expect(code).not.toMatch(/\b(CREATE|ALTER|DROP) POLICY\b/u);
    expect(code).not.toMatch(/\b(CREATE|DROP) TABLE\b/u);
    expect(code.match(/DROP CONSTRAINT/gu)).toHaveLength(1);
    expect(code).toContain('DROP CONSTRAINT company_settings_business_subtype_check');
    expect(code.match(/ADD CONSTRAINT/gu)).toHaveLength(1);
  });

  it('a CHECK nova é a tabela BRANCH_SUBTYPES de hoje, cada subtipo no seu ramo, e continua exigindo ramo', () => {
    expect(code).toContain('ADD CONSTRAINT company_settings_business_subtype_check CHECK ((business_subtype IS NULL) OR ((business_branch IS NOT NULL) AND (');
    for (const [branch, subtypes] of Object.entries(BRANCH_SUBTYPES)) {
      if (subtypes.length === 0) {
        expect(code, branch).not.toContain(`(business_branch = '${branch}')`);
        continue;
      }
      expect(code, branch).toContain(`((business_branch = '${branch}') AND (business_subtype = ANY (ARRAY[${quotedList(subtypes)}]::text[])))`);
    }
    for (const subtype of NEW_SUBTYPES) expect(code, subtype).toContain(`'${subtype}'`);
  });

  it('o bloco final confere a CHECK validada com os subtipos novos e o ramo obrigatório', () => {
    const check = code.slice(code.indexOf('DO $f4m7_check$'));
    expect(code.indexOf('DO $f4m7_check$')).toBeGreaterThan(code.indexOf('ADD CONSTRAINT'));
    expect(check).toContain('convalidated');
    expect(check).toContain("'business_branch IS NOT NULL'");
    for (const subtype of NEW_SUBTYPES) expect(check, subtype).toContain(`'${subtype}'`);
    expect(check).toContain("RAISE EXCEPTION 'DZ23_F4_SUBTIPOS_CHECK_UNEXPECTED'");
  });

  it('o down/ recusa com dado e devolve a CHECK da F1-FIX1, igual à do down/ da F1-FIX1', () => {
    expect(downCode).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_SUBTIPOS_IN_USE:%'");
    for (const subtype of NEW_SUBTYPES) expect(downCode.slice(0, downCode.indexOf('DROP CONSTRAINT')), subtype).toContain(`'${subtype}'`);
    const restored = downCode.slice(downCode.indexOf('ADD CONSTRAINT'));
    for (const subtype of NEW_SUBTYPES) expect(restored, subtype).not.toContain(subtype);
    const fix1 = read(new URL('20261201150000_f1fix1_guardas.sql', scriptsDir));
    const oldList = "((business_branch = 'servicos') AND (business_subtype = ANY (ARRAY['servicos_profissionais', 'assistencia_tecnica', 'obras_instalacoes', 'servicos_gerais']::text[])))";
    expect(restored).toContain(oldList);
    expect(fix1).toContain(oldList);
    expect(downCode).not.toMatch(/\bCASCADE\b/u);
  });
});
