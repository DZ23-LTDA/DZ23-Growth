-- F7-B1 (REQ-F7-001, 003, 008, 010, 011 e 065; ADR-0010 §3.1, 3.4 e 3.5; R-F7-01, 32 e 38): saída única de mensagens. Migração
-- para a frente; roda na transação do motor, como dz23_migrator. Número reservado pelo plano da F7 para a B1 (20270101000400).
--
--   inbox_messages              modelo, categoria, quem iniciou e o motivo público (código estável, nunca o texto do provedor).
--   inbox_channel_outbox        conversa, canal, ordem na fila, última vez reclamada e quantas esperas por limite.
--   inbox_channel_throttles     até quando um canal da empresa espera, porque o provedor disse que passou do limite.
--   evolution_tenant_instances  existing_since: instância que já estava conectada nesta migração (R-F7-38). Só o migrador marca;
--                               apagar a instância tira a marca.
--   messaging_dunning_consent   a régua de cobrança exige autorização registrada? "transicao" só nasce aqui, para quem já tinha
--                               modelo de WhatsApp na régua; ligar é só de ida. Sem linha = exigida.
-- Funções: o claim do worker ganha ordem por conversa, rodízio entre empresas e espera do provedor; a liquidação grava o motivo
-- público; defer_omnichannel_dispatch devolve à fila, sem gastar tentativa, o envio que o provedor recusou por limite.
--
-- Travas: colunas novas sem valor padrão calculado (sem reescrever tabela). O preenchimento só alcança linhas de envio vivas.
-- Reversão manual: scripts/down/20270101000400_f7_saida_mensagens.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7b1_role$
DECLARE
  v_name text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_name IN ARRAY ARRAY['inbox_messages', 'inbox_channel_outbox', 'inbox_conversations', 'evolution_tenant_instances', 'fin_dunning_policies', 'messaging_consents'] LOOP
    IF pg_catalog.to_regclass('public.' || v_name) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
  FOREACH v_name IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_name) THEN
      RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_DEPENDENCY_MISSING:%', v_name;
    END IF;
  END LOOP;
END
$f7b1_role$;

-- 1. Mensagem e fila ----------------------------------------------------------------------------------------------------------

ALTER TABLE public.inbox_messages
  ADD COLUMN template jsonb,
  ADD COLUMN category text,
  ADD COLUMN initiative text,
  ADD COLUMN reason_code text;
ALTER TABLE public.inbox_messages
  ADD CONSTRAINT inbox_messages_template_check CHECK (template IS NULL OR (direction = 'outbound'::text AND pg_catalog.jsonb_typeof(template) = 'object'::text
    AND pg_catalog.jsonb_typeof(template -> 'name') = 'string'::text AND pg_catalog.jsonb_typeof(template -> 'language') = 'string'::text
    AND pg_catalog.jsonb_typeof(template -> 'params') = 'array'::text)) NOT VALID,
  ADD CONSTRAINT inbox_messages_category_check CHECK (category IS NULL OR category = ANY (ARRAY['utilidade'::text, 'marketing'::text, 'autenticacao'::text])) NOT VALID,
  ADD CONSTRAINT inbox_messages_initiative_check CHECK (initiative IS NULL OR initiative = ANY (ARRAY['resposta'::text, 'empresa'::text, 'confirmacao_saida'::text])) NOT VALID,
  ADD CONSTRAINT inbox_messages_reason_code_check CHECK (reason_code IS NULL OR reason_code ~ '^[A-Z][A-Z0-9_]{0,99}$'::text) NOT VALID;
COMMENT ON COLUMN public.inbox_messages.template IS 'F7-B1: modelo aprovado { name, language, params }. As variáveis podem ter dado do cliente.';
COMMENT ON COLUMN public.inbox_messages.reason_code IS 'F7-B1: por que não saiu, em código estável. Nunca o texto do provedor.';

