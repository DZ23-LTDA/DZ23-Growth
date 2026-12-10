-- Desfaz a 20261203000400_f3_extratos.sql (F3-D1). NÃO é aplicado pelo motor (o motor só lê os .sql
-- da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261203000400_f3_extratos.sql  COMMIT;
-- Depois apague a linha 20261203000400_f3_extratos.sql de schema_migrations e volte o código
-- (backend/api/src/banking/statements, plugins/banking-statements.ts e a ligação no app.ts).
--
-- ATENÇÃO: apaga TODAS as importações e linhas de extrato de todas as empresas. Só rode antes de
-- qualquer migração que dependa destas tabelas (D3/D4 em diante); com elas aplicadas, o DROP falha
-- pelas FKs e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3d1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_EXTRATOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f3d1_down_role$;

DROP TABLE public.fin_bank_transactions;
DROP TABLE public.fin_statement_imports;
DROP FUNCTION dz23_private.fin_bank_transaction_guard();

SET LOCAL search_path TO DEFAULT;
