import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-M6 (REQ-F4-113): migração 20261210001401_f4_nfgas.sql (teste estático; o efeito no banco real está em
 * f4-nfgas.integration.test.ts e no ciclo subir → descer → subir da evidência F04/M5M6).
 *   1. fiscal_gas_units: instalação + medidor, uma por contrato, com as regras 520/521/522 do Anexo I no CHECK;
 *   2. fiscal_gas_readings: só-inserção, atual ≥ anterior, 4 casas, uma leitura por unidade e data, chave de envio;
 *   3. down/ recusa com dado.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001401_f4_nfgas.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
/** O código sem os comentários (`-- ...`): as proibições valem para o que roda, não para o texto explicativo. */
const code = sql.split('\n').map((line) => line.replace(/--.*$/u, '')).join('\n');

describe(`migração ${name}`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_NFGAS_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS|DROP TABLE|TRUNCATE (TABLE )?public|INSERT INTO|DELETE FROM|UPDATE public|SECURITY DEFINER/u);
  });

  it('unidade consumidora com o medidor pelas regras 520 e 521 e a classe 99 pela 522', () => {
    expect(sql).toContain("((equipment_type = '1'::text) AND (meter_type IS NOT NULL) AND (meter_type = ANY (ARRAY['1'::text, '2'::text, '3'::text, '4'::text])))");
    expect(sql).toContain("OR ((equipment_type = '2'::text) AND (meter_type IS NULL))");
    expect(sql).toContain("(consumption_class = '99'::text) = (class_description IS NOT NULL)");
    expect(sql).toContain('CONSTRAINT fiscal_gas_units_contract_key UNIQUE (tenant_id, company_id, contract_id)');
    expect(sql).toContain('REFERENCES public.sales_contracts (tenant_id, company_id, id)');
  });

  it('leituras só-inserção, atual ≥ anterior, 4 casas e uma por unidade e data', () => {
    expect(sql).toContain('previous_value numeric(17,4) NOT NULL');
    expect(sql).toContain('current_value >= previous_value');
    expect(sql).toContain('CONSTRAINT fiscal_gas_readings_unit_date_key UNIQUE (tenant_id, company_id, unit_id, read_on)');
    expect(sql).toContain('CREATE TRIGGER trg_fiscal_gas_readings_append_only BEFORE UPDATE OR DELETE ON public.fiscal_gas_readings');
    expect(code).not.toMatch(/GRANT UPDATE[^;]*fiscal_gas_readings/u);
    expect(sql).toContain('FORCE ROW LEVEL SECURITY');
  });
});

describe(`down/${name}`, () => {
  it('recusa com dado antes de apagar', () => {
    const guard = down.indexOf("RAISE EXCEPTION 'DZ23_F4_NFGAS_DOWN_HAS_ROWS'");
    expect(guard).toBeGreaterThan(-1);
    expect(down).toContain('EXISTS (SELECT 1 FROM public.fiscal_gas_readings) OR EXISTS (SELECT 1 FROM public.fiscal_gas_units)');
    expect(guard).toBeLessThan(down.indexOf('DROP TABLE public.fiscal_gas_readings'));
  });
});
