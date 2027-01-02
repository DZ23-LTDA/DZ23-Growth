-- Migração para a frente, na transação do motor, como dz23_migrator. Não altera dado.
--
-- Um lugar só na administração master para ver o que parou e mandar tentar de novo:
--   dz23_api.list_platform_stopped_work: o que parou em cada fila. Devolve fila, código do item, empresa, código do motivo, tentativas e
--     datas. Nenhum nome, documento, valor, mensagem nem endereço sai daqui; motivo fora da lista fechada de códigos do produto vira DESCONHECIDO.
--     O checkout pago sem acesso fica na lista própria dele (public.billing_unreleased_payments) e não se repete aqui.
--   dz23_api.retry_platform_stopped_work: devolve UM item à fila dele, na mesma linha e com a mesma chave. Só as filas em que repetir não
--     cria efeito em dobro; item que já voltou à fila, ou que tentou há pouco, não muda.
--   public.platform_stopped_work_retries: quem mandou repetir, o quê, quando e o que deu. Só recebe linha nova.
-- As duas funções e a tabela só respondem com dz23.platform_actor_id na transação.
--
-- Reversão: scripts/down/20261229000730_plataforma_trabalho_parado.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $stopped_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_STOPPED_WORK_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$stopped_role$;

CREATE TABLE public.platform_stopped_work_retries (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    queue text NOT NULL,
    item_id text NOT NULL,
    actor_id text NOT NULL,
    outcome text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT platform_stopped_work_retries_pkey PRIMARY KEY (id),
    CONSTRAINT platform_stopped_work_retries_queue_check CHECK (queue ~ '^[a-z_]{3,40}$'),
    CONSTRAINT platform_stopped_work_retries_item_check CHECK (pg_catalog.char_length(item_id) BETWEEN 1 AND 255),
    CONSTRAINT platform_stopped_work_retries_actor_check CHECK (pg_catalog.char_length(actor_id) BETWEEN 1 AND 200),
    CONSTRAINT platform_stopped_work_retries_outcome_check CHECK (outcome ~ '^[A-Za-z0-9_]{1,100}$')
);
CREATE INDEX idx_platform_stopped_work_retries_item ON public.platform_stopped_work_retries USING btree (queue, item_id, created_at DESC);

