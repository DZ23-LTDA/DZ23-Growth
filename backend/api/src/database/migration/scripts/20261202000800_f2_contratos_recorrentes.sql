-- F2-D1: contratos recorrentes. Migração para a frente; roda na transação do motor, como
-- dz23_migrator. Não altera tabela existente nem apaga dado.
--
-- 1. sales_contracts: contrato (cliente, vendedor, desconto, frequência, dia de vencimento, início,
--    fim sem_fim/ate_data/n_vezes, forma de pagamento, antecedência de geração, uma parcela por
--    cobrança, reajuste por índice ou percentual fixo no mês de aniversário), contagem de
--    cobranças geradas e próxima data, terms (seções e versões do contrato antigo, E3), dono,
--    search_text (gatilho) e legacy_source. Número único por empresa (sequência "contrato", A3).
-- 2. sales_contract_items: itens do catálogo (quantidade numeric(14,4), preço e desconto da linha
--    numeric(14,2)); trocados por inteiro na edição (única tabela em que o app apaga linha).
-- 3. sales_contract_billings: uma cobrança por competência (AAAA-MM) e contrato —
--    UNIQUE (tenant_id, company_id, contract_id, competence): o gerador (D4) rodando duas vezes,
--    ou em paralelo, nunca cria a segunda. sales_document_id SEM FK aqui: a D4 acrescenta a FK
--    para sales_documents (C2 roda em paralelo).
-- 4. sales_contract_adjustments: reajuste proposto/aplicado/recusado/adiado por competência, com o
--    acumulado do índice em numeric(9,6), valor antes/depois, aviso e decisão.
--
-- Dinheiro sempre numeric(14,2) (centavos inteiros só no TypeScript; o plano chama as colunas de
-- amount_cents/before_cents/after_cents, aqui amount/before_amount/after_amount pela regra global).
-- Coluna do índice: index_code (INDEX é palavra-chave do SQL).
--
-- Proteções:
--   1. RLS ligado e forçado nas 4 tabelas, políticas <tabela>_app_* pela empresa da transação
--      (sem escopo, nada) e <tabela>_migrator.
--   2. FKs compostas (tenant_id, company_id, id): pessoa (parties), vendedor (salespeople), item
--      do catálogo e contrato pai são sempre da MESMA empresa; a variação, por
--      (tenant_id, company_id, item_id, id), é sempre DO ITEM da linha.
--   3. Privilégio mínimo: dz23_app lê e insere; UPDATE só nas colunas editáveis (nunca id,
--      empresa, criação, número, contrato pai, competência nem search_text); DELETE só nos itens.
--      Contrato sai por deleted_at; cobrança e reajuste mudam de status (histórico).
--   4. CHECKs com as mesmas regras do TypeScript (recurring-contracts/contracts-validation.ts).
--   5. search_text sempre calculado pelo banco: "contrato", número, nome e fantasia da pessoa e
--      observações, normalizados por dz23_private.search_normalize (F1-G1). Função SECURITY
--      INVOKER: a leitura da pessoa passa pelo RLS da empresa da transação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/POLICY/TRIGGER pegam trava rápida (inclusive a trava das
-- FKs em parties, salespeople e catálogo); com fila de bloqueio, falha rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202000800_f2_contratos_recorrentes.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_contratos_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.parties') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_DEPENDENCY_MISSING:%', 'parties (20261202000400)';
  END IF;
  IF pg_catalog.to_regclass('public.catalog_items') IS NULL OR pg_catalog.to_regclass('public.catalog_item_variants') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_DEPENDENCY_MISSING:%', 'catalog_items (20261202000500)';
  END IF;
  IF pg_catalog.to_regclass('public.salespeople') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_DEPENDENCY_MISSING:%', 'salespeople (20261202000600)';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_namespace n ON n.oid = o.opcnamespace
                     WHERE o.opcname = 'gin_trgm_ops' AND n.nspname = 'public') THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_DEPENDENCY_MISSING:%', 'busca (20261201140000_workspace_search)';
  END IF;
