import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * FIX-CUSTO-2027: migração 20261222000870_f6_custo_compra_2027.sql (teste estático). O efeito no banco — RLS, só inserção, gatilhos da
 * devolução, down que recusa com dado e o ciclo down → up — está em fix-custo-2027.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261222000870_f6_custo_compra_2027.sql';
const read = (path: string) => {
  const url = new URL(path, scriptsDir);
  if (!existsSync(url)) throw new Error(`arquivo ausente: ${url.pathname}`);
  return readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
};
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const sql = read(name);
const down = read(`down/${name}`);
const TABLE = 'purchase_receipt_line_reform_taxes';

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F6_CUSTO_2027_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('não recalcula nem apaga nada do que já existe', () => {
    expect(code(sql)).not.toMatch(/DELETE FROM|UPDATE public\.|INSERT INTO|TRUNCATE public|DROP (TABLE|COLUMN|TRIGGER|FUNCTION)|(CREATE|ALTER) ROLE|BYPASSRLS|SECURITY DEFINER/u);
  });

  it('tabela dos impostos da linha: RLS forçado, app só lê e insere, crédito só "a confirmar"', () => {
    expect(sql).toContain(`ALTER TABLE public.${TABLE} ENABLE ROW LEVEL SECURITY;`);
    expect(sql).toContain(`ALTER TABLE public.${TABLE} FORCE ROW LEVEL SECURITY;`);
    expect(sql).toContain(`GRANT SELECT, INSERT ON TABLE public.${TABLE} TO dz23_app;`);
    expect(sql).toContain(`REVOKE ALL ON TABLE public.${TABLE} FROM PUBLIC;`);
    expect(sql).toContain("CHECK (issued_on >= '2027-01-01'::date)");
    expect([...new Set([...sql.matchAll(/credit_status = '([a-z_]+)'::text/gu)].map((match) => match[1]))]).toEqual(['a_confirmar', 'sem_credito']);
  });

  it('todo imposto e valor é centavo inteiro (bigint), nunca numeric nem ponto flutuante', () => {
    const columns = [...code(sql).matchAll(/^\s+(?:ADD COLUMN )?([a-z_]+_cents) ([a-z]+)/gmu)].map((match) => match[2]);
    expect(columns.length).toBeGreaterThan(9);
    expect(new Set(columns)).toEqual(new Set(['bigint']));
  });

  it('o down recusa fora de transação e com dado, e devolve o CHECK da devolução como era', () => {
    expect(down).toContain('DZ23_F6_CUSTO_2027_DOWN_NOT_IN_TRANSACTION');
    expect(down).toContain('DZ23_F6_CUSTO_2027_DOWN_HAS_ROWS');
    const original = read('20261213000900_f5_devolucao_compra.sql').match(/CONSTRAINT purchase_returns_finance_check (CHECK \([\s\S]*?value_cents\)\)),\n/u)?.[1];
    const restored = down.match(/ADD CONSTRAINT purchase_returns_finance_check (CHECK \([\s\S]*?value_cents\)\));\n/u)?.[1];
    const flat = (text: string | undefined) => text?.replace(/\s+/gu, ' ');
    expect(original).toBeDefined();
    expect(flat(restored)).toBe(flat(original));
  });
});