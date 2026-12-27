-- F7-FILA-EXTERNA (PEND-268, revisão do bloco a): a limpeza da fila de envio não apaga pendência. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
--   dz23_private.outside_send_purge      poupa o último pedido de cada registro que não saiu ou ficou incerto (definição anterior: 001840).
--
-- Reversão manual: scripts/down/20270101001845_f7_envios_pendencias.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7pend_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_PENDENCIAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.outside_send_purge(integer, integer)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_PENDENCIAS_DEPENDENCY_MISSING:%', 'outside_send_purge';
  END IF;
END
$f7pend_role$;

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
       -- O último pedido do registro que não saiu, ou de que ninguém sabe, é pendência: só some quando outro o resolver.
       AND (s.state = 'enviado' OR s.kind = 'cobranca_consultar' OR EXISTS (SELECT 1 FROM public.outside_sends AS n
         WHERE n.tenant_id = s.tenant_id AND n.company_id = s.company_id AND n.record_id = s.record_id AND n.created_at > s.created_at AND n.kind <> 'cobranca_consultar'))
     ORDER BY s.finished_at LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  RETURN v_removed;
END;
$purge$;

-- Conferência final: dono, caminho fixo e acesso continuam os da 001840.
DO $f7pend_check$
DECLARE
  v_function text := 'dz23_private.outside_send_purge(integer, integer)';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_function::pg_catalog.regprocedure AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog']
        AND p.proowner = (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator')
        AND p.proacl IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))
     OR NOT pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE') OR pg_catalog.has_function_privilege('dz23_scheduler', v_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_PENDENCIAS_FUNCTION_UNSAFE:%', v_function;
  END IF;
END
$f7pend_check$;

SET LOCAL search_path TO DEFAULT;
