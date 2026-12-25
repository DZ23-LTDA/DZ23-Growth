-- Reversão de 20270101001240_f7_religar_por_versao.sql (F7-FIX-K4E): devolve a função de religar da 20270101001230 e tira a pergunta sobre a outra versão. Nenhum dado muda. RECUSA
-- antes de mudar qualquer coisa: se não for dz23_migrator; e se rodar fora de transação explícita.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7fixk4e_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_RELIGAR_POR_VERSAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_RELIGAR_POR_VERSAO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001240_f7_religar_por_versao.sql  depois  COMMIT;';
  END IF;

  DROP FUNCTION dz23_private.function_card_other_version_off(text, text);
  DROP FUNCTION dz23_private.function_card_reopen(text, text, text, text);
END
$f7fixk4e_down$;

CREATE FUNCTION dz23_private.function_card_reopen(p_function_key text, p_resolved_by text, p_resolution text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $reopen$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.function_card_incidents SET resolved_at = pg_catalog.clock_timestamp(), resolved_by = COALESCE(p_resolved_by, ''), resolution = COALESCE(p_resolution, '')
   WHERE function_key = p_function_key AND resolved_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$reopen$;
ALTER FUNCTION dz23_private.function_card_reopen(text, text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.function_card_reopen(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.function_card_reopen(text, text, text) FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;

SET LOCAL search_path TO DEFAULT;
