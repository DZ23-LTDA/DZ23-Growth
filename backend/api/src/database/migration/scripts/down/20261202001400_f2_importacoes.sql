-- Desfaz a 20261202001400_f2_importacoes.sql (F2-E1). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202001400_f2_importacoes.sql  COMMIT;
-- Depois apague a linha 20261202001400_f2_importacoes.sql de schema_migrations.
--
-- Só desfaz SEM lote gravado: com qualquer importação registrada, recusa
-- (DZ23_DATA_IMPORTS_NOT_EMPTY) e nada muda — apagar perderia o vínculo "veio da importação X" e o
-- "desfazer" dos lotes (os registros em parties/catalog_items ficam com import_batch_id órfão).
-- Pessoas e itens não são tocados: a coluna import_batch_id de parties/catalog_items é da B1/B2
-- (20261202000400 e 20261202000500, com o índice) e sai pelos downs delas, não por este (F2-FIX9:
-- esta migração não cria nem altera coluna fora das duas tabelas). Das linhas para o lote (FK).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_importacoes_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_IMPORTACOES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.data_import_batches) OR EXISTS (SELECT 1 FROM public.data_import_rows) THEN
    RAISE EXCEPTION 'DZ23_DATA_IMPORTS_NOT_EMPTY'
      USING HINT = 'Há importações registradas; desfazer perderia o histórico e o desfazer dos lotes.';
  END IF;
END
$f2_importacoes_down$;

DROP TABLE public.data_import_rows;
DROP TABLE public.data_import_batches;

SET LOCAL search_path TO DEFAULT;