CREATE SEQUENCE public.inbox_channel_outbox_queue_seq AS bigint;
REVOKE ALL ON SEQUENCE public.inbox_channel_outbox_queue_seq FROM PUBLIC;
REVOKE ALL ON SEQUENCE public.inbox_channel_outbox_queue_seq FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT USAGE ON SEQUENCE public.inbox_channel_outbox_queue_seq TO dz23_app;
-- F7-B7: a conferência do fim conta linhas da fila; ninguém enfileira entre o preenchimento e ela.
LOCK TABLE public.inbox_channel_outbox IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.inbox_channel_outbox
  ADD COLUMN conversation_id uuid,
  ADD COLUMN channel text,
  ADD COLUMN queue_seq bigint,
  ADD COLUMN claimed_at timestamp with time zone,
  ADD COLUMN throttled_count integer DEFAULT 0 NOT NULL;
ALTER TABLE public.inbox_channel_outbox ALTER COLUMN queue_seq SET DEFAULT pg_catalog.nextval('public.inbox_channel_outbox_queue_seq'::pg_catalog.regclass);
ALTER SEQUENCE public.inbox_channel_outbox_queue_seq OWNED BY public.inbox_channel_outbox.queue_seq;

-- Só as linhas de envio ainda vivas precisam da conversa. inbox_messages tem RLS forçado: uma empresa por vez, no escopo dela.
DO $f7b1_fill$
DECLARE
  v_scope record;
BEGIN
  FOR v_scope IN SELECT DISTINCT o.tenant_id, o.company_id FROM public.inbox_channel_outbox AS o WHERE o.effect = 'outbound_send' AND o.status IN ('pending', 'processing') LOOP
    PERFORM pg_catalog.set_config('dz23.tenant_id', v_scope.tenant_id, true), pg_catalog.set_config('dz23.company_id', v_scope.company_id, true);
    UPDATE public.inbox_channel_outbox AS o SET conversation_id = live.conversation_id, channel = live.channel, queue_seq = live.queue_seq
      FROM (SELECT ordered.id, ordered.conversation_id, ordered.channel, pg_catalog.nextval('public.inbox_channel_outbox_queue_seq'::pg_catalog.regclass) AS queue_seq
              FROM (SELECT x.id, m.conversation_id, c.channel FROM public.inbox_channel_outbox AS x
                      JOIN public.inbox_messages AS m ON m.tenant_id = x.tenant_id AND m.company_id = x.company_id AND m.id = x.message_id
                      JOIN public.inbox_conversations AS c ON c.tenant_id = m.tenant_id AND c.company_id = m.company_id AND c.id = m.conversation_id
                     WHERE x.tenant_id = v_scope.tenant_id AND x.company_id = v_scope.company_id AND x.effect = 'outbound_send' AND x.status IN ('pending', 'processing')
                     ORDER BY x.created_at, x.id) AS ordered) AS live
     WHERE o.id = live.id;
  END LOOP;
  PERFORM pg_catalog.set_config('dz23.tenant_id', '', true), pg_catalog.set_config('dz23.company_id', '', true);
END
$f7b1_fill$;

CREATE INDEX idx_inbox_channel_outbox_conversation_turn ON public.inbox_channel_outbox USING btree (tenant_id, company_id, conversation_id, queue_seq)
  WHERE (effect = 'outbound_send'::text AND status = ANY (ARRAY['pending'::text, 'processing'::text]));
CREATE INDEX idx_inbox_channel_outbox_company_due ON public.inbox_channel_outbox USING btree (tenant_id, company_id, next_attempt_at)
  WHERE (status = ANY (ARRAY['pending'::text, 'processing'::text]));
CREATE INDEX idx_inbox_channel_outbox_company_served ON public.inbox_channel_outbox USING btree (tenant_id, company_id, claimed_at DESC) WHERE (claimed_at IS NOT NULL);

-- 2. Espera do provedor -------------------------------------------------------------------------------------------------------

