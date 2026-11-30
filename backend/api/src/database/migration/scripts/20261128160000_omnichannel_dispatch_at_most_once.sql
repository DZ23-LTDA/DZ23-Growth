-- F0-D8c (DEC-52): envio ao WhatsApp NO MÁXIMO UMA VEZ automaticamente. Migração para a frente
-- sobre a 20261128140000; roda na transação do motor.
--
-- Regra: depois que um envio começou (dispatch_token gravado por begin) e não há
-- provider_message_id, o sistema não sabe se a mensagem saiu. Nesse caso nunca reenvia sozinho:
-- a linha vai para dead_letter com reason_code OMNICHANNEL_DISPATCH_UNCERTAIN (terminal), a
-- mensagem fica delivery_status = 'uncertain' e há evento de auditoria. Quem atende decide
-- reenviar (nova mensagem + nova linha, rota autenticada). Falhas comprovadamente anteriores à
-- chamada ao provedor liberam o token (release_omnichannel_outbox_dispatch) e seguem com retry.
--
--   * begin: token de envio de um lease ANTERIOR sem provider_message_id → `uncertain` (não envia);
--   * fail: nunca zera dispatch_token; linha com envio iniciado vira incerta, não `pending`;
--   * claim: lease esgotado de envio marca a mensagem (incerta ou failed) e audita;
--   * finish: se o envio "incerto" terminar e gravar o id do provedor, a linha conclui
--     (reconciliação: o id prova que saiu uma vez);
--   * release (API): o provedor não foi chamado → limpa o token (retry permitido);
--   * mark_uncertain (API): o provedor foi chamado e o resultado é desconhecido → incerto já;
--   * release_omnichannel_outbox (worker): erro de configuração da rota interna → devolve a
--     linha para a fila sem gastar tentativa.

SET LOCAL lock_timeout = 0;
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $omnichannel_at_most_once_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_AT_MOST_ONCE_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$omnichannel_at_most_once_role$;

-- 1. Estado novo da mensagem: envio incerto.
ALTER TABLE public.inbox_messages DROP CONSTRAINT inbox_messages_delivery_status_check;
ALTER TABLE public.inbox_messages ADD CONSTRAINT inbox_messages_delivery_status_check
  CHECK (delivery_status = ANY (ARRAY['accepted'::text, 'queued'::text, 'sent'::text, 'delivered'::text, 'read'::text, 'failed'::text, 'uncertain'::text]));

-- 2. Ajudante interno (sem EXECUTE para ninguém além do dono): marca a mensagem de saída de
-- uma linha encerrada e audita, no escopo da própria linha (RLS da mensagem).
-- FUNCTION: public.omnichannel_outbox_settle_message(text, text, uuid, uuid, text, text, text)
CREATE FUNCTION public.omnichannel_outbox_settle_message(p_tenant_id text, p_company_id text, p_message_id uuid, p_outbox_id uuid, p_delivery_status text, p_reason_code text, p_cause text) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_conversation_id uuid;
  v_previous_tenant text := pg_catalog.current_setting('dz23.tenant_id', true);
  v_previous_company text := pg_catalog.current_setting('dz23.company_id', true);
  v_found boolean;
BEGIN
  IF p_delivery_status NOT IN ('failed', 'uncertain') THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SETTLE_STATUS_INVALID' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.set_config('dz23.tenant_id', p_tenant_id, true), pg_catalog.set_config('dz23.company_id', p_company_id, true);
  UPDATE public.inbox_messages AS message SET delivery_status = p_delivery_status
  WHERE message.tenant_id = p_tenant_id AND message.company_id = p_company_id
    AND message.id = p_message_id AND message.direction = 'outbound'
    AND message.provider_message_id IS NULL
  RETURNING message.conversation_id INTO v_conversation_id;
  v_found := FOUND;
  IF v_found THEN
    INSERT INTO public.inbox_audit_events (tenant_id, company_id, id, conversation_id, actor_id, action, metadata, created_at)
    VALUES (p_tenant_id, p_company_id, pg_catalog.gen_random_uuid(), v_conversation_id, 'omnichannel-outbox',
      CASE WHEN p_delivery_status = 'uncertain' THEN 'channel.message.uncertain' ELSE 'channel.message.failed' END,
      pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object('deliveryStatus', p_delivery_status, 'outboxId', p_outbox_id,
        'reasonCode', p_reason_code, 'cause', p_cause)),
      pg_catalog.now());
  END IF;
  PERFORM pg_catalog.set_config('dz23.tenant_id', COALESCE(v_previous_tenant, ''), true),
    pg_catalog.set_config('dz23.company_id', COALESCE(v_previous_company, ''), true);
  RETURN v_found;
