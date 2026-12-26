-- Reversão de 20270101001260_f7_marca_do_efeito.sql (F7-FIX-K4G): tira o índice. As marcas já gravadas ficam: a trilha não perde linha. RECUSA antes de mudar
-- qualquer coisa: se não for dz23_migrator; e se rodar fora de transação explícita.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7fixk4g_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_MARCA_DO_EFEITO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_MARCA_DO_EFEITO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001260_f7_marca_do_efeito.sql  depois  COMMIT;';
  END IF;

  DROP INDEX public.uq_agent_tool_audit_events_effect;
END
$f7fixk4g_down$;

SET LOCAL search_path TO DEFAULT;
