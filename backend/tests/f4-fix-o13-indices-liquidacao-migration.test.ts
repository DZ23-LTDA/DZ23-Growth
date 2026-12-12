import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * FIX-O13 (item 1): a migração 20261210001460 cria o que a consulta "notas desta venda/PDV" da conferência nota × liquidação
 * (settlement-link.repository.ts) precisa para usar índice sob RLS — a collation dz23_sem_caixa (ICU, não determinística; um
 * índice sobre lower() não serve ao app, porque lower() não é leakproof) com o índice da origem gravada na nota, e o índice do
 * vínculo pela venda do PDV — e o down só desfaz isso. O uso dos índices pela consulta é provado no Postgres
 * (f4-fix-o13-liquidacao-indice.integration).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261210001460_f4_indices_liquidacao_por_venda.sql';
const up = readFileSync(new URL(NAME, scriptsDir), 'utf8').replace(/\r\n/gu, '\n');
const down = readFileSync(new URL(`down/${NAME}`, scriptsDir), 'utf8').replace(/\r\n/gu, '\n');
const code = (sql: string) => sql.replace(/--[^\n]*/gu, '');

describe('FIX-O13 (1): migração dos índices da conferência nota × liquidação', () => {
  it('cria a collation sem caixa, o índice da origem gravada na nota (só model_version 2) e o do vínculo da venda do PDV', () => {
    expect(code(up)).toContain("CREATE COLLATION public.dz23_sem_caixa (provider = icu, locale = 'und-u-ks-level2', deterministic = false);");
    expect(code(up)).toContain('CREATE INDEX fiscal_documents_origin_ci_idx ON public.fiscal_documents\n'
      + '  USING btree (tenant_id, company_id, origin_kind, origin_id COLLATE public.dz23_sem_caixa) WHERE (model_version = 2);');
    expect(code(up)).toContain('CREATE INDEX fiscal_document_origins_pos_sale_idx ON public.fiscal_document_origins\n'
      + '  USING btree (tenant_id, company_id, pos_sale_id) WHERE (pos_sale_id IS NOT NULL);');
    // Índice de expressão com lower() não é usado sob RLS (lower não é leakproof).
    expect(code(up)).not.toMatch(/USING btree \([^)]*lower\(/u);
  });

  it('roda como dz23_migrator, com lock_timeout e search_path vazio, confere tudo no fim e não muda dado, coluna, privilégio, política nem gatilho', () => {
    expect(up).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(up).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(up).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(up.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    for (const check of ['DZ23_F4_O13_INDEX_MISSING', 'DZ23_F4_O13_COLLATION_MISSING', 'DZ23_F4_O13_COLLATION_SEMANTICS']) expect(up).toContain(check);
    expect(code(up)).not.toMatch(/\b(GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER TABLE|CREATE POLICY|CREATE TRIGGER|CREATE (OR REPLACE )?FUNCTION|CONCURRENTLY)\b/u);
  });

  it('o down tira os dois índices e a collation, como dz23_migrator', () => {
    const body = code(down);
    expect(body).toContain('DROP INDEX public.fiscal_document_origins_pos_sale_idx;');
    expect(body).toContain('DROP INDEX public.fiscal_documents_origin_ci_idx;');
    expect(body).toContain('DROP COLLATION public.dz23_sem_caixa;');
    expect(body.indexOf('DROP COLLATION')).toBeGreaterThan(body.indexOf('DROP INDEX public.fiscal_documents_origin_ci_idx'));
    expect(body).toContain("CURRENT_USER <> 'dz23_migrator'");
    expect(body.match(/\bDROP\b/gu)).toHaveLength(3);
    expect(body).not.toMatch(/\b(GRANT|REVOKE|INSERT|UPDATE|DELETE|TRUNCATE|ALTER TABLE)\b/u);
  });
});
