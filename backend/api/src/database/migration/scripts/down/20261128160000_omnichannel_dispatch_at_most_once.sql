-- Desfaz a 20261128160000_omnichannel_dispatch_at_most_once.sql (F0-D8c, envio ao WhatsApp no máximo uma vez).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128160000_omnichannel_dispatch_at_most_once.sql  COMMIT;
-- Depois apague a linha 20261128160000_omnichannel_dispatch_at_most_once.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- Volta as funções da fila às da 20261128140000 (sem o estado "incerto"), tira release/mark_uncertain
-- e o ajudante de liquidação, e o CHECK de inbox_messages.delivery_status volta a não aceitar
-- 'uncertain'. ATENÇÃO: com as funções da D8b, um envio iniciado sem resposta pode ser repetido; por isso
-- recusa enquanto houver envio iniciado sem resultado.
--
-- RECUSA (não muda nada) quando:
--   - há mensagem com delivery_status 'uncertain' (o CHECK antigo não aceita e o estado se perderia);
--   - há linha da fila pendente ou em andamento com envio iniciado e sem id do provedor (a D8b poderia
--     reenviar).
-- O que se perde: nada de dado (recusa antes).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0d8c_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0d8c_down_role$;

LOCK TABLE public.inbox_messages, public.inbox_channel_outbox IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.inbox_messages NO FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inbox_channel_outbox NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);

DO $f0d8c_down_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.inbox_messages WHERE delivery_status = 'uncertain') THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:mensagem com envio incerto'
      USING HINT = 'Resolva (reenvie ou marque) as mensagens com envio incerto antes de desfazer.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inbox_channel_outbox WHERE dispatch_token IS NOT NULL AND provider_message_id IS NULL AND status IN ('pending', 'processing')) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_HAS_ROWS:envio iniciado sem resultado'
      USING HINT = 'Há envio iniciado sem id do provedor na fila; espere a liquidação antes de desfazer.';
  END IF;
END
$f0d8c_down_empty$;

SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.inbox_messages FORCE ROW LEVEL SECURITY;
ALTER TABLE public.inbox_channel_outbox FORCE ROW LEVEL SECURITY;

-- Funções da 20261128140000, de volta.
CREATE OR REPLACE FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer, p_effects text[]) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, lease_owner text, lease_token uuid, lease_expires_at timestamp with time zone, correlation_id uuid)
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
  IF p_effects IS NULL OR pg_catalog.cardinality(p_effects) = 0 OR pg_catalog.array_position(p_effects, NULL) IS NOT NULL
     OR NOT (p_effects <@ ARRAY['inbound_received', 'outbound_send']::text[]) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_EFFECTS_INVALID' USING ERRCODE = '22023';
  END IF;
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT outbox.id, outbox.status = 'processing' AS recovering
    FROM public.inbox_channel_outbox AS outbox
    WHERE outbox.effect = ANY (p_effects)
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
      -- O motivo fica: quem vira dead_letter aqui guarda OUTBOX_LEASE_EXHAUSTED, e o claim
      -- normal não apaga o motivo da falha anterior (é o que o operador consulta).
      reason_code = CASE WHEN candidates.recovering AND outbox.attempts + 1 >= v_max_attempts THEN 'OUTBOX_LEASE_EXHAUSTED' ELSE outbox.reason_code END,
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

