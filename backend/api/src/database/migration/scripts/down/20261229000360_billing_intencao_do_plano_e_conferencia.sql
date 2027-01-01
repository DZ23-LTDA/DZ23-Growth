-- Desfaz a 20261229000360. Recusa enquanto houver pedido de plano em curso ou devolução de diferença: sem eles o plano não é calculável.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_intents_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_INTENTS_DOWN_ROLE:%', CURRENT_USER;
  END IF;
  LOCK TABLE public.billing_plan_intents, public.billing_payment_movements IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM public.billing_plan_intents WHERE open OR next_price_id IS NOT NULL OR now_price_id IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_BILLING_INTENTS_DOWN_HAS_INTENTS' USING HINT = 'Termine ou guarde os pedidos de plano antes de desfazer.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.billing_payment_movements WHERE previous_period_end IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_BILLING_INTENTS_DOWN_HAS_DIFFERENCES' USING HINT = 'Guarde as devoluções de diferença antes de desfazer.';
  END IF;
END
$billing_intents_down$;

CREATE OR REPLACE FUNCTION dz23_private.list_companies_for_payment_check(p_limit integer) RETURNS TABLE(tenant_id text, company_id text)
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

DROP FUNCTION public.record_billing_payment_release(uuid, text, text, text, jsonb, timestamp with time zone);
DROP TABLE public.billing_payment_checks;
DROP TABLE public.billing_plan_intents;
ALTER TABLE public.billing_payment_movements DROP COLUMN previous_period_end;

SET LOCAL search_path TO DEFAULT;
