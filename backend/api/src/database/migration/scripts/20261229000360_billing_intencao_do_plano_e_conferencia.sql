-- Migração para a frente, na transação do motor. Não altera dado.
--
-- 1. billing_payment_movements.previous_period_end: na devolução ou contestação da diferença de uma troca de plano, até quando ia o período já
--    pago antes dela. O plano e o acesso são calculados destes fatos.
-- 2. billing_plan_intents: o que a pessoa pediu para o plano da assinatura (descida marcada, troca), escrito antes de falar com a
--    Stripe. `open`: falta conferir ou terminar. RLS pela chave da transação dz23.stripe_subscription_id, como os movimentos.
-- 3. billing_payment_checks: quando a rotina conferiu cada empresa pela última vez.
-- 4. record_billing_payment_release: trilha de liberar ou encerrar um pagamento, também sem empresa. Quem chama está na transação do efeito.
-- 5. list_companies_for_payment_check: inclui a intenção aberta e reveza: primeiro quem está há mais tempo sem conferência, um de cada motivo.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_intents_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_INTENTS_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_intents_role$;

ALTER TABLE public.billing_payment_movements ADD COLUMN previous_period_end timestamp with time zone;

CREATE TABLE public.billing_plan_intents (
    stripe_subscription_id text NOT NULL,
    next_price_id text,
    next_interval text,
    next_marked_at timestamp with time zone,
    now_price_id text,
    now_requested_at timestamp with time zone,
    open boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT billing_plan_intents_pkey PRIMARY KEY (stripe_subscription_id),
    CONSTRAINT billing_plan_intents_id_check CHECK (pg_catalog.char_length(stripe_subscription_id) BETWEEN 1 AND 255),
    CONSTRAINT billing_plan_intents_next_check CHECK (
      (next_price_id IS NULL AND next_interval IS NULL AND next_marked_at IS NULL)
      OR (next_price_id IS NOT NULL AND next_interval IN ('monthly', 'sixMonth', 'yearly') AND next_marked_at IS NOT NULL)),
    CONSTRAINT billing_plan_intents_now_check CHECK ((now_price_id IS NULL) = (now_requested_at IS NULL))
);
CREATE INDEX billing_plan_intents_open_idx ON public.billing_plan_intents (updated_at) WHERE open;

ALTER TABLE public.billing_plan_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_plan_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_plan_intents_app_select ON public.billing_plan_intents FOR SELECT TO dz23_app
  USING (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true));
CREATE POLICY billing_plan_intents_app_insert ON public.billing_plan_intents FOR INSERT TO dz23_app
  WITH CHECK (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true));
CREATE POLICY billing_plan_intents_app_update ON public.billing_plan_intents FOR UPDATE TO dz23_app
  USING (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true))
  WITH CHECK (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true));
CREATE POLICY billing_plan_intents_migrator ON public.billing_plan_intents TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.billing_plan_intents FROM PUBLIC;
REVOKE ALL ON TABLE public.billing_plan_intents FROM dz23_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.billing_plan_intents TO dz23_app;

CREATE TABLE public.billing_payment_checks (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    checked_at timestamp with time zone NOT NULL,
    CONSTRAINT billing_payment_checks_pkey PRIMARY KEY (tenant_id, company_id)
);
ALTER TABLE public.billing_payment_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_payment_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_payment_checks_company_scope ON public.billing_payment_checks TO dz23_app
  USING (tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true) AND company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
  WITH CHECK (tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true) AND company_id = pg_catalog.current_setting('dz23.company_id'::text, true));
CREATE POLICY billing_payment_checks_migrator ON public.billing_payment_checks TO dz23_migrator USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.billing_payment_checks FROM PUBLIC;
REVOKE ALL ON TABLE public.billing_payment_checks FROM dz23_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.billing_payment_checks TO dz23_app;

CREATE FUNCTION public.record_billing_payment_release(
    p_id uuid, p_tenant_id text, p_company_id text, p_event_type text, p_metadata jsonb, p_created_at timestamp with time zone) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
BEGIN
  IF NULLIF(pg_catalog.btrim(p_tenant_id), '') IS NULL
     OR (p_company_id IS NULL AND p_tenant_id <> 'unknown')
     OR p_event_type IS NULL OR p_event_type NOT IN ('payment_release_started', 'payment_release_requested')
     OR NULLIF(p_metadata ->> 'stripeEventId', '') IS NULL
     OR NULLIF(p_metadata ->> 'outcome', '') IS NULL THEN
    RAISE EXCEPTION 'BILLING_PAYMENT_RELEASE_TRAIL_INVALID' USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.billing_events (id, tenant_id, company_id, event_type, status, metadata, created_at)
  VALUES (p_id, p_tenant_id, p_company_id, p_event_type, 'recorded', p_metadata, p_created_at);
  RETURN p_id;
END
$function$;
REVOKE ALL ON FUNCTION public.record_billing_payment_release(uuid, text, text, text, jsonb, timestamp with time zone) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_billing_payment_release(uuid, text, text, text, jsonb, timestamp with time zone) TO dz23_app;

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

DO $billing_intents_check$
DECLARE
  tabela text;
BEGIN
  FOREACH tabela IN ARRAY ARRAY['public.billing_plan_intents', 'public.billing_payment_checks'] LOOP
    IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = tabela::pg_catalog.regclass) THEN
      RAISE EXCEPTION 'DZ23_BILLING_INTENTS_RLS_NOT_FORCED:%', tabela;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_class rel, LATERAL pg_catalog.aclexplode(rel.relacl) acl
               WHERE rel.oid = tabela::pg_catalog.regclass AND acl.grantee = 0) THEN
      RAISE EXCEPTION 'DZ23_BILLING_INTENTS_PUBLIC_GRANT:%', tabela;
    END IF;
  END LOOP;
END
$billing_intents_check$;

SET LOCAL search_path TO DEFAULT;
