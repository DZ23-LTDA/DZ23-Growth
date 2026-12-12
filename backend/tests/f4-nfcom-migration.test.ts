import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FISCAL_CODE_PATTERNS, FISCAL_CODE_TYPES } from '../shared/src/fiscal-codes.js';

/*
 * F4-M5 (REQ-F4-112): migração 20261210001400_f4_nfcom.sql (teste estático; o efeito no banco real está em
 * f4-nfcom.integration.test.ts e no ciclo subir → descer → subir da evidência F04/M5M6).
 *   1. fiscal_reference_codes e fiscal_reference_loads aceitam `nfcom_cclass` (7 dígitos), depois de `pais_bacen`;
 *   2. fiscal_nfcom_product_profiles (cClass, uMed, pré-pago, FUST/FUNTTEL marcado) e fiscal_nfcom_subscribers (grupo
 *      assinante), com FK composta, RLS, guarda e sem DELETE;
 *   3. down/ recusa com dado.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001400_f4_nfcom.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
/** O código sem os comentários (`-- ...`): as proibições valem para o que roda, não para o texto explicativo. */
const sqlCode = sql.split('\n').map((line) => line.replace(/--.*$/u, '')).join('\n');
const UNTIL_NFCOM = FISCAL_CODE_TYPES.slice(0, FISCAL_CODE_TYPES.indexOf('nfcom_cclass') + 1);

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}
const quoted = (text: string): string[] => [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_NFCOM_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sqlCode).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE (TABLE )?public|INSERT INTO|DELETE FROM|UPDATE public|SECURITY DEFINER/u);
  });

  it('nfcom_cclass vem logo depois de pais_bacen e o CHECK das duas tabelas traz os tipos até ele', () => {
    expect(UNTIL_NFCOM.slice(-2)).toEqual(['pais_bacen', 'nfcom_cclass']);
    expect(FISCAL_CODE_PATTERNS.nfcom_cclass).toBe('^[0-9]{7}$');
    expect(quoted(block(sql, 'ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN (', '));'))).toEqual([...UNTIL_NFCOM]);
    expect(quoted(block(sql, 'ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN (', '));'))).toEqual([...UNTIL_NFCOM]);
    const code = block(sql, 'ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (', '\n  );');
    for (const type of UNTIL_NFCOM) expect(code, type).toContain(`(code_type = '${type}' AND code ~ '${FISCAL_CODE_PATTERNS[type]}')`);
  });

  it('perfil por serviço e assinante por contrato com as regras do leiaute no CHECK, FK composta, RLS e sem DELETE', () => {
    expect(sql).toContain('CONSTRAINT fiscal_nfcom_product_profiles_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items (tenant_id, company_id, id)');
    expect(sql).toContain('CONSTRAINT fiscal_nfcom_subscribers_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts (tenant_id, company_id, id)');
    expect(sql).toContain("CHECK (cclass ~ '^[0-9]{7}$'::text)");
    expect(sql).toContain("CHECK (unit = ANY (ARRAY['1'::text, '2'::text, '3'::text, '4'::text]))");
    expect(sql).toContain("'8'::text, '99'::text]))");
    expect(sql).toContain("main_terminal ~ '^[0-9]{7,12}$'::text");
    for (const table of ['fiscal_nfcom_product_profiles', 'fiscal_nfcom_subscribers']) {
      expect(sql).toContain(`CREATE TRIGGER trg_${table}_no_delete BEFORE DELETE ON public.${table}`);
      expect(sql).toContain(`CREATE TRIGGER trg_${table}_guard BEFORE UPDATE ON public.${table}`);
    }
    expect(sql).toContain('ENABLE ROW LEVEL SECURITY');
    expect(sql).toContain('FORCE ROW LEVEL SECURITY');
    expect(sql).toContain("GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app");
    expect(sqlCode).not.toMatch(/GRANT[^;]*DELETE/u);
  });
});

describe(`down/${name}`, () => {
  it('recusa com dado antes de mudar qualquer coisa e devolve os CHECK até pais_bacen', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_NFCOM_MIGRATION_ROLE:%'");
    const guard = down.indexOf("RAISE EXCEPTION 'DZ23_F4_NFCOM_DOWN_HAS_ROWS'");
    expect(guard).toBeGreaterThan(-1);
    for (const probe of [
      "EXISTS (SELECT 1 FROM public.fiscal_reference_codes WHERE code_type = 'nfcom_cclass')",
      "EXISTS (SELECT 1 FROM public.fiscal_reference_loads WHERE code_type = 'nfcom_cclass')",
      'EXISTS (SELECT 1 FROM public.fiscal_nfcom_product_profiles)',
      'EXISTS (SELECT 1 FROM public.fiscal_nfcom_subscribers)',
    ]) expect(down).toContain(probe);
    expect(guard).toBeLessThan(down.indexOf('DROP TABLE public.fiscal_nfcom_subscribers'));
    const previous = UNTIL_NFCOM.slice(0, -1);
    expect(quoted(block(down, 'ADD CONSTRAINT fiscal_reference_codes_type_check CHECK (code_type IN (', '));'))).toEqual(previous);
    expect(quoted(block(down, 'ADD CONSTRAINT fiscal_reference_loads_type_check CHECK (code_type IN (', '));'))).toEqual(previous);
    expect(block(down, 'ADD CONSTRAINT fiscal_reference_codes_code_check CHECK (', '\n  );')).not.toContain("'nfcom_cclass'");
  });
});
