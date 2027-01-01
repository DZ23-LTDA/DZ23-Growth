-- Migração para a frente, na transação do motor. Não altera dado.
--
-- 1. public.webhook_events: sessão do checkout (a Stripe a mostra mesmo depois que o aviso some) e o desfecho do pagamento sem acesso que a
--    administração master encerrou: devolvido ou encerrado, motivo, quem e quando.
-- 2. public.billing_unreleased_payments: pagamentos sem acesso e sem desfecho, sem prazo, por página, com o total. Um por sessão.
-- 3. public.billing_close_unreleased_payment: registra o desfecho, para todos os avisos da mesma sessão.
--    As duas só respondem no escopo de plataforma.
-- 4. dz23_private.list_companies_for_payment_check: empresas que a rotina confere na Stripe. Só ids; só dz23_scheduler executa.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_closure_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_CLOSURE_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_closure_role$;

ALTER TABLE public.webhook_events
  ADD COLUMN checkout_session_id text,
  ADD COLUMN resolution text,
  ADD COLUMN resolution_reason text,
  ADD COLUMN resolved_by text,
  ADD COLUMN resolved_at timestamp with time zone,
  ADD CONSTRAINT webhook_events_resolution_check CHECK (
    (resolution IS NULL AND resolution_reason IS NULL AND resolved_by IS NULL AND resolved_at IS NULL)
    OR (resolution IN ('refunded', 'closed') AND pg_catalog.char_length(resolution_reason) BETWEEN 1 AND 500
        AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL)) NOT VALID;
CREATE INDEX idx_webhook_events_checkout_session ON public.webhook_events USING btree (checkout_session_id) WHERE (checkout_session_id IS NOT NULL);

CREATE FUNCTION public.billing_unreleased_payments(p_limit integer, p_offset integer)
    RETURNS TABLE(stripe_event_id text, error_code text, created_at timestamp with time zone, total bigint)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  WITH open_events AS (
    SELECT DISTINCT ON (COALESCE(e.checkout_session_id, e.stripe_event_id)) e.id, e.stripe_event_id, e.error_code, e.created_at
    FROM public.webhook_events e
    WHERE e.deleted_at IS NULL AND e.event_type = 'checkout.session.completed' AND e.resolution IS NULL
      AND ((e.status = 'failed' AND e.error_code IS DISTINCT FROM 'STRIPE_WEBHOOK_OTHER_ACCOUNT')
           OR (e.status = 'received' AND e.created_at < pg_catalog.now() - interval '1 hour'))
      AND NOT EXISTS (
        SELECT 1 FROM public.webhook_events done
        WHERE done.checkout_session_id = e.checkout_session_id AND (done.status = 'processed' OR done.resolution IS NOT NULL))
    ORDER BY COALESCE(e.checkout_session_id, e.stripe_event_id), e.created_at, e.id
  ), page AS (
    SELECT * FROM open_events o ORDER BY o.created_at, o.id
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100) OFFSET GREATEST(COALESCE(p_offset, 0), 0)
  )
  -- Página vazia ainda diz o total: uma linha só com ele.
  SELECT page.stripe_event_id, page.error_code, page.created_at, counted.total
  FROM (SELECT pg_catalog.count(*) AS total FROM open_events) counted
  LEFT JOIN page ON true
  ORDER BY page.created_at, page.id;
END
$function$;
REVOKE ALL ON FUNCTION public.billing_unreleased_payments(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_unreleased_payments(integer, integer) TO dz23_app;

CREATE FUNCTION public.billing_close_unreleased_payment(p_stripe_event_id text, p_resolution text, p_reason text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
DECLARE
  v_session text;
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  SELECT e.checkout_session_id INTO v_session FROM public.webhook_events e
  WHERE e.stripe_event_id = p_stripe_event_id AND e.event_type = 'checkout.session.completed' AND e.status <> 'processed' AND e.resolution IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  UPDATE public.webhook_events e
  SET resolution = p_resolution, resolution_reason = p_reason, resolved_at = pg_catalog.now(),
      resolved_by = pg_catalog.btrim(pg_catalog.current_setting('dz23.platform_actor_id'))
  WHERE (e.stripe_event_id = p_stripe_event_id OR e.checkout_session_id = v_session)
    AND e.event_type = 'checkout.session.completed' AND e.status <> 'processed' AND e.resolution IS NULL;
  RETURN true;
END
$function$;
REVOKE ALL ON FUNCTION public.billing_close_unreleased_payment(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_close_unreleased_payment(text, text, text) TO dz23_app;

CREATE FUNCTION dz23_private.list_companies_for_payment_check(p_limit integer) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
  SELECT waiting.tenant_id, waiting.company_id
  FROM (
    -- Checkout ou troca com pagamento em aberto, nos últimos 3 dias (a Stripe reenvia o aviso por esse prazo).
    SELECT e.tenant_id::text, e.company_id::text, e.created_at AS since
    FROM public.billing_events e
    WHERE e.deleted_at IS NULL AND e.company_id IS NOT NULL AND e.created_at > pg_catalog.now() - interval '3 days'
      AND ((e.event_type = 'checkout_session_created' AND NOT EXISTS (
              SELECT 1 FROM public.subscriptions s
              WHERE s.tenant_id = e.tenant_id AND s.company_id = e.company_id AND s.deleted_at IS NULL AND s.created_at >= e.created_at))
           OR (e.event_type = 'plan_changed' AND e.metadata ->> 'outcome' = 'payment_required'))
    UNION ALL
    -- Período que terminou sem notícia da renovação.
    SELECT s.tenant_id::text, s.company_id::text, s.current_period_end
    FROM public.subscriptions s
    WHERE s.deleted_at IS NULL AND s.stripe_subscription_id IS NOT NULL AND s.status IN ('active', 'trialing', 'past_due')
      AND s.current_period_end BETWEEN pg_catalog.now() - interval '7 days' AND pg_catalog.now() - interval '1 hour'
  ) waiting
  GROUP BY waiting.tenant_id, waiting.company_id
  ORDER BY pg_catalog.max(waiting.since) DESC, waiting.tenant_id, waiting.company_id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 1000)
$function$;
REVOKE ALL ON FUNCTION dz23_private.list_companies_for_payment_check(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.list_companies_for_payment_check(integer) FROM dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.list_companies_for_payment_check(integer) TO dz23_scheduler;

SET LOCAL search_path TO DEFAULT;