END
$f2_contratos_role$;

-- 1. Contrato.
CREATE TABLE public.sales_contracts (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    number integer NOT NULL,
    party_id uuid NOT NULL,
    salesperson_id uuid,
    status text DEFAULT 'rascunho'::text NOT NULL,
    discount_type text DEFAULT 'valor'::text NOT NULL,
    discount_amount numeric(14,2) DEFAULT 0,
    discount_bp integer,
    billing_frequency text DEFAULT 'mensal'::text NOT NULL,
    billing_day smallint,
    start_date date NOT NULL,
    end_mode text DEFAULT 'sem_fim'::text NOT NULL,
    end_date date,
    end_count integer,
    payment_method text DEFAULT 'a_combinar'::text NOT NULL,
    generate_days_before integer DEFAULT 0 NOT NULL,
    installments_per_billing smallint DEFAULT 1 NOT NULL,
    adjustment_mode text,
    adjustment_index text,
    adjustment_percent_bp integer,
    adjustment_month smallint,
    finance_category_id text,
    cost_center_id text,
    bank_account_id text,
    terms jsonb,
    notes text,
    billings_generated integer DEFAULT 0 NOT NULL,
    next_billing_date date,
    activated_at timestamp with time zone,
    suspended_at timestamp with time zone,
    ended_on date,
    owner_id text NOT NULL,
    search_text text,
    legacy_source text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT sales_contracts_pkey PRIMARY KEY (id),
    CONSTRAINT sales_contracts_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT sales_contracts_number_key UNIQUE (tenant_id, company_id, number),
    CONSTRAINT sales_contracts_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT sales_contracts_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id),
    CONSTRAINT sales_contracts_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_contracts_number_check CHECK ((number >= 1)),
    CONSTRAINT sales_contracts_status_check CHECK (status IN ('rascunho', 'ativo', 'suspenso', 'encerrado')),
    CONSTRAINT sales_contracts_discount_type_check CHECK (discount_type IN ('valor', 'percentual')),
    CONSTRAINT sales_contracts_discount_check CHECK ((((discount_type = 'valor'::text) AND (discount_amount IS NOT NULL) AND (discount_amount >= (0)::numeric) AND (discount_bp IS NULL)) OR ((discount_type = 'percentual'::text) AND (discount_amount IS NULL) AND (discount_bp IS NOT NULL) AND (discount_bp >= 0) AND (discount_bp <= 10000)))),
    CONSTRAINT sales_contracts_frequency_check CHECK (billing_frequency IN ('mensal', 'bimestral', 'trimestral', 'semestral', 'anual')),
    CONSTRAINT sales_contracts_billing_day_check CHECK (((billing_day IS NULL) OR ((billing_day >= 1) AND (billing_day <= 31)))),
    CONSTRAINT sales_contracts_active_day_check CHECK (((status = 'rascunho'::text) OR (billing_day IS NOT NULL))),
    CONSTRAINT sales_contracts_end_mode_check CHECK (end_mode IN ('sem_fim', 'ate_data', 'n_vezes')),
    CONSTRAINT sales_contracts_end_check CHECK ((((end_mode = 'sem_fim'::text) AND (end_date IS NULL) AND (end_count IS NULL)) OR ((end_mode = 'ate_data'::text) AND (end_date IS NOT NULL) AND (end_count IS NULL) AND (end_date >= start_date)) OR ((end_mode = 'n_vezes'::text) AND (end_date IS NULL) AND (end_count IS NOT NULL) AND (end_count >= 1) AND (end_count <= 1000)))),
    CONSTRAINT sales_contracts_payment_method_check CHECK (payment_method IN ('boleto', 'pix', 'cartao_credito', 'cartao_debito', 'dinheiro', 'transferencia', 'a_combinar', 'outro')),
    CONSTRAINT sales_contracts_generate_days_check CHECK (((generate_days_before >= 0) AND (generate_days_before <= 60))),
    CONSTRAINT sales_contracts_installments_check CHECK ((installments_per_billing = 1)),
    CONSTRAINT sales_contracts_adjustment_mode_check CHECK (adjustment_mode IN ('indice', 'percentual_fixo')),
    CONSTRAINT sales_contracts_adjustment_index_check CHECK (adjustment_index IN ('ipca', 'igpm', 'inpc')),
    CONSTRAINT sales_contracts_adjustment_check CHECK ((((adjustment_mode IS NULL) AND (adjustment_index IS NULL) AND (adjustment_percent_bp IS NULL) AND (adjustment_month IS NULL)) OR ((adjustment_mode = 'indice'::text) AND (adjustment_index IS NOT NULL) AND (adjustment_percent_bp IS NULL) AND (adjustment_month >= 1) AND (adjustment_month <= 12)) OR ((adjustment_mode = 'percentual_fixo'::text) AND (adjustment_index IS NULL) AND (adjustment_percent_bp >= 0) AND (adjustment_percent_bp <= 10000) AND (adjustment_month >= 1) AND (adjustment_month <= 12)))),
    CONSTRAINT sales_contracts_billings_generated_check CHECK (((billings_generated >= 0) AND ((end_count IS NULL) OR (billings_generated <= end_count)))),
    CONSTRAINT sales_contracts_terms_check CHECK (((terms IS NULL) OR (pg_catalog.octet_length((terms)::text) <= 1048576))),
    CONSTRAINT sales_contracts_text_check CHECK (((pg_catalog.char_length(pg_catalog.btrim(owner_id)) >= 1) AND (pg_catalog.char_length(owner_id) <= 200) AND (pg_catalog.char_length(COALESCE(notes, ''::text)) <= 10000) AND (pg_catalog.char_length(COALESCE(finance_category_id, ''::text)) <= 200) AND (pg_catalog.char_length(COALESCE(cost_center_id, ''::text)) <= 200) AND (pg_catalog.char_length(COALESCE(bank_account_id, ''::text)) <= 200))),
    CONSTRAINT sales_contracts_legacy_source_check CHECK (((legacy_source IS NULL) OR ((pg_catalog.char_length(legacy_source) >= 1) AND (pg_catalog.char_length(legacy_source) <= 200)))),
    CONSTRAINT sales_contracts_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_sales_contracts_party ON public.sales_contracts USING btree (tenant_id, company_id, party_id) WHERE (deleted_at IS NULL);
