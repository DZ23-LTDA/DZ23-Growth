-- CBS-MARCO: a resposta da pessoa quando a cobrança do contrato não saiu e ela já cobrou à mão. A venda ou a conta a receber vale pelo mês
-- (`this_month`), ou é outra coisa e o contrato cobra. Cada venda ou conta vale por um mês de um contrato. Cancelada a ligada, a rotina de
-- cobrança reabre o mês (`reopened_at`); por isso a empresa com ligada cancelada entra na lista dela mesmo sem contrato a vencer.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Tabela nova: a versão anterior do programa não a lê nem grava.
-- Proteções: RLS ligado e forçado, políticas por empresa, privilégio mínimo (o app só insere, lê e grava `reopened_at`), conferência no fim.
-- Reversão manual: scripts/down/20261228000370_cobranca_a_mao_do_contrato.sql.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $cobranca_a_mao_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_COBRANCA_A_MAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.sales_contracts') IS NULL OR pg_catalog.to_regclass('public.sales_documents') IS NULL
     OR pg_catalog.to_regclass('public.fin_documents') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.recurring_billing_due_companies(date)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_COBRANCA_A_MAO_DEPENDENCY_MISSING';
  END IF;
END
$cobranca_a_mao_role$;

CREATE TABLE public.sales_contract_hand_charges (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contract_id uuid NOT NULL,
    competence text NOT NULL,
    due_date date NOT NULL,
    sales_document_id uuid,
    fin_document_id uuid,
    this_month boolean NOT NULL,
    reopened_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT sales_contract_hand_charges_pkey PRIMARY KEY (id),
    CONSTRAINT sales_contract_hand_charges_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts(tenant_id, company_id, id),
    CONSTRAINT sales_contract_hand_charges_sale_fkey FOREIGN KEY (tenant_id, company_id, sales_document_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT sales_contract_hand_charges_title_fkey FOREIGN KEY (tenant_id, company_id, fin_document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT sales_contract_hand_charges_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_contract_hand_charges_target_check CHECK ((pg_catalog.num_nonnulls(sales_document_id, fin_document_id) = 1)),
    CONSTRAINT sales_contract_hand_charges_competence_check CHECK ((competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'::text)),
    CONSTRAINT sales_contract_hand_charges_reopened_check CHECK ((this_month OR (reopened_at IS NULL))),
    CONSTRAINT sales_contract_hand_charges_actor_check CHECK (((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)))
);
COMMENT ON TABLE public.sales_contract_hand_charges IS 'CBS-MARCO: a venda ou a conta a receber feita à mão vale pelo mês do contrato, ou é outra coisa. Sem dado pessoal.';
-- O mês tem uma só; a venda e a conta valem uma vez só.
CREATE UNIQUE INDEX uq_sales_contract_hand_charges_month ON public.sales_contract_hand_charges USING btree (tenant_id, company_id, contract_id, competence) WHERE (this_month AND (reopened_at IS NULL));
CREATE UNIQUE INDEX uq_sales_contract_hand_charges_sale ON public.sales_contract_hand_charges USING btree (tenant_id, company_id, sales_document_id) WHERE (this_month AND (reopened_at IS NULL) AND (sales_document_id IS NOT NULL));
CREATE UNIQUE INDEX uq_sales_contract_hand_charges_title ON public.sales_contract_hand_charges USING btree (tenant_id, company_id, fin_document_id) WHERE (this_month AND (reopened_at IS NULL) AND (fin_document_id IS NOT NULL));
CREATE INDEX idx_sales_contract_hand_charges_contract ON public.sales_contract_hand_charges USING btree (tenant_id, company_id, contract_id, competence);

ALTER TABLE public.sales_contract_hand_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_contract_hand_charges FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_contract_hand_charges_app_select ON public.sales_contract_hand_charges FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_hand_charges_app_insert ON public.sales_contract_hand_charges FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_hand_charges_app_update ON public.sales_contract_hand_charges FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_hand_charges_migrator ON public.sales_contract_hand_charges TO dz23_migrator
  USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE public.sales_contract_hand_charges FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_contract_hand_charges FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sales_contract_hand_charges TO dz23_app;
GRANT UPDATE (reopened_at) ON TABLE public.sales_contract_hand_charges TO dz23_app;

-- Mesma assinatura, dono e privilégio; a execução continua só do agendador.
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
    ORDER BY 1, 2
  $$;

DO $cobranca_a_mao_check$
DECLARE
  v_table constant pg_catalog.regclass := 'public.sales_contract_hand_charges'::pg_catalog.regclass;
  v_due constant oid := 'dz23_private.recurring_billing_due_companies(date)'::pg_catalog.regprocedure;
  v_policies constant text[] := ARRAY['sales_contract_hand_charges_app_insert', 'sales_contract_hand_charges_app_select', 'sales_contract_hand_charges_app_update', 'sales_contract_hand_charges_migrator'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE oid = v_table AND relrowsecurity AND relforcerowsecurity)
     OR (SELECT pg_catalog.array_agg(polname::text ORDER BY polname::text COLLATE "C") FROM pg_catalog.pg_policy WHERE polrelid = v_table) IS DISTINCT FROM v_policies THEN
    RAISE EXCEPTION 'DZ23_COBRANCA_A_MAO_CHECK:%', 'rls';
  END IF;
  IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT')
     OR NOT pg_catalog.has_column_privilege('dz23_app', v_table, 'reopened_at', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', v_table, 'sales_document_id', 'UPDATE')
     OR pg_catalog.has_table_privilege('dz23_app', v_table, 'DELETE')
       OR pg_catalog.has_table_privilege('dz23_app', v_table, 'TRUNCATE') THEN
    RAISE EXCEPTION 'DZ23_COBRANCA_A_MAO_CHECK:%', 'privilégio';
  END IF;
  IF NOT (SELECT prosecdef FROM pg_catalog.pg_proc WHERE oid = v_due)
     OR NOT pg_catalog.has_function_privilege('dz23_scheduler', v_due, 'EXECUTE') OR pg_catalog.has_function_privilege('dz23_app', v_due, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_COBRANCA_A_MAO_CHECK:%', 'função';
  END IF;
END
$cobranca_a_mao_check$;

SET LOCAL search_path TO DEFAULT;
