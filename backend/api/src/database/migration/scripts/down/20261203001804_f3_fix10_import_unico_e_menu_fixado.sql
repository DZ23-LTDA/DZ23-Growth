-- Desfaz a 20261203001804_f3_fix10_import_unico_e_menu_fixado.sql (F3-FIX10): apaga company_settings.menu_pinned (com a
-- restrição) e volta o índice de import_id do rascunho do PDF ao texto EXATO da 20261203001803 (não único).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como
-- dz23_migrator, no psql com cada comando na SUA linha (o \i consome a linha inteira; COMMIT na mesma linha não roda):
--   BEGIN;
--   \i down/20261203001804_f3_fix10_import_unico_e_menu_fixado.sql
--   COMMIT;
-- Depois apague a linha 20261203001804_f3_fix10_import_unico_e_menu_fixado.sql de schema_migrations.
-- RECUSA, sem mudar nada:
--   - DZ23_F3_FIX10_DOWN_NOT_IN_TRANSACTION: rodado fora de uma transação explícita;
--   - DZ23_F3_FIX10_DOWN_HAS_ROWS:company_settings.menu_pinned: alguma empresa fixou item no menu principal (apagar a
--     coluna jogaria fora a escolha dela).
-- A conferência é à prova de RLS (trava exclusiva + NO FORCE + row_security off): "nenhuma" não mente. Toda a mudança é
-- um ÚNICO comando (DO) que confere a transação de novo: mesmo no psql em autocommit e sem ON_ERROR_STOP, nada muda.
-- ATENÇÃO: sem a 001804 o código da F3-FIX10 falha (lê e grava company_settings.menu_pinned); o código precisa sair junto.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix10_down_tx$
BEGIN
  -- Fora de BEGIN (cada comando na sua transação, ou o arquivo inteiro numa transação implícita de um comando só) o
  -- início da transação é o início do comando: recusa.
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_FIX10_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001804_f3_fix10_import_unico_e_menu_fixado.sql  depois  COMMIT;';
  END IF;
END
$f3fix10_down_tx$;

DO $f3fix10_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX10_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_statement_pdf_batches_import_key') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX10_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001804_f3_fix10_import_unico_e_menu_fixado.sql não está aplicada.';
  END IF;
END
$f3fix10_down_role$;

DO $f3fix10_down_apply$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_FIX10_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001804_f3_fix10_import_unico_e_menu_fixado.sql  depois  COMMIT;';
  END IF;

  LOCK TABLE public.company_settings IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE public.fin_statement_pdf_batches IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.company_settings NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);

  IF EXISTS (SELECT 1 FROM public.company_settings AS s WHERE pg_catalog.cardinality(s.menu_pinned) > 0) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX10_DOWN_HAS_ROWS:company_settings.menu_pinned'
      USING HINT = 'Alguma empresa fixou item no menu principal; apagar a coluna jogaria fora a escolha dela. Corrija para a frente.';
  END IF;

  SET LOCAL row_security TO DEFAULT;
  ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

  ALTER TABLE public.company_settings DROP CONSTRAINT company_settings_menu_pinned_check;
  ALTER TABLE public.company_settings DROP COLUMN menu_pinned;

  DROP INDEX public.fin_statement_pdf_batches_import_key;
  CREATE INDEX fin_statement_pdf_batches_import_idx ON public.fin_statement_pdf_batches USING btree (tenant_id, company_id, bank_account_id, import_id) WHERE (import_id IS NOT NULL);
END
$f3fix10_down_apply$;

SET LOCAL search_path TO DEFAULT;