CREATE OR REPLACE FUNCTION public.fail_omnichannel_outbox(p_id uuid, p_token uuid, p_reason_code text, p_permanent boolean) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, correlation_id uuid, reason_code text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
DECLARE
  v_tenant_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '');
  v_company_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.company_id', true)), '');
  v_max_attempts constant integer := 5;
  v_row record;
  v_conversation_id uuid;
  v_previous_tenant text;
  v_previous_company text;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{0,99}$' THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_REASON_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_permanent IS NULL THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_PERMANENT_REQUIRED' USING ERRCODE = '22023';
  END IF;
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;
  IF p_id IS NULL OR p_token IS NULL THEN
    RETURN;
  END IF;

  UPDATE public.inbox_channel_outbox AS outbox SET
    status = CASE WHEN p_permanent OR outbox.attempts + 1 >= v_max_attempts THEN 'dead_letter' ELSE 'pending' END,
    attempts = outbox.attempts + 1,
    next_attempt_at = pg_catalog.now() + LEAST(interval '5 minutes', interval '1 second' * pg_catalog.power(2, outbox.attempts + 1)),
    reason_code = p_reason_code,
    lease_owner = NULL,
    lease_token = NULL,
    lease_expires_at = NULL,
    dispatch_token = NULL,
    dispatch_started_at = NULL,
    updated_at = pg_catalog.now()
  WHERE outbox.id = p_id
    AND outbox.status = 'processing'
    AND outbox.lease_token = p_token
    AND outbox.lease_expires_at > pg_catalog.now()
    AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
  RETURNING outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id, outbox.effect, outbox.status,
    outbox.attempts, outbox.next_attempt_at, outbox.correlation_id, outbox.reason_code, outbox.provider_message_id
  INTO v_row;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_row.status = 'dead_letter' AND v_row.effect = 'outbound_send' AND v_row.provider_message_id IS NULL THEN
    v_previous_tenant := pg_catalog.current_setting('dz23.tenant_id', true);
    v_previous_company := pg_catalog.current_setting('dz23.company_id', true);
    PERFORM pg_catalog.set_config('dz23.tenant_id', v_row.tenant_id, true), pg_catalog.set_config('dz23.company_id', v_row.company_id, true);
    UPDATE public.inbox_messages AS message SET delivery_status = 'failed'
    WHERE message.tenant_id = v_row.tenant_id AND message.company_id = v_row.company_id
      AND message.id = v_row.message_id AND message.direction = 'outbound'
    RETURNING message.conversation_id INTO v_conversation_id;
    IF FOUND THEN
      INSERT INTO public.inbox_audit_events (tenant_id, company_id, id, conversation_id, actor_id, action, metadata, created_at)
      VALUES (v_row.tenant_id, v_row.company_id, pg_catalog.gen_random_uuid(), v_conversation_id, 'omnichannel-outbox',
        'channel.message.failed', pg_catalog.jsonb_build_object('deliveryStatus', 'failed', 'outboxId', v_row.id, 'reasonCode', p_reason_code),
        pg_catalog.now());
    END IF;
    PERFORM pg_catalog.set_config('dz23.tenant_id', COALESCE(v_previous_tenant, ''), true),
      pg_catalog.set_config('dz23.company_id', COALESCE(v_previous_company, ''), true);
  END IF;

  RETURN QUERY SELECT v_row.id, v_row.tenant_id, v_row.company_id, v_row.message_id, v_row.effect, v_row.status,
    v_row.attempts, v_row.next_attempt_at, v_row.correlation_id, v_row.reason_code;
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
    lease_expires_at = CASE WHEN p_status = 'processing'
      THEN pg_catalog.now() + (outbox.lease_expires_at - outbox.updated_at) ELSE NULL END,
    completed_at = CASE WHEN p_status = 'completed' THEN pg_catalog.now() ELSE outbox.completed_at END,
    updated_at = pg_catalog.now()
  WHERE outbox.id = p_id
    AND (outbox.effect = 'inbound_received' OR p_status = 'processing')
    AND outbox.status = 'processing'
    AND outbox.lease_token = p_token
    AND outbox.lease_expires_at > pg_catalog.now()
    AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
  RETURNING outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id, outbox.effect, outbox.status,
    outbox.attempts, outbox.next_attempt_at, outbox.correlation_id, outbox.reason_code;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_omnichannel_outbox_sent(p_id uuid, p_token uuid, p_provider_message_id text) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, correlation_id uuid, reason_code text, provider_message_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
DECLARE
  v_tenant_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '');
  v_company_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.company_id', true)), '');
