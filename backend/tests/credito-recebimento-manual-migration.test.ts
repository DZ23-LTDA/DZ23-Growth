import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/* Migração do crédito no recebimento feito à mão (teste estático). O efeito no banco está em credito-recebimento-manual.integration.test.ts. */
const name = '20270101000050_f5_credito_no_recebimento_manual.sql';
const read = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}`, import.meta.url), 'utf8').replace(/\r\n/gu, '\n');
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const guardOf = (text: string) => text.match(/CREATE OR REPLACE FUNCTION dz23_private\.purchase_receipt_line_reform_taxes_guard\(\)[\s\S]*?\n\$guard\$;/u)?.[0];

describe(`migração ${name}`, () => {
  it('roda na transação do motor, com lock_timeout curto e search_path vazio', () => {
    const sql = read(name);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('não muda dado, não abre privilégio e só mexe nas duas tabelas', () => {
    for (const text of [read(name), read(`down/${name}`)]) {
      expect(code(text)).not.toMatch(/DELETE FROM|UPDATE public\.|INSERT INTO|TRUNCATE|DROP (TABLE|TRIGGER|FUNCTION)|GRANT |(CREATE|ALTER) ROLE|BYPASSRLS|SECURITY DEFINER|DISABLE/u);
      expect(new Set([...code(text).matchAll(/ALTER TABLE (\S+)/gu)].map((match) => match[1]))).toEqual(new Set(['public.purchase_receipt_lines', 'public.purchase_receipt_line_reform_taxes']));
    }
  });

  it('a volta devolve a função da 20261222000897 letra por letra', () => {
    const original = guardOf(read('20261222000897_f6_valor_cobrado_informado.sql'));
    expect(original).toBeDefined();
    expect(guardOf(read(`down/${name}`))).toBe(original);
    expect(guardOf(read(name))).not.toBe(original);
  });
});
