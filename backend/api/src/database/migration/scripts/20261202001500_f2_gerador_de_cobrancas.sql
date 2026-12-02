-- F2-D4: gerador de cobranças recorrentes e reajuste. Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Não apaga nem conserta dado.
--
-- 1. sales_contract_billings.sales_document_id ganha a FK composta para a venda
--    (tenant_id, company_id, sales_document_id) → sales_documents(tenant_id, company_id, id): a
--    cobrança só aponta para venda da MESMA empresa (a D1 deixou sem FK porque a C2 rodava em
--    paralelo). NOT VALID + VALIDATE: a validação pega trava leve e confere as linhas que já existem.
--    E um índice único: uma venda nunca fica ligada a duas cobranças.
-- 2. recurring_billing_runs: uma linha por execução do gerador e empresa (quando, quem tinha o
--    lease, contagens e códigos de erro por contrato/competência — sem nome, documento nem valor de
--    cliente). Só-inserção para o app (registro de operação, como a trilha): sem UPDATE nem DELETE.
-- 3. dz23_private.recurring_billing_due_companies(p_until): as empresas com contrato ativo cuja
--    próxima cobrança vence até p_until. SECURITY DEFINER porque sales_contracts tem RLS por empresa
--    e o agendador precisa achar as empresas antes de abrir o escopo de cada uma; devolve SÓ os ids
--    (inquilino, empresa). Só dz23_scheduler executa; PUBLIC e dz23_app não.
--
-- Proteções: RLS ligado e forçado na tabela nova, políticas <tabela>_app_select|insert pela empresa
-- da transação (sem escopo, nada) e <tabela>_migrator; REVOKE de todos os papéis antes do GRANT
-- mínimo; conferência final que falha fechada.
--
-- lock_timeout curto: ADD CONSTRAINT FOREIGN KEY pega SHARE ROW EXCLUSIVE em sales_contract_billings
-- e sales_documents; com fila de bloqueio, falha rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202001500_f2_gerador_de_cobrancas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_gerador_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.sales_contract_billings') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_DEPENDENCY_MISSING:%', 'sales_contract_billings (20261202000800)';
  END IF;
  IF pg_catalog.to_regclass('public.sales_documents') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_DEPENDENCY_MISSING:%', 'sales_documents (20261202000700)';
  END IF;
END
$f2_gerador_role$;

-- 1. Cobrança → venda (mesma empresa) e uma cobrança por venda.
ALTER TABLE public.sales_contract_billings
  ADD CONSTRAINT sales_contract_billings_document_fkey FOREIGN KEY (tenant_id, company_id, sales_document_id) REFERENCES public.sales_documents(tenant_id, company_id, id) NOT VALID;
ALTER TABLE public.sales_contract_billings VALIDATE CONSTRAINT sales_contract_billings_document_fkey;

CREATE UNIQUE INDEX uq_sales_contract_billings_document ON public.sales_contract_billings USING btree (tenant_id, company_id, sales_document_id) WHERE (sales_document_id IS NOT NULL);

-- 2. Execuções do gerador (uma linha por execução e empresa).
CREATE TABLE public.recurring_billing_runs (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    run_date date NOT NULL,
    started_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone NOT NULL,
    status text NOT NULL,
    holder_id text NOT NULL,
    fencing_token bigint NOT NULL,
    contracts_seen integer DEFAULT 0 NOT NULL,
    billings_generated integer DEFAULT 0 NOT NULL,
    adjustments_proposed integer DEFAULT 0 NOT NULL,
    adjustments_applied integer DEFAULT 0 NOT NULL,
    adjustments_deferred integer DEFAULT 0 NOT NULL,
    contracts_ended integer DEFAULT 0 NOT NULL,
    failures integer DEFAULT 0 NOT NULL,
    errors jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT recurring_billing_runs_pkey PRIMARY KEY (id),
    CONSTRAINT recurring_billing_runs_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT recurring_billing_runs_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT recurring_billing_runs_status_check CHECK (status IN ('concluida', 'parcial', 'falhou')),
    CONSTRAINT recurring_billing_runs_time_check CHECK ((finished_at >= started_at)),
    CONSTRAINT recurring_billing_runs_holder_check CHECK (((pg_catalog.char_length(holder_id) >= 1) AND (pg_catalog.char_length(holder_id) <= 200) AND (fencing_token >= 1))),
    CONSTRAINT recurring_billing_runs_counts_check CHECK (((contracts_seen >= 0) AND (billings_generated >= 0) AND (adjustments_proposed >= 0) AND (adjustments_applied >= 0) AND (adjustments_deferred >= 0) AND (contracts_ended >= 0) AND (failures >= 0))),
    CONSTRAINT recurring_billing_runs_errors_check CHECK (((pg_catalog.jsonb_typeof(errors) = 'array'::text) AND (pg_catalog.octet_length((errors)::text) <= 65536))),
    CONSTRAINT recurring_billing_runs_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_recurring_billing_runs_recent ON public.recurring_billing_runs USING btree (tenant_id, company_id, started_at DESC);

ALTER TABLE public.recurring_billing_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recurring_billing_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY recurring_billing_runs_app_select ON public.recurring_billing_runs FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY recurring_billing_runs_app_insert ON public.recurring_billing_runs FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY recurring_billing_runs_migrator ON public.recurring_billing_runs TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE ao app)
-- antes do GRANT. Registro de operação: o app só lê e insere.
REVOKE ALL ON TABLE public.recurring_billing_runs FROM PUBLIC;
REVOKE ALL ON TABLE public.recurring_billing_runs FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.recurring_billing_runs TO dz23_app;

