import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-M3 (complemento, REQ-F4-109): migração 20261210000730_f4_mdfe_carregamento_posterior.sql (teste estático; o efeito
 * no banco fica em f4-manifestos-frota.integration.test.ts).
 *   1. bloco padrão F4, sem SECURITY DEFINER, depois da 000720 e antes da 000750;
 *   2. carregamento posterior com as regras F21/F22/F24 no CHECK; F26/F27 na guarda dos filhos;
 *   3. inclusões de DF-e (110115) só-inserção, RLS + FORCE, GRANT mínimo, chave de NF-e 55 pela D4 (K10), UF (K06/K08);
 *   4. down/ recusa apagar dado e devolve a guarda e o CHECK da 000720.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000730_f4_mdfe_carregamento_posterior.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F4-M3: migração do carregamento posterior e da inclusão de DF-e (estático)', () => {
  it('existe com o down/, ordena entre a 000720 e a 000750, bloco padrão e sem SECURITY DEFINER', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000720_f4_manifestos_frota.sql').toBe(true);
    expect(name < '20261210000750_f4_documentos_recebidos.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_MDFE_CARREGAMENTO_POSTERIOR_MIGRATION_ROLE:%'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('carregamento posterior: carga própria (F24), mesma UF (F22), um município de carregamento (F21); F26/F27 na guarda', () => {
    expect(code).toContain('ADD COLUMN later_loading boolean DEFAULT false NOT NULL');
    const check = code.slice(code.indexOf('fiscal_manifests_later_loading_check'), code.indexOf('COMMENT ON COLUMN public.fiscal_manifests.later_loading'));
    expect(check).toContain("emitter_type = 'carga_propria'::text");
    expect(check).toContain('start_uf = end_uf');
    expect(check).toContain('cardinality(loading_cities) = 1');
    expect(code).toContain('DROP CONSTRAINT fiscal_manifest_unloadings_documents_check');
    const guard = code.slice(code.indexOf('FUNCTION dz23_private.f4_fiscal_manifest_child_guard()'), code.indexOf('$child$;'));
    for (const hint of ['DZ23_FISCAL_MANIFEST_UNLOADING_UF', 'DZ23_FISCAL_MANIFEST_LATER_LOADING', 'DZ23_FISCAL_MANIFEST_UNLOADING_WITHOUT_DOCUMENT',
      'DZ23_FISCAL_MANIFEST_DFE_NOT_LATER_LOADING', 'DZ23_FISCAL_MANIFEST_DFE_UF', 'DZ23_FISCAL_MANIFEST_CHILD_VERSION']) expect(guard).toContain(hint);
    expect(code).toContain('GRANT UPDATE (later_loading) ON TABLE public.fiscal_manifests TO dz23_app;');
  });

  it('inclusões de DF-e: só-inserção, RLS + FORCE, políticas por empresa, GRANT mínimo, NF-e 55 pela D4, uma linha por marca', () => {
    expect(code).toContain('CREATE TABLE public.fiscal_manifest_dfe_inclusions (');
    expect(code).toContain("dz23_private.f4_access_keys_are_valid(nfe_keys, '55'::text)");
    expect(code).toContain('CONSTRAINT fiscal_manifest_dfe_inclusions_marker_key UNIQUE (tenant_id, company_id, fiscal_document_id, event_marker)');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_manifest_dfe_inclusions_append_only BEFORE UPDATE OR DELETE ON public.fiscal_manifest_dfe_inclusions');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_manifest_dfe_inclusions_version BEFORE INSERT ON public.fiscal_manifest_dfe_inclusions');
    expect(code).toContain('ALTER TABLE public.fiscal_manifest_dfe_inclusions FORCE ROW LEVEL SECURITY;');
    expect(code).toContain("pg_catalog.current_setting(''dz23.tenant_id''::text, true)");
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_manifest_dfe_inclusions TO dz23_app;');
    expect(code).not.toMatch(/GRANT[^;]*DELETE/u);
    expect(code).not.toMatch(/\bcpf\b/iu);
  });

  it('down/ recusa apagar dado (DOWN_HAS_ROWS) e devolve a guarda, o CHECK F26 e a tabela sem a coluna', () => {
    expect(down).toContain('DOWN_HAS_ROWS:fiscal_manifest_dfe_inclusions');
    expect(down).toContain('DOWN_HAS_ROWS:fiscal_manifests.later_loading');
    expect(down).toContain('DROP TABLE IF EXISTS public.fiscal_manifest_dfe_inclusions;');
    expect(down).toContain('ADD CONSTRAINT fiscal_manifest_unloadings_documents_check');
    expect(down).toContain('DROP COLUMN IF EXISTS later_loading;');
    const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
    expect(downCode).not.toMatch(/fiscal_documents/u);
    expect(downCode).not.toContain('LATER_LOADING');
  });
});