BEGIN
  IF p_provider_message_id IS NULL OR pg_catalog.char_length(p_provider_message_id) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_PROVIDER_MESSAGE_ID_INVALID' USING ERRCODE = '22023';
  END IF;
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;
  IF p_id IS NULL OR p_token IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE public.inbox_channel_outbox AS outbox SET
    status = 'completed',
    lease_owner = NULL,
    lease_token = NULL,
    lease_expires_at = NULL,
    dispatch_token = NULL,
    dispatch_started_at = NULL,
    completed_at = pg_catalog.now(),
    updated_at = pg_catalog.now()
  WHERE outbox.id = p_id
    AND outbox.effect = 'outbound_send'
    AND outbox.status = 'processing'
    AND outbox.lease_token = p_token
    AND outbox.lease_expires_at > pg_catalog.now()
    AND outbox.provider_message_id = p_provider_message_id
    AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
  RETURNING outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id, outbox.effect, outbox.status,
    outbox.attempts, outbox.next_attempt_at, outbox.correlation_id, outbox.reason_code, outbox.provider_message_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.begin_omnichannel_outbox_dispatch(p_id uuid, p_token uuid) RETURNS TABLE(outcome text, tenant_id text, company_id text, message_id uuid, correlation_id uuid, provider_message_id text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
DECLARE
  v_row record;
  v_outcome text;
BEGIN
  IF p_id IS NULL OR p_token IS NULL THEN
    RETURN;
  END IF;
  SELECT outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id, outbox.correlation_id,
    outbox.provider_message_id, outbox.dispatch_token
  INTO v_row
  FROM public.inbox_channel_outbox AS outbox
  WHERE outbox.id = p_id
    AND outbox.effect = 'outbound_send'
    AND outbox.status = 'processing'
    AND outbox.lease_token = p_token
    AND outbox.lease_expires_at > pg_catalog.now()
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_row.provider_message_id IS NOT NULL THEN
    v_outcome := 'already_sent';
  ELSIF v_row.dispatch_token = p_token THEN
    v_outcome := 'in_progress';
  ELSE
    -- updated_at fica: a renovação do lease mede a duração por ele.
    UPDATE public.inbox_channel_outbox AS outbox SET dispatch_token = p_token, dispatch_started_at = pg_catalog.now()
    WHERE outbox.id = p_id;
    v_outcome := 'dispatch';
  END IF;
  RETURN QUERY SELECT v_outcome, v_row.tenant_id, v_row.company_id, v_row.message_id, v_row.correlation_id, v_row.provider_message_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.finish_omnichannel_outbox_dispatch(p_id uuid, p_token uuid, p_provider_message_id text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF p_provider_message_id IS NULL OR pg_catalog.char_length(p_provider_message_id) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_PROVIDER_MESSAGE_ID_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_id IS NULL OR p_token IS NULL THEN
    RETURN false;
  END IF;
  UPDATE public.inbox_channel_outbox AS outbox SET provider_message_id = p_provider_message_id
  WHERE outbox.id = p_id
    AND outbox.effect = 'outbound_send'
    AND outbox.dispatch_token = p_token
    AND (outbox.provider_message_id IS NULL OR outbox.provider_message_id = p_provider_message_id);
  RETURN FOUND;
END;
$$;

DROP FUNCTION public.mark_omnichannel_outbox_dispatch_uncertain(uuid, uuid, text);
DROP FUNCTION public.release_omnichannel_outbox_dispatch(uuid, uuid);
DROP FUNCTION public.release_omnichannel_outbox(uuid, uuid, text);
DROP FUNCTION public.omnichannel_outbox_settle_message(text, text, uuid, uuid, text, text, text);

ALTER TABLE public.inbox_messages DROP CONSTRAINT inbox_messages_delivery_status_check;
ALTER TABLE public.inbox_messages ADD CONSTRAINT inbox_messages_delivery_status_check CHECK ((delivery_status = ANY (ARRAY['accepted'::text, 'queued'::text, 'sent'::text, 'delivered'::text, 'read'::text, 'failed'::text])));

SET LOCAL search_path TO DEFAULT;
