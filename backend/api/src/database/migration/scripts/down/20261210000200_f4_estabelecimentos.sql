-- Desfaz a 20261210000200_f4_estabelecimentos.sql (F4-A3). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000200_f4_estabelecimentos.sql  COMMIT;
-- Depois apague a linha 20261210000200_f4_estabelecimentos.sql de schema_migrations e volte o código
-- (backend/api/src/establishments, plugins/establishments.ts e o fragmento f4-estabelecimentos).
--
-- RECUSA (DZ23_F4_ESTABELECIMENTOS_DOWN_HAS_ROWS) enquanto houver estabelecimento cadastrado ou alterado por gente
-- (pela API): esse dado se perderia. Sem isso, apaga as matrizes do backfill (a up refaz) e o relatório desta
-- migração. Só rode antes de qualquer migração que dependa desta tabela (C2, D4 e seguintes); com elas aplicadas, o
-- DROP falha pelas FKs e nada muda. Os eventos 'fiscal_setup.establishment.backfill' da audit_trail ficam (a trilha é
-- só-inserção).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4a3_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4a3_down_role$;

-- Dado que a up não refaz: estabelecimento criado pela API ou matriz do backfill alterada depois. O migrador tem a
-- política company_establishments_migrator (USING true): a contagem vê todas as empresas.
DO $f4a3_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows
    FROM public.company_establishments AS establishment
   WHERE establishment.legacy_source IS NULL
      OR establishment.updated_by IS DISTINCT FROM 'system:migracao-f4-a3';
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_ESTABELECIMENTOS_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há estabelecimentos cadastrados ou alterados pela API; o down apagaria esse dado. Exporte e trate antes.';
  END IF;
END
$f4a3_down_data$;

DELETE FROM public.legacy_migration_reports WHERE migration = '20261210000200';
DROP FUNCTION dz23_private.f4_a3_backfill_establishments(text);
DROP TABLE public.company_establishments;
DROP FUNCTION dz23_private.company_establishments_guard();
DROP FUNCTION dz23_private.f4_cnpj_normalized(text);

SET LOCAL search_path TO DEFAULT;
