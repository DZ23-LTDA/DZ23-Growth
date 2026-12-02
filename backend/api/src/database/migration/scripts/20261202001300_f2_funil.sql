-- F2-C7: funil de oportunidades (CRM) ligado ao orçamento. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Não apaga dado.
--
-- 1. crm_pipelines: funis da empresa; um padrão por empresa (criado pelo app na primeira leitura,
--    com as etapas do Kanban de hoje). Nome único (sem diferenciar maiúsculas) entre os ativos.
-- 2. crm_stages: etapas do funil (posição, probabilidade em pontos-base, tipo aberta/ganha/perdida).
-- 3. crm_opportunities: oportunidade com pessoa (opcional: o lead pode ser só um contato), título,
--    valor em numeric(14,2), previsão de fechamento, vendedor, dono ("só os seus"), estado, motivo da
--    perda, orçamento vinculado, posição no Kanban. search_text (busca, F1-G1), legacy_source (E3,
--    deals antigos) e is_demo. Perdida exige motivo (CHECK).
-- 4. crm_stage_history: histórico de etapa e estado, só-inserção (gatilho reject_audit_mutation:
--    nem o dono altera, apaga ou trunca).
-- 5. sales_documents.opportunity_id (C2, sem FK até aqui) passa a ter FK composta para a
--    oportunidade, com índice.
--
-- FK compostas (tenant_id, company_id, ...): etapa, pessoa, vendedor, orçamento e oportunidade nunca
-- de outra empresa; a oportunidade aponta (pipeline_id, stage_id), então a etapa é sempre do mesmo
-- funil.
--
-- Proteções:
--   1. RLS ligado e forçado nas 4 tabelas, políticas <tabela>_app_* pela empresa da transação
--      (sem escopo, nada) e <tabela>_migrator.
--   2. Privilégio mínimo: dz23_app lê, insere e altera por coluna (nunca identidade, empresa,
--      criação nem is_demo); nada apaga (sai por deleted_at); histórico só-inserção. Os demais
--      papéis de execução não alcançam as tabelas.
--
-- lock_timeout curto: CREATE TABLE/INDEX/POLICY e o ALTER TABLE de sales_documents pegam trava
-- rápida; com fila de bloqueio, falha rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202001300_f2_funil.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_funil_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FUNIL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_namespace n ON n.oid = o.opcnamespace
                     WHERE o.opcname = 'gin_trgm_ops' AND n.nspname = 'public') THEN
    RAISE EXCEPTION 'DZ23_F2_FUNIL_DEPENDENCY_MISSING:%', 'busca'
      USING HINT = 'A migração 20261201140000_workspace_search (busca, pg_trgm) precisa estar aplicada.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.reject_audit_mutation()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_FUNIL_DEPENDENCY_MISSING:%', 'reject_audit_mutation'
      USING HINT = 'A migração 20261128110000 (reject_audit_mutation) precisa estar aplicada.';
  END IF;
  IF pg_catalog.to_regclass('public.parties') IS NULL OR pg_catalog.to_regclass('public.salespeople') IS NULL
     OR pg_catalog.to_regclass('public.sales_documents') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_FUNIL_DEPENDENCY_MISSING:%', 'vendas'
      USING HINT = 'As migrações 20261202000400 (pessoas), 000600 (vendedores) e 000700 (documentos de venda) precisam estar aplicadas.';
  END IF;
END
$f2_funil_role$;