END;
$$;

-- 3. Worker.

-- FUNCTION: public.claim_omnichannel_outbox(integer, integer, text[])
-- Igual à D8b, mas o lease esgotado sai num passo próprio que marca a mensagem e audita; o
-- claim normal nunca mais esgota sem marcar.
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
  v_dead record;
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

  -- Lease esgotado: dead_letter; envio iniciado sem id do provedor = incerto (não reenvia).
  FOR v_dead IN
    WITH exhausted AS (
      SELECT outbox.id
      FROM public.inbox_channel_outbox AS outbox
      WHERE outbox.effect = ANY (p_effects)
        AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
        AND outbox.status = 'processing' AND outbox.lease_expires_at <= pg_catalog.now()
        AND outbox.attempts + 1 >= v_max_attempts
      ORDER BY outbox.next_attempt_at, outbox.created_at
      FOR UPDATE SKIP LOCKED
      LIMIT p_batch
    )
    UPDATE public.inbox_channel_outbox AS outbox SET
      attempts = outbox.attempts + 1,
      status = 'dead_letter',
      lease_owner = NULL,
      lease_token = NULL,
      lease_expires_at = NULL,
      reason_code = CASE WHEN outbox.effect = 'outbound_send' AND outbox.dispatch_token IS NOT NULL AND outbox.provider_message_id IS NULL
        THEN 'OMNICHANNEL_DISPATCH_UNCERTAIN' ELSE 'OUTBOX_LEASE_EXHAUSTED' END,
      updated_at = pg_catalog.now()
    FROM exhausted
    WHERE outbox.id = exhausted.id
    RETURNING outbox.id AS outbox_id, outbox.tenant_id AS outbox_tenant_id, outbox.company_id AS outbox_company_id,
      outbox.message_id AS outbox_message_id, outbox.effect AS outbox_effect, outbox.reason_code AS outbox_reason_code,
      outbox.provider_message_id AS outbox_provider_message_id
  LOOP
    IF v_dead.outbox_effect = 'outbound_send' AND v_dead.outbox_provider_message_id IS NULL THEN
      PERFORM public.omnichannel_outbox_settle_message(v_dead.outbox_tenant_id, v_dead.outbox_company_id, v_dead.outbox_message_id, v_dead.outbox_id,
        CASE WHEN v_dead.outbox_reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN' THEN 'uncertain' ELSE 'failed' END,
        v_dead.outbox_reason_code, 'OUTBOX_LEASE_EXHAUSTED');
    END IF;
  END LOOP;

  RETURN QUERY
  WITH candidates AS (
    SELECT outbox.id, outbox.status = 'processing' AS recovering
    FROM public.inbox_channel_outbox AS outbox
    WHERE outbox.effect = ANY (p_effects)
      AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
      AND ((outbox.status = 'pending' AND outbox.next_attempt_at <= pg_catalog.now())
        OR (outbox.status = 'processing' AND outbox.lease_expires_at <= pg_catalog.now() AND outbox.attempts + 1 < v_max_attempts))
    ORDER BY outbox.next_attempt_at, outbox.created_at
    FOR UPDATE SKIP LOCKED
    LIMIT p_batch
  ), claimed AS (
    UPDATE public.inbox_channel_outbox AS outbox SET
      attempts = outbox.attempts + CASE WHEN candidates.recovering THEN 1 ELSE 0 END,
      status = 'processing',
      lease_owner = v_owner,
      lease_token = pg_catalog.gen_random_uuid(),
      lease_expires_at = pg_catalog.now() + (p_lease_ms * interval '1 millisecond'),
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
  ORDER BY claimed.next_attempt_at, claimed.created_at;
END;
$$;

-- FUNCTION: public.fail_omnichannel_outbox(uuid, uuid, text, boolean)
-- Igual à D8b, com duas travas: (a) linha com envio iniciado e sem id do provedor vira incerta
-- (dead_letter OMNICHANNEL_DISPATCH_UNCERTAIN), nunca `pending`, e o dispatch_token fica;
-- (b) linha que já tem id do provedor não falha (a próxima tentativa conclui como already_sent).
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
    status = CASE WHEN outbox.dispatch_token IS NOT NULL OR p_permanent OR outbox.attempts + 1 >= v_max_attempts THEN 'dead_letter' ELSE 'pending' END,
    attempts = outbox.attempts + 1,
    next_attempt_at = pg_catalog.now() + LEAST(interval '5 minutes', interval '1 second' * pg_catalog.power(2, outbox.attempts + 1)),
    reason_code = CASE WHEN outbox.dispatch_token IS NOT NULL THEN 'OMNICHANNEL_DISPATCH_UNCERTAIN' ELSE p_reason_code END,
    lease_owner = NULL,
    lease_token = NULL,
    lease_expires_at = NULL,
    updated_at = pg_catalog.now()
  WHERE outbox.id = p_id
    AND outbox.status = 'processing'
    AND outbox.lease_token = p_token
    AND outbox.lease_expires_at > pg_catalog.now()
    AND outbox.provider_message_id IS NULL
    AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
  RETURNING outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id, outbox.effect, outbox.status,
    outbox.attempts, outbox.next_attempt_at, outbox.correlation_id, outbox.reason_code
  INTO v_row;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_row.status = 'dead_letter' AND v_row.effect = 'outbound_send' THEN
    PERFORM public.omnichannel_outbox_settle_message(v_row.tenant_id, v_row.company_id, v_row.message_id, v_row.id,
      CASE WHEN v_row.reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN' THEN 'uncertain' ELSE 'failed' END,
      v_row.reason_code, CASE WHEN v_row.reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN' THEN p_reason_code END);
  END IF;

  RETURN QUERY SELECT v_row.id, v_row.tenant_id, v_row.company_id, v_row.message_id, v_row.effect, v_row.status,
    v_row.attempts, v_row.next_attempt_at, v_row.correlation_id, v_row.reason_code;
END;
$$;

-- FUNCTION: public.release_omnichannel_outbox(uuid, uuid, text)
-- Erro de configuração da rota interna (401/403/404/400): a API não chegou a começar o envio.
-- Devolve a linha para a fila SEM gastar tentativa; só sem envio iniciado.
CREATE FUNCTION public.release_omnichannel_outbox(p_id uuid, p_token uuid, p_reason_code text) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, correlation_id uuid, reason_code text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
DECLARE
  v_tenant_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '');
  v_company_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.company_id', true)), '');
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{0,99}$' THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_REASON_INVALID' USING ERRCODE = '22023';
  END IF;
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;
  IF p_id IS NULL OR p_token IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  UPDATE public.inbox_channel_outbox AS outbox SET
    status = 'pending',
    next_attempt_at = pg_catalog.now() + interval '30 seconds',
    reason_code = p_reason_code,
    lease_owner = NULL,
    lease_token = NULL,
    lease_expires_at = NULL,
    updated_at = pg_catalog.now()
  WHERE outbox.id = p_id
    AND outbox.status = 'processing'
    AND outbox.lease_token = p_token
    AND outbox.lease_expires_at > pg_catalog.now()
    AND outbox.dispatch_token IS NULL
    AND outbox.provider_message_id IS NULL
    AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
  RETURNING outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id, outbox.effect, outbox.status,
    outbox.attempts, outbox.next_attempt_at, outbox.correlation_id, outbox.reason_code;
END;
$$;

-- FUNCTION: public.complete_omnichannel_outbox(uuid, uuid, text)
-- Igual à D8b; concluir com sucesso limpa o reason_code (sobra de uma falha anterior).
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
    reason_code = CASE p_status WHEN 'failed' THEN 'OMNICHANNEL_WORKER_FAILED' WHEN 'completed' THEN NULL ELSE outbox.reason_code END,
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

-- FUNCTION: public.complete_omnichannel_outbox_sent(uuid, uuid, text)
-- Igual à D8b; concluir o envio limpa o reason_code.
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
    reason_code = NULL,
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

-- 4. API (dz23_app).

-- FUNCTION: public.begin_omnichannel_outbox_dispatch(uuid, uuid)
-- Igual à D8b, mais: token de envio de um lease ANTERIOR sem provider_message_id = envio de
-- resultado desconhecido → a linha vira incerta (terminal), a mensagem `uncertain`, audita e
-- devolve `uncertain` (a API não envia).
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
  ELSIF v_row.dispatch_token IS NOT NULL THEN
    UPDATE public.inbox_channel_outbox AS outbox SET
      status = 'dead_letter', reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN',
      lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = pg_catalog.now()
    WHERE outbox.id = p_id;
    PERFORM public.omnichannel_outbox_settle_message(v_row.tenant_id, v_row.company_id, v_row.message_id, v_row.id,
      'uncertain', 'OMNICHANNEL_DISPATCH_UNCERTAIN', 'OUTBOX_DISPATCH_RECOVERED');
    v_outcome := 'uncertain';
  ELSE
    -- updated_at fica: a renovação do lease mede a duração por ele.
    UPDATE public.inbox_channel_outbox AS outbox SET dispatch_token = p_token, dispatch_started_at = pg_catalog.now()
    WHERE outbox.id = p_id;
    v_outcome := 'dispatch';
  END IF;
  RETURN QUERY SELECT v_outcome, v_row.tenant_id, v_row.company_id, v_row.message_id, v_row.correlation_id, v_row.provider_message_id;
END;
$$;

-- FUNCTION: public.finish_omnichannel_outbox_dispatch(uuid, uuid, text)
-- Igual à D8b; se a linha já tinha sido declarada incerta e o envio deste token termina com o
-- id do provedor, a linha conclui (o id prova que saiu uma vez). O token fica (idempotente).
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
  UPDATE public.inbox_channel_outbox AS outbox SET
    provider_message_id = p_provider_message_id,
    status = CASE WHEN outbox.status = 'dead_letter' AND outbox.reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN' THEN 'completed' ELSE outbox.status END,
    completed_at = CASE WHEN outbox.status = 'dead_letter' AND outbox.reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN' THEN pg_catalog.now() ELSE outbox.completed_at END,
    reason_code = CASE WHEN outbox.status = 'dead_letter' AND outbox.reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN' THEN NULL ELSE outbox.reason_code END
  WHERE outbox.id = p_id
    AND outbox.effect = 'outbound_send'
    AND outbox.dispatch_token = p_token
    AND (outbox.provider_message_id IS NULL OR outbox.provider_message_id = p_provider_message_id);
  RETURN FOUND;
END;
$$;

-- FUNCTION: public.release_omnichannel_outbox_dispatch(uuid, uuid)
-- A API sabe que o provedor NÃO foi chamado (sem credencial, instância desconectada,
-- validação, conteúdo indisponível): limpa o token deste lease para o retry ser seguro.
CREATE FUNCTION public.release_omnichannel_outbox_dispatch(p_id uuid, p_token uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF p_id IS NULL OR p_token IS NULL THEN
    RETURN false;
  END IF;
  UPDATE public.inbox_channel_outbox AS outbox SET dispatch_token = NULL, dispatch_started_at = NULL
  WHERE outbox.id = p_id
    AND outbox.effect = 'outbound_send'
    AND outbox.status = 'processing'
    AND outbox.lease_token = p_token
    AND outbox.dispatch_token = p_token
    AND outbox.provider_message_id IS NULL;
  RETURN FOUND;
END;
$$;

-- FUNCTION: public.mark_omnichannel_outbox_dispatch_uncertain(uuid, uuid, text)
-- A API chamou o provedor e não sabe o resultado (timeout, rede, 5xx, 2xx sem id): incerto já,
-- sem esperar o lease vencer. Idempotente para o mesmo token.
CREATE FUNCTION public.mark_omnichannel_outbox_dispatch_uncertain(p_id uuid, p_token uuid, p_cause text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_row record;
BEGIN
  IF p_cause IS NULL OR p_cause !~ '^[A-Z][A-Z0-9_]{0,99}$' THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_REASON_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_id IS NULL OR p_token IS NULL THEN
    RETURN false;
  END IF;
  UPDATE public.inbox_channel_outbox AS outbox SET
    status = 'dead_letter', reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN',
    lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = pg_catalog.now()
  WHERE outbox.id = p_id
    AND outbox.effect = 'outbound_send'
    AND outbox.status = 'processing'
    AND outbox.dispatch_token = p_token
    AND outbox.provider_message_id IS NULL
  RETURNING outbox.id, outbox.tenant_id, outbox.company_id, outbox.message_id INTO v_row;
  IF FOUND THEN
    PERFORM public.omnichannel_outbox_settle_message(v_row.tenant_id, v_row.company_id, v_row.message_id, v_row.id,
      'uncertain', 'OMNICHANNEL_DISPATCH_UNCERTAIN', p_cause);
    RETURN true;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.inbox_channel_outbox AS outbox
    WHERE outbox.id = p_id AND outbox.dispatch_token = p_token AND outbox.status = 'dead_letter'
      AND outbox.reason_code = 'OMNICHANNEL_DISPATCH_UNCERTAIN');
END;
$$;

-- 5. ACL: cada papel só as suas; o ajudante não é de ninguém.
REVOKE ALL ON FUNCTION public.omnichannel_outbox_settle_message(text, text, uuid, uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.release_omnichannel_outbox(p_id uuid, p_token uuid, p_reason_code text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.release_omnichannel_outbox(p_id uuid, p_token uuid, p_reason_code text) TO dz23_omnichannel_worker;
REVOKE ALL ON FUNCTION public.release_omnichannel_outbox_dispatch(p_id uuid, p_token uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.release_omnichannel_outbox_dispatch(p_id uuid, p_token uuid) TO dz23_app;
REVOKE ALL ON FUNCTION public.mark_omnichannel_outbox_dispatch_uncertain(p_id uuid, p_token uuid, p_cause text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.mark_omnichannel_outbox_dispatch_uncertain(p_id uuid, p_token uuid, p_cause text) TO dz23_app;

-- 6. Falha fechado se a fronteira entre os papéis vazar.
DO $omnichannel_at_most_once_check$
DECLARE
  leaked text;
  worker_functions constant text[] := ARRAY[
    'public.claim_omnichannel_outbox(integer, integer)',
    'public.claim_omnichannel_outbox(integer, integer, text[])',
    'public.complete_omnichannel_outbox(uuid, uuid, text)',
    'public.complete_omnichannel_outbox_sent(uuid, uuid, text)',
    'public.fail_omnichannel_outbox(uuid, uuid, text, boolean)',
    'public.release_omnichannel_outbox(uuid, uuid, text)',
    'public.omnichannel_outbox_backlog()'];
  app_functions constant text[] := ARRAY[
    'public.begin_omnichannel_outbox_dispatch(uuid, uuid)',
    'public.finish_omnichannel_outbox_dispatch(uuid, uuid, text)',
    'public.release_omnichannel_outbox_dispatch(uuid, uuid)',
    'public.mark_omnichannel_outbox_dispatch_uncertain(uuid, uuid, text)'];
  fn text;
  worker_oids oid[];
BEGIN
  FOREACH fn IN ARRAY worker_functions LOOP
    IF NOT pg_catalog.has_function_privilege('dz23_omnichannel_worker', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_FUNCTION_GRANT_MISSING:%', fn;
    END IF;
    IF pg_catalog.has_function_privilege('dz23_app', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_FUNCTION_LEAKED_TO_APP:%', fn;
    END IF;
  END LOOP;
  FOREACH fn IN ARRAY app_functions LOOP
    IF NOT pg_catalog.has_function_privilege('dz23_app', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_OMNICHANNEL_DISPATCH_FUNCTION_GRANT_MISSING:%', fn;
    END IF;
    IF pg_catalog.has_function_privilege('dz23_omnichannel_worker', fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_OMNICHANNEL_DISPATCH_FUNCTION_LEAKED_TO_WORKER:%', fn;
    END IF;
  END LOOP;
  FOREACH fn IN ARRAY ARRAY['dz23_app', 'dz23_omnichannel_worker', 'dz23_scheduler'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = fn)
       AND pg_catalog.has_function_privilege(fn, 'public.omnichannel_outbox_settle_message(text, text, uuid, uuid, text, text, text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_OMNICHANNEL_SETTLE_HELPER_LEAKED:%', fn;
    END IF;
  END LOOP;

  SELECT pg_catalog.string_agg(p.oid::pg_catalog.regprocedure::text, ', ')
  INTO leaked
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public', 'dz23_api', 'dz23_private')
    AND p.prosecdef
    AND pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE')
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e');
  IF leaked IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_SECURITY_DEFINER_EXECUTABLE_BY_PUBLIC:%', leaked;
  END IF;

  SELECT pg_catalog.array_agg(f::pg_catalog.regprocedure::oid) INTO worker_oids FROM pg_catalog.unnest(worker_functions) AS f;
  SELECT pg_catalog.string_agg(p.oid::pg_catalog.regprocedure::text, ', ')
  INTO leaked
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public', 'dz23_api', 'dz23_private')
    AND p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype
    AND pg_catalog.has_function_privilege('dz23_omnichannel_worker', p.oid, 'EXECUTE')
    AND NOT (p.oid = ANY (worker_oids))
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e');
  IF leaked IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_FOREIGN_FUNCTION:%', leaked;
  END IF;
END
$omnichannel_at_most_once_check$;

SET LOCAL search_path TO DEFAULT;
