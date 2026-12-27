-- Migração para a frente, na transação do motor.
--
-- 1. billing_payment_movements.settled: a contestação foi encerrada; no mesmo segundo, o encerramento vence o aviso anterior.
-- 2. billing_trial_claims.domain_hmac e origin_hmac: domínio próprio de e-mail e rede de quem começou um teste, só o HMAC,
--    para contar quantos testes começaram em pouco tempo. Quem conta vê só linhas com teste começado.
-- 3. billing_generation_pauses: quando as rotinas pararam de gerar por falta de assinatura, quando voltaram e o que o dono
--    confirmou depois. Uma pausa aberta por empresa. dz23_app não apaga.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $billing_pauses_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_BILLING_PAUSES_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$billing_pauses_role$;

ALTER TABLE public.billing_payment_movements ADD COLUMN settled boolean DEFAULT false NOT NULL;

ALTER TABLE public.billing_trial_claims
  ADD COLUMN domain_hmac text,
  ADD COLUMN origin_hmac text,
  ADD CONSTRAINT billing_trial_claims_limit_hmac_check CHECK (
    (domain_hmac IS NULL OR domain_hmac ~ '^[0-9a-f]{64}$') AND (origin_hmac IS NULL OR origin_hmac ~ '^[0-9a-f]{64}$'));
CREATE INDEX billing_trial_claims_domain_idx ON public.billing_trial_claims (domain_hmac, created_at) WHERE domain_hmac IS NOT NULL;
CREATE INDEX billing_trial_claims_origin_idx ON public.billing_trial_claims (origin_hmac, created_at) WHERE origin_hmac IS NOT NULL;
CREATE POLICY billing_trial_claims_app_count ON public.billing_trial_claims FOR SELECT TO dz23_app
  USING (status IN ('reserved', 'granted')
    AND (domain_hmac = pg_catalog.current_setting('dz23.trial_domain_hmac'::text, true)
      OR origin_hmac = pg_catalog.current_setting('dz23.trial_origin_hmac'::text, true)));

CREATE TABLE public.billing_generation_pauses (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    paused_at timestamp with time zone NOT NULL,
    resumed_at timestamp with time zone,
    resumed_on date,
    confirmed_items text[] DEFAULT '{}'::text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT billing_generation_pauses_pkey PRIMARY KEY (id),
    CONSTRAINT billing_generation_pauses_scope_check CHECK (
      pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT billing_generation_pauses_resumed_check CHECK (
      (resumed_at IS NULL) = (resumed_on IS NULL) AND (resumed_at IS NOT NULL OR pg_catalog.cardinality(confirmed_items) = 0))
);
CREATE UNIQUE INDEX billing_generation_pauses_open_unique ON public.billing_generation_pauses (tenant_id, company_id) WHERE resumed_at IS NULL;
CREATE INDEX billing_generation_pauses_company_idx ON public.billing_generation_pauses (tenant_id, company_id, paused_at DESC);

ALTER TABLE public.billing_generation_pauses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_generation_pauses FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_generation_pauses_app ON public.billing_generation_pauses TO dz23_app
  USING (tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true) AND company_id = pg_catalog.current_setting('dz23.company_id'::text, true))
  WITH CHECK (tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true) AND company_id = pg_catalog.current_setting('dz23.company_id'::text, true));
CREATE POLICY billing_generation_pauses_migrator ON public.billing_generation_pauses TO dz23_migrator
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.billing_generation_pauses FROM PUBLIC;
REVOKE ALL ON TABLE public.billing_generation_pauses FROM dz23_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.billing_generation_pauses TO dz23_app;

DO $billing_pauses_check$
BEGIN
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.billing_generation_pauses'::pg_catalog.regclass) THEN
    RAISE EXCEPTION 'DZ23_BILLING_PAUSES_RLS_NOT_FORCED';
  END IF;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.billing_generation_pauses', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_BILLING_PAUSES_DELETE';
  END IF;
END
$billing_pauses_check$;

SET LOCAL search_path TO DEFAULT;
