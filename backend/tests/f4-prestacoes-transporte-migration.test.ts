import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  CTE_VALID_CFOPS,
  TRANSPORT_OS_SERVICES,
  TRANSPORT_PARTY_ROLES,
  TRANSPORT_SERVICE_KINDS,
  TRANSPORT_SERVICE_TYPES,
  TRANSPORT_STATUSES,
  TRANSPORT_TAKERS,
  UF_IBGE,
} from '../api/src/fiscal/transport/index.js';
import { LIVE_FISCAL_STATUSES } from '../api/src/fiscal/issuance/state-machine.js';

/*
 * F4-M1: migração 20261210000620_f4_prestacoes_transporte.sql (teste estático; o efeito no banco fica em
 * f4-prestacoes-transporte.integration.test.ts, banco descartável dz23_f4_m1).
 *   1. bloco padrão F4 (lock_timeout, search_path vazio, papel, dependências), sem SECURITY DEFINER;
 *   2. domínios do banco = os do TS (tipos, papéis, CFOP do MOC, UF/IBGE, estados vivos da nota);
 *   3. RLS ENABLE + FORCE, políticas por dz23.tenant_id/company_id, GRANT mínimo, listas só-inserção;
 *   4. chave de NF-e pelo CHECK da D4 (f4_access_key_is_valid(..., '55')); nota viva trava a prestação;
 *   5. down/ recusa apagar dado e desfaz tudo.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000620_f4_prestacoes_transporte.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function constraint(nameOf: string): string {
  const from = code.indexOf(`CONSTRAINT ${nameOf} `);
  expect(from, nameOf).toBeGreaterThan(-1);
  const next = code.indexOf('\n    CONSTRAINT ', from + 10);
  const close = code.indexOf('\n);', from);
  return code.slice(from, next > -1 && next < close ? next : close);
}
const quoted = (text: string) => [...text.matchAll(/'([^']+)'::text/gu)].map((match) => match[1]!);
const sorted = (values: readonly string[]) => [...values].sort();
const TABLES = ['transport_services', 'transport_service_parties', 'transport_service_components', 'transport_service_deliveries', 'transport_service_documents',
  'transport_carrier_settings'];

describe('F4-M1: migração das prestações de transporte (estático)', () => {
  it('existe com o down/, ordena depois da G1 (000600) e da M7 (000615), antes da M4 (000625), e confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000615_f4_subtipos_de_ramo.sql').toBe(true);
    expect(name < '20261210000625').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_PRESTACOES_TRANSPORTE_MIGRATION_ROLE:%'");
    for (const dependency of ['public.company_establishments', 'public.parties', 'public.fiscal_documents']) expect(code).toContain(`'${dependency}'`);
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(code).toContain("'dz23_private.f4_access_key_is_valid(text, text)'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios do banco iguais aos do TS', () => {
    expect(sorted(quoted(constraint('transport_services_kind_check')))).toEqual(sorted(TRANSPORT_SERVICE_KINDS));
    expect(sorted(quoted(constraint('transport_services_service_type_check')))).toEqual(sorted(TRANSPORT_SERVICE_TYPES));
    expect(sorted(quoted(constraint('transport_services_taker_check')))).toEqual(sorted(TRANSPORT_TAKERS));
    expect(sorted(quoted(constraint('transport_services_status_check')))).toEqual(sorted(TRANSPORT_STATUSES));
    expect(sorted(quoted(constraint('transport_services_cfop_check')))).toEqual(sorted(CTE_VALID_CFOPS));
    expect(sorted(quoted(constraint('transport_service_parties_role_check')))).toEqual(sorted(TRANSPORT_PARTY_ROLES));
    const shape = constraint('transport_services_kind_shape_check');
    for (const service of TRANSPORT_OS_SERVICES) expect(shape).toContain(`'${service}'::text`);
    const city = constraint('transport_services_city_check');
    for (const [uf, ibge] of Object.entries(UF_IBGE)) {
      expect(city).toContain(`'${uf}'::text`);
      expect(city).toContain(`'${ibge}'::text`);
    }
    // A ordem das siglas e dos códigos IBGE no CHECK casa par a par.
    const ufs = city.slice(city.indexOf('array_position(ARRAY[')).match(/'([A-Z]{2})'::text/gu)!.slice(0, 27).map((item) => item.slice(1, 3));
    const codes = city.slice(city.indexOf('(ARRAY[')).match(/'(\d{2})'::text/gu)!.slice(0, 27).map((item) => item.slice(1, 3));
    expect(ufs.map((uf, index) => `${uf}=${codes[index]}`)).toEqual(ufs.map((uf) => `${uf}=${UF_IBGE[uf]}`));
    // Estados vivos do gatilho = os da D4.
    const guard = code.slice(code.indexOf('FUNCTION dz23_private.f4_transport_service_guard()'), code.indexOf('$guard$;'));
    const live = guard.slice(guard.indexOf("canonical_status = ANY (ARRAY["));
    expect(sorted([...live.slice(0, live.indexOf('])')).matchAll(/'([a-z_]+)'/gu)].map((match) => match[1]!))).toEqual(sorted(LIVE_FISCAL_STATUSES));
  });

  it('regras com fonte no CHECK: matriz do CFOP, vRec ≤ vTPrest, limite R$ 9.999.999,99, chave de NF-e da D4, NF-e sem repetir', () => {
    const matrix = constraint('transport_services_cfop_matrix_check');
    expect(matrix).toContain("end_uf = 'EX'::text AND pg_catalog.left(cfop, 1) = '7'::text");
    expect(matrix).toContain("start_uf = end_uf AND pg_catalog.left(cfop, 1) = '5'::text");
    expect(matrix).toContain("start_uf <> end_uf AND pg_catalog.left(cfop, 1) = '6'::text");
    expect(constraint('transport_services_values_check')).toContain('receivable_cents <= service_value_cents');
    expect(constraint('transport_services_values_check')).toContain('BETWEEN 0 AND 999999999');
    expect(constraint('transport_service_documents_access_key_check')).toContain("dz23_private.f4_access_key_is_valid(access_key, '55'::text)");
    expect(constraint('transport_service_documents_key_key')).toContain('access_key');
    expect(constraint('transport_services_city_check')).toContain("end_city_ibge = '9999999'::text");
  });

  it('RLS ENABLE + FORCE em todas, políticas por empresa, GRANT mínimo, listas só-inserção, sem DELETE', () => {
    for (const table of TABLES) {
      expect(code, table).toMatch(new RegExp(`CREATE TABLE public\\.${table} \\(`, 'u'));
      expect(code).toContain(`'${table}'`);
    }
    expect(code).toContain("'ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY'");
    expect(code).toContain("'ALTER TABLE public.%I FORCE ROW LEVEL SECURITY'");
    expect(code).toContain("pg_catalog.current_setting(''dz23.tenant_id''::text, true)");
    expect(code).toContain("pg_catalog.current_setting(''dz23.company_id''::text, true)");
    expect(code).toContain("'GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app'");
    expect(code).not.toMatch(/GRANT[^;]*DELETE/u);
    for (const child of TABLES.filter((table) => table.startsWith('transport_service_'))) {
      expect(code).toContain(`CREATE TRIGGER trg_${child}_append_only BEFORE UPDATE OR DELETE ON public.${child} FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();`);
      expect(code).toContain(`CREATE TRIGGER trg_${child}_version BEFORE INSERT ON public.${child}`);
    }
    const update = code.slice(code.indexOf('GRANT UPDATE ('), code.indexOf('ON TABLE public.transport_services TO dz23_app'));
    for (const frozen of ['establishment_id', 'kind', 'owner_id', 'create_idempotency_key_hash', 'created_by', 'tenant_id', 'company_id']) {
      expect(update, frozen).not.toMatch(new RegExp(`\\b${frozen}\\b`, 'u'));
    }
    expect(code).toContain("HINT = 'DZ23_FISCAL_ORIGIN_LOCKED'");
    expect(code).toContain("d.origin_kind = 'prestacao_transporte'");
  });

  it('o RNTRC nunca é gravado (só sim/não) e não há coluna de segredo', () => {
    expect(code).toContain('rntrc_configured boolean');
    expect(code).not.toMatch(/\brntrc\s+text\b|rntrc_number|rntrc_value/iu);
    expect(code).not.toMatch(/senha|password|token|csc\b/iu);
  });

  it('down/ recusa apagar dado (DOWN_HAS_ROWS) e desfaz as 6 tabelas e as 2 funções', () => {
    expect(down).toContain('DOWN_HAS_ROWS');
    for (const table of TABLES) expect(down).toContain(`DROP TABLE IF EXISTS public.${table};`);
    expect(down).toContain('DROP FUNCTION IF EXISTS dz23_private.f4_transport_service_child_guard();');
    expect(down).toContain('DROP FUNCTION IF EXISTS dz23_private.f4_transport_service_guard();');
    const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
    expect(downCode).not.toMatch(/fiscal_documents|public\.parties\b|company_establishments/u);
  });
});
