-- Reversão de 20270101000400_f7_saida_mensagens.sql (F7-B1): volta as duas funções da fila ao texto anterior e tira o que a up criou,
-- nada mais. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver dado
-- que a up não refaz (mensagem com modelo, ou empresa que já ligou a exigência de autorização na régua). A marca da Evolution e a
-- transição da régua saem: a up as refaz pelo estado do momento. O motivo público das mensagens também sai (a trilha o guarda).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7b1_down$
DECLARE
  v_templates bigint;
  v_required bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101000400_f7_saida_mensagens.sql  depois  COMMIT;';
  END IF;
  -- O RLS forçado esconderia as mensagens do migrador e a contagem mentiria: o FORCE sai e volta aqui dentro.
  ALTER TABLE public.inbox_messages NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_templates FROM public.inbox_messages WHERE template IS NOT NULL;
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.inbox_messages FORCE ROW LEVEL SECURITY;
  SELECT pg_catalog.count(*) INTO v_required FROM public.messaging_dunning_consent WHERE mode = 'exigida';
  IF v_templates + v_required > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_DOWN_COM_DADOS:modelos=% exigidas=%', v_templates, v_required
      USING HINT = 'Há mensagem com modelo ou empresa que já exige autorização na régua; a reversão os perderia.';
  END IF;
END
$f7b1_down$;

CREATE OR REPLACE FUNCTION public.omnichannel_outbox_settle_message(p_tenant_id text, p_company_id text, p_message_id uuid, p_outbox_id uuid, p_delivery_status text, p_reason_code text, p_cause text) RETURNS boolean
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
  v_conversation_id uuid;
  v_channel text;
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

  -- Lease esgotado: com id do provedor = enviado (completed, sem reenviar); sem id e envio
  -- iniciado = incerto; sem envio iniciado = falha (dead_letter OUTBOX_LEASE_EXHAUSTED).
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
      status = CASE WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN 'completed' ELSE 'dead_letter' END,
      lease_owner = NULL,
      lease_token = NULL,
      lease_expires_at = NULL,
      reason_code = CASE
        WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN NULL
        WHEN outbox.effect = 'outbound_send' AND outbox.dispatch_token IS NOT NULL THEN 'OMNICHANNEL_DISPATCH_UNCERTAIN'
        ELSE 'OUTBOX_LEASE_EXHAUSTED' END,
      dispatch_token = CASE WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN NULL ELSE outbox.dispatch_token END,
      dispatch_started_at = CASE WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN NULL ELSE outbox.dispatch_started_at END,
      completed_at = CASE WHEN outbox.effect = 'outbound_send' AND outbox.provider_message_id IS NOT NULL THEN pg_catalog.now() ELSE outbox.completed_at END,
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
    ELSIF v_dead.outbox_effect = 'outbound_send' THEN
      -- Enviado: correlaciona a mensagem só se ela ainda não tem o id (no escopo da linha, RLS).
      PERFORM pg_catalog.set_config('dz23.tenant_id', v_dead.outbox_tenant_id, true),
        pg_catalog.set_config('dz23.company_id', v_dead.outbox_company_id, true);
      UPDATE public.inbox_messages AS message SET provider_message_id = v_dead.outbox_provider_message_id, delivery_status = 'accepted'
      WHERE message.tenant_id = v_dead.outbox_tenant_id AND message.company_id = v_dead.outbox_company_id
        AND message.id = v_dead.outbox_message_id AND message.direction = 'outbound'
        AND message.provider_message_id IS NULL
      RETURNING message.conversation_id INTO v_conversation_id;
      IF FOUND THEN
        SELECT conversation.channel INTO v_channel
        FROM public.inbox_conversations AS conversation
        WHERE conversation.tenant_id = v_dead.outbox_tenant_id AND conversation.company_id = v_dead.outbox_company_id
          AND conversation.id = v_conversation_id;
        INSERT INTO public.inbox_audit_events (tenant_id, company_id, id, conversation_id, actor_id, action, metadata, created_at)
        VALUES (v_dead.outbox_tenant_id, v_dead.outbox_company_id, pg_catalog.gen_random_uuid(), v_conversation_id, 'omnichannel-outbox',
          'channel.message.dispatched',
          pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object('channel', v_channel, 'status', 'accepted', 'outboxId', v_dead.outbox_id,
            'providerMessageIdHash', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_dead.outbox_provider_message_id, 'UTF8')), 'hex'),
            'cause', 'OUTBOX_LEASE_EXHAUSTED')),
          pg_catalog.now());
      END IF;
      PERFORM pg_catalog.set_config('dz23.tenant_id', COALESCE(v_tenant_id, ''), true),
        pg_catalog.set_config('dz23.company_id', COALESCE(v_company_id, ''), true);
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

DROP FUNCTION public.defer_omnichannel_dispatch(uuid, uuid, text, text);
DROP TRIGGER trg_evolution_existing_guard ON public.evolution_tenant_instances;
DROP FUNCTION dz23_private.evolution_existing_guard();
ALTER TABLE public.evolution_tenant_instances DROP COLUMN existing_since;
DROP TABLE public.messaging_dunning_consent;
DROP FUNCTION dz23_private.messaging_dunning_consent_forward_only();
DROP TABLE public.inbox_channel_throttles;
DROP INDEX public.idx_inbox_channel_outbox_conversation_turn;
DROP INDEX public.idx_inbox_channel_outbox_company_due;
DROP INDEX public.idx_inbox_channel_outbox_company_served;
ALTER TABLE public.inbox_channel_outbox DROP COLUMN conversation_id, DROP COLUMN channel, DROP COLUMN queue_seq, DROP COLUMN claimed_at, DROP COLUMN throttled_count;
ALTER TABLE public.inbox_messages DROP COLUMN template, DROP COLUMN category, DROP COLUMN initiative, DROP COLUMN reason_code;

SET LOCAL search_path TO DEFAULT;