CREATE INDEX idx_sales_contracts_due ON public.sales_contracts USING btree (tenant_id, company_id, status, next_billing_date) WHERE (deleted_at IS NULL);
CREATE INDEX idx_sales_contracts_search_text ON public.sales_contracts USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);

-- 2. Itens do contrato (trocados por inteiro na edição).
CREATE TABLE public.sales_contract_items (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contract_id uuid NOT NULL,
    line_number integer NOT NULL,
    item_id uuid NOT NULL,
    variant_id uuid,
    description text NOT NULL,
    quantity numeric(14,4) NOT NULL,
    unit_price numeric(14,2) NOT NULL,
    discount_amount numeric(14,2) DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT sales_contract_items_pkey PRIMARY KEY (id),
    CONSTRAINT sales_contract_items_line_key UNIQUE (tenant_id, company_id, contract_id, line_number),
    CONSTRAINT sales_contract_items_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT sales_contract_items_item_fkey FOREIGN KEY (tenant_id, company_id, item_id) REFERENCES public.catalog_items(tenant_id, company_id, id),
    CONSTRAINT sales_contract_items_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, item_id, id),
    CONSTRAINT sales_contract_items_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_contract_items_line_check CHECK (((line_number >= 1) AND (line_number <= 500))),
    CONSTRAINT sales_contract_items_description_check CHECK (((pg_catalog.char_length(pg_catalog.btrim(description)) >= 1) AND (pg_catalog.char_length(description) <= 500))),
    CONSTRAINT sales_contract_items_quantity_check CHECK ((quantity > (0)::numeric)),
    CONSTRAINT sales_contract_items_amounts_check CHECK (((unit_price >= (0)::numeric) AND (discount_amount >= (0)::numeric))),
    CONSTRAINT sales_contract_items_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_sales_contract_items_item ON public.sales_contract_items USING btree (tenant_id, company_id, item_id);

