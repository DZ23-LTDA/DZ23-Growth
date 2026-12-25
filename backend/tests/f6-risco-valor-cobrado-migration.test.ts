import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * FIX-F6-RISCO b: migração 20261222000897_f6_valor_cobrado_informado.sql (teste estático). O efeito no banco (recusas do gatilho, down que
 * recusa com dado e o ciclo down → up) está em f6-risco-recebimento-2027.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261222000897_f6_valor_cobrado_informado.sql';
const read = (path: string) => {
  const url = new URL(path, scriptsDir);
  if (!existsSync(url)) throw new Error(`arquivo ausente: ${url.pathname}`);
  return readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
};
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const guardOf = (text: string) => text.match(/CREATE (?:OR REPLACE )?FUNCTION (dz23_private\.purchase_receipt_line_reform_taxes_guard\(\)[\s\S]*?\n\$guard\$;)/u)?.[1];

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    const sql = read(name);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F6_VALOR_COBRADO_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('não muda dado, não abre privilégio e não mexe em mais nenhuma tabela', () => {
    for (const text of [read(name), read(`down/${name}`)]) {
      expect(code(text)).not.toMatch(/DELETE FROM|UPDATE public\.|INSERT INTO|TRUNCATE|DROP (TABLE|COLUMN|TRIGGER|FUNCTION)|GRANT |(CREATE|ALTER) ROLE|BYPASSRLS|SECURITY DEFINER|DISABLE/u);
      expect(new Set([...code(text).matchAll(/ALTER TABLE (\S+)/gu)].map((match) => match[1]))).toEqual(new Set(['public.purchase_receipt_line_reform_taxes']));
    }
  });

  it('o down recusa fora de transação e com valor informado, e devolve a função e o CHECK da 870 letra por letra', () => {
    const down = read(`down/${name}`);
    const original = read('20261222000870_f6_custo_compra_2027.sql');
    expect(down).toContain('DZ23_F6_VALOR_COBRADO_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F6_VALOR_COBRADO_DOWN_HAS_ROWS');
    expect(guardOf(original)).toBeDefined();
    expect(guardOf(down)).toBe(guardOf(original));
    const check = (text: string) => text.match(/CONSTRAINT purchase_receipt_line_reform_taxes_source_check\s+(CHECK \([^;\n]*\))/u)?.[1]?.replace(/,$/u, '');
    expect(check(original)).toBeDefined();
    expect(check(down)).toBe(check(original));
  });
});