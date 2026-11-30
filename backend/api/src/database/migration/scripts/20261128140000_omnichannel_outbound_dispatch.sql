-- F0-D8b (DEC-51): o processo dedicado da fila do omnichannel passa a cuidar do envio
-- `outbound_send`. Migração para a frente sobre a 20261128130000; roda na transação do motor.
--
-- Desenho:
--   * o worker (dz23_omnichannel_worker, sem tabela) reclama `outbound_send` pela nova
--     claim_omnichannel_outbox(batch, lease_ms, efeitos) e pede o envio à API por uma rota
--     interna, levando id + lease token. Ele continua sem credencial de WhatsApp;
--   * a API (dz23_app) confere id + lease vivo por begin_omnichannel_outbox_dispatch, sem
--     enxergar a linha de outro jeito, carrega o conteúdo no escopo da própria linha (RLS),
--     envia pelo provedor da empresa e grava o provider_message_id na linha com
--     finish_omnichannel_outbox_dispatch ANTES de responder. Reenviar o mesmo id + token (ou
--     um lease novo da mesma linha) depois disso devolve `already_sent`, sem novo envio;
--   * o worker conclui por complete_omnichannel_outbox_sent (só com o provider_message_id que
--     a API gravou) ou falha por fail_omnichannel_outbox (backoff, ou dead_letter direto
--     quando a falha é permanente; no dead_letter de envio a mensagem fica `failed`).
--
-- Observabilidade: o claim mantém reason_code (a linha que vira dead_letter guarda o motivo e
-- o claim normal não apaga o da falha anterior) e o backlog passa a contar dead_letter.

SET LOCAL lock_timeout = 0;
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $omnichannel_dispatch_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_DISPATCH_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dz23_omnichannel_worker') THEN
    RAISE EXCEPTION 'DZ23_DATABASE_ROLE_REQUIRED:dz23_omnichannel_worker';
  END IF;
  -- O papel pode ter sido criado pelo operador antes da D8: além do que a D8 já conferia
  -- (superusuário, BYPASSRLS, INHERIT, filiação), recusa CREATEDB, CREATEROLE e REPLICATION.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'dz23_omnichannel_worker'
      AND (rolsuper OR rolbypassrls OR rolinherit OR rolcreatedb OR rolcreaterole OR rolreplication)
  ) THEN
    RAISE EXCEPTION 'DZ23_DATABASE_ROLE_ATTRIBUTES_FORBIDDEN:dz23_omnichannel_worker'
      USING HINT = 'O papel precisa ser NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEDB NOCREATEROLE NOREPLICATION.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles member ON member.oid = m.member
    WHERE member.rolname = 'dz23_omnichannel_worker'
  ) THEN
    RAISE EXCEPTION 'DZ23_RUNTIME_ROLE_MEMBERSHIP_FORBIDDEN:dz23_omnichannel_worker';
  END IF;
END
$omnichannel_dispatch_role$;

-- 1. Marcas do envio na própria linha da fila (nada de conteúdo nem destinatário).
ALTER TABLE public.inbox_channel_outbox
  ADD COLUMN provider_message_id text,
  ADD COLUMN dispatch_token uuid,
  ADD COLUMN dispatch_started_at timestamp with time zone;
ALTER TABLE public.inbox_channel_outbox
  ADD CONSTRAINT inbox_channel_outbox_dispatch_shape CHECK (
    (provider_message_id IS NULL OR (effect = 'outbound_send' AND pg_catalog.char_length(provider_message_id) BETWEEN 1 AND 500))
    AND ((dispatch_token IS NULL) = (dispatch_started_at IS NULL))
    AND (dispatch_token IS NULL OR effect = 'outbound_send'));

-- 2. Funções do worker.

-- FUNCTION: public.claim_omnichannel_outbox(integer, integer, text[])
CREATE FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer, p_effects text[]) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, lease_owner text, lease_token uuid, lease_expires_at timestamp with time zone, correlation_id uuid)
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

