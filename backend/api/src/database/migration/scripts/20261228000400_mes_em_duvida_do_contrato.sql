-- CBS-MARCO-5: o mês do contrato que espera a resposta de uma pessoa fica guardado aqui, e o contrato segue cobrando os outros meses. `terms`
-- são os itens, o desconto e o modo do preço no dia em que o mês parou: o mês é cobrado por eles, mesmo que o contrato mude depois. Respondida a
-- pergunta, `released_at` é preenchido; cancelada a cobrança à mão que valia pelo mês, volta a ficar vazio. A empresa com mês parado entra na lista da rotina mesmo sem contrato a vencer.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Tabela nova: a versão anterior do programa não a lê nem grava.
-- Proteções: RLS ligado e forçado, políticas por empresa, privilégio mínimo (o app só insere, lê e grava `released_at`), conferência no fim.
-- Reversão manual: scripts/down/20261228000400_mes_em_duvida_do_contrato.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $mes_em_duvida_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_MES_EM_DUVIDA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.sales_contracts') IS NULL OR pg_catalog.to_regclass('public.sales_contract_hand_charges') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.recurring_billing_due_companies(date)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_MES_EM_DUVIDA_DEPENDENCY_MISSING';
  END IF;
END
$mes_em_duvida_role$;

CREATE TABLE public.sales_contract_held_months (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contract_id uuid NOT NULL,
    competence text NOT NULL,
    due_date date NOT NULL,
    held_on date NOT NULL,
    terms jsonb NOT NULL,
    released_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT sales_contract_held_months_pkey PRIMARY KEY (id),
    CONSTRAINT sales_contract_held_months_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts(tenant_id, company_id, id),
    CONSTRAINT sales_contract_held_months_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_contract_held_months_competence_check CHECK ((competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'::text)),
    CONSTRAINT sales_contract_held_months_terms_check CHECK (((pg_catalog.jsonb_typeof(terms) = 'object'::text) AND (pg_catalog.jsonb_typeof((terms -> 'items'::text)) = 'array'::text))),
    CONSTRAINT sales_contract_held_months_price_tax_mode_check CHECK (((terms ->> 'priceTaxMode'::text) IS NOT NULL) AND ((terms ->> 'priceTaxMode'::text) = ANY (ARRAY['inclui'::text, 'sem'::text]))),
    CONSTRAINT sales_contract_held_months_actor_check CHECK (((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)))
);
COMMENT ON TABLE public.sales_contract_held_months IS 'CBS-MARCO-5: mês do contrato parado até alguém responder se ele já foi cobrado à mão. Itens, desconto e modo do preço do contrato, sem dado de cliente.';
-- Um mês parado por contrato; é também o índice de leitura da rotina.
CREATE UNIQUE INDEX uq_sales_contract_held_months_open ON public.sales_contract_held_months USING btree (tenant_id, company_id, contract_id, competence) WHERE (released_at IS NULL);

ALTER TABLE public.sales_contract_held_months ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_contract_held_months FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_contract_held_months_app_select ON public.sales_contract_held_months FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_held_months_app_insert ON public.sales_contract_held_months FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_held_months_app_update ON public.sales_contract_held_months FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_held_months_migrator ON public.sales_contract_held_months TO dz23_migrator
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.sales_contract_held_months FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_contract_held_months FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sales_contract_held_months TO dz23_app;
GRANT UPDATE (released_at) ON TABLE public.sales_contract_held_months TO dz23_app;

CREATE OR REPLACE FUNCTION dz23_private.recurring_billing_due_companies(p_until date)
  RETURNS TABLE(tenant_id text, company_id text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog'
  AS $$
    SELECT contract.tenant_id, contract.company_id
    FROM public.sales_contracts contract
    WHERE contract.status = 'ativo'
      AND contract.deleted_at IS NULL
      AND contract.next_billing_date IS NOT NULL
      AND contract.next_billing_date <= p_until
    UNION
    SELECT hand.tenant_id, hand.company_id
    FROM public.sales_contract_hand_charges hand
    LEFT JOIN public.sales_documents sale ON sale.tenant_id = hand.tenant_id AND sale.company_id = hand.company_id AND sale.id = hand.sales_document_id
    LEFT JOIN public.fin_documents title ON title.tenant_id = hand.tenant_id AND title.company_id = hand.company_id AND title.id = hand.fin_document_id
    WHERE hand.this_month
      AND hand.reopened_at IS NULL
      AND (sale.status = 'cancelada' OR title.status = 'cancelado')
    UNION
    SELECT held.tenant_id, held.company_id
    FROM public.sales_contract_held_months held
    WHERE held.released_at IS NULL
    ORDER BY 1, 2
  $$;

DO $mes_em_duvida_check$
DECLARE
  v_table constant pg_catalog.regclass := 'public.sales_contract_held_months'::pg_catalog.regclass;
  v_due constant oid := 'dz23_private.recurring_billing_due_companies(date)'::pg_catalog.regprocedure;
  v_policies constant text[] := ARRAY['sales_contract_held_months_app_insert', 'sales_contract_held_months_app_select', 'sales_contract_held_months_app_update', 'sales_contract_held_months_migrator'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = v_table AND relrowsecurity AND relforcerowsecurity)
     OR (SELECT pg_catalog.array_agg(polname::text ORDER BY polname::text COLLATE "C") FROM pg_catalog.pg_policy WHERE polrelid = v_table) IS DISTINCT FROM v_policies THEN
    RAISE EXCEPTION 'DZ23_MES_EM_DUVIDA_CHECK:%', 'rls';
  END IF;
  IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', v_table, 'released_at', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', v_table, 'competence', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', v_table, 'terms', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', v_table, 'DELETE')
     OR pg_catalog.has_table_privilege('dz23_app', v_table, 'TRUNCATE') THEN
    RAISE EXCEPTION 'DZ23_MES_EM_DUVIDA_CHECK:%', 'privilégio';
  END IF;
  IF NOT (SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid = v_due)
     OR NOT pg_catalog.has_function_privilege('dz23_scheduler', v_due, 'EXECUTE') OR pg_catalog.has_function_privilege('dz23_app', v_due, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_MES_EM_DUVIDA_CHECK:%', 'função';
  END IF;
END
$mes_em_duvida_check$;

SET LOCAL search_path TO DEFAULT;
