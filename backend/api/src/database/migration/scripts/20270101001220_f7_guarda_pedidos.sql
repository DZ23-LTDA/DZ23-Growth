-- F7-FIX-K4 (achado 8): prazo de guarda do pedido que uma IA preparou. Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- dz23_private.connection_operations_purge(inquilino, empresa, lote):
--   terminado, cancelado ou vencido há mais de 90 dias; sem resultado conhecido há mais de 365. O CONTEÚDO (entrada, prévia e resposta, cifrados)
--   é apagado. A linha fica com o estado, os hashes, o valor, as datas e quem confirmou, e a trilha (agent_tool_audit_events) não é tocada.
--   SECURITY DEFINER do dz23_migrator: o gatilho só aceita esvaziar por ela. Só vale para a empresa da transação, e os prazos são fixos aqui.
-- connection_reads: a conta de linhas lidas no dia só sobe e a marca do texto de fora não some nem volta no tempo. Vale para qualquer papel.
-- Bloco final (falha fechada): dono, search_path, quem executa e gatilhos ligados.
--
-- Reversão manual: scripts/down/20270101001220_f7_guarda_pedidos.sql.

SET LOCAL lock_timeout = '5s';
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7fixk4_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_GUARDA_PEDIDOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.agent_tool_connection_operation_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F7_GUARDA_PEDIDOS_DEPENDENCY_MISSING:%', 'agent_tool_connection_operation_guard';
  END IF;
END
$f7fixk4_role$;

ALTER TABLE public.agent_tool_operations ADD COLUMN purged_at timestamp with time zone;
COMMENT ON COLUMN public.agent_tool_operations.purged_at IS 'F7-FIX-K4: quando o conteúdo do pedido foi apagado pelo prazo de guarda. A linha e a trilha ficam.';
COMMENT ON COLUMN public.agent_tool_operations.touch_reason IS 'F7-K4: por que este pedido só termina com o toque da pessoa na tela (ex.: limite_da_acao, contato_alterado, texto_de_fora). Preenchida se, e só se, needs_screen.';
CREATE INDEX idx_agent_tool_operations_retention ON public.agent_tool_operations USING btree (tenant_id, company_id, expires_at)
  WHERE connection_id IS NOT NULL AND purged_at IS NULL;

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

CREATE FUNCTION dz23_private.connection_reads_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $reads$
BEGIN
  IF NEW.rows_read < OLD.rows_read THEN
    RAISE EXCEPTION 'CONNECTION_READS_ONLY_GROW' USING ERRCODE = '23514', DETAIL = 'rows_read';
  END IF;
  IF OLD.foreign_text_at IS NOT NULL AND (NEW.foreign_text_at IS NULL OR NEW.foreign_text_at < OLD.foreign_text_at) THEN
    RAISE EXCEPTION 'CONNECTION_READS_ONLY_GROW' USING ERRCODE = '23514', DETAIL = 'foreign_text_at';
  END IF;
  RETURN NEW;
END;
$reads$;
ALTER FUNCTION dz23_private.connection_reads_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.connection_reads_guard() FROM PUBLIC;
CREATE TRIGGER trg_connection_reads_guard BEFORE UPDATE ON public.connection_reads
  FOR EACH ROW EXECUTE FUNCTION dz23_private.connection_reads_guard();

-- Só acontece depois de um down seguido de up: o que já estava vazio volta a dizer que foi apagado.
UPDATE public.agent_tool_operations SET purged_at = pg_catalog.clock_timestamp(), preview_envelope = '{}'::jsonb, output_envelope = NULL
 WHERE connection_id IS NOT NULL AND payload_envelope = '{}'::jsonb;

CREATE FUNCTION dz23_private.connection_operations_purge(p_tenant_id text, p_company_id text, p_limit integer) RETURNS integer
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
ALTER FUNCTION dz23_private.connection_operations_purge(text, text, integer) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.connection_operations_purge(text, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.connection_operations_purge(text, text, integer) FROM dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.connection_operations_purge(text, text, integer) TO dz23_app;

DO $f7fixk4_check$
DECLARE
  v_function oid := 'dz23_private.connection_operations_purge(text, text, integer)'::pg_catalog.regprocedure;
  v_owner oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_app');
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_function AND p.proowner = v_owner AND p.prosecdef
       AND p.proconfig = ARRAY['search_path=pg_catalog'] AND p.proacl IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee NOT IN (v_owner, v_app))) THEN
    RAISE EXCEPTION 'DZ23_F7_GUARDA_PEDIDOS_FUNCTION_UNSAFE:%', 'connection_operations_purge';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_app', v_function, 'EXECUTE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.agent_tool_operations', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F7_GUARDA_PEDIDOS_PRIVILEGE:%', 'dz23_app';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.agent_tool_operations'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F7_GUARDA_PEDIDOS_RLS_MISSING:%', 'agent_tool_operations';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
       AND ((t.tgrelid = 'public.agent_tool_operations'::pg_catalog.regclass AND t.tgname = 'trg_agent_tool_connection_operation_guard')
         OR (t.tgrelid = 'public.connection_reads'::pg_catalog.regclass AND t.tgname = 'trg_connection_reads_guard'))) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F7_GUARDA_PEDIDOS_TRIGGER_MISSING';
  END IF;
END
$f7fixk4_check$;

SET LOCAL search_path TO DEFAULT;