-- 3. Cobranças por competência (uma por contrato e competência).
CREATE TABLE public.sales_contract_billings (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contract_id uuid NOT NULL,
    competence text NOT NULL,
    due_date date NOT NULL,
    amount numeric(14,2) NOT NULL,
    sales_document_id uuid,
    status text DEFAULT 'gerada'::text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT sales_contract_billings_pkey PRIMARY KEY (id),
    CONSTRAINT sales_contract_billings_competence_key UNIQUE (tenant_id, company_id, contract_id, competence),
    CONSTRAINT sales_contract_billings_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts(tenant_id, company_id, id),
    CONSTRAINT sales_contract_billings_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_contract_billings_competence_check CHECK ((competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'::text)),
    CONSTRAINT sales_contract_billings_amount_check CHECK ((amount >= (0)::numeric)),
    CONSTRAINT sales_contract_billings_status_check CHECK (status IN ('gerada', 'cancelada')),
    CONSTRAINT sales_contract_billings_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_sales_contract_billings_document ON public.sales_contract_billings USING btree (tenant_id, company_id, sales_document_id) WHERE (sales_document_id IS NOT NULL);

-- 4. Reajustes por competência (um por contrato e competência).
CREATE TABLE public.sales_contract_adjustments (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    contract_id uuid NOT NULL,
    competence text NOT NULL,
    mode text NOT NULL,
    index_code text,
    accumulated_percent numeric(9,6),
    before_amount numeric(14,2) NOT NULL,
    after_amount numeric(14,2),
    status text DEFAULT 'proposto'::text NOT NULL,
    notified_at timestamp with time zone,
    decided_by text,
    decided_at timestamp with time zone,
    note text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT sales_contract_adjustments_pkey PRIMARY KEY (id),
    CONSTRAINT sales_contract_adjustments_competence_key UNIQUE (tenant_id, company_id, contract_id, competence),
    CONSTRAINT sales_contract_adjustments_contract_fkey FOREIGN KEY (tenant_id, company_id, contract_id) REFERENCES public.sales_contracts(tenant_id, company_id, id),
    CONSTRAINT sales_contract_adjustments_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_contract_adjustments_competence_check CHECK ((competence ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'::text)),
    CONSTRAINT sales_contract_adjustments_mode_check CHECK (mode IN ('indice', 'percentual_fixo')),
    CONSTRAINT sales_contract_adjustments_index_check CHECK (index_code IN ('ipca', 'igpm', 'inpc')),
    CONSTRAINT sales_contract_adjustments_index_mode_check CHECK ((((mode = 'indice'::text) AND (index_code IS NOT NULL)) OR ((mode = 'percentual_fixo'::text) AND (index_code IS NULL)))),
    CONSTRAINT sales_contract_adjustments_status_check CHECK (status IN ('proposto', 'aplicado', 'recusado', 'adiado')),
    CONSTRAINT sales_contract_adjustments_amounts_check CHECK (((before_amount >= (0)::numeric) AND ((after_amount IS NULL) OR (after_amount >= (0)::numeric)) AND ((accumulated_percent IS NULL) OR (accumulated_percent > ('-100'::integer)::numeric)))),
    CONSTRAINT sales_contract_adjustments_decision_check CHECK (((status <> ALL (ARRAY['proposto'::text, 'aplicado'::text])) OR ((accumulated_percent IS NOT NULL) AND (after_amount IS NOT NULL)))),
    CONSTRAINT sales_contract_adjustments_text_check CHECK ((((decided_by IS NULL) OR ((pg_catalog.char_length(decided_by) >= 1) AND (pg_catalog.char_length(decided_by) <= 200))) AND (pg_catalog.char_length(COALESCE(note, ''::text)) <= 1000))),
    CONSTRAINT sales_contract_adjustments_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

-- 5. search_text do contrato: "contrato", número, pessoa e observações (corte em 4000).
CREATE FUNCTION dz23_private.set_sales_contract_search_text() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $search$
DECLARE
  party_name text;
  party_trade_name text;
BEGIN
  SELECT p.name, p.trade_name INTO party_name, party_trade_name
    FROM public.parties p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.party_id;
  NEW.search_text := pg_catalog.left(NULLIF(dz23_private.search_normalize(pg_catalog.concat_ws(' ',
    'contrato', NEW.number::text, party_name, party_trade_name, NEW.notes)), ''), 4000);
  RETURN NEW;
END;
$search$;
REVOKE ALL ON FUNCTION dz23_private.set_sales_contract_search_text() FROM PUBLIC;

CREATE TRIGGER trg_sales_contracts_search_text BEFORE INSERT OR UPDATE ON public.sales_contracts FOR EACH ROW EXECUTE FUNCTION dz23_private.set_sales_contract_search_text();

-- RLS por empresa nas 4 tabelas.
ALTER TABLE public.sales_contracts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_contracts FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_contracts_app_select ON public.sales_contracts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contracts_app_insert ON public.sales_contracts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contracts_app_update ON public.sales_contracts FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contracts_migrator ON public.sales_contracts TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.sales_contract_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_contract_items FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_contract_items_app_select ON public.sales_contract_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_items_app_insert ON public.sales_contract_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_items_app_update ON public.sales_contract_items FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_items_app_delete ON public.sales_contract_items FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_items_migrator ON public.sales_contract_items TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.sales_contract_billings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_contract_billings FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_contract_billings_app_select ON public.sales_contract_billings FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_billings_app_insert ON public.sales_contract_billings FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_billings_app_update ON public.sales_contract_billings FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_billings_migrator ON public.sales_contract_billings TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.sales_contract_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_contract_adjustments FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_contract_adjustments_app_select ON public.sales_contract_adjustments FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_adjustments_app_insert ON public.sales_contract_adjustments FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_adjustments_app_update ON public.sales_contract_adjustments FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_contract_adjustments_migrator ON public.sales_contract_adjustments TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE ao app)
-- antes do GRANT; UPDATE por coluna, nunca nas colunas de identidade, criação, número, contrato
-- pai, competência e search_text.
REVOKE ALL ON TABLE public.sales_contracts FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_contracts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sales_contracts TO dz23_app;
GRANT UPDATE (party_id, salesperson_id, status, discount_type, discount_amount, discount_bp, billing_frequency, billing_day, start_date, end_mode, end_date, end_count, payment_method, generate_days_before, installments_per_billing, adjustment_mode, adjustment_index, adjustment_percent_bp, adjustment_month, finance_category_id, cost_center_id, bank_account_id, terms, notes, billings_generated, next_billing_date, activated_at, suspended_at, ended_on, owner_id, legacy_source, updated_at, updated_by, deleted_at) ON TABLE public.sales_contracts TO dz23_app;

REVOKE ALL ON TABLE public.sales_contract_items FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_contract_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, DELETE ON TABLE public.sales_contract_items TO dz23_app;
GRANT UPDATE (line_number, description, quantity, unit_price, discount_amount, updated_at, updated_by) ON TABLE public.sales_contract_items TO dz23_app;

REVOKE ALL ON TABLE public.sales_contract_billings FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_contract_billings FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sales_contract_billings TO dz23_app;
GRANT UPDATE (sales_document_id, status, updated_at, updated_by) ON TABLE public.sales_contract_billings TO dz23_app;

REVOKE ALL ON TABLE public.sales_contract_adjustments FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_contract_adjustments FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sales_contract_adjustments TO dz23_app;
GRANT UPDATE (accumulated_percent, after_amount, status, notified_at, decided_by, decided_at, note, updated_at, updated_by) ON TABLE public.sales_contract_adjustments TO dz23_app;

-- Conferência final: RLS forçado, políticas exatas, privilégio efetivo (tabela e coluna), gatilho
-- ligado e função sem EXECUTE para PUBLIC. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_contratos_check$
DECLARE
  table_name text;
  expected_policies text[];
  runtime_role text;
  fixed_column text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['sales_contracts', 'sales_contract_items', 'sales_contract_billings', 'sales_contract_adjustments'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = pg_catalog.to_regclass('public.' || table_name) AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_CONTRATOS_RLS_MISSING:%', table_name;
    END IF;

    expected_policies := ARRAY[table_name || '_app_select', table_name || '_app_insert', table_name || '_app_update', table_name || '_migrator'];
    IF table_name = 'sales_contract_items' THEN
      expected_policies := expected_policies || (table_name || '_app_delete');
    END IF;
    IF (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND p.polname = ANY (expected_policies)
    ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND NOT (p.polname = ANY (expected_policies))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_CONTRATOS_POLICY_MISSING:%', table_name;
    END IF;

    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'TRUNCATE,REFERENCES,TRIGGER')
         OR pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'REFERENCES')
         OR pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'UPDATE')
         OR (table_name <> 'sales_contract_items' AND pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'DELETE')) THEN
        RAISE EXCEPTION 'DZ23_F2_CONTRATOS_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
      FOREACH fixed_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'created_at', 'created_by'] LOOP
        IF pg_catalog.has_column_privilege(runtime_role, 'public.' || table_name, fixed_column, 'UPDATE') THEN
          RAISE EXCEPTION 'DZ23_F2_CONTRATOS_PRIVILEGE:%:%', runtime_role, table_name || '.' || fixed_column;
        END IF;
      END LOOP;
      IF runtime_role <> 'dz23_app' AND (
        pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'SELECT,INSERT,UPDATE')
        OR pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'DELETE')
      ) THEN
        RAISE EXCEPTION 'DZ23_F2_CONTRATOS_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
    END LOOP;

    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'INSERT')
       OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.' || table_name, 'updated_at', 'UPDATE')
       OR (table_name = 'sales_contract_items' AND NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'DELETE')) THEN
      RAISE EXCEPTION 'DZ23_F2_CONTRATOS_APP_ACCESS_MISSING:%', table_name;
    END IF;
  END LOOP;

  -- Colunas que nunca mudam pelo app além das de identidade.
  IF pg_catalog.has_column_privilege('dz23_app', 'public.sales_contracts', 'number', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.sales_contracts', 'search_text', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.sales_contract_items', 'contract_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.sales_contract_billings', 'contract_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.sales_contract_billings', 'competence', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.sales_contract_adjustments', 'contract_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.sales_contract_adjustments', 'competence', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_PRIVILEGE:%:%', 'dz23_app', 'coluna fixa';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
    WHERE t.tgrelid = 'public.sales_contracts'::pg_catalog.regclass AND NOT t.tgisinternal AND t.tgenabled <> 'D'
      AND t.tgname = 'trg_sales_contracts_search_text'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_TRIGGER_MISSING';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid = 'dz23_private.set_sales_contract_search_text()'::pg_catalog.regprocedure
      AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CONTRATOS_FUNCTION_PUBLIC';
  END IF;
END
$f2_contratos_check$;

SET LOCAL search_path TO DEFAULT;
