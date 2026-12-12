import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DCE_EMITTER_ROLES, DCE_LIMITS, DCE_TRANSPORT_MODES } from '../api/src/fiscal/dce/dce.types.js';

/*
 * F4-M4: migração 20261210000625_f4_declaracao_de_conteudo.sql (teste estático; o efeito no banco fica em
 * f4-declaracao-de-conteudo.integration.test.ts, banco descartável dz23_f4_m4).
 *   1. fiscal_content_declarations e fiscal_content_declaration_items: RLS ligado e forçado, política por empresa, FK
 *      composta para estabelecimento e pessoas; app sem DELETE na declaração e sem TRUNCATE;
 *   2. domínios do banco = os do TS (papéis, modalidades) e os limites da fonte (999 itens, R$ 100.000.000,00);
 *   3. gatilho de guarda (declaração com documento fiscal não muda) e gatilho adiado de total = soma dos itens;
 *   4. down/ existe e recusa com declaração gravada ou documento de origem `declaracao_conteudo`.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000625_f4_declaracao_de_conteudo.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

const quoted = (text: string) => [...text.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
const sorted = (values: readonly string[]) => [...values].sort();
function constraint(source: string, id: string): string {
  const from = source.indexOf(`CONSTRAINT ${id} `);
  expect(from, id).toBeGreaterThan(-1);
  const to = source.indexOf('\n', from);
  return source.slice(from, to);
}

describe('F4-M4: migração da declaração de conteúdo (estático)', () => {
  it('existe com o down/, vem depois da M1 (000620), confere papel e dependências e não usa SECURITY DEFINER', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000620').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_DCE_MIGRATION_ROLE:%'");
    for (const dependency of ['public.company_establishments', 'public.parties', 'public.fiscal_documents']) expect(code).toContain(`'${dependency}'`);
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios do banco iguais aos do TS (papéis e modalidade) e limites da fonte (H01, I06-10, W16-10, I01, V01, Z03, D11)', () => {
    expect(sorted(quoted(constraint(code, 'fiscal_content_declarations_role_check')))).toEqual(sorted(DCE_EMITTER_ROLES));
    expect(sorted(quoted(constraint(code, 'fiscal_content_declarations_transport_check')))).toEqual(sorted(DCE_TRANSPORT_MODES));
    expect(constraint(code, 'fiscal_content_declarations_total_check')).toContain(`BETWEEN 0 AND ${DCE_LIMITS.maxValueCents}`);
    expect(constraint(code, 'fiscal_content_declarations_items_check')).toContain(`BETWEEN 1 AND ${DCE_LIMITS.maxItems}`);
    expect(constraint(code, 'fiscal_content_declaration_items_number_check')).toContain(`BETWEEN 1 AND ${DCE_LIMITS.maxItems}`);
    expect(constraint(code, 'fiscal_content_declaration_items_line_check')).toContain(`BETWEEN 0 AND ${DCE_LIMITS.maxValueCents}`);
    expect(constraint(code, 'fiscal_content_declaration_items_unit_check')).toContain(`BETWEEN 0 AND ${DCE_LIMITS.maxValueCents}`);
    expect(constraint(code, 'fiscal_content_declaration_items_description_check')).toContain(`<= ${DCE_LIMITS.descriptionMax}`);
    expect(code).toMatch(new RegExp(`char_length\\(additional_info\\) <= ${DCE_LIMITS.itemInfoMax}\\)`, 'u'));
    expect(code).toMatch(new RegExp(`char_length\\(additional_info\\) <= ${DCE_LIMITS.additionalInfoMax}\\)`, 'u'));
    expect(code).toContain(`char_length(marketplace_site) <= ${DCE_LIMITS.siteMax}`);
    expect(constraint(code, 'fiscal_content_declaration_items_ncm_check')).toContain('^([0-9]{2}|[0-9]{8})$');
    // Sem coluna nem tabela de imposto: a DC-e é declaração, não nota (Anexo I não tem grupo de tributo).
    expect(code).not.toMatch(/icms|pis_cofins|vTotTrib|tax_/iu);
  });

  it('RLS por empresa nas duas tabelas, FK composta para estabelecimento e pessoas, privilégio mínimo', () => {
    for (const table of ['fiscal_content_declarations', 'fiscal_content_declaration_items']) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      for (const action of ['select', 'insert', 'update']) expect(code).toContain(`CREATE POLICY ${table}_app_${action} ON public.${table}`);
      expect(code).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator`);
    }
    expect(code).toContain('CREATE POLICY fiscal_content_declaration_items_app_delete ON public.fiscal_content_declaration_items FOR DELETE TO dz23_app');
    expect(code).not.toContain('CREATE POLICY fiscal_content_declarations_app_delete');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, establishment_id)');
    expect(code).toContain('REFERENCES public.company_establishments (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, sender_party_id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, recipient_party_id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, declaration_id)');
    expect(code).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_content_declarations TO dz23_app;');
    expect(code).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.fiscal_content_declaration_items TO dz23_app;');
    expect(code).not.toMatch(/GRANT[^;]*DELETE[^;]*fiscal_content_declarations TO/u);
  });

  it('guarda: declaração com documento fiscal não muda (origem declaracao_conteudo); total e itens conferidos no COMMIT; TRUNCATE recusado', () => {
    expect(code).toContain("d.origin_kind = 'declaracao_conteudo' AND d.origin_id = v_declaration::text");
    expect(code).toContain("RAISE EXCEPTION 'DCE_DECLARATION_LOCKED'");
    expect(code).toContain('CREATE TRIGGER trg_fiscal_content_declarations_guard BEFORE UPDATE OR DELETE ON public.fiscal_content_declarations');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_content_declaration_items_guard BEFORE INSERT OR UPDATE OR DELETE ON public.fiscal_content_declaration_items');
    expect(code).toContain('CREATE CONSTRAINT TRIGGER trg_fiscal_content_declarations_totals AFTER INSERT OR UPDATE ON public.fiscal_content_declarations');
    expect(code).toContain('CREATE CONSTRAINT TRIGGER trg_fiscal_content_declaration_items_totals AFTER INSERT OR UPDATE OR DELETE ON public.fiscal_content_declaration_items');
    expect(code.match(/DEFERRABLE INITIALLY DEFERRED/gu)).toHaveLength(2);
    expect(code).toContain('BEFORE TRUNCATE ON public.fiscal_content_declarations FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f4_fiscal_reject_mutation();'.replace(' FOR EACH', '\n  FOR EACH'));
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_DCE_TRIGGER_MISSING'");
  });

  it('down/ recusa com declaração gravada ou com documento de origem declaracao_conteudo e desfaz tabelas e funções', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_DCE_DOWN_HAS_ROWS:%'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F4_DCE_DOWN_HAS_DOCUMENTS:%'");
    expect(downCode).toContain("origin_kind = 'declaracao_conteudo'");
    expect(downCode).toContain('DROP TABLE public.fiscal_content_declaration_items;');
    expect(downCode).toContain('DROP TABLE public.fiscal_content_declarations;');
    expect(downCode).toContain('DROP FUNCTION dz23_private.f4_dce_totals_check();');
    expect(downCode).toContain('DROP FUNCTION dz23_private.f4_dce_guard();');
  });
});
