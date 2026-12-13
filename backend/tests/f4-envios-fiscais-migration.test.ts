import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  FISCAL_DELIVERY_KINDS,
  FISCAL_DELIVERY_OUTCOMES,
  FISCAL_DELIVERY_TRIGGERS,
  FISCAL_EXPORT_STATUSES,
} from '../api/src/fiscal/delivery/delivery.types.js';

/*
 * F4-G2: migração 20261210001100_f4_envios_fiscais.sql (teste estático; o efeito no banco fica em
 * f4-envios-fiscais.integration.test.ts, banco descartável dz23_f4_g2).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001100_f4_envios_fiscais.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}
const quoted = (text: string) => [...text.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
const sorted = (values: readonly string[]) => [...values].sort();

describe('F4-G2: migração dos envios fiscais (estático)', () => {
  it('existe com o down/, vem depois da F2 (000800) e antes da M5, confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000800_f4_manifestacao.sql').toBe(true);
    expect(name < '20261210001200').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_MIGRATION_ROLE:%'");
    for (const dependency of ['public.fiscal_documents', 'public.fiscal_document_files', 'public.fiscal_document_events', 'public.fiscal_received_documents', 'public.company_establishments']) {
      expect(code).toContain(`'${dependency}'`);
    }
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios do banco iguais aos do TS', () => {
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_deliveries_kind_check CHECK', '\n')))).toEqual(sorted(FISCAL_DELIVERY_KINDS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_deliveries_trigger_check CHECK', '\n')))).toEqual(sorted(FISCAL_DELIVERY_TRIGGERS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_deliveries_outcome_check CHECK', '\n')))).toEqual(sorted(FISCAL_DELIVERY_OUTCOMES));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_batch_exports_status_check CHECK', '\n')))).toEqual(sorted(FISCAL_EXPORT_STATUSES));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_deliveries_environment_check CHECK', '\n')))).toEqual(['homologacao', 'producao', 'simulacao']);
  });

  it('envios são SÓ-INSERÇÃO (gatilhos e privilégio), config e fila nunca apagam, tudo com RLS forçada', () => {
    expect(code).toContain('CREATE TRIGGER trg_fiscal_deliveries_append_only BEFORE UPDATE OR DELETE ON public.fiscal_deliveries');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_deliveries_no_truncate BEFORE TRUNCATE ON public.fiscal_deliveries');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_deliveries TO dz23_app;');
    expect(code).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_delivery_settings TO dz23_app;');
    expect(code).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_batch_exports TO dz23_app;');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_batch_exports_no_delete BEFORE DELETE ON public.fiscal_batch_exports');
    for (const table of ['fiscal_delivery_settings', 'fiscal_deliveries', 'fiscal_batch_exports']) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(code).not.toMatch(new RegExp(`GRANT[^;]*DELETE[^;]*public\\.${table}`, 'u'));
    }
  });

  it('o e-mail nunca é coluna: só máscara e hash; padrão desligado; ligar o contador exige e-mail', () => {
    const deliveries = block(code, 'CREATE TABLE public.fiscal_deliveries (', ');\n');
    expect(deliveries).toContain('recipient_mask text NOT NULL');
    expect(deliveries).toContain('recipient_hash text NOT NULL');
    expect(deliveries).not.toMatch(/recipient_email|\bemail\b/u);
    const settings = block(code, 'CREATE TABLE public.fiscal_delivery_settings (', ');\n');
    expect(settings).toContain('auto_send_customer boolean DEFAULT false NOT NULL');
    expect(settings).toContain('auto_send_accountant boolean DEFAULT false NOT NULL');
    expect(settings).toContain('(NOT auto_send_accountant) OR ((auto_accountant_since IS NOT NULL) AND (accountant_email IS NOT NULL))');
  });

  it('o gatilho recusa envio de nota não autorizada e envio de nota sem valor fiscal ao contador', () => {
    const stamp = block(code, 'CREATE FUNCTION dz23_private.f4_fiscal_delivery_stamp()', '$stamp$;');
    expect(stamp).toContain("v_document.canonical_status <> 'autorizada'");
    expect(stamp).toContain("NEW.recipient_kind = 'contador' AND v_document.environment <> 'producao'");
    expect(stamp).toContain("v_file.kind <> 'xml_autorizado'");
    expect(stamp).toContain("v_file.kind <> 'pdf'");
    expect(stamp).toContain("NEW.legally_valid := (v_document.environment = 'producao')");
  });

  it('down/ recusa com envio, exportação ou configuração registrados', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_DOWN_HAS_ROWS:%'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_ENVIOS_FISCAIS_DOWN_HAS_SETTINGS:%'");
    expect(downCode).toContain('DROP TABLE public.fiscal_deliveries;');
    expect(downCode).toContain('DROP FUNCTION dz23_private.f4_fiscal_delivery_stamp();');
    expect(downCode).toContain('DROP FUNCTION dz23_private.f4_fiscal_export_guard();');
  });
});
