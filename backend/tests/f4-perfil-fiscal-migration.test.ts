import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  BACKFILL_REASON,
  BACKFILL_VALID_FROM,
  CRT_VALUES,
  DEFAULT_OPERATION_RULES,
  EMISSION_ENVIRONMENTS,
  IBS_CBS_REGIMES,
  OPERATION_DOCUMENT_TYPES,
  OPERATION_PURPOSES,
  PIS_COFINS_REGIMES,
  SIMPLES_REGIMES,
  TAX_REGIMES,
  profileDefaultsFor,
} from '../api/src/fiscal/profile/index.js';

/*
 * F4-C2: migração 20261210000500_f4_perfil_fiscal.sql (teste estático; o efeito no banco fica em
 * f4-perfil-fiscal.integration.test.ts, banco descartável dz23_f4_c2).
 *   1. fiscal_profile_versions (por estabelecimento) e fiscal_operation_rules (por empresa): RLS ENABLE + FORCE,
 *      vigência × conhecimento, EXCLUDE não adiável, gatilho de imutabilidade, GRANT mínimo (só fecha a versão).
 *   2. Domínios do banco iguais aos do TS (regimes, CRT, PIS/COFINS, IBS/CBS, ambiente, modelos, finalidades).
 *   3. Backfill igual ao TS (padrões por regime, vigência inicial, motivo) e regras padrão iguais às do TS, sem alíquota.
 *   4. down/ recusa apagar o que pessoa gravou e desfaz tudo.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000500_f4_perfil_fiscal.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

/** As regras padrão que a 000500 criou (a "Venda ao consumidor" da NFC-e veio depois, na 20261210001240). */
const RULES_OF_000500 = DEFAULT_OPERATION_RULES.filter((rule) => rule.key !== 'venda_consumidor');
const quoted = (text: string) => [...text.matchAll(/'([^']+)'/gu)].map((match) => match[1]);
const constraint = (body: string, nameOf: string) => block(body, `CONSTRAINT ${nameOf} CHECK`, '),\n');

