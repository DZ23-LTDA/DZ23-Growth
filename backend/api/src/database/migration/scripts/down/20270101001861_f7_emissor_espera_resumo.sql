-- Reversão de 20270101001861_f7_emissor_espera_resumo.sql (F7-ON-AUTO): tira só a função do aviso resumido. Nenhum dado é apagado.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $onauto_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_ESPERA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_EMISSOR_ESPERA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001861_f7_emissor_espera_resumo.sql  depois  COMMIT;';
  END IF;
  DROP FUNCTION dz23_private.fiscal_issuer_late_summary(timestamp with time zone, boolean, integer);
END
$onauto_down$;

SET LOCAL search_path TO DEFAULT;
