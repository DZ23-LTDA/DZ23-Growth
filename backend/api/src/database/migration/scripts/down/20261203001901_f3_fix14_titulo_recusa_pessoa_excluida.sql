-- Desfaz a 20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql (F3-FIX14): tira os gatilhos
-- trg_fin_documents_party_alive (fin_documents) e trg_fin_renegotiations_party_alive (fin_renegotiations) e a função
-- dz23_private.fin_party_alive(). Nenhuma linha é lida nem alterada: nada se perde (a 001901 não grava dado).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como
-- dz23_migrator, no psql com cada comando na SUA linha (o \i consome a linha inteira; COMMIT na mesma linha não roda):
--   BEGIN;
--   \i down/20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql
--   COMMIT;
-- Depois apague a linha 20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql de schema_migrations.
-- RECUSA, sem mudar nada:
--   - DZ23_F3_FIX14_DOWN_NOT_IN_TRANSACTION: rodado fora de uma transação explícita;
--   - DZ23_F3_FIX14_DOWN_MIGRATION_ROLE: quem roda não é o migrador;
--   - DZ23_F3_FIX14_DOWN_DEPENDENCY_MISSING: a 001901 não está aplicada.
-- Toda a mudança é um ÚNICO comando (DO) que confere a transação de novo: mesmo no psql em autocommit e sem
-- ON_ERROR_STOP, nada muda.
-- ATENÇÃO: sem a 001901 o banco volta a aceitar título do razão com pessoa EXCLUÍDA quando o app grava direto (o
-- serviço continua recusando: FINANCE_REF_NOT_FOUND). Prefira corrigir para a frente.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fix14_down_tx$
BEGIN
  -- Fora de BEGIN (cada comando na sua transação, ou o arquivo inteiro numa transação implícita de um comando só) o
  -- início da transação é o início do comando: recusa.
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql  depois  COMMIT;';
  END IF;
END
$f3fix14_down_tx$;

DO $f3fix14_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.fin_party_alive()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_DOWN_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql não está aplicada.';
  END IF;
END
$f3fix14_down_role$;

DO $f3fix14_down_apply$
BEGIN
  IF pg_catalog.transaction_timestamp() = pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'DZ23_F3_FIX14_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261203001901_f3_fix14_titulo_recusa_pessoa_excluida.sql  depois  COMMIT;';
  END IF;

  DROP TRIGGER trg_fin_documents_party_alive ON public.fin_documents;
  DROP TRIGGER trg_fin_renegotiations_party_alive ON public.fin_renegotiations;
  DROP FUNCTION dz23_private.fin_party_alive();
END
$f3fix14_down_apply$;

SET LOCAL search_path TO DEFAULT;
