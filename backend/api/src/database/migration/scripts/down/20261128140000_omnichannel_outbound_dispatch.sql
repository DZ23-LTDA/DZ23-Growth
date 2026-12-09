-- Desfaz a 20261128140000_omnichannel_outbound_dispatch.sql (F0-D8b, envio outbound_send pelo worker).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128140000_omnichannel_outbound_dispatch.sql  COMMIT;
-- Depois apague a linha 20261128140000_omnichannel_outbound_dispatch.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Volta a fila ao desenho da 20261128130000: o worker só reclama inbound_received; saem as funções de
-- envio (begin/finish/complete_sent/fail e o claim com efeitos), o backlog perde a contagem de
-- dead_letter e as três colunas de envio saem da fila.
--
-- RECUSA (não muda nada) quando:
--   - alguma linha da fila tem marca de envio (provider_message_id, dispatch_token ou dispatch_started_at):
--     é a prova de que a mensagem saiu (ou começou a sair) e sumiria com a coluna;
--   - há envio outbound_send em andamento (status processing) reclamado pelo worker dedicado;
--   - (F3-FIX8) há envio outbound_send pendente (status pending): sem as funções de envio do worker, ficaria órfão.
-- Antes de rodar: deixe o worker dedicado drenar os envios da fila e então pare-o (como no down da 20261128130000).
-- A conferência é à prova de RLS (trava exclusiva + NO FORCE + row_security off).
-- O que se perde: nada de dado (recusa antes); as funções do envio pelo worker.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0d8b_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0d8b_down_role$;

LOCK TABLE public.inbox_channel_outbox IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.inbox_channel_outbox NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $f0d8b_down_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.inbox_channel_outbox WHERE provider_message_id IS NOT NULL OR dispatch_token IS NOT NULL OR dispatch_started_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:marca de envio na fila'
      USING HINT = 'Há linha com id do provedor ou envio iniciado; exporte/arquive a fila (ou espere a limpeza) antes de desfazer.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inbox_channel_outbox WHERE effect = 'outbound_send' AND status = 'processing') THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:envio em andamento'
      USING HINT = 'Pare o worker dedicado e espere os envios em processing terminarem antes de desfazer.';
  END IF;
  -- F3-FIX8 (D): envio aceito e ainda na fila (pending, sem marca) ficaria órfão: as funções de envio saem e o claim
  -- de volta só reclama inbound_received.
  IF EXISTS (SELECT 1 FROM public.inbox_channel_outbox WHERE effect = 'outbound_send' AND status = 'pending') THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:envio pendente na fila'
      USING HINT = 'Deixe o worker dedicado enviar (ou encerrar) os outbound_send pendentes antes de desfazer.';
  END IF;
END
$f0d8b_down_empty$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.inbox_channel_outbox FORCE ROW LEVEL SECURITY;

-- Funções da 20261128130000, de volta (claim de dois argumentos e complete com os corpos originais).
CREATE OR REPLACE FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, lease_owner text, lease_token uuid, lease_expires_at timestamp with time zone, correlation_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
DECLARE
  v_tenant_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '');
  v_company_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.company_id', true)), '');
  v_owner text := pg_catalog.format('%s:%s', SESSION_USER, pg_catalog.pg_backend_pid());
  v_max_attempts constant integer := 5;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 100 THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_BATCH_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_lease_ms IS NULL OR p_lease_ms < 300 OR p_lease_ms > 600000 THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_LEASE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT outbox.id, outbox.status = 'processing' AS recovering
    FROM public.inbox_channel_outbox AS outbox
    WHERE outbox.effect = 'inbound_received'
      AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
      AND ((outbox.status = 'pending' AND outbox.next_attempt_at <= pg_catalog.now())
        OR (outbox.status = 'processing' AND outbox.lease_expires_at <= pg_catalog.now()))
    ORDER BY outbox.next_attempt_at, outbox.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT p_batch
  ), claimed AS (
    UPDATE public.inbox_channel_outbox AS outbox SET
      attempts = outbox.attempts + CASE WHEN candidates.recovering THEN 1 ELSE 0 END,
      status = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN 'dead_letter' ELSE 'processing' END,
      lease_owner = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN NULL ELSE v_owner END,
      lease_token = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN NULL ELSE pg_catalog.gen_random_uuid() END,
      lease_expires_at = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN NULL
        ELSE pg_catalog.now() + (p_lease_ms * interval '1 millisecond') END,
      reason_code = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN 'OUTBOX_LEASE_EXHAUSTED' ELSE NULL END,
      updated_at = pg_catalog.now()
    FROM candidates
    WHERE outbox.id = candidates.id
    RETURNING outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id, outbox.effect, outbox.status,
      outbox.attempts, outbox.next_attempt_at, outbox.lease_owner, outbox.lease_token, outbox.lease_expires_at,
      outbox.correlation_id, outbox.created_at
  )
  SELECT claimed.id, claimed.tenant_id, claimed.company_id, claimed.message_id, claimed.effect, claimed.status,
    claimed.attempts, claimed.next_attempt_at, claimed.lease_owner, claimed.lease_token, claimed.lease_expires_at,
    claimed.correlation_id
  FROM claimed
  WHERE claimed.status = 'processing'
  ORDER BY claimed.next_attempt_at, claimed.created_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_omnichannel_outbox(p_id uuid, p_token uuid, p_status text) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, correlation_id uuid, reason_code text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
