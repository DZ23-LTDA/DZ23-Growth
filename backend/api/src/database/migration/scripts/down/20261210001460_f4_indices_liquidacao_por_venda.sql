-- Desfaz a 20261210001460_f4_indices_liquidacao_por_venda.sql (FIX-O13, item 1). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001460_f4_indices_liquidacao_por_venda.sql  COMMIT;
-- Depois apague a linha 20261210001460_f4_indices_liquidacao_por_venda.sql de schema_migrations e volte o código
-- (`documentsOfSale` em fiscal/settlement/settlement-link.repository.ts compara com COLLATE public.dz23_sem_caixa).
-- Tira os dois índices e a collation dz23_sem_caixa. Nenhum dado se perde.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_o13_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_O13_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_o13_down_role$;

DROP INDEX public.fiscal_document_origins_pos_sale_idx;
DROP INDEX public.fiscal_documents_origin_ci_idx;
DROP COLLATION public.dz23_sem_caixa;

SET LOCAL search_path TO DEFAULT;
