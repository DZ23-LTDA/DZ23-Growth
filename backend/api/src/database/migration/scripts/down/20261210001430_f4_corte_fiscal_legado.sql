-- Desfaz a 20261210001430_f4_corte_fiscal_legado.sql (F4-L1). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator, no psql com cada comando na SUA linha:
--   BEGIN;
--   \i down/20261210001430_f4_corte_fiscal_legado.sql
--   COMMIT;
-- Depois apague a linha 20261210001430_f4_corte_fiscal_legado.sql de schema_migrations. O código do corte continua
-- respondendo 410 nas rotas antigas de escrita: o banco volta a aceitar a inserção pelo caminho antigo, o app não grava.
--
-- O que volta: saem o gatilho trg_fiscal_documents_l1_cut e a função dz23_private.f4_fiscal_document_l1_cut(), e o
-- relatório das notas antigas desta migração (migration '20261210001430'; é derivado: as notas antigas nunca saíram de
-- public.fiscal_documents e o relatório da 20261210000550 continua). O gatilho de guarda vigente (trg_fiscal_documents_v2_guard)
-- não foi tocado pela up e não é tocado aqui. Nenhuma nota muda.
-- RECUSA, sem mudar nada: DZ23_F4_CORTE_FISCAL_LEGADO_DOWN_NOT_IN_TRANSACTION (fora de transação explícita).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4l1_down$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261210001430_f4_corte_fiscal_legado.sql  depois  COMMIT;';
  END IF;
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.f4_fiscal_document_l1_cut()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_CORTE_FISCAL_LEGADO_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261210001430_f4_corte_fiscal_legado.sql não está aplicada.';
  END IF;

  LOCK TABLE public.legacy_migration_reports IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.legacy_migration_reports NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  DELETE FROM public.legacy_migration_reports AS report WHERE report.migration = '20261210001430';
  SET LOCAL row_security TO DEFAULT;
  ALTER TABLE public.legacy_migration_reports FORCE ROW LEVEL SECURITY;

  DROP TRIGGER trg_fiscal_documents_l1_cut ON public.fiscal_documents;
  DROP FUNCTION dz23_private.f4_fiscal_document_l1_cut();
END
$f4l1_down$;

SET LOCAL search_path TO DEFAULT;