DECLARE
  v_tenant_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '');
  v_company_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.company_id', true)), '');
  v_max_attempts constant integer := 5;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('completed', 'failed', 'processing') THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_STATUS_INVALID' USING ERRCODE = '22023';
  END IF;
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;
  IF p_id IS NULL OR p_token IS NULL THEN
    RETURN;
  END IF;

  -- Só a linha com este lease vivo, no escopo da transação quando houver.
  RETURN QUERY
  UPDATE public.inbox_channel_outbox AS outbox SET
    status = CASE p_status
      WHEN 'completed' THEN 'completed'
      WHEN 'processing' THEN 'processing'
      ELSE CASE WHEN outbox.attempts + 1 >= v_max_attempts THEN 'dead_letter' ELSE 'pending' END
    END,
    attempts = outbox.attempts + CASE WHEN p_status = 'failed' THEN 1 ELSE 0 END,
    next_attempt_at = CASE WHEN p_status = 'failed'
      THEN pg_catalog.now() + LEAST(interval '5 minutes', interval '1 second' * pg_catalog.power(2, outbox.attempts + 1))
      ELSE outbox.next_attempt_at END,
    reason_code = CASE WHEN p_status = 'failed' THEN 'OMNICHANNEL_WORKER_FAILED' ELSE outbox.reason_code END,
    lease_owner = CASE WHEN p_status = 'processing' THEN outbox.lease_owner ELSE NULL END,
    lease_token = CASE WHEN p_status = 'processing' THEN outbox.lease_token ELSE NULL END,
    -- Renovar mantém a duração original do lease (o claim grava updated_at no mesmo instante).
    lease_expires_at = CASE WHEN p_status = 'processing'
      THEN pg_catalog.now() + (outbox.lease_expires_at - outbox.updated_at) ELSE NULL END,
    completed_at = CASE WHEN p_status = 'completed' THEN pg_catalog.now() ELSE outbox.completed_at END,
    updated_at = pg_catalog.now()
  WHERE outbox.id = p_id
    AND outbox.effect = 'inbound_received'
    AND outbox.status = 'processing'
    AND outbox.lease_token = p_token
    AND outbox.lease_expires_at > pg_catalog.now()
    AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
  RETURNING outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id, outbox.effect, outbox.status,
    outbox.attempts, outbox.next_attempt_at, outbox.correlation_id, outbox.reason_code;
END;
$$;

-- O backlog volta ao retorno de duas colunas: muda o tipo de retorno, precisa recriar.
DROP FUNCTION public.omnichannel_outbox_backlog();
CREATE FUNCTION public.omnichannel_outbox_backlog() RETURNS TABLE(backlog bigint, oldest_pending_seconds double precision)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT pg_catalog.count(*)::bigint AS backlog,
    COALESCE(EXTRACT(EPOCH FROM (pg_catalog.now() - pg_catalog.min(outbox.created_at)
      FILTER (WHERE outbox.status = 'pending')))::double precision, 0) AS oldest_pending_seconds
  FROM public.inbox_channel_outbox AS outbox
  WHERE outbox.status IN ('pending', 'processing')
    AND (NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '') IS NULL
      OR (outbox.tenant_id = pg_catalog.current_setting('dz23.tenant_id', true)
        AND outbox.company_id = pg_catalog.current_setting('dz23.company_id', true)))
$$;
REVOKE ALL ON FUNCTION public.omnichannel_outbox_backlog() FROM PUBLIC;
GRANT ALL ON FUNCTION public.omnichannel_outbox_backlog() TO dz23_omnichannel_worker;

DROP FUNCTION public.finish_omnichannel_outbox_dispatch(uuid, uuid, text);
DROP FUNCTION public.begin_omnichannel_outbox_dispatch(uuid, uuid);
DROP FUNCTION public.fail_omnichannel_outbox(uuid, uuid, text, boolean);
DROP FUNCTION public.complete_omnichannel_outbox_sent(uuid, uuid, text);
DROP FUNCTION public.claim_omnichannel_outbox(integer, integer, text[]);

ALTER TABLE public.inbox_channel_outbox DROP CONSTRAINT inbox_channel_outbox_dispatch_shape;
ALTER TABLE public.inbox_channel_outbox DROP COLUMN dispatch_started_at, DROP COLUMN dispatch_token, DROP COLUMN provider_message_id;

SET LOCAL search_path TO DEFAULT;
