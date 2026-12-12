-- Desfaz a 20261210001381_f4_busca_nota_v2.sql (F4-PEND-SRV, item 4). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001381_f4_busca_nota_v2.sql  COMMIT;
-- Depois apague a linha 20261210001381_f4_busca_nota_v2.sql de schema_migrations. Só apaga o índice: nenhum dado se perde (a
-- busca continua funcionando, mais lenta).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4_busca_nota_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_BUSCA_NOTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4_busca_nota_down_role$;

DROP INDEX public.idx_fiscal_documents_v2_proof_search;

SET LOCAL search_path TO DEFAULT;