-- Migração para a frente, na transação do motor.
--
-- 1. billing_payment_movements: último fato conhecido de cada fatura paga, cobrança estornada e contestação da
--    assinatura do PRÓPRIO DZ23. O acesso é calculado destes fatos; a ordem de chegada dos avisos não muda o resultado.
--    RLS: o webhook lê e grava pela chave da transação dz23.stripe_subscription_id (como os marcadores da 20261128220000); a
--    empresa lê só os da assinatura que ela já enxerga em subscriptions. dz23_app não apaga: estorno não some.
-- 2. billing_trial_claims: quem já usou o teste grátis. Só HMAC com chave do servidor (LGPD): nem e-mail, nem CPF,
--    nem CNPJ. Os índices únicos parciais seguram dois pedidos ao mesmo tempo. Só pedido de código sem uso pode ser apagado.
-- 3. billing_subscribed_company_ids: empresas do MESMO inquilino da transação que têm assinatura própria. A empresa
--    adicional nasce sem assinatura (DEC-67) e usa a do grupo; a RLS de subscriptions só deixa ver uma empresa por vez.
--    Devolve só ids, e nada sem dz23.tenant_id.
-- 4. billing_group_usage: usuários (pessoas diferentes) e números de WhatsApp das OUTRAS empresas cobertas pela mesma
--    assinatura, para a cota do plano ser uma só no grupo. Devolve só o número, do inquilino e da empresa da transação.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_movements_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_MOVEMENTS_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_movements_role$;

CREATE TABLE public.billing_payment_movements (
    kind text NOT NULL,
    reference text NOT NULL,
    stripe_subscription_id text NOT NULL,
    blocks boolean NOT NULL,
    amount_cents bigint NOT NULL,
    charge_amount_cents bigint NOT NULL,
    invoice_id text,
    period_end timestamp with time zone,
    billing_reason text,
    occurred_at timestamp with time zone NOT NULL,
    stripe_event_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT billing_payment_movements_pkey PRIMARY KEY (kind, reference),
    CONSTRAINT billing_payment_movements_kind_check CHECK (kind IN ('payment', 'refund', 'dispute')),
    CONSTRAINT billing_payment_movements_blocks_check CHECK (NOT (kind = 'payment' AND blocks)),
    CONSTRAINT billing_payment_movements_amount_check CHECK (amount_cents >= 0 AND charge_amount_cents >= 0),
    CONSTRAINT billing_payment_movements_ids_check CHECK (
      pg_catalog.char_length(reference) BETWEEN 1 AND 255
      AND pg_catalog.char_length(stripe_subscription_id) BETWEEN 1 AND 255
      AND pg_catalog.char_length(stripe_event_id) BETWEEN 1 AND 255)
);
CREATE INDEX billing_payment_movements_subscription_idx ON public.billing_payment_movements (stripe_subscription_id);

ALTER TABLE public.billing_payment_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_payment_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_payment_movements_app_select ON public.billing_payment_movements FOR SELECT TO dz23_app
  USING (
    stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true)
    OR EXISTS (
      SELECT 1 FROM public.subscriptions s
      WHERE s.stripe_subscription_id = billing_payment_movements.stripe_subscription_id
        AND s.tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)
        AND s.company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY billing_payment_movements_app_insert ON public.billing_payment_movements FOR INSERT TO dz23_app
  WITH CHECK (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true));
CREATE POLICY billing_payment_movements_app_update ON public.billing_payment_movements FOR UPDATE TO dz23_app
  USING (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true))
  WITH CHECK (stripe_subscription_id = pg_catalog.current_setting('dz23.stripe_subscription_id'::text, true));
CREATE POLICY billing_payment_movements_migrator ON public.billing_payment_movements TO dz23_migrator
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.billing_payment_movements FROM PUBLIC;
REVOKE ALL ON TABLE public.billing_payment_movements FROM dz23_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.billing_payment_movements TO dz23_app;