CREATE TABLE public.inbox_channel_throttles (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    channel text NOT NULL,
    paused_until timestamp with time zone NOT NULL,
    consecutive integer NOT NULL,
    reason_code text NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT inbox_channel_throttles_pkey PRIMARY KEY (tenant_id, company_id, channel),
    CONSTRAINT inbox_channel_throttles_channel_check CHECK (channel = ANY (ARRAY['meta_whatsapp'::text, 'evolution'::text, 'web_chat'::text])),
    CONSTRAINT inbox_channel_throttles_consecutive_check CHECK (consecutive BETWEEN 1 AND 1000),
    CONSTRAINT inbox_channel_throttles_reason_check CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{0,99}$'::text)
);

-- 3. Autorização na régua de cobrança ---------------------------------------------------------------------------------------------

CREATE TABLE public.messaging_dunning_consent (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    mode text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    activated_at timestamp with time zone,
    activated_by text,
    without_consent integer,
    CONSTRAINT messaging_dunning_consent_pkey PRIMARY KEY (tenant_id, company_id),
    CONSTRAINT messaging_dunning_consent_mode_check CHECK (mode = ANY (ARRAY['transicao'::text, 'exigida'::text])),
    CONSTRAINT messaging_dunning_consent_activation_check CHECK ((mode = 'exigida'::text) = (activated_at IS NOT NULL AND pg_catalog.btrim(COALESCE(activated_by, ''::text)) <> ''::text AND without_consent IS NOT NULL)),
    CONSTRAINT messaging_dunning_consent_count_check CHECK (without_consent IS NULL OR without_consent >= 0)
);
INSERT INTO public.messaging_dunning_consent (tenant_id, company_id, mode)
SELECT DISTINCT p.tenant_id, p.company_id, 'transicao'::text FROM public.fin_dunning_policies AS p WHERE p.whatsapp_template_name IS NOT NULL;

CREATE FUNCTION dz23_private.messaging_dunning_consent_forward_only() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $forward$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.mode = 'transicao' AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'DZ23_MESSAGING_DUNNING_CONSENT_FORWARD_ONLY' USING ERRCODE = '23514', HINT = 'A transição só existe para quem já cobrava por WhatsApp antes da F7.';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.mode = 'exigida' THEN
    RAISE EXCEPTION 'DZ23_MESSAGING_DUNNING_CONSENT_FORWARD_ONLY' USING ERRCODE = '23514', HINT = 'Depois de ligada, a exigência de autorização não volta atrás.';
  END IF;
  RETURN NEW;
END;
$forward$;
ALTER FUNCTION dz23_private.messaging_dunning_consent_forward_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.messaging_dunning_consent_forward_only() FROM PUBLIC;
CREATE TRIGGER trg_messaging_dunning_consent_forward_only BEFORE INSERT OR UPDATE ON public.messaging_dunning_consent
  FOR EACH ROW EXECUTE FUNCTION dz23_private.messaging_dunning_consent_forward_only();

COMMENT ON TABLE public.inbox_channel_throttles IS 'F7-B1: espera pedida pelo provedor, por empresa e canal.';
COMMENT ON TABLE public.messaging_dunning_consent IS 'F7-B1 (R-F7-32): a régua exige autorização registrada para o WhatsApp? Só de ida.';

-- 4. Evolution que já existia (R-F7-38) -------------------------------------------------------------------------------------------

ALTER TABLE public.evolution_tenant_instances ADD COLUMN existing_since timestamp with time zone;
COMMENT ON COLUMN public.evolution_tenant_instances.existing_since IS 'F7-B1 (R-F7-38): já estava conectada quando a migração 20270101000400 rodou.';
-- connection_state só vira "open" quando a Sofia é ativada; por isso também vale a instância pronta que já trocou mensagem.
DO $f7b1_existing$
DECLARE
  v_instance record;
