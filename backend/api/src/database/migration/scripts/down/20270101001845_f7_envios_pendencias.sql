-- Reversão de 20270101001845_f7_envios_pendencias.sql (F7-FILA-EXTERNA): devolve a limpeza à definição da 001840. Nenhum dado muda. Vem antes da volta da 001840.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; e se rodar fora de transação explícita.
-- ATENÇÃO, operador: a volta da 001840 recusa quando há qualquer envio gravado, mesmo já terminado. Depois do primeiro uso, ela só roda se o histórico
-- de public.outside_sends for guardado fora e apagado à mão, com decisão registrada.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);

DO $f7pend_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_PENDENCIAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_PENDENCIAS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001845_f7_envios_pendencias.sql  depois  COMMIT;';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.outside_send_purge(integer, integer)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_PENDENCIAS_DEPENDENCY_MISSING:%', 'outside_send_purge';
  END IF;

CREATE OR REPLACE FUNCTION dz23_private.outside_send_purge(p_days integer, p_limit integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  v_tenant text := NULLIF(pg_catalog.current_setting('dz23.tenant_id', true), '');
  v_company text := NULLIF(pg_catalog.current_setting('dz23.company_id', true), '');
  v_now timestamp with time zone := pg_catalog.clock_timestamp();
  v_removed integer;
BEGIN
  IF v_tenant IS NULL OR v_company IS NULL THEN
    RAISE EXCEPTION 'OUTSIDE_SEND_SCOPE_MISSING' USING ERRCODE = '42501', DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  IF p_days IS NULL OR p_days NOT BETWEEN 30 AND 365 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'OUTSIDE_SEND_ARGUMENT_INVALID' USING ERRCODE = '22023';
  END IF;
  UPDATE public.outside_sends AS s
     SET state = 'incerto', result_code = 'OUTSIDE_SEND_EXPIRED', request = NULL, lease_token = NULL, lease_until = NULL, next_attempt_at = NULL, finished_at = v_now, updated_at = v_now
   WHERE s.tenant_id = v_tenant AND s.company_id = v_company AND s.created_at < v_now - interval '7 days'
     AND (s.state = 'aguardando' OR (s.state = 'enviando' AND s.lease_until < v_now));
  DELETE FROM public.outside_sends AS gone WHERE gone.id IN (
    SELECT s.id FROM public.outside_sends AS s
     WHERE s.tenant_id = v_tenant AND s.company_id = v_company AND s.finished_at < v_now - pg_catalog.make_interval(days => p_days)
     ORDER BY s.finished_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  RETURN v_removed;
END;
$purge$;
END
$f7pend_role$;

SET LOCAL search_path TO DEFAULT;