ALTER TABLE public.platform_stopped_work_retries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_stopped_work_retries FORCE ROW LEVEL SECURITY;
CREATE POLICY platform_stopped_work_retries_platform_select ON public.platform_stopped_work_retries FOR SELECT TO dz23_app
  USING (NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'::text, true)), ''::text) IS NOT NULL);
CREATE POLICY platform_stopped_work_retries_platform_insert ON public.platform_stopped_work_retries FOR INSERT TO dz23_app
  WITH CHECK (actor_id = NULLIF(pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'::text, true)), ''::text));
CREATE POLICY platform_stopped_work_retries_migrator ON public.platform_stopped_work_retries TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.platform_stopped_work_retries FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT ON TABLE public.platform_stopped_work_retries TO dz23_app;
GRANT INSERT (queue, item_id, actor_id, outcome) ON TABLE public.platform_stopped_work_retries TO dz23_app;

-- O histórico não muda nem some, nem pelo dono da tabela.
CREATE FUNCTION dz23_private.platform_stopped_work_retries_append_only() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
BEGIN
  RAISE EXCEPTION 'DZ23_STOPPED_WORK_RETRIES_APPEND_ONLY' USING ERRCODE = '42501';
END;
$function$;
REVOKE ALL ON FUNCTION dz23_private.platform_stopped_work_retries_append_only() FROM PUBLIC;
CREATE TRIGGER trg_platform_stopped_work_retries_append_only BEFORE UPDATE OR DELETE ON public.platform_stopped_work_retries
  FOR EACH ROW EXECUTE FUNCTION dz23_private.platform_stopped_work_retries_append_only();
CREATE TRIGGER trg_platform_stopped_work_retries_no_truncate BEFORE TRUNCATE ON public.platform_stopped_work_retries
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.platform_stopped_work_retries_append_only();

-- A lista lê como dono; esta fila ainda não tinha a política dele.
CREATE POLICY email_delivery_operations_migrator ON public.email_delivery_operations FOR SELECT TO dz23_migrator USING (true);

-- As filas que mais crescem: o que parou é raro, e o índice guarda só isso.
CREATE INDEX idx_fiscal_documents_uncertain ON public.fiscal_documents USING btree (pending_since) WHERE (canonical_status = 'situacao_incerta');
CREATE INDEX idx_inbox_channel_outbox_dead ON public.inbox_channel_outbox USING btree (updated_at) WHERE (status = 'dead_letter');
CREATE INDEX idx_provider_webhook_events_stopped ON public.provider_webhook_events USING btree (received_at) WHERE (status IN ('recebido', 'falhou'));

CREATE FUNCTION dz23_api.list_platform_stopped_work(p_queue text, p_limit integer, p_offset integer)
  RETURNS TABLE(queue text, item_id text, company_id text, reason text, attempts integer, stopped_at timestamp with time zone,
    waiting boolean, retried_at timestamp with time zone, retry_outcome text, total bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
#variable_conflict use_column
DECLARE
  recent constant timestamp with time zone := pg_catalog.now() - interval '30 days';
  settled constant timestamp with time zone := pg_catalog.now() - interval '1 hour';
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  WITH stopped(queue, item_id, company_id, reason, attempts, stopped_at, waiting) AS (
    SELECT 'avisos_da_stripe', w.stripe_event_id, NULL::text, w.error_code, NULL::integer, w.created_at, false
      FROM public.webhook_events AS w
     WHERE w.status = 'received' AND w.deleted_at IS NULL AND w.event_type <> 'checkout.session.completed'
       AND CASE WHEN w.error_code = 'STRIPE_PAYMENT_WITHOUT_SUBSCRIPTION' THEN w.created_at > recent ELSE w.created_at < settled END
    UNION ALL
    -- Cada conferência registra de novo enquanto a Stripe não conhecer a assinatura: aqui ela aparece uma vez.
    SELECT 'assinaturas_desconhecidas', g.metadata ->> 'stripeSubscriptionId', g.company_id, pg_catalog.min(g.reason_code), NULL::integer, pg_catalog.min(g.created_at), false
      FROM public.billing_events AS g
     WHERE g.event_type = 'subscription_unknown_at_provider' AND g.created_at > recent AND g.deleted_at IS NULL
     GROUP BY g.metadata ->> 'stripeSubscriptionId', g.company_id
    UNION ALL
    SELECT 'avisos_de_pagamento', p.id::text, p.company_id, p.error_code, p.attempts, p.received_at, false
      FROM public.provider_webhook_events AS p
     WHERE p.received_at > recent AND (p.status = 'falhou' OR (p.status = 'recebido' AND p.received_at < settled))
    UNION ALL
    SELECT 'notas_em_duvida', d.id::text, d.company_id::text, d.provider_status, d.check_count, d.pending_since, d.next_check_at <= pg_catalog.now()
      FROM public.fiscal_documents AS d
     WHERE d.canonical_status = 'situacao_incerta' AND d.model_version = 2 AND d.pending_since < settled
    UNION ALL
    SELECT 'arquivos_fiscais', a.id::text, a.company_id::text, a.last_error_code, a.attempts, a.updated_at, false
      FROM public.fiscal_archive_attempts AS a WHERE a.unavailable
    UNION ALL
    SELECT 'pacotes_fiscais', b.id::text, b.company_id::text, b.error_code, b.attempts, b.finished_at, false
      FROM public.fiscal_batch_exports AS b WHERE b.status = 'falhou' AND b.finished_at > recent
    UNION ALL
    SELECT 'devolucoes_de_cota', q.id::text, q.company_id::text, q.last_error_code, q.attempts, q.updated_at, q.next_attempt_at <= pg_catalog.now()
      FROM public.fiscal_quota_refunds AS q WHERE q.refunded_at IS NULL AND q.attempts >= 3
    UNION ALL
    SELECT 'relatorios', r.id::text, r.company_id, r.error_code, r.attempts, r.finished_at, false
      FROM public.report_exports AS r WHERE r.status = 'falhou' AND r.finished_at > recent
    UNION ALL
    SELECT 'vendas_do_caixa', s.id::text, s.company_id, s.last_error_code, s.attempts, s.updated_at, false
      FROM public.pos_sale_sales_sync AS s WHERE s.status = 'pendente' AND s.attempts > 0 AND s.created_at < settled
    UNION ALL
    SELECT 'apagamentos', e.id::text, e.company_id, e.last_error_code, e.attempts, e.updated_at, e.next_attempt_at <= pg_catalog.now()
      FROM public.privacy_erase_jobs AS e WHERE e.status = 'incompleto' AND e.attempts >= 3
    UNION ALL
    SELECT 'mensagens', o.id::text, o.company_id, o.reason_code, o.attempts, o.updated_at, false
      FROM public.inbox_channel_outbox AS o WHERE o.status = 'dead_letter' AND o.updated_at > recent
    UNION ALL
    SELECT 'cobrancas', c.id::text, c.company_id, c.error_code, c.attempts, c.updated_at, false
      FROM public.fin_dunning_messages AS c WHERE c.status = 'falhou' AND c.updated_at > recent
    UNION ALL
    SELECT 'emails', m.id::text, m.company_id::text, m.error_code, NULL::integer, m.updated_at, false
      FROM public.email_delivery_operations AS m WHERE m.status = 'unknown' AND m.updated_at > recent
    UNION ALL
    SELECT 'redefinicoes_de_senha', k.id::text, NULL::text, NULL::text, k.attempt_count, k.updated_at, false
      FROM dz23_api.auth_password_reset_request_outbox AS k WHERE k.state = 'failed' AND k.updated_at > recent
  ), numbered AS (
    SELECT s.*, pg_catalog.count(*) OVER (PARTITION BY s.queue) AS total,
           pg_catalog.row_number() OVER (PARTITION BY s.queue ORDER BY s.stopped_at, s.item_id) AS position
      FROM stopped AS s WHERE p_queue IS NULL OR s.queue = p_queue
  )
  SELECT n.queue, n.item_id, n.company_id,
         CASE
           WHEN n.reason IS NULL THEN NULL
           -- A situação que o emissor da nota respondeu.
           WHEN n.queue = 'notas_em_duvida' AND (n.reason IN ('enviando', 'processando', 'processando_autorizacao', 'sem_resposta', 'nao_enviado',
             'nao_localizada', 'referencia_ja_processada', 'autorizado', 'autorizada', 'encerrado', 'erro_autorizacao', 'erro_envio') OR n.reason ~ '^http_[1-5][0-9]{2}$') THEN n.reason
           -- Os códigos do produto, pela família; palavra solta, nome e texto livre nunca são um deles.
           WHEN n.queue <> 'notas_em_duvida' AND (n.reason IN ('UNKNOWN_ERROR', 'RESULTADO_INCERTO', 'DOUBTS_PENDING') OR n.reason ~ ('^(BILLING|CATALOG|CHANNEL|CHARGE|COMMISSION|DATABASE|DUNNING|'
             || 'EMAIL|ERASURE|EVOLUTION|FILE|FINANCE|FISCAL|FOCUS|INBOX|INVENTORY|MEMORY|META|OBJECT|OMNICHANNEL|OUTBOUND|OUTBOX|PAYMENTS?|PIX|POS|PRIVACY|PROVIDER|REPORTS?|RESEND|'
             || 'SALES?|SERVICE|SMS|SMTP|STORAGE|STRIPE|TRANSPORT|WHATSAPP|ZENVIA)_[A-Z0-9_]{2,80}$')) THEN n.reason
           ELSE 'DESCONHECIDO'
         END,
         n.attempts, n.stopped_at, COALESCE(n.waiting, false), last.created_at, last.outcome, n.total
    FROM numbered AS n
    LEFT JOIN LATERAL (
      SELECT t.created_at, t.outcome FROM public.platform_stopped_work_retries AS t
       WHERE t.queue = n.queue AND t.item_id = n.item_id ORDER BY t.created_at DESC, t.id LIMIT 1
    ) AS last ON true
   WHERE n.position > GREATEST(0, COALESCE(p_offset, 0))
     AND n.position <= GREATEST(0, COALESCE(p_offset, 0)) + LEAST(100, GREATEST(1, COALESCE(p_limit, 20)))
   ORDER BY n.queue, n.position;
END;
$function$;

CREATE FUNCTION dz23_api.retry_platform_stopped_work(p_queue text, p_item uuid) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  changed integer;
  -- Quem tentou há menos que isto pode ainda estar trabalhando (a maior reserva das filas é de 10 minutos).
  quiet constant timestamp with time zone := pg_catalog.now() - interval '10 minutes';
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  CASE p_queue
    WHEN 'notas_em_duvida' THEN
      -- Só pergunta de novo à autoridade pela mesma referência; nunca reenvia a nota.
      -- A hora é a do relógio, não a do começo da transação: o segundo clique espera a linha e a encontra já na vez.
      UPDATE public.fiscal_documents SET next_check_at = pg_catalog.clock_timestamp(), row_version = row_version + 1
       WHERE id = p_item AND canonical_status = 'situacao_incerta' AND model_version = 2
         AND (next_check_at IS NULL OR next_check_at > pg_catalog.clock_timestamp()) AND (last_checked_at IS NULL OR last_checked_at < quiet);
    WHEN 'arquivos_fiscais' THEN
      UPDATE public.fiscal_archive_attempts SET unavailable = false, attempts = 0, next_attempt_at = pg_catalog.now(), updated_at = pg_catalog.now()
       WHERE id = p_item AND unavailable;
    WHEN 'devolucoes_de_cota' THEN
      UPDATE public.fiscal_quota_refunds SET next_attempt_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp(), updated_by = 'system:plataforma'
       WHERE id = p_item AND refunded_at IS NULL AND attempts >= 3 AND next_attempt_at > pg_catalog.clock_timestamp() AND updated_at < quiet;
    WHEN 'relatorios' THEN
      UPDATE public.report_exports SET status = 'pendente', attempts = 0, error_code = NULL, finished_at = NULL, updated_at = pg_catalog.now(),
             updated_by = 'system:plataforma'
       WHERE id = p_item AND status = 'falhou' AND filters IS NOT NULL AND access_scope IS NOT NULL;
    WHEN 'apagamentos' THEN
      UPDATE public.privacy_erase_jobs SET next_attempt_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp()
       WHERE id = p_item AND status = 'incompleto' AND attempts >= 3 AND next_attempt_at > pg_catalog.clock_timestamp() AND updated_at < quiet;
    ELSE
      RETURN 'not_retryable';
  END CASE;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed = 0 THEN
    RETURN 'not_stopped';
  END IF;
  INSERT INTO public.platform_stopped_work_retries (queue, item_id, actor_id, outcome)
  VALUES (p_queue, p_item::text, pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id', true)), 'requeued');
  RETURN 'requeued';
END;
$function$;

REVOKE ALL ON FUNCTION dz23_api.list_platform_stopped_work(text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_api.retry_platform_stopped_work(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_api.list_platform_stopped_work(text, integer, integer) TO dz23_app;
GRANT EXECUTE ON FUNCTION dz23_api.retry_platform_stopped_work(text, uuid) TO dz23_app;

SET LOCAL search_path TO DEFAULT;