-- FUNCTION: public.claim_omnichannel_outbox(integer, integer)
-- A versão de dois argumentos (D8) segue só com `inbound_received`: um worker sem rota de
-- envio configurada nunca toma uma linha de envio. Mesmo corpo, efeito fixo.
CREATE OR REPLACE FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, lease_owner text, lease_token uuid, lease_expires_at timestamp with time zone, correlation_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  RETURN QUERY SELECT * FROM public.claim_omnichannel_outbox(p_batch, p_lease_ms, ARRAY['inbound_received']::text[]);
END;
$$;

-- FUNCTION: public.complete_omnichannel_outbox(uuid, uuid, text)
-- Igual à D8, mas a renovação ('processing') também vale para `outbound_send`. Concluir e
-- falhar por aqui seguem só para `inbound_received`: o envio conclui por
-- complete_omnichannel_outbox_sent e falha por fail_omnichannel_outbox.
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

-- FUNCTION: public.complete_omnichannel_outbox_sent(uuid, uuid, text)
-- Conclui um envio. Só aceita o provider_message_id que a API já gravou na linha
-- (finish_omnichannel_outbox_dispatch): o worker não consegue declarar enviado o que a API
-- não enviou.
CREATE FUNCTION public.complete_omnichannel_outbox_sent(p_id uuid, p_token uuid, p_provider_message_id text) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, correlation_id uuid, reason_code text, provider_message_id text)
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

-- FUNCTION: public.fail_omnichannel_outbox(uuid, uuid, text, boolean)
-- Falha com motivo estável. Permanente vai direto para dead_letter; senão conta tentativa e
-- aplica backoff (dead_letter na 5ª). Envio em dead_letter sem provider_message_id marca a
-- mensagem como `failed` e audita, no escopo da própria linha (RLS da mensagem).
CREATE FUNCTION public.fail_omnichannel_outbox(p_id uuid, p_token uuid, p_reason_code text, p_permanent boolean) RETURNS TABLE(id uuid, tenant_id text, company_id text, message_id uuid, effect text, status text, attempts integer, next_attempt_at timestamp with time zone, correlation_id uuid, reason_code text)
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

-- FUNCTION: public.omnichannel_outbox_backlog()
-- Agora com a contagem de dead_letter (agregado, sem dado de linha) e escopo pela metade
-- recusado, como claim/complete. Muda o tipo de retorno: precisa recriar.
DROP FUNCTION public.omnichannel_outbox_backlog();
CREATE FUNCTION public.omnichannel_outbox_backlog() RETURNS TABLE(backlog bigint, oldest_pending_seconds double precision, dead_letter bigint)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_tenant_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.tenant_id', true)), '');
  v_company_id text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.company_id', true)), '');
BEGIN
  IF (v_tenant_id IS NULL) <> (v_company_id IS NULL) THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_SCOPE_INCOMPLETE' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT (pg_catalog.count(*) FILTER (WHERE outbox.status IN ('pending', 'processing')))::bigint,
    COALESCE(EXTRACT(EPOCH FROM (pg_catalog.now() - pg_catalog.min(outbox.created_at)
      FILTER (WHERE outbox.status = 'pending')))::double precision, 0),
    (pg_catalog.count(*) FILTER (WHERE outbox.status = 'dead_letter'))::bigint
  FROM public.inbox_channel_outbox AS outbox
  WHERE outbox.status IN ('pending', 'processing', 'dead_letter')
    AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id));
END;
$$;

-- 3. Funções da API (dz23_app): conferem id + lease vivo sem expor a linha.

-- FUNCTION: public.begin_omnichannel_outbox_dispatch(uuid, uuid)
-- Sem lease vivo daquele id: nada (a API responde lease inválido). Com provider_message_id já
-- gravado: `already_sent` (não envia de novo, nem com lease novo). Envio deste token já
-- começado e sem resultado: `in_progress` (não envia em dobro). Senão marca o token e devolve
-- `dispatch` com o escopo da própria linha, para a API carregar o conteúdo sob RLS.
CREATE FUNCTION public.begin_omnichannel_outbox_dispatch(p_id uuid, p_token uuid) RETURNS TABLE(outcome text, tenant_id text, company_id text, message_id uuid, correlation_id uuid, provider_message_id text)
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

