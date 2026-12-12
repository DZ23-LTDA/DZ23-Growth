import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { FLEET_UFS, VEHICLE_BODY_TYPES, VEHICLE_KINDS, VEHICLE_OWNERSHIPS, VEHICLE_OWNER_TYPES, VEHICLE_WHEEL_TYPES } from '../api/src/fiscal/fleet/index.js';
import {
  MANIFEST_CARGO_TYPES,
  MANIFEST_CARGO_UNITS,
  MANIFEST_CARRIER_TYPES,
  MANIFEST_EMITTER_TYPES,
  MANIFEST_STORED_STATUSES,
  MANIFEST_UF_IBGE,
} from '../api/src/fiscal/manifest/index.js';
import { LIVE_FISCAL_STATUSES } from '../api/src/fiscal/issuance/state-machine.js';

/*
 * F4-M3: migração 20261210000720_f4_manifestos_frota.sql (teste estático; o efeito no banco fica em
 * f4-manifestos-frota.integration.test.ts, banco descartável dz23_f4_m3).
 *   1. bloco padrão F4 (lock_timeout, search_path vazio, papel, dependências), sem SECURITY DEFINER;
 *   2. domínios do banco = os do TS (veículo, manifesto, UF/IBGE, estados vivos da nota);
 *   3. regras com fonte no CHECK (placa F89, CPF F100, chaves 57/55, F26, percurso, carga);
 *   4. RLS ENABLE + FORCE, políticas por dz23.tenant_id/company_id, GRANT mínimo, listas só-inserção, alerta 1/dia;
 *   5. down/ recusa apagar dado e desfaz tudo.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000720_f4_manifestos_frota.sql';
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
const TABLES = ['transport_vehicles', 'transport_drivers', 'fiscal_manifests', 'fiscal_manifest_unloadings', 'fiscal_manifest_trailers', 'fiscal_manifest_drivers',
  'fiscal_manifest_contractors', 'fiscal_manifest_open_alerts'];
const CHILDREN = ['fiscal_manifest_unloadings', 'fiscal_manifest_trailers', 'fiscal_manifest_drivers', 'fiscal_manifest_contractors'];
const FUNCTIONS = ['f4_uf_ibge(text)', 'f4_cpf_is_valid(text)', 'f4_access_keys_are_valid(text[], text)', 'f4_cities_of_uf(text[], text, integer, integer)',
  'f4_transport_vehicle_guard()', 'f4_transport_driver_guard()', 'f4_fiscal_manifest_guard()', 'f4_fiscal_manifest_child_guard()'];

describe('F4-M3: migração dos manifestos e da frota (estático)', () => {
  it('existe com o down/, ordena depois da E3 (000700) e antes da F1 (000750), e confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000700').toBe(true);
    expect(name < '20261210000750_f4_documentos_recebidos.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_MANIFESTOS_FROTA_MIGRATION_ROLE:%'");
    for (const dependency of ['public.company_establishments', 'public.parties', 'public.fiscal_documents']) expect(code).toContain(`'${dependency}'`);
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(code).toContain("'dz23_private.f4_access_key_is_valid(text, text)'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios do banco iguais aos do TS', () => {
    expect(sorted(quoted(constraint('transport_vehicles_kind_check')))).toEqual(sorted(VEHICLE_KINDS));
    expect(sorted(quoted(constraint('transport_vehicles_body_type_check')))).toEqual(sorted(VEHICLE_BODY_TYPES));
    expect(sorted(quoted(constraint('transport_vehicles_wheel_type_check')))).toEqual(sorted(VEHICLE_WHEEL_TYPES));
    expect(sorted(quoted(constraint('transport_vehicles_ownership_check')))).toEqual(sorted(VEHICLE_OWNERSHIPS));
    expect(sorted(quoted(constraint('transport_vehicles_owner_type_check')))).toEqual(sorted(VEHICLE_OWNER_TYPES));
    expect(sorted(quoted(constraint('fiscal_manifests_emitter_type_check')))).toEqual(sorted(MANIFEST_EMITTER_TYPES));
    expect(sorted(quoted(constraint('fiscal_manifests_carrier_type_check')))).toEqual(sorted(MANIFEST_CARRIER_TYPES));
    expect(sorted(quoted(constraint('fiscal_manifests_status_check')))).toEqual(sorted(MANIFEST_STORED_STATUSES));
    expect(constraint('fiscal_manifests_cargo_check')).toContain(MANIFEST_CARGO_UNITS.map((unit) => `'${unit}'::text`).join(', '));
    for (const type of MANIFEST_CARGO_TYPES) expect(constraint('fiscal_manifests_product_check')).toContain(`'${type}'::text`);
    expect(sorted(quoted(constraint('fiscal_manifests_route_check')))).toEqual(sorted(FLEET_UFS));
    // UF → código IBGE da função = a tabela do TS, par a par.
    const uf = code.slice(code.indexOf('FUNCTION dz23_private.f4_uf_ibge'), code.indexOf('$uf$;'));
    const codes = [...uf.matchAll(/'(\d{2})'/gu)].map((match) => match[1]!);
    const ufs = [...uf.matchAll(/'([A-Z]{2})'/gu)].map((match) => match[1]!);
    expect(ufs.map((item, index) => `${item}=${codes[index]}`)).toEqual(ufs.map((item) => `${item}=${MANIFEST_UF_IBGE[item]}`));
    expect(ufs).toHaveLength(27);
    // Estados vivos do gatilho = os da D4.
    const guard = code.slice(code.indexOf('FUNCTION dz23_private.f4_fiscal_manifest_guard()'), code.indexOf('$guard$;'));
    expect(guard).toContain("d.origin_kind = 'manifesto'");
    const live = guard.slice(guard.indexOf('canonical_status = ANY (ARRAY['));
    expect(sorted([...live.slice(0, live.indexOf('])')).matchAll(/'([a-z_]+)'/gu)].map((match) => match[1]!))).toEqual(sorted(LIVE_FISCAL_STATUSES));
  });

  it('regras com fonte no CHECK: placa nacional (F89), CPF com DV (F100), chaves 57/55 da D4, ao menos um documento (F26), carregamento da UF (F08/F10)', () => {
    expect(constraint('transport_vehicles_plate_check')).toContain("'^[A-Z]{3}[0-9][0-9A-Z][0-9]{2}$'");
    expect(constraint('transport_drivers_cpf_check')).toContain('dz23_private.f4_cpf_is_valid(cpf)');
    expect(constraint('transport_drivers_cpf_key')).toContain('cpf');
    expect(constraint('transport_vehicles_plate_key')).toContain('plate');
    const keys = constraint('fiscal_manifest_unloadings_keys_check');
    expect(keys).toContain("dz23_private.f4_access_keys_are_valid(cte_keys, '57'::text)");
    expect(keys).toContain("dz23_private.f4_access_keys_are_valid(nfe_keys, '55'::text)");
    expect(constraint('fiscal_manifest_unloadings_documents_check')).toContain('>= 1');
    expect(constraint('fiscal_manifest_unloadings_city_key')).toContain('city_ibge');
    expect(constraint('fiscal_manifests_loading_check')).toContain('f4_cities_of_uf(loading_cities, start_uf, 1, 50)');
    expect(constraint('fiscal_manifests_route_check')).toContain('cardinality(route_ufs) <= 25');
    expect(constraint('fiscal_manifest_trailers_numbers_check')).toContain('position BETWEEN 1 AND 3');
    expect(constraint('fiscal_manifest_drivers_shape_check')).toContain("source = 'evento'::text AND fiscal_document_id IS NOT NULL");
    expect(constraint('fiscal_manifest_open_alerts_day_key')).toContain('fiscal_document_id, alert_date');
    expect(code).toContain("HINT = 'DZ23_FISCAL_MANIFEST_UNLOADING_UF'");
    // Nenhum grupo de tributo nem valor contábil no manifesto.
    expect(code).not.toMatch(/icms|ibs_|cbs_|tax_/iu);
  });

  it('RLS ENABLE + FORCE em todas, políticas por empresa, GRANT mínimo, listas só-inserção, sem DELETE, CPF imutável', () => {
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
    for (const child of CHILDREN) {
      expect(code).toContain(`CREATE TRIGGER trg_${child}_append_only BEFORE UPDATE OR DELETE ON public.${child} FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();`);
      expect(code).toContain(`CREATE TRIGGER trg_${child}_version BEFORE INSERT ON public.${child}`);
    }
    expect(code).toContain('CREATE TRIGGER trg_fiscal_manifest_open_alerts_append_only BEFORE UPDATE OR DELETE ON public.fiscal_manifest_open_alerts');
    const driversUpdate = code.slice(code.indexOf('GRANT UPDATE (name'), code.indexOf('ON TABLE public.transport_drivers TO dz23_app'));
    expect(driversUpdate).not.toMatch(/\bcpf\b/u);
    const manifestUpdate = code.slice(code.indexOf('GRANT UPDATE (emitter_type'), code.indexOf('ON TABLE public.fiscal_manifests TO dz23_app'));
    for (const frozen of ['establishment_id', 'owner_id', 'create_idempotency_key_hash', 'created_by', 'tenant_id', 'company_id']) {
      expect(manifestUpdate, frozen).not.toMatch(new RegExp(`\\b${frozen}\\b`, 'u'));
    }
    expect(code).toContain("HINT = 'DZ23_FISCAL_ORIGIN_LOCKED'");
    // Funções dos CHECK: só o dono e dz23_app executam.
    for (const fn of ['f4_uf_ibge(text)', 'f4_cpf_is_valid(text)', 'f4_access_keys_are_valid(text[], text)', 'f4_cities_of_uf(text[], text, integer, integer)']) {
      expect(code).toContain(`GRANT EXECUTE ON FUNCTION dz23_private.${fn} TO dz23_app;`);
      expect(code).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn} FROM PUBLIC;`);
    }
  });

  it('o RNTRC do emitente nunca é gravado (só o do proprietário de terceiro, registro público) e não há coluna de segredo', () => {
    expect(code).toContain('owner_rntrc text');
    expect(code).not.toMatch(/\brntrc_configured\b|rntrc_number|emitter_rntrc/iu);
    expect(code).not.toMatch(/senha|password|token|csc\b/iu);
  });

  it('down/ recusa apagar dado (DOWN_HAS_ROWS) e desfaz as 8 tabelas e as 8 funções', () => {
    expect(down).toContain('DOWN_HAS_ROWS');
    for (const table of TABLES) expect(down).toContain(`DROP TABLE IF EXISTS public.${table};`);
    for (const fn of FUNCTIONS) expect(down).toContain(`DROP FUNCTION IF EXISTS dz23_private.${fn};`);
    const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
    expect(downCode).not.toMatch(/fiscal_documents|public\.parties\b|company_establishments/u);
  });
});