-- 3. Empresas com cobrança a gerar (só ids), para o agendador.
CREATE FUNCTION dz23_private.recurring_billing_due_companies(p_until date)
  RETURNS TABLE(tenant_id text, company_id text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO 'pg_catalog'
  AS $$
    SELECT DISTINCT contract.tenant_id, contract.company_id
    FROM public.sales_contracts contract
    WHERE contract.status = 'ativo'
      AND contract.deleted_at IS NULL
      AND contract.next_billing_date IS NOT NULL
      AND contract.next_billing_date <= p_until
    ORDER BY contract.tenant_id, contract.company_id
  $$;

REVOKE ALL ON FUNCTION dz23_private.recurring_billing_due_companies(date) FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.recurring_billing_due_companies(date) FROM dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.recurring_billing_due_companies(date) TO dz23_scheduler;

-- Conferência final: RLS forçado, políticas exatas, privilégio efetivo, FK validada e índice
-- único, função definer com search_path fixo e execução só do agendador. Se algo sobrar ou faltar, a
-- migração falha e desfaz tudo.
DO $f2_gerador_check$
DECLARE
  runtime_role text;
  expected_policies text[] := ARRAY['recurring_billing_runs_app_select', 'recurring_billing_runs_app_insert', 'recurring_billing_runs_migrator'];
  due_function oid := 'dz23_private.recurring_billing_due_companies(date)'::pg_catalog.regprocedure;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid = 'public.recurring_billing_runs'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_RLS_MISSING:%', 'recurring_billing_runs';
  END IF;

  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.recurring_billing_runs'::pg_catalog.regclass AND p.polname = ANY (expected_policies)
  ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
    WHERE p.polrelid = 'public.recurring_billing_runs'::pg_catalog.regclass AND NOT (p.polname = ANY (expected_policies))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_POLICY_MISSING:%', 'recurring_billing_runs';
  END IF;

  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.recurring_billing_runs', 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.recurring_billing_runs', 'UPDATE,REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_F2_GERADOR_PRIVILEGE:%:%', runtime_role, 'recurring_billing_runs';
    END IF;
    IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.recurring_billing_runs', 'SELECT,INSERT') THEN
      RAISE EXCEPTION 'DZ23_F2_GERADOR_PRIVILEGE:%:%', runtime_role, 'recurring_billing_runs';
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.recurring_billing_runs', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.recurring_billing_runs', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_PRIVILEGE:%:%', 'dz23_app', 'recurring_billing_runs sem SELECT/INSERT';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint con
    WHERE con.conrelid = 'public.sales_contract_billings'::pg_catalog.regclass
      AND con.conname = 'sales_contract_billings_document_fkey'
      AND con.contype = 'f' AND con.convalidated
      AND con.confrelid = 'public.sales_documents'::pg_catalog.regclass
  ) OR pg_catalog.to_regclass('public.uq_sales_contract_billings_document') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_FK_MISSING';
  END IF;

  IF NOT (SELECT proc.prosecdef FROM pg_catalog.pg_proc proc WHERE proc.oid = due_function)
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc proc
       WHERE proc.oid = due_function AND proc.proconfig @> ARRAY['search_path=pg_catalog']::text[]
     ) THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_FUNCTION_NOT_DEFINER';
  END IF;
  IF (SELECT proc.proacl IS NULL FROM pg_catalog.pg_proc proc WHERE proc.oid = due_function)
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc proc, LATERAL pg_catalog.aclexplode(proc.proacl) acl
       WHERE proc.oid = due_function AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
     ) THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_FUNCTION_PUBLIC';
  END IF;
  IF pg_catalog.has_function_privilege('dz23_app', due_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_FUNCTION_APP';
  END IF;
  IF NOT pg_catalog.has_function_privilege('dz23_scheduler', due_function, 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F2_GERADOR_FUNCTION_SCHEDULER';
  END IF;
END
$f2_gerador_check$;

SET LOCAL search_path TO DEFAULT;