BEGIN
  FOR v_instance IN SELECT i.id, i.tenant_id::text AS tenant_id, i.company_id::text AS company_id, i.connection_state FROM public.evolution_tenant_instances AS i
                     WHERE i.deleted_at IS NULL AND i.lifecycle_status = 'ready' LOOP
    PERFORM pg_catalog.set_config('dz23.tenant_id', v_instance.tenant_id, true), pg_catalog.set_config('dz23.company_id', v_instance.company_id, true);
    IF v_instance.connection_state = 'open' OR EXISTS (
         SELECT 1 FROM public.inbox_conversations AS c
           JOIN public.inbox_messages AS m ON m.tenant_id = c.tenant_id AND m.company_id = c.company_id AND m.conversation_id = c.id
          WHERE c.tenant_id = v_instance.tenant_id AND c.company_id = v_instance.company_id AND c.channel = 'evolution'
            AND (m.direction = 'inbound' OR (m.direction = 'outbound' AND m.provider_message_id IS NOT NULL))) THEN
      UPDATE public.evolution_tenant_instances AS i SET existing_since = pg_catalog.now() WHERE i.id = v_instance.id;
    END IF;
  END LOOP;
  PERFORM pg_catalog.set_config('dz23.tenant_id', '', true), pg_catalog.set_config('dz23.company_id', '', true);
END
$f7b1_existing$;

CREATE FUNCTION dz23_private.evolution_existing_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $existing$
BEGIN
  IF NEW.existing_since IS NOT NULL AND CURRENT_USER <> 'dz23_migrator' AND (TG_OP = 'INSERT' OR OLD.existing_since IS DISTINCT FROM NEW.existing_since) THEN
    RAISE EXCEPTION 'DZ23_EVOLUTION_EXISTING_IMMUTABLE' USING ERRCODE = '23514', HINT = 'Só a migração marca uma instância como já existente.';
  END IF;
  IF NEW.deleted_at IS NOT NULL THEN
    NEW.existing_since := NULL;
  END IF;
  RETURN NEW;
END;
$existing$;
ALTER FUNCTION dz23_private.evolution_existing_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.evolution_existing_guard() FROM PUBLIC;
CREATE TRIGGER trg_evolution_existing_guard BEFORE INSERT OR UPDATE ON public.evolution_tenant_instances
  FOR EACH ROW EXECUTE FUNCTION dz23_private.evolution_existing_guard();

-- 5. Funções da fila --------------------------------------------------------------------------------------------------------------

-- FUNCTION: public.omnichannel_outbox_settle_message(text, text, uuid, uuid, text, text, text)
-- Igual à 20261128160000, mais o motivo público na mensagem.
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
  UPDATE public.inbox_messages AS message SET delivery_status = p_delivery_status,
    -- F7-B1: o motivo público. A API já gravou o motivo certo antes de devolver um código genérico: esse não o apaga.
    reason_code = CASE WHEN p_reason_code IN ('OUTBOUND_PROVIDER_REJECTED', 'OUTBOUND_PROVIDER_NOT_ATTEMPTED') THEN COALESCE(message.reason_code, p_reason_code) ELSE p_reason_code END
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

