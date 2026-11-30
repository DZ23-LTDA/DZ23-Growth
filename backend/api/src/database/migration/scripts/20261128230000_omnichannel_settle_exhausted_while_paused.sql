-- F0-D8f (auditorias Qwen e DeepSeek da D8e, item 2): liquidação de leases outbound ESGOTADOS
-- durante a pausa do worker dedicado. Migração para a frente sobre a 20261128220000; roda na
-- transação do motor.
--
-- Durante a pausa por erro de configuração da rota interna o worker só reclama
-- inbound_received (claim de dois argumentos). O passo de esgotamento do claim só roda para os
-- efeitos reclamados, então uma linha outbound_send em processing com lease vencido na última
-- tentativa ficava parada até a pausa vencer (até 15 min): a tela mostrava "enviando" de uma
-- mensagem já enviada (com id do provedor) ou incerta.
--
-- Esta função faz SÓ a liquidação — o mesmo desfecho do passo de esgotamento do claim
-- (20261128210000): com provider_message_id conclui (completed) e correlaciona a mensagem; sem
-- id e com envio iniciado = incerta; sem envio iniciado = falha (dead_letter
-- OUTBOX_LEASE_EXHAUSTED). Nunca reclama: não gera lease, não põe linha em processing e não
-- despacha nem reenvia nada.
--
-- Custo/risco: função nova (aditiva), SECURITY DEFINER com search_path fixo, só para
-- dz23_omnichannel_worker. Não redefine o claim (o corpo do passo de esgotamento é copiado;
-- qualquer mudança futura nele deve ser feita nas duas funções — testes estáticos conferem o
-- mesmo desfecho). Sem tabela, coluna ou índice novo: nenhuma trava de tabela.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $omnichannel_settle_exhausted_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_SETTLE_EXHAUSTED_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$omnichannel_settle_exhausted_role$;

-- FUNCTION: public.settle_exhausted_omnichannel_outbox(integer, text[])
-- Liquida até p_batch linhas com lease esgotado dos efeitos pedidos, no escopo da transação
-- (dz23.tenant_id/dz23.company_id; vazios = todos, como o claim). Devolve quantas liquidou.
CREATE FUNCTION public.settle_exhausted_omnichannel_outbox(p_batch integer, p_effects text[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
DECLARE
  v_tenant_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '');
  v_company_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.company_id', true)), '');
  v_max_attempts constant integer := 5;
  v_dead record;
  v_conversation_id uuid;
  v_channel text;
  v_settled integer := 0;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 100 THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_BATCH_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_effects IS NULL OR pg_catalog.cardinality(p_effects) = 0 OR pg_catalog.array_position(p_effects, NULL) IS NOT NULL
     OR NOT (p_effects <@ ARRAY['inbound_received', 'outbound_send']::text[]) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_EFFECTS_INVALID' USING ERRCODE = '22023';
  END IF;
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;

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
    v_settled := v_settled + 1;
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

  RETURN v_settled;
END;
$$;

REVOKE ALL ON FUNCTION public.settle_exhausted_omnichannel_outbox(integer, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.settle_exhausted_omnichannel_outbox(integer, text[]) TO dz23_omnichannel_worker;

-- Falha fechado se a fronteira vazar.
DO $omnichannel_settle_exhausted_check$
DECLARE
  fn constant text := 'public.settle_exhausted_omnichannel_outbox(integer, text[])';
  leaked text;
BEGIN
  IF NOT pg_catalog.has_function_privilege('dz23_omnichannel_worker', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_FUNCTION_GRANT_MISSING:%', fn;
  END IF;
  IF pg_catalog.has_function_privilege('dz23_app', fn, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_FUNCTION_LEAKED_TO_APP:%', fn;
  END IF;
  IF NOT (SELECT p.prosecdef FROM pg_catalog.pg_proc p WHERE p.oid = fn::pg_catalog.regprocedure) THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_SETTLE_NOT_SECURITY_DEFINER:%', fn;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = fn::pg_catalog.regprocedure
                 AND p.proconfig @> ARRAY['search_path=pg_catalog']) THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_SETTLE_SEARCH_PATH_UNSET:%', fn;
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
$omnichannel_settle_exhausted_check$;

SET LOCAL search_path TO DEFAULT;