describe('F4-C2: migração do perfil fiscal e das regras por operação (estático)', () => {
  it('existe com o down/, ordena depois da C1 e antes da D4, confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000400_f4_regras_e_calculos.sql').toBe(true);
    expect(name < '20261210000550').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_MIGRATION_ROLE:%'");
    for (const dependency of ['public.company_establishments', 'public.company_settings', 'public.fiscal_company_tax_rules', 'public.legacy_migration_reports']) {
      expect(code).toContain(`'${dependency}'`);
    }
    expect(code).toContain("extname = 'btree_gist'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('as duas tabelas: colunas padrão, vigência × conhecimento, EXCLUDE e FK composta', () => {
    const profile = block(code, 'CREATE TABLE public.fiscal_profile_versions (', '\n);');
    for (const column of ['tenant_id text NOT NULL', 'company_id text NOT NULL', 'establishment_id uuid NOT NULL', 'valid_from date NOT NULL', 'valid_to date',
      'recorded_at timestamp with time zone DEFAULT now() NOT NULL', 'superseded_at timestamp with time zone', 'created_by text NOT NULL',
      'fiscal_provider_override text', "emission_environment text DEFAULT 'homologacao'::text NOT NULL", 'reason text NOT NULL']) {
      expect(profile, column).toContain(column);
    }
    expect(profile).toContain('FOREIGN KEY (tenant_id, company_id, establishment_id)\n      REFERENCES public.company_establishments (tenant_id, company_id, id)');
    expect(profile).toContain('fiscal_profile_versions_no_overlap EXCLUDE USING gist');
    expect(profile).toContain("pg_catalog.tstzrange(recorded_at, superseded_at, '[)'::text) WITH &&");
    expect(profile).toContain("fiscal_provider_override = 'focus_nfe'::text");

    const rules = block(code, 'CREATE TABLE public.fiscal_operation_rules (', '\n);');
    for (const column of ['rule_id uuid NOT NULL', 'version integer NOT NULL', 'taxes jsonb NOT NULL', 'valid_from date NOT NULL', 'validated_by text',
      'name_key text GENERATED ALWAYS AS (pg_catalog.lower(pg_catalog.btrim(name))) STORED']) {
      expect(rules, column).toContain(column);
    }
    expect(rules).toContain('fiscal_operation_rules_no_name_overlap EXCLUDE USING gist');
    expect(rules).toContain('CHECK (dz23_private.f4_operation_rule_taxes_is_valid(taxes))');
    expect(rules).toContain("cfop_internal ~ '^[15][0-9]{3}$'::text");
    expect(rules).toContain("cfop_interstate ~ '^[26][0-9]{3}$'::text");
    expect(rules).toContain("cfop_export ~ '^[37][0-9]{3}$'::text");
    expect(code).toContain('CREATE UNIQUE INDEX fiscal_operation_rules_current_key ON public.fiscal_operation_rules USING btree (tenant_id, company_id, rule_id) WHERE (superseded_at IS NULL);');
  });

  it('domínios do banco = domínios do TS', () => {
    const profile = block(code, 'CREATE TABLE public.fiscal_profile_versions (', '\n);');
    expect(quoted(constraint(profile, 'fiscal_profile_versions_regime_check'))).toEqual([...TAX_REGIMES]);
    expect(quoted(constraint(profile, 'fiscal_profile_versions_crt_check'))).toEqual([...CRT_VALUES]);
    expect(quoted(constraint(profile, 'fiscal_profile_versions_pis_cofins_regime_check'))).toEqual([...PIS_COFINS_REGIMES]);
    expect(quoted(constraint(profile, 'fiscal_profile_versions_ibs_cbs_regime_check'))).toEqual([...IBS_CBS_REGIMES]);
    expect(quoted(constraint(profile, 'fiscal_profile_versions_environment_check'))).toEqual([...EMISSION_ENVIRONMENTS]);
    const rules = block(code, 'CREATE TABLE public.fiscal_operation_rules (', '\n);');
    expect(quoted(constraint(rules, 'fiscal_operation_rules_document_type_check'))).toEqual([...OPERATION_DOCUMENT_TYPES]);
    expect(quoted(constraint(rules, 'fiscal_operation_rules_purpose_check'))).toEqual([...OPERATION_PURPOSES]);
    // F4-FIX-DS-D (M2): "venda_consumidor" (NFC-e) entrou pela 20261210001240 (f4-fix-guardas-banco-migration.test.ts).
    expect(quoted(constraint(rules, 'fiscal_operation_rules_default_key_check'))).toEqual(RULES_OF_000500.map((rule) => rule.key));
  });

  it('backfill = TS: padrões por regime, vigência inicial e motivo; regras padrão iguais e sem alíquota', () => {
    const backfill = block(code, 'CREATE FUNCTION dz23_private.f4_c2_backfill_fiscal_profiles', '$backfill$;');
    expect(backfill).toContain(`c_valid_from constant date := DATE '${BACKFILL_VALID_FROM}'`);
    expect(backfill).toContain(`c_reason constant text := '${BACKFILL_REASON}'`);
    expect(quoted(block(backfill, 'c_regimes constant text[] := ARRAY[', '];'))).toEqual([...TAX_REGIMES]);
    expect(quoted(block(backfill, 'c_simples constant text[] := ARRAY[', '];'))).toEqual([...SIMPLES_REGIMES]);
    expect(backfill).toContain("v_crt := CASE r.tax_regime WHEN 'simples_nacional' THEN '1' WHEN 'simples_excesso_sublimite' THEN '2' WHEN 'mei' THEN '4' ELSE '3' END;");
    expect(backfill).toContain("v_pis := CASE WHEN r.tax_regime = ANY (c_simples) THEN 'simples' WHEN r.tax_regime = 'lucro_real' THEN 'nao_cumulativo' ELSE 'cumulativo' END;");
    expect(backfill).toContain("v_ibs := CASE WHEN r.tax_regime = ANY (c_simples) THEN 'simples' ELSE 'regular' END;");
    // O mesmo mapeamento no TS.
    for (const regime of TAX_REGIMES) {
      const simples = (SIMPLES_REGIMES as readonly string[]).includes(regime);
      const crt = regime === 'simples_nacional' ? '1' : regime === 'simples_excesso_sublimite' ? '2' : regime === 'mei' ? '4' : '3';
      expect(profileDefaultsFor(regime), regime).toEqual({
        crt, pisCofinsRegime: simples ? 'simples' : regime === 'lucro_real' ? 'nao_cumulativo' : 'cumulativo', ibsCbsRegime: simples ? 'simples' : 'regular',
      });
    }
    expect(backfill).toContain("'homologacao'");
    expect(backfill).toContain("'REGIME_AUSENTE'");
    expect(backfill).toContain("'fiscal_rule.profile.backfill'");
    expect(backfill).toContain("'fiscal_rule.operation_rule.backfill'");
    expect(backfill).toContain("dz23_private.deterministic_uuid('dz23:f4:operation-rule-default:v1', ARRAY[r.tenant_id, r.company_id, d.key])");

    const values = block(backfill, 'SELECT * FROM (VALUES', ') AS defaults(');
    const rows = [...values.matchAll(/\('([a-z_]+)', '([^']+)', '([a-z_]+)', '([a-z_]+)', (NULL|'\d{4}'), (NULL|'\d{4}'), (NULL|'\d{4}')\)/gu)]
      .map((match) => ({ key: match[1], name: match[2], documentType: match[3], purpose: match[4],
        cfops: [match[5], match[6], match[7]].map((value) => (value === 'NULL' ? null : value!.replace(/'/gu, ''))) }));
    expect(rows).toEqual(RULES_OF_000500.map((rule) => ({ key: rule.key, name: rule.name, documentType: rule.documentType, purpose: rule.purpose,
      cfops: [rule.cfopInternal, rule.cfopInterstate, rule.cfopExport] })));
    const emptyTaxes = JSON.parse(block(backfill, "c_empty_taxes constant jsonb := '", "'::jsonb;").slice("c_empty_taxes constant jsonb := '".length));
    for (const rule of DEFAULT_OPERATION_RULES) expect(emptyTaxes, rule.key).toEqual(rule.taxes);
    expect(emptyTaxes.icms.ratePpm).toBeNull();
    expect(emptyTaxes.iss.ratePpm).toBeNull();
  });

  it('chaves dos tributos no CHECK = chaves do TS', () => {
    const fn = block(code, 'CREATE FUNCTION dz23_private.f4_operation_rule_taxes_is_valid', '$taxes$;');
    const groups = JSON.parse(block(fn, "v_groups constant jsonb := '", "'::jsonb;").slice("v_groups constant jsonb := '".length)) as Record<string, string[]>;
    const taxes = DEFAULT_OPERATION_RULES[0]!.taxes as unknown as Record<string, Record<string, unknown>>;
    expect(Object.keys(groups).sort()).toEqual(Object.keys(taxes).sort());
    for (const [group, keys] of Object.entries(groups)) expect([...keys].sort(), group).toEqual(Object.keys(taxes[group]!).sort());
  });

  it('RLS ENABLE + FORCE, políticas por empresa, GRANT mínimo (o app só fecha a versão) e gatilhos', () => {
    for (const table of ['fiscal_profile_versions', 'fiscal_operation_rules']) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      for (const policy of ['app_select', 'app_insert', 'app_update', 'migrator']) expect(code).toContain(`CREATE POLICY ${table}_${policy} ON public.${table}`);
      expect(code).toContain(`CREATE TRIGGER trg_${table}_guard BEFORE INSERT OR UPDATE OR DELETE ON public.${table}`);
      expect(code).toContain(`CREATE TRIGGER trg_${table}_no_truncate BEFORE TRUNCATE ON public.${table}`);
    }
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_profile_versions, public.fiscal_operation_rules TO dz23_app;');
    expect(code).toContain('GRANT UPDATE (superseded_at, superseded_by) ON TABLE public.fiscal_profile_versions, public.fiscal_operation_rules TO dz23_app;');
    expect(code).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
    const guard = block(code, 'CREATE FUNCTION dz23_private.f4_fiscal_profile_guard()', '$guard$;');
    expect(guard).toContain("IF TG_OP = 'DELETE' THEN");
    expect(guard).toContain('NEW.superseded_at := now();');
    expect(guard).toContain('NEW.recorded_at := now();');
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_DEFAULT_RULE_WITH_RATE:%'");
  });

  it('down/: confere o papel, recusa apagar o que pessoa gravou e desfaz tudo', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_PERFIL_FISCAL_DOWN_HAS_ROWS:%'");
    expect(down).toContain("created_by <> 'system:migracao-f4-c2'");
    for (const statement of ['DROP TABLE public.fiscal_operation_rules;', 'DROP TABLE public.fiscal_profile_versions;',
      'DROP FUNCTION dz23_private.f4_c2_backfill_fiscal_profiles(text);', 'DROP FUNCTION dz23_private.f4_fiscal_profile_guard();',
      'DROP FUNCTION dz23_private.f4_operation_rule_taxes_is_valid(jsonb);']) {
      expect(down).toContain(statement);
    }
  });
});
