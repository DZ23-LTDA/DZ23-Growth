-- Reversão de 20270101001220_f7_guarda_pedidos.sql (F7-FIX-K4): tira as funções, a trava da contagem de leituras, o índice e a coluna, e devolve o gatilho da 20270101001210. O
-- conteúdo já apagado não volta: aqueles pedidos ficam com a linha, os hashes e a trilha. RECUSA se não for dz23_migrator ou se rodar fora de
-- transação explícita.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7fixk4_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_GUARDA_PEDIDOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_GUARDA_PEDIDOS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001220_f7_guarda_pedidos.sql  depois  COMMIT;';
  END IF;

  DROP FUNCTION dz23_private.connection_operations_purge(text, text, integer);
  DROP INDEX public.idx_agent_tool_operations_retention;
  DROP TRIGGER trg_connection_reads_guard ON public.connection_reads;
  DROP FUNCTION dz23_private.connection_reads_guard();
  COMMENT ON COLUMN public.agent_tool_operations.touch_reason IS NULL;
END
$f7fixk4_down$;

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

ALTER TABLE public.agent_tool_operations DROP COLUMN purged_at;

SET LOCAL search_path TO DEFAULT;