-- 1. Funis.
CREATE TABLE public.crm_pipelines (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    is_default boolean DEFAULT false NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT crm_pipelines_pkey PRIMARY KEY (id),
    CONSTRAINT crm_pipelines_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT crm_pipelines_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT crm_pipelines_name_check CHECK (((pg_catalog.char_length(pg_catalog.btrim(name)) >= 1) AND (pg_catalog.char_length(name) <= 120))),
    CONSTRAINT crm_pipelines_position_check CHECK (("position" >= 0)),
    CONSTRAINT crm_pipelines_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE UNIQUE INDEX uq_crm_pipelines_default ON public.crm_pipelines USING btree (tenant_id, company_id) WHERE (is_default AND (deleted_at IS NULL));
CREATE UNIQUE INDEX uq_crm_pipelines_name ON public.crm_pipelines USING btree (tenant_id, company_id, pg_catalog.lower(name)) WHERE (deleted_at IS NULL);

-- 2. Etapas.
CREATE TABLE public.crm_stages (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    pipeline_id uuid NOT NULL,
    name text NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    probability_bp integer DEFAULT 0 NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT crm_stages_pkey PRIMARY KEY (id),
    CONSTRAINT crm_stages_pipeline_id_key UNIQUE (tenant_id, company_id, pipeline_id, id),
    CONSTRAINT crm_stages_pipeline_fkey FOREIGN KEY (tenant_id, company_id, pipeline_id) REFERENCES public.crm_pipelines(tenant_id, company_id, id),
    CONSTRAINT crm_stages_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT crm_stages_kind_check CHECK (kind IN ('aberta', 'ganha', 'perdida')),
    CONSTRAINT crm_stages_probability_check CHECK (((probability_bp >= 0) AND (probability_bp <= 10000))),
    CONSTRAINT crm_stages_name_check CHECK (((pg_catalog.char_length(pg_catalog.btrim(name)) >= 1) AND (pg_catalog.char_length(name) <= 120))),
    CONSTRAINT crm_stages_position_check CHECK (("position" >= 0)),
    CONSTRAINT crm_stages_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_crm_stages_pipeline ON public.crm_stages USING btree (tenant_id, company_id, pipeline_id, "position") WHERE (deleted_at IS NULL);

-- 3. Oportunidades.
CREATE TABLE public.crm_opportunities (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    pipeline_id uuid NOT NULL,
    stage_id uuid NOT NULL,
    party_id uuid,
    contact_name text,
    title text NOT NULL,
    value numeric(14,2) DEFAULT 0 NOT NULL,
    expected_close_date date,
    salesperson_id uuid,
    owner_id text NOT NULL,
    status text DEFAULT 'aberta'::text NOT NULL,
    lost_reason text,
    quote_id uuid,
    "position" integer DEFAULT 0 NOT NULL,
    notes text,
    won_at timestamp with time zone,
    lost_at timestamp with time zone,
    search_text text,
    legacy_source text,
    is_demo boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT crm_opportunities_pkey PRIMARY KEY (id),
    CONSTRAINT crm_opportunities_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT crm_opportunities_stage_fkey FOREIGN KEY (tenant_id, company_id, pipeline_id, stage_id) REFERENCES public.crm_stages(tenant_id, company_id, pipeline_id, id),
    CONSTRAINT crm_opportunities_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT crm_opportunities_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id),
    CONSTRAINT crm_opportunities_quote_fkey FOREIGN KEY (tenant_id, company_id, quote_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT crm_opportunities_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT crm_opportunities_status_check CHECK (status IN ('aberta', 'ganha', 'perdida')),
    CONSTRAINT crm_opportunities_lost_check CHECK ((((status = 'perdida'::text) AND (lost_reason IS NOT NULL) AND (pg_catalog.char_length(lost_reason) >= 1)) OR (status <> 'perdida'::text))),
    CONSTRAINT crm_opportunities_value_check CHECK ((value >= (0)::numeric)),
    CONSTRAINT crm_opportunities_position_check CHECK (("position" >= 0)),
    CONSTRAINT crm_opportunities_text_check CHECK ((((pg_catalog.char_length(pg_catalog.btrim(title)) >= 1) AND (pg_catalog.char_length(title) <= 200)) AND ((contact_name IS NULL) OR (pg_catalog.char_length(contact_name) <= 200)) AND ((lost_reason IS NULL) OR (pg_catalog.char_length(lost_reason) <= 1000)) AND ((notes IS NULL) OR (pg_catalog.char_length(notes) <= 5000)))),
    CONSTRAINT crm_opportunities_owner_check CHECK (((pg_catalog.char_length(owner_id) >= 1) AND (pg_catalog.char_length(owner_id) <= 200))),
    CONSTRAINT crm_opportunities_legacy_source_check CHECK (((legacy_source IS NULL) OR ((pg_catalog.char_length(legacy_source) >= 1) AND (pg_catalog.char_length(legacy_source) <= 100)))),
    CONSTRAINT crm_opportunities_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_crm_opportunities_board ON public.crm_opportunities USING btree (tenant_id, company_id, pipeline_id, stage_id, "position") WHERE (deleted_at IS NULL);
CREATE INDEX idx_crm_opportunities_owner ON public.crm_opportunities USING btree (tenant_id, company_id, owner_id) WHERE (deleted_at IS NULL);
CREATE INDEX idx_crm_opportunities_party ON public.crm_opportunities USING btree (tenant_id, company_id, party_id) WHERE ((party_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX idx_crm_opportunities_quote ON public.crm_opportunities USING btree (tenant_id, company_id, quote_id) WHERE (quote_id IS NOT NULL);
CREATE INDEX idx_crm_opportunities_search_text ON public.crm_opportunities USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);

-- 4. Histórico de etapa e estado (só-inserção).
CREATE TABLE public.crm_stage_history (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    opportunity_id uuid NOT NULL,
    from_stage_id uuid,
    to_stage_id uuid NOT NULL,
    from_status text,
    to_status text NOT NULL,
    reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    CONSTRAINT crm_stage_history_pkey PRIMARY KEY (id),
    CONSTRAINT crm_stage_history_opportunity_fkey FOREIGN KEY (tenant_id, company_id, opportunity_id) REFERENCES public.crm_opportunities(tenant_id, company_id, id),
    CONSTRAINT crm_stage_history_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT crm_stage_history_status_check CHECK (((to_status IN ('aberta', 'ganha', 'perdida')) AND ((from_status IS NULL) OR (from_status IN ('aberta', 'ganha', 'perdida'))))),
    CONSTRAINT crm_stage_history_reason_check CHECK (((reason IS NULL) OR (pg_catalog.char_length(reason) <= 1000))),
    CONSTRAINT crm_stage_history_actor_check CHECK (((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)))
);

CREATE INDEX idx_crm_stage_history_opportunity ON public.crm_stage_history USING btree (tenant_id, company_id, opportunity_id, created_at);
-- Só-inserção de verdade (padrão F0-C4 das tabelas de histórico/evidência): nem o dono altera ou apaga.
CREATE TRIGGER trg_crm_stage_history_append_only BEFORE DELETE OR UPDATE ON public.crm_stage_history FOR EACH ROW EXECUTE FUNCTION dz23_private.reject_audit_mutation();
CREATE TRIGGER trg_crm_stage_history_no_truncate BEFORE TRUNCATE ON public.crm_stage_history FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.reject_audit_mutation();

-- 5. O documento de venda passa a apontar a oportunidade por FK composta (C2 deixou sem FK).
CREATE INDEX idx_sales_documents_opportunity ON public.sales_documents USING btree (tenant_id, company_id, opportunity_id) WHERE (opportunity_id IS NOT NULL);
ALTER TABLE public.sales_documents ADD CONSTRAINT sales_documents_opportunity_fkey FOREIGN KEY (tenant_id, company_id, opportunity_id) REFERENCES public.crm_opportunities(tenant_id, company_id, id);

-- Texto de busca: título, contato e nome/fantasia da pessoa (no momento da gravação).
-- SECURITY DEFINER só para ler a pessoa da MESMA empresa da linha (filtro explícito).
CREATE FUNCTION dz23_private.set_crm_opportunity_search_text() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  party_label text;
BEGIN
  IF NEW.party_id IS NOT NULL THEN
    SELECT pg_catalog.concat_ws(' ', p.name, p.trade_name) INTO party_label
      FROM public.parties p
     WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.party_id;
  END IF;
  NEW.search_text := pg_catalog.left(NULLIF(dz23_private.search_normalize(pg_catalog.concat_ws(' ',
    NEW.title, NEW.contact_name, party_label)), ''), 4000);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.set_crm_opportunity_search_text() FROM PUBLIC;

CREATE TRIGGER trg_crm_opportunities_search_text BEFORE INSERT OR UPDATE ON public.crm_opportunities FOR EACH ROW EXECUTE FUNCTION dz23_private.set_crm_opportunity_search_text();

-- RLS por empresa nas 4 tabelas.
ALTER TABLE public.crm_pipelines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_pipelines FORCE ROW LEVEL SECURITY;
CREATE POLICY crm_pipelines_app_select ON public.crm_pipelines FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_pipelines_app_insert ON public.crm_pipelines FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_pipelines_app_update ON public.crm_pipelines FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_pipelines_migrator ON public.crm_pipelines TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.crm_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_stages FORCE ROW LEVEL SECURITY;
CREATE POLICY crm_stages_app_select ON public.crm_stages FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_stages_app_insert ON public.crm_stages FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_stages_app_update ON public.crm_stages FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_stages_migrator ON public.crm_stages TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.crm_opportunities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_opportunities FORCE ROW LEVEL SECURITY;
CREATE POLICY crm_opportunities_app_select ON public.crm_opportunities FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_opportunities_app_insert ON public.crm_opportunities FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_opportunities_app_update ON public.crm_opportunities FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_opportunities_migrator ON public.crm_opportunities TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.crm_stage_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.crm_stage_history FORCE ROW LEVEL SECURITY;
CREATE POLICY crm_stage_history_app_select ON public.crm_stage_history FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_stage_history_app_insert ON public.crm_stage_history FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY crm_stage_history_migrator ON public.crm_stage_history TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE ao
-- app) antes do GRANT; UPDATE por coluna, nunca nas colunas de identidade, empresa e criação.
REVOKE ALL ON TABLE public.crm_pipelines FROM PUBLIC;
REVOKE ALL ON TABLE public.crm_pipelines FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.crm_pipelines TO dz23_app;
GRANT UPDATE (name, "position", updated_at, updated_by, deleted_at) ON TABLE public.crm_pipelines TO dz23_app;

REVOKE ALL ON TABLE public.crm_stages FROM PUBLIC;
REVOKE ALL ON TABLE public.crm_stages FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.crm_stages TO dz23_app;
GRANT UPDATE (name, "position", probability_bp, updated_at, updated_by, deleted_at) ON TABLE public.crm_stages TO dz23_app;

REVOKE ALL ON TABLE public.crm_opportunities FROM PUBLIC;
REVOKE ALL ON TABLE public.crm_opportunities FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.crm_opportunities TO dz23_app;
GRANT UPDATE (pipeline_id, stage_id, party_id, contact_name, title, value, expected_close_date, salesperson_id, owner_id, status, lost_reason, quote_id, "position", notes, won_at, lost_at, search_text, legacy_source, updated_at, updated_by, deleted_at) ON TABLE public.crm_opportunities TO dz23_app;

REVOKE ALL ON TABLE public.crm_stage_history FROM PUBLIC;
REVOKE ALL ON TABLE public.crm_stage_history FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.crm_stage_history TO dz23_app;

-- Conferência final: RLS forçado, políticas exatas, privilégio efetivo (tabela e coluna) e a FK
-- nova da venda. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_funil_check$
DECLARE
  table_name text;
  expected_policies text[];
  runtime_role text;
  fixed_column text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['crm_pipelines', 'crm_stages', 'crm_opportunities', 'crm_stage_history'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = pg_catalog.to_regclass('public.' || table_name) AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_FUNIL_RLS_MISSING:%', table_name;
    END IF;

    expected_policies := ARRAY[table_name || '_app_select', table_name || '_app_insert', table_name || '_migrator'];
    IF table_name <> 'crm_stage_history' THEN
      expected_policies := expected_policies || (table_name || '_app_update');
    END IF;
    IF (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND p.polname = ANY (expected_policies)
    ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND NOT (p.polname = ANY (expected_policies))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_FUNIL_POLICY_MISSING:%', table_name;
    END IF;

    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'TRUNCATE,REFERENCES,TRIGGER,DELETE,UPDATE')
         OR pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'REFERENCES')
         OR (table_name = 'crm_stage_history' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F2_FUNIL_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
      FOREACH fixed_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'created_at', 'created_by'] LOOP
        IF pg_catalog.has_column_privilege(runtime_role, 'public.' || table_name, fixed_column, 'UPDATE') THEN
          RAISE EXCEPTION 'DZ23_F2_FUNIL_PRIVILEGE:%:%.%', runtime_role, table_name, fixed_column;
        END IF;
      END LOOP;
      IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'SELECT,INSERT,UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F2_FUNIL_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
    END LOOP;

    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'INSERT')
       OR (table_name <> 'crm_stage_history' AND NOT pg_catalog.has_column_privilege('dz23_app', 'public.' || table_name, 'deleted_at', 'UPDATE')) THEN
      RAISE EXCEPTION 'DZ23_F2_FUNIL_APP_ACCESS_MISSING:%', table_name;
    END IF;
  END LOOP;

  IF pg_catalog.has_column_privilege('dz23_app', 'public.crm_opportunities', 'is_demo', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.crm_pipelines', 'is_default', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.crm_stages', 'kind', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.crm_stages', 'pipeline_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_FUNIL_PRIVILEGE:%:%', 'dz23_app', 'coluna fixa';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'sales_documents_opportunity_fkey' AND c.conrelid = pg_catalog.to_regclass('public.sales_documents')
      AND c.confrelid = pg_catalog.to_regclass('public.crm_opportunities') AND c.contype = 'f'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_FUNIL_FK_MISSING:%', 'sales_documents_opportunity_fkey';
  END IF;
END
$f2_funil_check$;

SET LOCAL search_path TO DEFAULT;
