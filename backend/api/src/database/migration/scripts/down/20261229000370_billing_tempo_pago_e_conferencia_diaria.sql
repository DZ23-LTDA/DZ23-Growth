-- Desfaz a 20261229000370. Recusa enquanto houver tempo pago em curso: ele é o que dá acesso a essas empresas.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_paid_time_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_PAID_TIME_DOWN_ROLE:%', CURRENT_USER;
  END IF;
  LOCK TABLE public.subscriptions IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.subscriptions WHERE paid_until > pg_catalog.now()) THEN
    RAISE EXCEPTION 'DZ23_BILLING_PAID_TIME_DOWN_IN_USE' USING HINT = 'Há empresa usando tempo pago; espere terminar ou guarde a data antes de desfazer.';
  END IF;
END
$billing_paid_time_down$;

CREATE OR REPLACE FUNCTION dz23_private.list_companies_for_payment_check(p_limit integer) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
  WITH waiting AS (
    -- Checkout ou troca com pagamento em aberto, nos últimos 3 dias (a Stripe reenvia o aviso por esse prazo).
    SELECT 1 AS motive, e.tenant_id::text AS tenant_id, e.company_id::text AS company_id, e.created_at AS since
    FROM public.billing_events e
    WHERE e.deleted_at IS NULL AND e.company_id IS NOT NULL AND e.created_at > pg_catalog.now() - interval '3 days'
      AND ((e.event_type = 'checkout_session_created' AND NOT EXISTS (
              SELECT 1 FROM public.subscriptions s
              WHERE s.tenant_id = e.tenant_id AND s.company_id = e.company_id AND s.deleted_at IS NULL AND s.created_at >= e.created_at))
           OR (e.event_type = 'plan_changed' AND e.metadata ->> 'outcome' = 'payment_required'))
    UNION ALL
    -- Período que terminou sem notícia da renovação.
    SELECT 2, s.tenant_id::text, s.company_id::text, s.current_period_end
    FROM public.subscriptions s
    WHERE s.deleted_at IS NULL AND s.stripe_subscription_id IS NOT NULL AND s.status IN ('active', 'trialing', 'past_due')
      AND s.current_period_end BETWEEN pg_catalog.now() - interval '7 days' AND pg_catalog.now() - interval '1 hour'
    UNION ALL
    -- Pedido de plano que ficou pela metade: sem prazo, até a Stripe confirmar ou a assinatura terminar.
    SELECT 3, s.tenant_id::text, s.company_id::text, i.updated_at
    FROM public.billing_plan_intents i
    JOIN public.subscriptions s ON s.stripe_subscription_id = i.stripe_subscription_id AND s.deleted_at IS NULL
    WHERE i.open AND s.status NOT IN ('canceled', 'incomplete_expired')
  ), companies AS (
    SELECT w.motive, w.tenant_id, w.company_id, pg_catalog.min(w.since) AS since FROM waiting w GROUP BY w.motive, w.tenant_id, w.company_id
  ), queue AS (
    -- Quem foi conferido vai para o fim da fila do seu motivo.
    SELECT c.motive, c.tenant_id, c.company_id,
           pg_catalog.row_number() OVER (PARTITION BY c.motive ORDER BY k.checked_at NULLS FIRST, c.since, c.tenant_id, c.company_id) AS place
    FROM companies c
    LEFT JOIN public.billing_payment_checks k ON k.tenant_id = c.tenant_id AND k.company_id = c.company_id
  )
  SELECT q.tenant_id, q.company_id
  FROM queue q
  GROUP BY q.tenant_id, q.company_id
  ORDER BY pg_catalog.min(q.place), pg_catalog.max(q.motive) DESC, q.tenant_id, q.company_id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 1000)
$function$;

DROP FUNCTION public.billing_paid_time_left();
ALTER TABLE public.subscriptions DROP COLUMN paid_until;

SET LOCAL search_path TO DEFAULT;
