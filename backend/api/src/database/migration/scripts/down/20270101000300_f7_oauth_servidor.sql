-- Reversão de 20270101000300_f7_oauth_servidor.sql (F7-A5): tira as 5 tabelas oauth_* e a função de gatilho que a up
-- criou — nada mais. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e
-- se houver QUALQUER linha (reverter desconectaria os aplicativos e perderia a trilha).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7a5_down$
DECLARE
  v_table text;
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101000300_f7_oauth_servidor.sql  depois  COMMIT;';
  END IF;
  FOREACH v_table IN ARRAY ARRAY['oauth_audit_events', 'oauth_tokens', 'oauth_codes', 'oauth_grants', 'oauth_clients'] LOOP
    EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I', v_table) INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_F7_OAUTH_SERVIDOR_DOWN_COM_DADOS:%:%', v_table, v_count
        USING HINT = 'Há aplicativos, autorizações ou trilha gravados; a reversão os perderia.';
    END IF;
  END LOOP;

  DROP TABLE public.oauth_audit_events;
  DROP TABLE public.oauth_tokens;
  DROP TABLE public.oauth_codes;
  DROP TABLE public.oauth_grants;
  DROP TABLE public.oauth_clients;
  DROP FUNCTION dz23_private.oauth_state_forward_only();
END
$f7a5_down$;

SET LOCAL search_path TO DEFAULT;