CREATE TABLE public.billing_trial_claims (
    id uuid NOT NULL,
    email_hmac text NOT NULL,
    document_hmac text NOT NULL,
    code_hash text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    status text NOT NULL,
    checkout_session_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    granted_at timestamp with time zone,
    CONSTRAINT billing_trial_claims_pkey PRIMARY KEY (id),
    CONSTRAINT billing_trial_claims_status_check CHECK (status IN ('pending', 'reserved', 'granted', 'released')),
    CONSTRAINT billing_trial_claims_hmac_check CHECK (
      email_hmac ~ '^[0-9a-f]{64}$' AND document_hmac ~ '^[0-9a-f]{64}$' AND code_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT billing_trial_claims_attempts_check CHECK (attempts BETWEEN 0 AND 5),
    CONSTRAINT billing_trial_claims_granted_check CHECK (status <> 'granted' OR (granted_at IS NOT NULL AND checkout_session_id IS NOT NULL))
);
CREATE UNIQUE INDEX billing_trial_claims_email_unique ON public.billing_trial_claims (email_hmac) WHERE status IN ('reserved', 'granted');
CREATE UNIQUE INDEX billing_trial_claims_document_unique ON public.billing_trial_claims (document_hmac) WHERE status IN ('reserved', 'granted');
CREATE UNIQUE INDEX billing_trial_claims_checkout_unique ON public.billing_trial_claims (checkout_session_id) WHERE checkout_session_id IS NOT NULL;
CREATE INDEX billing_trial_claims_email_idx ON public.billing_trial_claims (email_hmac, created_at);

ALTER TABLE public.billing_trial_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_trial_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_trial_claims_app_select ON public.billing_trial_claims FOR SELECT TO dz23_app
  USING (id::text = pg_catalog.current_setting('dz23.trial_claim_id'::text, true)
    OR email_hmac = pg_catalog.current_setting('dz23.trial_email_hmac'::text, true)
    OR document_hmac = pg_catalog.current_setting('dz23.trial_document_hmac'::text, true));
CREATE POLICY billing_trial_claims_app_insert ON public.billing_trial_claims FOR INSERT TO dz23_app
  WITH CHECK (status = 'pending' AND id::text = pg_catalog.current_setting('dz23.trial_claim_id'::text, true));
-- Teste já dado não volta atrás: a linha 'granted' só aceita continuar 'granted' (reentrega do mesmo checkout).
CREATE POLICY billing_trial_claims_app_update ON public.billing_trial_claims FOR UPDATE TO dz23_app
  USING (status <> 'granted' AND (id::text = pg_catalog.current_setting('dz23.trial_claim_id'::text, true)
      OR email_hmac = pg_catalog.current_setting('dz23.trial_email_hmac'::text, true)
      OR document_hmac = pg_catalog.current_setting('dz23.trial_document_hmac'::text, true)))
  WITH CHECK (id::text = pg_catalog.current_setting('dz23.trial_claim_id'::text, true)
    OR email_hmac = pg_catalog.current_setting('dz23.trial_email_hmac'::text, true)
    OR document_hmac = pg_catalog.current_setting('dz23.trial_document_hmac'::text, true));
CREATE POLICY billing_trial_claims_app_delete ON public.billing_trial_claims FOR DELETE TO dz23_app
  USING (status IN ('pending', 'released') AND email_hmac = pg_catalog.current_setting('dz23.trial_email_hmac'::text, true));
CREATE POLICY billing_trial_claims_migrator ON public.billing_trial_claims TO dz23_migrator
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.billing_trial_claims FROM PUBLIC;
REVOKE ALL ON TABLE public.billing_trial_claims FROM dz23_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.billing_trial_claims TO dz23_app;

CREATE FUNCTION public.billing_subscribed_company_ids() RETURNS TABLE(company_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
  SELECT DISTINCT s.company_id
  FROM public.subscriptions s
  WHERE s.tenant_id = NULLIF(pg_catalog.current_setting('dz23.tenant_id', true), '')
    AND s.deleted_at IS NULL
  ORDER BY 1
$function$;
REVOKE ALL ON FUNCTION public.billing_subscribed_company_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_subscribed_company_ids() TO dz23_app;

CREATE FUNCTION public.billing_group_usage(p_payer_company_id text, p_kind text, p_exempt_roles text[]) RETURNS integer
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $function$
  WITH escopo AS (
    SELECT NULLIF(pg_catalog.current_setting('dz23.tenant_id', true), '') AS tenant_id,
           NULLIF(pg_catalog.current_setting('dz23.company_id', true), '') AS company_id
  ), grupo AS (
    SELECT c.id::text AS company_id
    FROM public.companies c, escopo e
    WHERE c.tenant_id = e.tenant_id AND c.id::text <> e.company_id
      AND (c.id::text = p_payer_company_id OR NOT EXISTS (
        SELECT 1 FROM public.subscriptions s
        WHERE s.tenant_id = e.tenant_id AND s.company_id = c.id::text AND s.deleted_at IS NULL))
  )
  SELECT CASE p_kind
    WHEN 'users' THEN (
      SELECT pg_catalog.count(DISTINCT m.user_id)
      FROM public.company_memberships m, escopo e
      WHERE m.tenant_id = e.tenant_id AND m.company_id IN (SELECT g.company_id FROM grupo g)
        AND m.status IN ('active', 'invited') AND m.role <> ALL (p_exempt_roles)
        AND NOT EXISTS (
          SELECT 1 FROM public.company_memberships aqui
          WHERE aqui.tenant_id = e.tenant_id AND aqui.company_id = e.company_id AND aqui.user_id = m.user_id
            AND aqui.status IN ('active', 'invited') AND aqui.role <> ALL (p_exempt_roles)))
    WHEN 'whatsappNumbers' THEN (
      SELECT pg_catalog.count(*)
      FROM public.evolution_tenant_instances i, escopo e
      WHERE i.tenant_id::text = e.tenant_id AND i.company_id::text IN (SELECT g.company_id FROM grupo g) AND i.deleted_at IS NULL)
  END::integer
$function$;
REVOKE ALL ON FUNCTION public.billing_group_usage(text, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_group_usage(text, text, text[]) TO dz23_app;

DO $billing_movements_check$
DECLARE
  tabela text;
BEGIN
  FOREACH tabela IN ARRAY ARRAY['public.billing_payment_movements', 'public.billing_trial_claims'] LOOP
    IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = tabela::pg_catalog.regclass) THEN
      RAISE EXCEPTION 'DZ23_BILLING_MOVEMENTS_RLS_NOT_FORCED:%', tabela;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_class rel, LATERAL pg_catalog.aclexplode(rel.relacl) acl
               WHERE rel.oid = tabela::pg_catalog.regclass AND acl.grantee = 0) THEN
      RAISE EXCEPTION 'DZ23_BILLING_MOVEMENTS_PUBLIC_GRANT:%', tabela;
    END IF;
  END LOOP;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.billing_payment_movements', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_BILLING_MOVEMENTS_MOVEMENT_DELETE';
  END IF;
END
$billing_movements_check$;

SET LOCAL search_path TO DEFAULT;
