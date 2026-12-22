import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  COMMISSION_TAX_BASES,
  DEFAULT_COMMISSION_TAX_BASE,
  DEFAULT_PRICE_TAX_MODE,
  PRICE_TAX_MODES,
  isCommissionTaxBase,
  isPriceTaxMode,
} from '../shared/src/price-tax.js';

/*
 * R27-A3 (estático): migração 20261228000100_r27_preco_e_tributos.sql, o down/ e as listas compartilhadas. A prova no Postgres
 * real (conta recusada pelo banco, versões, corrida, isolamento, ciclo) fica em r27-preco-e-tributos.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261228000100_r27_preco_e_tributos.sql';
const code = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n').split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
};
const TABLES = ['fiscal_price_compositions', 'fiscal_price_composition_lines'] as const;
const FUNCTIONS = ['price_composition_stamp', 'price_composition_line_guard', 'price_composition_check', 'sales_taxes_on_top_check'] as const;

describe('R27-A3: migração 20261228000100 (modo de preço e composição)', () => {
  const up = code(new URL(NAME, scriptsDir));
  const down = code(new URL(`down/${NAME}`, scriptsDir));
  const table = (name: string) => {
    const start = up.indexOf(`CREATE TABLE public.${name} (`);
    if (start < 0) throw new Error(`tabela ausente: ${name}`);
    return up.slice(start, up.indexOf('\n);', start)).replace(/\s+/gu, ' ');
  };

  it('bloco padrão: lock_timeout curto, search_path vazio e guarda do papel antes de mudar', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(up.indexOf('DZ23_R27_PRECO_TRIBUTOS_MIGRATION_ROLE')).toBeLessThan(up.search(/^(ALTER|CREATE) /mu));
  });

  it('não reescreve nem percorre linha antiga com UPDATE: o valor inicial vem do padrão da coluna, e cada tabela muda num ALTER só', () => {
    expect(up).not.toMatch(/^\s*(?:UPDATE|DELETE|TRUNCATE)\b/imu);
    expect(up).not.toMatch(/DISABLE TRIGGER|NO FORCE/u);
    for (const name of ['sales_settings', 'price_lists', 'sales_contracts', 'sales_documents', 'fiscal_documents']) {
      expect(up.match(new RegExp(`^ALTER TABLE public\\.${name}$`, 'gmu')), name).toHaveLength(1);
    }
    expect(up.match(/ADD COLUMN price_tax_mode text DEFAULT 'inclui'::text NOT NULL/gu)).toHaveLength(3);
    expect(up).toContain('ADD COLUMN price_tax_mode text,');
    expect(up).toContain("ADD COLUMN commission_tax_base text DEFAULT 'combinado'::text NOT NULL");
    expect(up).toContain('ADD COLUMN taxes_on_top_cents bigint DEFAULT 0 NOT NULL');
    expect(up).toContain('ADD COLUMN payable_cents bigint,');
  });

  it('o total da venda continua fechado pelo banco, agora com os tributos por fora', () => {
    expect(up).toContain('CHECK (total = items_total - discount + freight + other_costs + taxes_on_top_cents::numeric * 0.01)');
    expect(up).toContain('expected_net_cents = COALESCE(payable_cents, document_cents) - withheld_cents');
    expect(down).toContain('CHECK ((total = (((items_total - discount) + freight) + other_costs)))');
    expect(down).toContain('(expected_net_cents = document_cents - withheld_cents)');
  });

  it('a conta fecha por linha e no total, em colunas de verdade (bigint)', () => {
    for (const name of TABLES) {
      const body = table(name);
      expect(body, name).toContain('CHECK (payable_cents = net_cents + cbs_cents + ibs_uf_cents + ibs_mun_cents + ipi_cents + icms_st_cents)');
      for (const column of ['agreed_cents', 'net_cents', 'cbs_cents', 'ibs_uf_cents', 'ibs_mun_cents', 'ipi_cents', 'icms_st_cents', 'payable_cents', 'unadjusted_cents']) {
        expect(body, `${name}.${column}`).toMatch(new RegExp(`\\b${column} bigint\\b`, 'u'));
      }
    }
    expect(table('fiscal_price_composition_lines')).toContain('CHECK (net_cents = product_cents - discount_cents + freight_cents + insurance_cents + other_cents)');
  });

  it('chaves compostas por inquilino e empresa; versão ligada à anterior; uma linha de versões por origem', () => {
    const fks = up.replace(/\s+/gu, ' ').match(/FOREIGN KEY \([^)]*\)/gu) ?? [];
    expect(fks).toHaveLength(7);
    for (const fk of fks) expect(fk).toMatch(/^FOREIGN KEY \(tenant_id, company_id, /u);
    const body = table('fiscal_price_compositions');
    expect(body).toContain('UNIQUE (tenant_id, company_id, origin_kind, origin_id, version)');
    expect(body).toContain('FOREIGN KEY (tenant_id, company_id, origin_kind, origin_id, supersedes_id, supersedes_version) REFERENCES public.fiscal_price_compositions (tenant_id, company_id, origin_kind, origin_id, id, version)');
    expect(up).toMatch(/CREATE INDEX fiscal_price_compositions_period_idx ON public\.fiscal_price_compositions USING btree \(tenant_id, company_id, fact_date\)\s+INCLUDE \(/u);
  });

  it('RLS ENABLE + FORCE, só SELECT e INSERT para o app, UPDATE por coluna nas tabelas antigas, nada para PUBLIC', () => {
    for (const name of TABLES) {
      expect(up).toContain(`ALTER TABLE public.${name} ENABLE ROW LEVEL SECURITY;`);
      expect(up).toContain(`ALTER TABLE public.${name} FORCE ROW LEVEL SECURITY;`);
      expect(up).toContain(`REVOKE ALL ON TABLE public.${name} FROM PUBLIC;`);
      expect(up).toContain(`REVOKE ALL ON TABLE public.${name} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(up).toContain(`CREATE TRIGGER trg_${name}_append_only BEFORE UPDATE OR DELETE ON public.${name}`);
      expect(up).toContain(`CREATE TRIGGER trg_${name}_no_truncate BEFORE TRUNCATE ON public.${name}`);
    }
    expect(up.match(/^GRANT .+$/gmu)).toEqual([
      'GRANT UPDATE (price_tax_mode, commission_tax_base) ON TABLE public.sales_settings TO dz23_app;',
      'GRANT UPDATE (price_tax_mode) ON TABLE public.price_lists TO dz23_app;',
      'GRANT UPDATE (price_tax_mode) ON TABLE public.sales_contracts TO dz23_app;',
      'GRANT UPDATE (price_tax_mode, taxes_on_top_cents) ON TABLE public.sales_documents TO dz23_app;',
      'GRANT SELECT, INSERT ON TABLE public.fiscal_price_compositions TO dz23_app;',
      'GRANT SELECT, INSERT ON TABLE public.fiscal_price_composition_lines TO dz23_app;',
    ]);
  });

  it('funções: SECURITY INVOKER, search_path = pg_catalog, dono dz23_migrator, fora do PUBLIC', () => {
    expect([...up.matchAll(/CREATE FUNCTION dz23_private\.(\w+)\(\)/gu)].map((match) => match[1])).toEqual([...FUNCTIONS]);
    expect(up).not.toMatch(/SECURITY DEFINER/u);
    expect(up.match(/LANGUAGE plpgsql\n {4}SET search_path TO 'pg_catalog'/gu)).toHaveLength(FUNCTIONS.length);
    for (const name of FUNCTIONS) {
      expect(up).toContain(`ALTER FUNCTION dz23_private.${name}() OWNER TO dz23_migrator;`);
      expect(up).toContain(`REVOKE ALL ON FUNCTION dz23_private.${name}() FROM PUBLIC;`);
    }
  });

  it('o bloco final falha fechado: RLS, políticas, privilégios, gatilhos, restrições validadas, funções e PUBLIC', () => {
    const check = up.slice(up.indexOf('DO $r27a3_check$'));
    for (const piece of ['relforcerowsecurity', 'pg_policy', 'has_table_privilege', 'has_any_column_privilege', 'tgenabled', 'convalidated', 'proconfig', 'prosecdef', 'acl.grantee = 0',
      "RAISE EXCEPTION 'DZ23_R27_PRECO_TRIBUTOS_CHECK:%'"]) {
      expect(check, piece).toContain(piece);
    }
  });

  it('down: guarda do papel, da transação e dos dados antes do primeiro DROP; nada de CASCADE', () => {
    const order = ['DZ23_R27_PRECO_TRIBUTOS_DOWN_NOT_IN_TRANSACTION', 'DZ23_R27_PRECO_TRIBUTOS_DOWN_COM_DADOS', 'DROP '].map((piece) => down.indexOf(piece));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(down).not.toMatch(/\bCASCADE\b|\bDELETE FROM\b|\bUPDATE public\./iu);
  });
});

describe('R27-A3: listas compartilhadas iguais às do banco', () => {
  const up = code(new URL(NAME, scriptsDir));
  const sqlList = (values: readonly string[]) => `ARRAY[${values.map((value) => `'${value}'::text`).join(', ')}]`;

  it('modo de preço e base da comissão', () => {
    expect(PRICE_TAX_MODES).toEqual(['inclui', 'sem']);
    expect(COMMISSION_TAX_BASES).toEqual(['combinado', 'sem_cbs_ibs']);
    expect([DEFAULT_PRICE_TAX_MODE, DEFAULT_COMMISSION_TAX_BASE]).toEqual(['inclui', 'combinado']);
    expect(up).toContain(`price_tax_mode = ANY (${sqlList(PRICE_TAX_MODES)})`);
    expect(up).toContain(`commission_tax_base = ANY (${sqlList(COMMISSION_TAX_BASES)})`);
    expect(up).toContain(`mode = ANY (${sqlList(PRICE_TAX_MODES)})`);
  });

  it('valor de fora da lista não passa', () => {
    expect([isPriceTaxMode('sem'), isPriceTaxMode('SEM'), isPriceTaxMode(null)]).toEqual([true, false, false]);
    expect([isCommissionTaxBase('sem_cbs_ibs'), isCommissionTaxBase('sem'), isCommissionTaxBase(undefined)]).toEqual([true, false, false]);
  });
});