-- FUNCTION: public.finish_omnichannel_outbox_dispatch(uuid, uuid, text)
-- Grava o provider_message_id do envio que este token começou. Não exige lease vivo: o envio
-- aconteceu, e é esta marca que impede um segundo envio quando a resposta se perde.
CREATE FUNCTION public.finish_omnichannel_outbox_dispatch(p_id uuid, p_token uuid, p_provider_message_id text) RETURNS boolean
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

-- 4. ACL: cada papel só as suas.
REVOKE ALL ON FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer, p_effects text[]) FROM PUBLIC;
GRANT ALL ON FUNCTION public.claim_omnichannel_outbox(p_batch integer, p_lease_ms integer, p_effects text[]) TO dz23_omnichannel_worker;
REVOKE ALL ON FUNCTION public.complete_omnichannel_outbox_sent(p_id uuid, p_token uuid, p_provider_message_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.complete_omnichannel_outbox_sent(p_id uuid, p_token uuid, p_provider_message_id text) TO dz23_omnichannel_worker;
REVOKE ALL ON FUNCTION public.fail_omnichannel_outbox(p_id uuid, p_token uuid, p_reason_code text, p_permanent boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION public.fail_omnichannel_outbox(p_id uuid, p_token uuid, p_reason_code text, p_permanent boolean) TO dz23_omnichannel_worker;
REVOKE ALL ON FUNCTION public.omnichannel_outbox_backlog() FROM PUBLIC;
GRANT ALL ON FUNCTION public.omnichannel_outbox_backlog() TO dz23_omnichannel_worker;
REVOKE ALL ON FUNCTION public.begin_omnichannel_outbox_dispatch(p_id uuid, p_token uuid) FROM PUBLIC;
GRANT ALL ON FUNCTION public.begin_omnichannel_outbox_dispatch(p_id uuid, p_token uuid) TO dz23_app;
REVOKE ALL ON FUNCTION public.finish_omnichannel_outbox_dispatch(p_id uuid, p_token uuid, p_provider_message_id text) FROM PUBLIC;
GRANT ALL ON FUNCTION public.finish_omnichannel_outbox_dispatch(p_id uuid, p_token uuid, p_provider_message_id text) TO dz23_app;

-- 5. Falha fechado se a fronteira entre os papéis vazar.
DO $omnichannel_dispatch_check$
DECLARE
  leaked text;
  worker_functions constant text[] := ARRAY[
    'public.claim_omnichannel_outbox(integer, integer)',
    'public.claim_omnichannel_outbox(integer, integer, text[])',
    'public.complete_omnichannel_outbox(uuid, uuid, text)',
    'public.complete_omnichannel_outbox_sent(uuid, uuid, text)',
    'public.fail_omnichannel_outbox(uuid, uuid, text, boolean)',
    'public.omnichannel_outbox_backlog()'];
  app_functions constant text[] := ARRAY[
    'public.begin_omnichannel_outbox_dispatch(uuid, uuid)',
    'public.finish_omnichannel_outbox_dispatch(uuid, uuid, text)'];
  fn text;
  worker_oids oid[];
BEGIN
  SELECT pg_catalog.string_agg(pg_catalog.format('%I.%I', n.nspname, c.relname), ', ')
  INTO leaked
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname IN ('public', 'dz23_api', 'dz23_private')
    AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    AND ((c.relkind <> 'S' AND pg_catalog.has_table_privilege('dz23_omnichannel_worker', c.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'))
      OR (c.relkind = 'S' AND pg_catalog.has_sequence_privilege('dz23_omnichannel_worker', c.oid, 'USAGE, SELECT, UPDATE')));
  IF leaked IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_OMNICHANNEL_WORKER_TABLE_PRIVILEGE:%', leaked;
  END IF;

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

  -- Varredura do catálogo (fora as funções de extensão): nenhuma SECURITY DEFINER executável
  -- por PUBLIC, e o worker só executa as funções dele (as de gatilho não são chamáveis
  -- diretamente e ficam de fora).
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
$omnichannel_dispatch_check$;

SET LOCAL search_path TO DEFAULT;
