-- Reversão de 20270101000700_f7_conversa_negocio.sql (F7-B2): tira as duas colunas que a up criou — nada mais. O tempo de primeira
-- resposta configurado nas filas se perde; os prazos já gravados nas conversas ficam. RECUSA se não for dz23_migrator ou se rodar
-- fora de transação explícita.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7b2_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_CONVERSA_NEGOCIO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_CONVERSA_NEGOCIO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101000700_f7_conversa_negocio.sql  depois  COMMIT;';
  END IF;

  ALTER TABLE public.inbox_messages DROP COLUMN received_at;
  ALTER TABLE public.inbox_queues DROP CONSTRAINT inbox_queues_first_response_minutes_check;
  ALTER TABLE public.inbox_queues DROP COLUMN first_response_minutes;
END
$f7b2_down$;

SET LOCAL search_path TO DEFAULT;
