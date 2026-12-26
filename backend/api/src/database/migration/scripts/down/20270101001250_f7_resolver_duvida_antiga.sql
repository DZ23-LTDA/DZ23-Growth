-- Reversão de 20270101001250_f7_resolver_duvida_antiga.sql (F7-FIX-K4F): devolve o gatilho e a limpeza da 20270101001220. O que as pessoas já responderam
-- continua respondido; o motivo escrito em pedido esvaziado é apagado antes, porque a limpeza antiga não o alcança. RECUSA se não for dz23_migrator ou se
-- rodar fora de transação explícita.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7fixk4f_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_DUVIDA_ANTIGA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_DUVIDA_ANTIGA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001250_f7_resolver_duvida_antiga.sql  depois  COMMIT;';
  END IF;

  UPDATE public.agent_tool_operations SET output_envelope = NULL WHERE connection_id IS NOT NULL AND purged_at IS NOT NULL AND output_envelope IS NOT NULL;
  DROP INDEX public.idx_agent_tool_operations_old_answers;
END
$f7fixk4f_down$;

CREATE OR REPLACE FUNCTION dz23_private.agent_tool_connection_operation_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.connection_id IS NOT NULL AND NEW.status <> 'pending_approval' THEN
      RAISE EXCEPTION 'CONNECTION_OPERATION_START_INVALID' USING ERRCODE = '23514', DETAIL = 'O pedido da conexão começa esperando a confirmação.';
    END IF;
    RETURN NEW;
  END IF;
  -- F7-FIX-K4: o fim do prazo de guarda esvazia o conteúdo, e só isso. O estado, os hashes, o valor e as datas ficam iguais; depois, nada mais muda.
  IF NEW.purged_at IS DISTINCT FROM OLD.purged_at OR OLD.purged_at IS NOT NULL THEN
    IF OLD.purged_at IS NOT NULL OR OLD.connection_id IS NULL
       OR (CURRENT_USER <> 'dz23_migrator' AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS r WHERE r.rolname = CURRENT_USER AND r.rolsuper))
       OR NEW.payload_envelope <> '{}'::jsonb OR NEW.preview_envelope <> '{}'::jsonb OR NEW.output_envelope IS NOT NULL
       OR (pg_catalog.to_jsonb(NEW) - ARRAY['payload_envelope', 'preview_envelope', 'output_envelope', 'purged_at']) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['payload_envelope', 'preview_envelope', 'output_envelope', 'purged_at']) THEN
      RAISE EXCEPTION 'CONNECTION_OPERATION_FIXED' USING ERRCODE = '23514', DETAIL = 'purged_at';
    END IF;
    RETURN NEW;
  END IF;
  -- O pedido não troca de dono, nem de conteúdo, nem ganha prazo: o que a pessoa leu é o que executa.
  IF NEW.connection_id IS DISTINCT FROM OLD.connection_id THEN
    RAISE EXCEPTION 'CONNECTION_OPERATION_FIXED' USING ERRCODE = '23514', DETAIL = 'connection_id';
  END IF;
  IF OLD.connection_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.function_key, NEW.requested_by, NEW.request_id, NEW.idempotency_key, NEW.payload_hash, NEW.payload_envelope, NEW.preview_hash, NEW.preview_envelope,
      NEW.record_fingerprint, NEW.amount_cents, NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.function_key, OLD.requested_by, OLD.request_id, OLD.idempotency_key, OLD.payload_hash, OLD.payload_envelope, OLD.preview_hash, OLD.preview_envelope,
      OLD.record_fingerprint, OLD.amount_cents, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'CONNECTION_OPERATION_FIXED' USING ERRCODE = '23514', DETAIL = 'O conteúdo do pedido não muda.';
  END IF;
  IF OLD.needs_screen AND NOT NEW.needs_screen THEN
    RAISE EXCEPTION 'CONNECTION_OPERATION_FIXED' USING ERRCODE = '23514', DETAIL = 'needs_screen';
  END IF;
  IF NOT (
    (OLD.status = 'pending_approval' AND NEW.status IN ('pending_approval', 'running', 'cancelled', 'denied', 'expired'))
    OR (OLD.status = 'running' AND NEW.status IN ('completed', 'failed', 'uncertain'))
    -- O limite acabou entre a conferência e a reserva: nada rodou, e o pedido passa para a tela.
    OR (OLD.status = 'running' AND NEW.status = 'pending_approval' AND NEW.needs_screen)
    OR (OLD.status = 'uncertain' AND NEW.status IN ('completed', 'failed'))
  ) THEN
    RAISE EXCEPTION 'CONNECTION_OPERATION_TRANSITION_INVALID' USING ERRCODE = '23514', DETAIL = OLD.status || ' -> ' || NEW.status;
  END IF;
  RETURN NEW;
END;
$guard$;

CREATE OR REPLACE FUNCTION dz23_private.connection_operations_purge(p_tenant_id text, p_company_id text, p_limit integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $purge$
DECLARE
  v_now timestamp with time zone := pg_catalog.clock_timestamp();
  v_count integer;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'CONNECTION_OPERATIONS_PURGE_SCOPE_MISMATCH' USING ERRCODE = '42501', DETAIL = 'A limpeza só vale para a empresa da transação.';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 5000 THEN
    RAISE EXCEPTION 'CONNECTION_OPERATIONS_PURGE_LIMIT_INVALID' USING ERRCODE = '22023';
  END IF;

  -- `expires_at` é no máximo 10 minutos depois do preparo, e nada termina antes dele por mais que isso: serve ao índice e aos dois prazos.
  UPDATE public.agent_tool_operations AS operation
     SET payload_envelope = '{}'::jsonb, preview_envelope = '{}'::jsonb, output_envelope = NULL, purged_at = v_now
   WHERE operation.id IN (
    SELECT old.id FROM public.agent_tool_operations AS old
     WHERE old.tenant_id = p_tenant_id AND old.company_id = p_company_id AND old.connection_id IS NOT NULL AND old.purged_at IS NULL
       AND old.expires_at < v_now - '90 days'::interval
       AND CASE WHEN old.status IN ('running', 'uncertain') THEN old.expires_at < v_now - '365 days'::interval
                ELSE COALESCE(old.completed_at, old.expires_at) < v_now - '90 days'::interval END
     ORDER BY old.expires_at LIMIT p_limit FOR UPDATE SKIP LOCKED)
     AND operation.tenant_id = p_tenant_id AND operation.company_id = p_company_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$purge$;

SET LOCAL search_path TO DEFAULT;
