-- FIX-O13 (item 1): índices da consulta "notas desta venda/PDV" da conferência nota × liquidação (F4-H4 + F4-J2).
-- A J2 passou a achar a nota da venda também pela origem gravada na própria nota (`fiscal_documents.origin_kind/origin_id`,
-- comparando em minúsculas), porque a nota autorizada no próprio pedido passa pela H4 antes do vínculo nota ↔ origem existir.
-- A consulta ficou certa, mas com `COALESCE(...) = ... OR COALESCE(...) = ...` sobre o LEFT JOIN ela varria as notas da
-- empresa. O código (`settlement-link.repository.ts`, `documentsOfSale`) agora junta ramos que usam índice; dois deles não
-- tinham índice:
--
-- 1. public.fiscal_documents_origin_ci_idx: (tenant_id, company_id, origin_kind, origin_id COLLATE public.dz23_sem_caixa)
--    WHERE model_version = 2 — o ramo "pela origem gravada na nota" (venda e PDV), sem diferença de maiúsculas. Por que uma
--    COLLATION e não índice sobre lower(origin_id): o app lê com RLS (dz23_app), e o PostgreSQL só usa no índice condição
--    "leakproof" antes das condições da política; lower() não é leakproof, então o índice de expressão nunca serve ao app
--    (conferido com EXPLAIN no FIX-O13). A igualdade de texto (texteq) é leakproof, também com a collation. Uma coluna gerada
--    com lower() também não serve: o gatilho de imutabilidade da nota (f4_fiscal_document_guard) vê a coluna gerada vazia no
--    NEW do BEFORE UPDATE e recusa a atualização. A collation dz23_sem_caixa (ICU, und-u-ks-level2, não determinística)
--    compara sem caixa; para o texto da origem (só [A-Za-z0-9._:-], CHECK fiscal_documents_origin_check) isso é o mesmo que
--    comparar lower(a) = lower(b).
-- 2. public.fiscal_document_origins_pos_sale_idx: (tenant_id, company_id, pos_sale_id) WHERE pos_sale_id IS NOT NULL
--    — o ramo "pelo vínculo" da venda do PDV (o da venda já tinha `fiscal_document_origins_sale_idx`).
--
-- Não muda dado, coluna, privilégio, política nem gatilho. Roda na transação do motor, como dz23_migrator
-- (CREATE INDEX comum, não CONCURRENTLY: o motor aplica cada migração numa transação). lock_timeout curto para pegar a trava.
--
-- Reversão manual: scripts/down/20261210001460_f4_indices_liquidacao_por_venda.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_o13_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_O13_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_document_origins') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_O13_DEPENDENCY_MISSING:%', 'public.fiscal_document_origins (20261210000850)'
      USING HINT = 'As migrações até a 20261210001450 precisam estar aplicadas.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                  WHERE a.attrelid = 'public.fiscal_documents'::pg_catalog.regclass AND a.attname = 'origin_id' AND NOT a.attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F4_O13_DEPENDENCY_MISSING:%', 'fiscal_documents.origin_id (20261210000550)';
  END IF;
END
$f4_o13_role$;

-- 1. Nota pela origem gravada nela --------------------------------------------------------------------------------------
CREATE COLLATION public.dz23_sem_caixa (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
COMMENT ON COLLATION public.dz23_sem_caixa IS
  'FIX-O13: igualdade sem diferença de maiúsculas que o índice usa sob RLS (texteq é leakproof; lower() não é).';
CREATE INDEX fiscal_documents_origin_ci_idx ON public.fiscal_documents
  USING btree (tenant_id, company_id, origin_kind, origin_id COLLATE public.dz23_sem_caixa) WHERE (model_version = 2);
COMMENT ON INDEX public.fiscal_documents_origin_ci_idx IS
  'FIX-O13: nota da venda/PDV pela origem gravada nela, sem caixa, na conferência nota × liquidação (settlement-link.repository.ts).';

-- 2. Vínculo pela venda do PDV ------------------------------------------------------------------------------------------
CREATE INDEX fiscal_document_origins_pos_sale_idx ON public.fiscal_document_origins
  USING btree (tenant_id, company_id, pos_sale_id) WHERE (pos_sale_id IS NOT NULL);
COMMENT ON INDEX public.fiscal_document_origins_pos_sale_idx IS
  'FIX-O13: vínculo nota ↔ venda do PDV, na conferência nota × liquidação (settlement-link.repository.ts).';

-- 3. Conferência final: falha (e desfaz tudo) se algo faltar ou sobrar. -------------------------------------------------
DO $f4_o13_check$
DECLARE
  v_name text;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['fiscal_documents_origin_ci_idx', 'fiscal_document_origins_pos_sale_idx'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                     JOIN pg_catalog.pg_index AS i ON i.indexrelid = c.oid
                     JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'public' AND c.relname = v_name AND i.indisvalid AND i.indisready) THEN
      RAISE EXCEPTION 'DZ23_F4_O13_INDEX_MISSING:%', v_name;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_collation AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.collnamespace
                  WHERE n.nspname = 'public' AND c.collname = 'dz23_sem_caixa' AND c.collprovider = 'i' AND NOT c.collisdeterministic) THEN
    RAISE EXCEPTION 'DZ23_F4_O13_COLLATION_MISSING:dz23_sem_caixa';
  END IF;
  -- A collation compara sem caixa como lower(): conferido no próprio banco, com o ICU instalado nele.
  IF NOT ('A1b2-C3' = 'a1B2-c3' COLLATE public.dz23_sem_caixa) OR ('a.b' = 'a-b' COLLATE public.dz23_sem_caixa) OR ('ab' = 'ab ' COLLATE public.dz23_sem_caixa) THEN
    RAISE EXCEPTION 'DZ23_F4_O13_COLLATION_SEMANTICS';
  END IF;
END
$f4_o13_check$;

SET LOCAL search_path TO DEFAULT;