-- FUNCTION: public.claim_omnichannel_outbox(integer, integer, text[])
-- Igual à 20261128210000 (o passo do lease esgotado não muda); só a escolha das candidatas é nova.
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
  -- F7-B1: (1) por conversa, só a mensagem mais antiga ainda viva pode sair: a de trás espera a da frente;
  -- (2) canal em espera do provedor não é reclamado; (3) empresa com envio em andamento espera a vez (uma empresa lenta
  -- ocupa no máximo uma faixa); (4) as empresas se revezam: primeiro quem foi atendida há mais tempo.
  WITH companies AS (
    SELECT DISTINCT outbox.tenant_id AS tenant_id, outbox.company_id AS company_id
    FROM public.inbox_channel_outbox AS outbox
    WHERE outbox.effect = ANY (p_effects) AND outbox.status IN ('pending', 'processing')
      AND (v_tenant_id IS NULL OR (outbox.tenant_id = v_tenant_id AND outbox.company_id = v_company_id))
      AND ((outbox.status = 'pending' AND outbox.next_attempt_at <= pg_catalog.now())
        OR (outbox.status = 'processing' AND outbox.lease_expires_at <= pg_catalog.now()))
  ), turns AS (
    SELECT head.id, head.turn, served.last_claimed_at
    FROM companies
    CROSS JOIN LATERAL (
      SELECT outbox.id, pg_catalog.row_number() OVER (ORDER BY outbox.next_attempt_at, outbox.created_at, outbox.queue_seq) AS turn
      FROM public.inbox_channel_outbox AS outbox
      WHERE outbox.tenant_id = companies.tenant_id AND outbox.company_id = companies.company_id
        AND outbox.effect = ANY (p_effects)
        AND ((outbox.status = 'pending' AND outbox.next_attempt_at <= pg_catalog.now())
          OR (outbox.status = 'processing' AND outbox.lease_expires_at <= pg_catalog.now() AND outbox.attempts + 1 < v_max_attempts))
        AND (outbox.effect <> 'outbound_send' OR (
          NOT EXISTS (
            SELECT 1 FROM public.inbox_channel_outbox AS ahead
            WHERE ahead.tenant_id = outbox.tenant_id AND ahead.company_id = outbox.company_id AND ahead.conversation_id = outbox.conversation_id
              AND ahead.effect = 'outbound_send' AND ahead.status IN ('pending', 'processing') AND ahead.queue_seq < outbox.queue_seq)
          AND NOT EXISTS (
            SELECT 1 FROM public.inbox_channel_throttles AS throttle
            WHERE throttle.tenant_id = outbox.tenant_id AND throttle.company_id = outbox.company_id AND throttle.channel = outbox.channel
              AND throttle.paused_until > pg_catalog.now())
          AND NOT EXISTS (
            SELECT 1 FROM public.inbox_channel_outbox AS busy
            WHERE busy.tenant_id = outbox.tenant_id AND busy.company_id = outbox.company_id AND busy.effect = 'outbound_send'
              AND busy.status = 'processing' AND busy.lease_expires_at > pg_catalog.now())))
      ORDER BY outbox.next_attempt_at, outbox.created_at, outbox.queue_seq
      LIMIT p_batch
    ) AS head
    LEFT JOIN LATERAL (
      SELECT recent.claimed_at AS last_claimed_at FROM public.inbox_channel_outbox AS recent
      WHERE recent.tenant_id = companies.tenant_id AND recent.company_id = companies.company_id AND recent.claimed_at IS NOT NULL
      ORDER BY recent.claimed_at DESC LIMIT 1
    ) AS served ON true
  ), candidates AS (
    SELECT outbox.id, outbox.status = 'processing' AS recovering
    FROM public.inbox_channel_outbox AS outbox
    JOIN turns ON turns.id = outbox.id
    WHERE (outbox.status = 'pending' AND outbox.next_attempt_at <= pg_catalog.now())
       OR (outbox.status = 'processing' AND outbox.lease_expires_at <= pg_catalog.now() AND outbox.attempts + 1 < v_max_attempts)
    ORDER BY turns.turn, turns.last_claimed_at NULLS FIRST, outbox.next_attempt_at, outbox.created_at, outbox.queue_seq
    FOR UPDATE OF outbox SKIP LOCKED
    LIMIT p_batch
  ), claimed AS (
    UPDATE public.inbox_channel_outbox AS outbox SET
      attempts = outbox.attempts + CASE WHEN candidates.recovering THEN 1 ELSE 0 END,
      status = 'processing',
      lease_owner = v_owner,
      lease_token = pg_catalog.gen_random_uuid(),
      lease_expires_at = pg_catalog.now() + (p_lease_ms * interval '1 millisecond'),
      claimed_at = pg_catalog.clock_timestamp(),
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

-- FUNCTION: public.defer_omnichannel_dispatch(uuid, uuid, text, text)
-- O provedor respondeu que passou do limite: não processou. A linha volta à fila sem gastar tentativa, com espera crescente
-- (4^X segundos, até 15 min). "numero": o canal inteiro da empresa espera; "conversa": só esta. Mais de 24 h assim → 'expired'.
CREATE FUNCTION public.defer_omnichannel_dispatch(p_id uuid, p_token uuid, p_reason_code text, p_target text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_row record;
  v_wait interval;
  v_consecutive integer;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{0,99}$' THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_REASON_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_target IS NULL OR p_target NOT IN ('numero', 'conversa') THEN
    RAISE EXCEPTION 'OMNICHANNEL_OUTBOX_TARGET_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT outbox.id, outbox.tenant_id, outbox.company_id, outbox.channel, outbox.throttled_count, outbox.created_at INTO v_row
    FROM public.inbox_channel_outbox AS outbox
   WHERE outbox.id = p_id AND outbox.effect = 'outbound_send' AND outbox.status = 'processing' AND outbox.lease_token = p_token
     AND outbox.dispatch_token = p_token AND outbox.provider_message_id IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_row.created_at < pg_catalog.now() - interval '24 hours' THEN
    RETURN 'expired';
  END IF;
  v_wait := LEAST(interval '15 minutes', interval '1 second' * pg_catalog.power(4, LEAST(v_row.throttled_count, 6)));
  IF p_target = 'numero' AND v_row.channel IS NOT NULL THEN
    INSERT INTO public.inbox_channel_throttles AS throttle (tenant_id, company_id, channel, paused_until, consecutive, reason_code)
    VALUES (v_row.tenant_id, v_row.company_id, v_row.channel, pg_catalog.now() + interval '1 second', 1, p_reason_code)
    ON CONFLICT (tenant_id, company_id, channel) DO UPDATE SET
      -- Uma hora sem novo aviso: começa de novo.
      consecutive = CASE WHEN throttle.paused_until < pg_catalog.now() - interval '1 hour' THEN 1 ELSE LEAST(throttle.consecutive + 1, 1000) END,
      reason_code = EXCLUDED.reason_code, updated_at = pg_catalog.now()
    RETURNING throttle.consecutive INTO v_consecutive;
    v_wait := LEAST(interval '15 minutes', interval '1 second' * pg_catalog.power(4, LEAST(v_consecutive - 1, 6)));
    UPDATE public.inbox_channel_throttles AS throttle SET paused_until = GREATEST(throttle.paused_until, pg_catalog.now() + v_wait)
     WHERE throttle.tenant_id = v_row.tenant_id AND throttle.company_id = v_row.company_id AND throttle.channel = v_row.channel;
  END IF;
  UPDATE public.inbox_channel_outbox AS outbox SET status = 'pending', next_attempt_at = pg_catalog.now() + v_wait, throttled_count = outbox.throttled_count + 1,
      reason_code = p_reason_code, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, dispatch_token = NULL, dispatch_started_at = NULL, updated_at = pg_catalog.now()
   WHERE outbox.id = v_row.id;
  RETURN 'deferred';
END;
$$;
REVOKE ALL ON FUNCTION public.defer_omnichannel_dispatch(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.defer_omnichannel_dispatch(uuid, uuid, text, text) TO dz23_app;

-- 6. RLS e privilégios --------------------------------------------------------------------------------------------------------------

ALTER TABLE public.inbox_channel_throttles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inbox_channel_throttles FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_channel_throttles_app_select ON public.inbox_channel_throttles FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inbox_channel_throttles_migrator ON public.inbox_channel_throttles TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.messaging_dunning_consent ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messaging_dunning_consent FORCE ROW LEVEL SECURITY;
CREATE POLICY messaging_dunning_consent_app_select ON public.messaging_dunning_consent FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_dunning_consent_app_insert ON public.messaging_dunning_consent FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_dunning_consent_app_update ON public.messaging_dunning_consent FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY messaging_dunning_consent_migrator ON public.messaging_dunning_consent TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão tudo ao dz23_app em tabela nova: tira antes do mínimo.
REVOKE ALL ON TABLE public.inbox_channel_throttles FROM PUBLIC;
REVOKE ALL ON TABLE public.inbox_channel_throttles FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.messaging_dunning_consent FROM PUBLIC;
REVOKE ALL ON TABLE public.messaging_dunning_consent FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.inbox_channel_throttles TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.messaging_dunning_consent TO dz23_app;
GRANT UPDATE (mode, activated_at, activated_by, without_consent) ON TABLE public.messaging_dunning_consent TO dz23_app;

-- 7. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------------------------------------
-- F7-B7: a última conferência conta linhas da fila. NO FORCE e row_security off: sob RLS, "nenhuma" poderia ser mentira.
ALTER TABLE public.inbox_channel_outbox NO FORCE ROW LEVEL SECURITY;
SELECT pg_catalog.set_config('row_security', 'off', true);
DO $f7b1_check$
DECLARE
  v_name text;
  v_role text;
  v_privilege text;
  v_table pg_catalog.regclass;
  v_allowed text[];
  v_oid pg_catalog.oid;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['inbox_channel_throttles', 'messaging_dunning_consent'] LOOP
    v_table := pg_catalog.to_regclass('public.' || v_name);
    IF v_table IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_RLS_MISSING:%', v_name;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table) <> (CASE v_name WHEN 'inbox_channel_throttles' THEN 2 ELSE 4 END) THEN
      RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_POLICY:%', v_name;
    END IF;
    v_allowed := CASE v_name WHEN 'inbox_channel_throttles' THEN ARRAY['SELECT'] ELSE ARRAY['SELECT', 'INSERT'] END;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) <> (v_role = 'dz23_app' AND v_privilege = ANY (v_allowed)) THEN
          RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_PRIVILEGE:%:%:%', v_name, v_role, v_privilege;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.inbox_channel_throttles'::pg_catalog.regclass, 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_PRIVILEGE:%', 'inbox_channel_throttles:coluna';
  END IF;
  v_oid := 'public.defer_omnichannel_dispatch(uuid, uuid, text, text)'::pg_catalog.regprocedure;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_oid AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog'])
     OR NOT pg_catalog.has_function_privilege('dz23_app', v_oid, 'EXECUTE') OR pg_catalog.has_function_privilege('dz23_omnichannel_worker', v_oid, 'EXECUTE')
     OR pg_catalog.has_function_privilege('public', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_FUNCTION_UNSAFE:%', 'defer_omnichannel_dispatch';
  END IF;
  v_oid := 'public.claim_omnichannel_outbox(integer, integer, text[])'::pg_catalog.regprocedure;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_oid AND p.prosecdef AND p.proconfig @> ARRAY['search_path=pg_catalog'])
     OR NOT pg_catalog.has_function_privilege('dz23_omnichannel_worker', v_oid, 'EXECUTE') OR pg_catalog.has_function_privilege('dz23_app', v_oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_FUNCTION_UNSAFE:%', 'claim_omnichannel_outbox';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_omnichannel_worker', 'dz23_scheduler'] LOOP
    IF pg_catalog.has_function_privilege(v_role, 'public.omnichannel_outbox_settle_message(text, text, uuid, uuid, text, text, text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_FUNCTION_UNSAFE:%', 'omnichannel_outbox_settle_message';
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
        AND t.tgname IN ('trg_messaging_dunning_consent_forward_only', 'trg_evolution_existing_guard')) <> 2 THEN
    RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_TRIGGER_MISSING';
  END IF;
  IF EXISTS (SELECT 1 FROM public.inbox_channel_outbox AS o WHERE o.effect = 'outbound_send' AND o.status IN ('pending', 'processing') AND (o.conversation_id IS NULL OR o.queue_seq IS NULL)) THEN
    RAISE EXCEPTION 'DZ23_F7_SAIDA_MENSAGENS_FILA_SEM_CONVERSA';
  END IF;
END
$f7b1_check$;
SET LOCAL row_security TO DEFAULT;
ALTER TABLE public.inbox_channel_outbox FORCE ROW LEVEL SECURITY;

SET LOCAL search_path TO DEFAULT;
