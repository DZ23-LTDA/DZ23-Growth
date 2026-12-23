-- Reversão de 20270101000450_f7_oauth_limpeza.sql (F7-B3): tira a função e os dois índices que a up criou — nada mais. Nenhum dado se
-- perde; sem a função, códigos e tokens vencidos deixam de ser apagados. RECUSA se não for dz23_migrator ou se rodar fora de
-- transação explícita.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7b3_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_LIMPEZA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_LIMPEZA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101000450_f7_oauth_limpeza.sql  depois  COMMIT;';
  END IF;

  DROP FUNCTION dz23_private.oauth_purge_expired(text, text, integer);
  DROP INDEX public.idx_oauth_codes_expiry;
  DROP INDEX public.idx_oauth_tokens_expiry;
END
$f7b3_down$;

SET LOCAL search_path TO DEFAULT;
