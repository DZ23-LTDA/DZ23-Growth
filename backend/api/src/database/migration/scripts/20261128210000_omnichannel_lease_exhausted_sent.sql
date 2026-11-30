-- F0-D8e (auditorias Codex, Qwen e DeepSeek da D8d): lease esgotado de um envio que JÁ tem
-- provider_message_id conclui como enviado (completed), em vez de dead_letter
-- OUTBOX_LEASE_EXHAUSTED. Migração para a frente sobre a 20261128160000; roda na transação do
-- motor.
--
-- O id do provedor prova que a mensagem saiu uma vez (finish gravou antes de a API responder).
-- Se o worker caiu entre o finish e a conclusão até esgotar as tentativas, a linha virava
-- dead_letter e a tela mostrava falha de uma mensagem entregue. Agora:
--   * a linha conclui (status completed, reason_code NULL, token de envio limpo), SEM reenviar;
--   * se a mensagem ainda não tem o id (a API caiu antes de correlacionar), ela recebe o id e
--     delivery_status 'accepted', com auditoria channel.message.dispatched (cause
--     OUTBOX_LEASE_EXHAUSTED). Um status que já chegou pelo webhook não é rebaixado.
-- Só redefine public.claim_omnichannel_outbox(integer, integer, text[]) com CREATE OR REPLACE
-- (mesma assinatura: dono, SECURITY DEFINER e GRANT preservados). Sem função nova.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $omnichannel_lease_exhausted_sent_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_LEASE_EXHAUSTED_SENT_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$omnichannel_lease_exhausted_sent_role$;

-- FUNCTION: public.claim_omnichannel_outbox(integer, integer, text[])
-- Igual à D8c, mais: lease esgotado com provider_message_id conclui (completed) e correlaciona
-- a mensagem se preciso; sem id do provedor segue dead_letter (incerta ou failed) como antes.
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

-- Privilégio mínimo reafirmado (CREATE OR REPLACE já preserva; explícito para não depender disso).
REVOKE ALL ON FUNCTION public.claim_omnichannel_outbox(integer, integer, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.claim_omnichannel_outbox(integer, integer, text[]) TO dz23_omnichannel_worker;

-- Falha fechado se a fronteira vazar.
DO $omnichannel_lease_exhausted_sent_check$
DECLARE
  fn constant text := 'public.claim_omnichannel_outbox(integer, integer, text[])';
  leaked text;
BEGIN
  IF NOT pg_catalog.has_function_privilege('dz23_omnichannel_worker', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_FUNCTION_GRANT_MISSING:%', fn;
  END IF;
  IF pg_catalog.has_function_privilege('dz23_app', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_FUNCTION_LEAKED_TO_APP:%', fn;
  END IF;
  IF NOT (SELECT p.prosecdef FROM pg_catalog.pg_proc p WHERE p.oid = fn::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_CLAIM_NOT_SECURITY_DEFINER:%', fn;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = fn::pg_catalog.regprocedure
                 AND p.proconfig @> ARRAY['search_path=pg_catalog']) THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_CLAIM_SEARCH_PATH_UNSET:%', fn;
  END IF;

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
END
$omnichannel_lease_exhausted_sent_check$;

SET LOCAL search_path TO DEFAULT;
