import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-FIX-O8 (item 10): `has_table_privilege(papel, tabela, 'SELECT,INSERT')` é verdadeiro com QUALQUER um dos privilégios
 * da lista. As conferências finais das migrações F4 que EXIGEM privilégio com lista separada por vírgula deixavam passar a
 * falta de INSERT (ou de UPDATE). A 20261210001420 confere de novo, um privilégio por vez (AND), e cobre a 20261210001345,
 * que não tinha bloco de conferência. O comportamento no Postgres (falha sem INSERT) está na evidência item10-*.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001420_f4_conferencia_privilegios.sql';
const read = (file: string) => readFileSync(new URL(file, scripts), 'utf8').replace(/\r\n/gu, '\n');
const sql = read(name);
const down = read(`down/${name}`);

/** Tabelas cuja conferência original EXIGIA privilégio com lista (OR) e o que dz23_app precisa ter em cada uma. */
const REQUIRED: Record<string, string[]> = {
  fiscal_document_events: ['SELECT', 'INSERT'],
  fiscal_document_files: ['SELECT', 'INSERT'],
  transport_services: ['SELECT', 'INSERT'],
  transport_service_parties: ['SELECT', 'INSERT'],
  transport_service_components: ['SELECT', 'INSERT'],
  transport_service_deliveries: ['SELECT', 'INSERT'],
  transport_service_documents: ['SELECT', 'INSERT'],
  transport_carrier_settings: ['SELECT', 'INSERT'],
  fiscal_correction_letters: ['SELECT', 'INSERT', 'UPDATE'],
  fiscal_number_voids: ['SELECT', 'INSERT', 'UPDATE'],
  transport_vehicles: ['SELECT', 'INSERT'],
  transport_drivers: ['SELECT', 'INSERT'],
  fiscal_manifests: ['SELECT', 'INSERT'],
  fiscal_manifest_unloadings: ['SELECT', 'INSERT'],
  fiscal_manifest_trailers: ['SELECT', 'INSERT'],
  fiscal_manifest_drivers: ['SELECT', 'INSERT'],
  fiscal_manifest_contractors: ['SELECT', 'INSERT'],
  fiscal_manifest_open_alerts: ['SELECT', 'INSERT'],
  fiscal_manifest_dfe_inclusions: ['SELECT', 'INSERT'],
  fiscal_received_documents: ['SELECT', 'INSERT'],
  fiscal_received_cursors: ['SELECT', 'INSERT'],
  fiscal_received_manifestations: ['SELECT', 'INSERT'],
  fiscal_received_manifestation_alerts: ['SELECT', 'INSERT'],
  fiscal_received_settings: ['SELECT', 'INSERT'],
  fiscal_delivery_settings: ['SELECT', 'INSERT'],
  fiscal_deliveries: ['SELECT', 'INSERT'],
  fiscal_batch_exports: ['SELECT', 'INSERT'],
  fiscal_archive_attempts: ['SELECT', 'INSERT', 'UPDATE'],
  fiscal_return_requests: ['SELECT', 'INSERT'],
  fiscal_standing_approvals: ['SELECT', 'INSERT'],
  fiscal_standing_approval_revocations: ['SELECT', 'INSERT'],
  fiscal_auto_issue_settings: ['SELECT', 'INSERT'],
  fiscal_auto_issue_pendings: ['SELECT', 'INSERT'],
  fiscal_certificate_removals: ['SELECT', 'INSERT'],
  fiscal_settlement_links: ['SELECT', 'INSERT'],
  fiscal_nfcom_product_profiles: ['SELECT', 'INSERT'],
  fiscal_nfcom_subscribers: ['SELECT', 'INSERT'],
  fiscal_gas_units: ['SELECT', 'INSERT'],
  fiscal_gas_readings: ['SELECT', 'INSERT'],
};

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('só confere: não cria nem muda objeto, dado ou privilégio', () => {
    expect(sql).not.toMatch(
      /(CREATE|ALTER|DROP) (ROLE|TABLE|FUNCTION|TRIGGER|POLICY|INDEX|VIEW)|CREATE OR REPLACE|PASSWORD|BYPASSRLS|TRUNCATE public|INSERT INTO|DELETE FROM|UPDATE public|GRANT |REVOKE /u,
    );
  });

  it('nunca confere privilégio EXIGIDO com lista separada por vírgula (lista = "qualquer um")', () => {
    const code = sql.replace(/--[^\n]*/gu, '');
    const calls = [...code.matchAll(/has_(?:table|column|any_column)_privilege\(([^;]*?)\)/gu)].map((match) => match[1]!);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call, call).not.toMatch(/'[A-Z]+,[A-Z,]+'/u);
    expect(sql).toMatch(/IF NOT pg_catalog\.has_table_privilege\('dz23_app', pg_catalog\.format\('public\.%I', v_table\), v_privilege\) THEN/u);
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_PRIVILEGE:%:dz23_app:%', v_table, v_privilege");
  });

  it('cobre todas as tabelas cujas conferências F4 exigiam privilégio com lista, um privilégio por vez', () => {
    const map = sql.match(/v_required constant jsonb := '(\{[\s\S]*?\})'::jsonb;/u);
    expect(map).not.toBeNull();
    expect(JSON.parse(map![1]!)).toEqual(REQUIRED);
  });

  it('toda conferência F4 que exige privilégio com lista está coberta aqui', () => {
    const files = readdirSync(scripts).filter((file) => /^20261210\d{6}_f4_.*\.sql$/u.test(file) && file !== name);
    const uncovered: string[] = [];
    for (const file of files) {
      const text = read(file);
      for (const match of text.matchAll(/NOT pg_catalog\.has_table_privilege\('dz23_app', ([^,]+(?:\([^)]*\))?), '([A-Z]+(?:,[A-Z]+)+)'\)/gu)) {
        const table = match[1]!;
        const literal = table.match(/'public\.(\w+)'/u)?.[1];
        if (literal && !(literal in REQUIRED)) uncovered.push(`${file}: ${literal}`);
        for (const privilege of match[2]!.split(',')) {
          if (literal && !REQUIRED[literal]?.includes(privilege)) uncovered.push(`${file}: ${literal} ${privilege}`);
        }
      }
    }
    expect(uncovered).toEqual([]);
  });

  it('confere a coluna da 20261210001345 (que não tinha conferência): tipo, CHECK e privilégio de coluna', () => {
    expect(sql).toContain("a.attname = 'provider_sequence'");
    expect(sql).toContain("'pg_catalog.int4'::pg_catalog.regtype");
    expect(sql).toContain('fiscal_document_events_provider_sequence_check');
    expect(sql).toContain("NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_document_events', 'provider_sequence', 'SELECT')");
    expect(sql).toContain("NOT pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_document_events', 'provider_sequence', 'INSERT')");
    expect(sql).toContain("pg_catalog.has_column_privilege('dz23_app', 'public.fiscal_document_events', 'provider_sequence', 'UPDATE')");
  });

  it('registra a errata do cabeçalho da 20261210001360 (diz 6 funções, cria 4)', () => {
    expect(sql).toMatch(/Errata[\s\S]*20261210001360_f4_emissao_automatica\.sql[\s\S]*"6 funções de gatilho"[\s\S]*4/u);
  });

  it('down/ é no-op documentado (a up não cria objeto)', () => {
    expect(down).toContain('20261210001420_f4_conferencia_privilegios.sql');
    expect(down).not.toMatch(/(CREATE|ALTER|DROP) |GRANT |REVOKE |INSERT INTO|DELETE FROM|UPDATE public/u);
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_CONFERENCIA_PRIVILEGIOS_MIGRATION_ROLE:%'");
  });
});
