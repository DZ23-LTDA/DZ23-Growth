-- Reversão de 20261228000240_r27_fuso_com_mes_fechado.sql (R27 DIN-1).
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; e se rodar fora de transação explícita. Não há dado a perder: a migração só
-- acrescenta uma conferência. Sem ela, o fuso volta a poder trocar com mês fechado.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27din1e_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_FUSO_FECHADO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_FUSO_FECHADO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000240_r27_fuso_com_mes_fechado.sql  depois  COMMIT;';
  END IF;
  DROP TRIGGER trg_companies_timezone_period ON public.companies;
  DROP FUNCTION dz23_private.companies_timezone_period_guard();
END
$r27din1e_down$;
SET LOCAL search_path TO DEFAULT;
