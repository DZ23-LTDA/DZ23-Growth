import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { ISSUER_ERROR_CODES } from '../api/src/fiscal/issuer-account/index.js';

/* F7-ON-AUTO (estático): 20270101001860_f7_emissor_automatico.sql e o down. O banco: f7-emissor-automatico.integration.test.ts. */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');
const up = read('20270101001860_f7_emissor_automatico.sql');
const down = read('down/20270101001860_f7_emissor_automatico.sql');

describe('F7-ON-AUTO: migração 20270101001860 (emissor automático)', () => {
  it('bloco padrão na up e no down', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_EMISSOR_AUTOMATICO_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });
  it('RLS ligado e forçado, sem DELETE, e a identidade da conta não muda pelo app', () => {
    expect(up).toContain('ALTER TABLE public.fiscal_issuer_accounts ENABLE ROW LEVEL SECURITY;');
    expect(up).toContain('ALTER TABLE public.fiscal_issuer_accounts FORCE ROW LEVEL SECURITY;');
    expect(up).not.toMatch(/GRANT[^;]*DELETE/u);
    const granted = /GRANT UPDATE \(([^)]+)\)/u.exec(up)![1]!;
    for (const column of ['slug', 'connection_id', 'tenant_id', 'company_id']) expect(granted.split(/,\s*/u)).not.toContain(column);
  });
  it('chave e segredo só como envelope cifrado; uma conta nunca serve a duas empresas', () => {
    expect(up).not.toMatch(/^\s+\w*(api_key|secret|password|token)\w*\s+text/gimu);
    expect(up).toContain('CREATE UNIQUE INDEX uq_integration_connections_managed_account');
  });
  it('todo código de erro do serviço cabe na regra da coluna', () => {
    for (const code of ISSUER_ERROR_CODES) expect(code).toMatch(/^[A-Z][A-Z_]{2,59}$/u);
  });
  it('a fila é do dono, só para o agendador, e devolve só ids e fuso', () => {
    for (const name of ['fiscal_issuer_enqueue', 'fiscal_issuer_queue', 'fiscal_issuer_late']) {
      expect(up).toContain(`CREATE FUNCTION dz23_private.${name}(`);
      expect(down).toContain(`DROP FUNCTION dz23_private.${name}(`);
    }
    expect(up.match(/SECURITY DEFINER.*$/gmu)).toEqual(Array(3).fill('SECURITY DEFINER SET search_path = pg_catalog'));
    expect(up).toContain("'REVOKE ALL ON FUNCTION %s FROM PUBLIC, dz23_app'");
    expect(up).toContain("'GRANT EXECUTE ON FUNCTION %s TO dz23_scheduler'");
    for (const [, columns] of up.matchAll(/RETURNS TABLE \(([^)]+)\)/gu)) expect(columns!.split(', ').map((column) => column.split(' ')[0]).filter((name) => !['tenant_id', 'company_id', 'timezone', 'waiting'].includes(name!))).toEqual([]);
  });
  it('o aviso resumido (20270101001861): do dono, só para o agendador, sem nome nem CNPJ, e com volta', () => {
    const summary = read('20270101001861_f7_emissor_espera_resumo.sql');
    expect(summary).toContain('RETURNS TABLE (total integer, due boolean, reason text, reason_total integer, companies text[])');
    expect(summary.match(/SECURITY DEFINER.*$/gmu)).toEqual(['SECURITY DEFINER SET search_path = pg_catalog']);
    expect(summary).toContain("'REVOKE ALL ON FUNCTION %s FROM PUBLIC, dz23_app'");
    expect(summary).not.toMatch(/company\.name|cnpj|envelope/iu);
    expect(read('down/20270101001861_f7_emissor_espera_resumo.sql')).toContain('DROP FUNCTION dz23_private.fiscal_issuer_late_summary(timestamp with time zone, boolean, integer);');
  });
  it('o down recusa fora de transação e com dado, antes de apagar', () => {
    expect(down).toContain('DZ23_F7_EMISSOR_AUTOMATICO_DOWN_NOT_IN_TRANSACTION');
    expect(down.indexOf('DOWN_COM_DADOS')).toBeGreaterThan(0);
    expect(down.indexOf('DOWN_COM_DADOS')).toBeLessThan(down.indexOf('DROP TABLE'));
  });
});
