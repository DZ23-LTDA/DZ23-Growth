-- Migração para a frente, na transação do motor. Não altera dado.
--
-- 1. subscriptions.paid_until: até quando há tempo pago, calculado das faturas que valem, quando a diferença de uma troca de plano foi devolvida
--    ou contestada alguma vez. No futuro, dá acesso qualquer que seja a situação da assinatura.
-- 2. billing_paid_time_left: empresas com tempo pago e assinatura que não está em dia, para a administração master acompanhar. Só responde no
--    escopo de plataforma.
-- 3. list_companies_for_payment_check: inclui, uma vez por dia e por último, toda assinatura que ainda pode ter devolução ou contestação.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_paid_time_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_PAID_TIME_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_paid_time_role$;

ALTER TABLE public.subscriptions ADD COLUMN paid_until timestamp with time zone;

CREATE FUNCTION public.billing_paid_time_left() RETURNS TABLE(company_id text, company_name text, stripe_subscription_id text, status text, paid_until timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  SELECT s.company_id::text, c.name::text, s.stripe_subscription_id::text, s.status::text, s.paid_until
  FROM public.subscriptions s
  LEFT JOIN public.companies c ON c.id::text = s.company_id AND c.tenant_id::text = s.tenant_id
  WHERE s.deleted_at IS NULL AND s.paid_until > pg_catalog.now() AND s.status NOT IN ('active', 'trialing')
  ORDER BY s.paid_until, s.id
  LIMIT 20;
END
$function$;
REVOKE ALL ON FUNCTION public.billing_paid_time_left() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_paid_time_left() TO dz23_app;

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
    UNION ALL
    -- Uma vez por dia, toda assinatura que cobra, tem tempo pago ou contestação em aberto: a devolução cujo aviso se perdeu aparece aqui.
    SELECT 0, s.tenant_id::text, s.company_id::text, s.created_at
    FROM public.subscriptions s
    WHERE s.deleted_at IS NULL AND s.stripe_subscription_id IS NOT NULL
      AND (s.status NOT IN ('canceled', 'incomplete_expired') OR s.paid_until > pg_catalog.now()
           OR EXISTS (SELECT 1 FROM public.billing_payment_movements m
                      WHERE m.stripe_subscription_id = s.stripe_subscription_id AND m.kind = 'dispute' AND m.blocks AND m.settled IS NOT TRUE))
      AND NOT EXISTS (SELECT 1 FROM public.billing_payment_checks k
                      WHERE k.tenant_id = s.tenant_id::text AND k.company_id = s.company_id::text AND k.checked_at > pg_catalog.now() - interval '1 day')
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

SET LOCAL search_path TO DEFAULT;
