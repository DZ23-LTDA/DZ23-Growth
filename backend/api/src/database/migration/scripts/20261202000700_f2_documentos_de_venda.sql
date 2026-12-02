-- F2-C2: documentos de venda (orçamento, pedido e venda). Migração para a frente; roda na transação
-- do motor, como dz23_migrator. Não altera tabela existente nem apaga dado.
--
-- 1. sales_documents: cabeçalho (tipo, número sem buraco por empresa e tipo, estado, pessoa,
--    vendedor, tabela de preço, datas, desconto, frete, totais, origem). Dinheiro em numeric(14,2);
--    desconto percentual em pontos-base. search_text (busca, F1-G1), legacy_source (E3), is_demo.
-- 2. sales_document_items: linhas (item e variação do catálogo, quantidade numeric(14,4), preço,
--    desconto da linha, custo, total da linha e a parte rateada do desconto do cabeçalho).
-- 3. sales_document_installments: parcelas (número, vencimento, valor, forma de pagamento).
-- 4. sales_document_events: histórico de estado, só inserção (de → para, motivo, quem).
-- 5. sales_settings: configurações de venda por empresa (PK tenant_id, company_id).
--
-- Totais e rateio: backend/api/src/sales/sales-totals.ts. Estados e transições:
-- backend/shared/src/sales.ts (a mesma tabela está em dz23_private.sales_transition_allowed e no
-- CHECK de status; o teste estático confere a igualdade).
--
-- Proteções:
--   1. RLS ligado e forçado nas 5 tabelas; políticas <tabela>_app_* pela empresa da transação (sem
--      escopo, nada) e <tabela>_migrator.
--   2. Privilégio mínimo: o app não apaga documento (sem DELETE; sai por estado ou deleted_at) nem
--      evento (só inserção); apaga e regrava linhas e parcelas só enquanto o documento é editável;
--      UPDATE só nas colunas editáveis (nunca id, tenant_id, company_id, kind, number, origem,
--      created_*). Os demais papéis de execução não alcançam as tabelas.
--   3. Chaves: número único por (empresa, tipo); uma conversão ativa por (origem, tipo) — único
--      parcial que ignora o documento cancelado; FKs compostas (tenant_id, company_id, id) para
--      pessoa, item, variação, vendedor, tabela de preço e documento de origem: nunca outra empresa.
--   4. Gatilhos: transição de estado só pela tabela; documento travado (fora de rascunho/enviado/
--      aprovado no orçamento e de aberto no pedido; venda sempre) só muda estado, observações e
--      vendedor; linhas e parcelas de documento travado não entram, não mudam nem saem; na confirmação da
--      transação (gatilho adiado) soma das linhas = itens, soma do rateio = desconto, total =
--      itens − desconto + frete + outros e soma das parcelas = total.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida; com fila de bloqueio, falha
-- rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202000700_f2_documentos_de_venda.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_vendas_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_VENDAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_namespace n ON n.oid = o.opcnamespace
                     WHERE o.opcname = 'gin_trgm_ops' AND n.nspname = 'public') THEN
    RAISE EXCEPTION 'DZ23_F2_VENDAS_DEPENDENCY_MISSING:busca'
      USING HINT = 'A migração 20261201140000_workspace_search (busca, pg_trgm) precisa estar aplicada.';
  END IF;
  IF pg_catalog.to_regclass('public.parties') IS NULL OR pg_catalog.to_regclass('public.catalog_items') IS NULL
     OR pg_catalog.to_regclass('public.catalog_item_variants') IS NULL OR pg_catalog.to_regclass('public.salespeople') IS NULL
     OR pg_catalog.to_regclass('public.price_lists') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_VENDAS_DEPENDENCY_MISSING:cadastros'
      USING HINT = 'As migrações 20261202000400 (pessoas), 000500 (catálogo) e 000600 (preços) precisam estar aplicadas.';
  END IF;
END
$f2_vendas_role$;

-- 1. Cabeçalho do documento.
CREATE TABLE public.sales_documents (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    kind text NOT NULL,
    number bigint NOT NULL,
    status text NOT NULL,
    party_id uuid NOT NULL,
    salesperson_id uuid,
    price_list_id uuid,
    issue_date date NOT NULL,
    valid_until date,
    delivery_date date,
    finance_category_id text,
    cost_center_id text,
    bank_account_id text,
    discount_type text DEFAULT 'valor'::text NOT NULL,
    discount_percent_bp integer,
    items_total numeric(14,2) NOT NULL,
    discount numeric(14,2) DEFAULT 0 NOT NULL,
    freight numeric(14,2) DEFAULT 0 NOT NULL,
    other_costs numeric(14,2) DEFAULT 0 NOT NULL,
    total numeric(14,2) NOT NULL,
    notes text,
    internal_notes text,
    fiscal_notes text,
    fiscal_operation_nature text,
    origin text DEFAULT 'manual'::text NOT NULL,
    source_document_id uuid,
    opportunity_id uuid,
    contract_id uuid,
    owner_id text NOT NULL,
    approved_discount_by text,
    is_demo boolean DEFAULT false NOT NULL,
    legacy_source text,
    search_text text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT sales_documents_pkey PRIMARY KEY (id),
    CONSTRAINT sales_documents_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT sales_documents_number_key UNIQUE (tenant_id, company_id, kind, number),
    CONSTRAINT sales_documents_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT sales_documents_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id),
    CONSTRAINT sales_documents_price_list_fkey FOREIGN KEY (tenant_id, company_id, price_list_id) REFERENCES public.price_lists(tenant_id, company_id, id),
    CONSTRAINT sales_documents_source_fkey FOREIGN KEY (tenant_id, company_id, source_document_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT sales_documents_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_documents_kind_check CHECK (kind IN ('orcamento', 'pedido', 'venda')),
    CONSTRAINT sales_documents_status_check CHECK ((((kind = 'orcamento'::text) AND (status IN ('rascunho', 'enviado', 'aprovado', 'recusado', 'expirado', 'convertido'))) OR ((kind = 'pedido'::text) AND (status IN ('aberto', 'faturado', 'cancelado'))) OR ((kind = 'venda'::text) AND (status IN ('confirmada', 'cancelada'))))),
    CONSTRAINT sales_documents_number_check CHECK (number > 0),
    CONSTRAINT sales_documents_origin_check CHECK (origin IN ('manual', 'pdv', 'contrato', 'funil', 'importacao')),
    CONSTRAINT sales_documents_discount_type_check CHECK (discount_type IN ('valor', 'percentual')),
    CONSTRAINT sales_documents_discount_percent_check CHECK ((((discount_type = 'percentual'::text) AND (discount_percent_bp IS NOT NULL) AND (discount_percent_bp >= 0) AND (discount_percent_bp <= 10000)) OR ((discount_type = 'valor'::text) AND (discount_percent_bp IS NULL)))),
    CONSTRAINT sales_documents_amounts_check CHECK (((items_total >= (0)::numeric) AND (discount >= (0)::numeric) AND (discount <= items_total) AND (freight >= (0)::numeric) AND (other_costs >= (0)::numeric))),
    CONSTRAINT sales_documents_total_check CHECK ((total = (((items_total - discount) + freight) + other_costs))),
    CONSTRAINT sales_documents_dates_check CHECK (((valid_until IS NULL) OR (valid_until >= issue_date))),
    CONSTRAINT sales_documents_source_self_check CHECK (((source_document_id IS NULL) OR (source_document_id <> id))),
    CONSTRAINT sales_documents_reference_check CHECK ((((finance_category_id IS NULL) OR ((pg_catalog.char_length(finance_category_id) >= 1) AND (pg_catalog.char_length(finance_category_id) <= 200))) AND ((cost_center_id IS NULL) OR ((pg_catalog.char_length(cost_center_id) >= 1) AND (pg_catalog.char_length(cost_center_id) <= 200))) AND ((bank_account_id IS NULL) OR ((pg_catalog.char_length(bank_account_id) >= 1) AND (pg_catalog.char_length(bank_account_id) <= 200))) AND ((pg_catalog.char_length(owner_id) >= 1) AND (pg_catalog.char_length(owner_id) <= 200)) AND ((approved_discount_by IS NULL) OR ((pg_catalog.char_length(approved_discount_by) >= 1) AND (pg_catalog.char_length(approved_discount_by) <= 200))))),
    CONSTRAINT sales_documents_text_check CHECK ((((notes IS NULL) OR (pg_catalog.char_length(notes) <= 5000)) AND ((internal_notes IS NULL) OR (pg_catalog.char_length(internal_notes) <= 5000)) AND ((fiscal_notes IS NULL) OR (pg_catalog.char_length(fiscal_notes) <= 5000)) AND ((fiscal_operation_nature IS NULL) OR (pg_catalog.char_length(fiscal_operation_nature) <= 200)))),
    CONSTRAINT sales_documents_legacy_source_check CHECK (((legacy_source IS NULL) OR ((pg_catalog.char_length(legacy_source) >= 1) AND (pg_catalog.char_length(legacy_source) <= 100)))),
    CONSTRAINT sales_documents_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

-- Uma conversão ativa por origem e tipo (orçamento → pedido, orçamento → venda, pedido → venda):
-- converter duas vezes não cria dois documentos; o cancelado libera a origem.
CREATE UNIQUE INDEX uq_sales_documents_source ON public.sales_documents USING btree (tenant_id, company_id, source_document_id, kind) WHERE ((source_document_id IS NOT NULL) AND (status <> ALL (ARRAY['cancelada'::text, 'cancelado'::text])));
CREATE INDEX idx_sales_documents_list ON public.sales_documents USING btree (tenant_id, company_id, kind, issue_date DESC, number DESC) WHERE (deleted_at IS NULL);
CREATE INDEX idx_sales_documents_party ON public.sales_documents USING btree (tenant_id, company_id, party_id) WHERE (deleted_at IS NULL);
CREATE INDEX idx_sales_documents_owner ON public.sales_documents USING btree (tenant_id, company_id, owner_id) WHERE (deleted_at IS NULL);
CREATE INDEX idx_sales_documents_salesperson ON public.sales_documents USING btree (tenant_id, company_id, salesperson_id) WHERE ((salesperson_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX idx_sales_documents_search_text ON public.sales_documents USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);

-- 2. Linhas do documento.
CREATE TABLE public.sales_document_items (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    document_id uuid NOT NULL,
    "position" integer NOT NULL,
    item_id uuid NOT NULL,
    variant_id uuid,
    description text NOT NULL,
    quantity numeric(14,4) NOT NULL,
    unit_price numeric(14,2) NOT NULL,
    discount numeric(14,2) DEFAULT 0 NOT NULL,
    cost numeric(14,2),
    line_total numeric(14,2) NOT NULL,
    allocated_discount numeric(14,2) DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT sales_document_items_pkey PRIMARY KEY (id),
    CONSTRAINT sales_document_items_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT sales_document_items_item_fkey FOREIGN KEY (tenant_id, company_id, item_id) REFERENCES public.catalog_items(tenant_id, company_id, id),
    CONSTRAINT sales_document_items_variant_fkey FOREIGN KEY (tenant_id, company_id, variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, id),
    CONSTRAINT sales_document_items_position_key UNIQUE (tenant_id, company_id, document_id, "position"),
    CONSTRAINT sales_document_items_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_document_items_position_check CHECK ((("position" >= 1) AND ("position" <= 1000))),
    CONSTRAINT sales_document_items_description_check CHECK (((pg_catalog.char_length(pg_catalog.btrim(description)) >= 1) AND (pg_catalog.char_length(description) <= 500))),
    CONSTRAINT sales_document_items_amounts_check CHECK (((quantity > (0)::numeric) AND (unit_price >= (0)::numeric) AND (discount >= (0)::numeric) AND ((cost IS NULL) OR (cost >= (0)::numeric)) AND (line_total >= (0)::numeric) AND (allocated_discount >= (0)::numeric) AND (allocated_discount <= line_total))),
    CONSTRAINT sales_document_items_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_sales_document_items_item ON public.sales_document_items USING btree (tenant_id, company_id, item_id);

-- 3. Parcelas.
CREATE TABLE public.sales_document_installments (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    document_id uuid NOT NULL,
    number integer NOT NULL,
    due_date date NOT NULL,
    amount numeric(14,2) NOT NULL,
    method text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT sales_document_installments_pkey PRIMARY KEY (id),
    CONSTRAINT sales_document_installments_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT sales_document_installments_number_key UNIQUE (tenant_id, company_id, document_id, number),
    CONSTRAINT sales_document_installments_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_document_installments_number_check CHECK (((number >= 1) AND (number <= 120))),
    CONSTRAINT sales_document_installments_amount_check CHECK ((amount >= (0)::numeric)),
    CONSTRAINT sales_document_installments_method_check CHECK (method IN ('boleto', 'pix', 'cartao_credito', 'cartao_debito', 'dinheiro', 'transferencia', 'a_combinar', 'outro')),
    CONSTRAINT sales_document_installments_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

-- 4. Histórico de estado (só inserção).
CREATE TABLE public.sales_document_events (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    document_id uuid NOT NULL,
    from_status text,
    to_status text NOT NULL,
    reason text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT sales_document_events_pkey PRIMARY KEY (id),
    CONSTRAINT sales_document_events_document_fkey FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.sales_documents(tenant_id, company_id, id),
    CONSTRAINT sales_document_events_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_document_events_status_check CHECK ((((from_status IS NULL) OR (pg_catalog.char_length(from_status) <= 40)) AND (pg_catalog.char_length(to_status) >= 1) AND (pg_catalog.char_length(to_status) <= 40))),
    CONSTRAINT sales_document_events_reason_check CHECK (((reason IS NULL) OR (pg_catalog.char_length(reason) <= 1000))),
    CONSTRAINT sales_document_events_actor_check CHECK ((((pg_catalog.char_length(created_by) >= 1) AND (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_sales_document_events_document ON public.sales_document_events USING btree (tenant_id, company_id, document_id, created_at);

-- 5. Configurações de venda (uma linha por empresa; sem linha = padrão do código).
CREATE TABLE public.sales_settings (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    max_discount_bp integer DEFAULT 10000 NOT NULL,
    default_validity_days integer DEFAULT 30 NOT NULL,
    default_installments integer DEFAULT 1 NOT NULL,
    default_interval_days integer DEFAULT 30 NOT NULL,
    quote_footer text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT sales_settings_pkey PRIMARY KEY (tenant_id, company_id),
    CONSTRAINT sales_settings_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT sales_settings_values_check CHECK (((max_discount_bp >= 0) AND (max_discount_bp <= 10000) AND (default_validity_days >= 1) AND (default_validity_days <= 3650) AND (default_installments >= 1) AND (default_installments <= 120) AND (default_interval_days >= 0) AND (default_interval_days <= 365))),
    CONSTRAINT sales_settings_footer_check CHECK (((quote_footer IS NULL) OR (pg_catalog.char_length(quote_footer) <= 2000))),
    CONSTRAINT sales_settings_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

-- Transições de estado permitidas (de → para). Mesma tabela de SALES_TRANSITIONS
-- (backend/shared/src/sales.ts); o teste estático confere.
CREATE FUNCTION dz23_private.sales_transition_allowed(doc_kind text, from_status text, to_status text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT (doc_kind, from_status, to_status) IN (VALUES
    ('orcamento', 'rascunho', 'enviado'),
    ('orcamento', 'rascunho', 'aprovado'),
    ('orcamento', 'rascunho', 'expirado'),
    ('orcamento', 'rascunho', 'convertido'),
    ('orcamento', 'enviado', 'rascunho'),
    ('orcamento', 'enviado', 'aprovado'),
    ('orcamento', 'enviado', 'recusado'),
    ('orcamento', 'enviado', 'expirado'),
    ('orcamento', 'enviado', 'convertido'),
    ('orcamento', 'aprovado', 'recusado'),
    ('orcamento', 'aprovado', 'expirado'),
    ('orcamento', 'aprovado', 'convertido'),
    ('orcamento', 'recusado', 'rascunho'),
    ('orcamento', 'expirado', 'rascunho'),
    ('pedido', 'aberto', 'faturado'),
    ('pedido', 'aberto', 'cancelado'),
    ('venda', 'confirmada', 'cancelada'))
$$;
REVOKE ALL ON FUNCTION dz23_private.sales_transition_allowed(text, text, text) FROM PUBLIC;

-- Estados em que o documento ainda é editável. Mesma lista de SALES_EDITABLE_STATUSES.
CREATE FUNCTION dz23_private.sales_document_editable(doc_kind text, doc_status text) RETURNS boolean
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT (doc_kind, doc_status) IN (VALUES
    ('orcamento', 'rascunho'),
    ('orcamento', 'enviado'),
    ('orcamento', 'aprovado'),
    ('pedido', 'aberto'))
$$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_editable(text, text) FROM PUBLIC;

-- Texto de busca: tipo, número, nome e fantasia da pessoa (no momento da gravação) e observações.
-- SECURITY DEFINER só para ler a pessoa da MESMA empresa da linha (filtro explícito).
CREATE FUNCTION dz23_private.set_sales_document_search_text() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  party_label text;
BEGIN
  SELECT pg_catalog.concat_ws(' ', p.name, p.trade_name) INTO party_label
    FROM public.parties p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = NEW.company_id AND p.id = NEW.party_id;
  NEW.search_text := pg_catalog.left(NULLIF(dz23_private.search_normalize(pg_catalog.concat_ws(' ',
    CASE NEW.kind WHEN 'orcamento' THEN 'orçamento' WHEN 'pedido' THEN 'pedido' ELSE 'venda' END,
    NEW.number::text, party_label, NEW.notes)), ''), 4000);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.set_sales_document_search_text() FROM PUBLIC;

-- Guarda do cabeçalho: chave imutável, transição só pela tabela e documento travado só muda estado,
-- observações e vendedor.
CREATE FUNCTION dz23_private.sales_document_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.source_document_id IS DISTINCT FROM OLD.source_document_id
     OR NEW.is_demo IS DISTINCT FROM OLD.is_demo
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'SALES_DOCUMENT_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Id, empresa, tipo, número, origem e dados de criação de um documento de venda não mudam.';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
     AND NOT dz23_private.sales_transition_allowed(OLD.kind, OLD.status, NEW.status) THEN
    RAISE EXCEPTION 'SALES_TRANSITION_INVALID' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('%s: %s → %s não é permitido.', OLD.kind, OLD.status, NEW.status);
  END IF;
  IF NOT dz23_private.sales_document_editable(OLD.kind, OLD.status)
     AND (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'notes', 'internal_notes', 'salesperson_id', 'updated_at', 'updated_by', 'search_text'])
         IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'notes', 'internal_notes', 'salesperson_id', 'updated_at', 'updated_by', 'search_text']) THEN
    RAISE EXCEPTION 'SALE_LOCKED' USING ERRCODE = '42501',
      DETAIL = 'Documento travado: só mudam estado, observações e vendedor.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;

-- Guarda das linhas e parcelas: documento travado não ganha, não perde nem muda linha/parcela. A
-- exceção é o documento criado na MESMA transação (created_at = início da transação): a venda nasce
-- confirmada e as linhas entram logo depois do cabeçalho.
CREATE FUNCTION dz23_private.sales_document_child_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  target jsonb;
  locked boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id OR NEW.document_id IS DISTINCT FROM OLD.document_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by) THEN
    RAISE EXCEPTION 'SALES_DOCUMENT_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Linha e parcela não mudam de documento nem de empresa.';
  END IF;
  IF TG_OP = 'INSERT' THEN
    target := pg_catalog.to_jsonb(NEW);
  ELSE
    target := pg_catalog.to_jsonb(OLD);
  END IF;
  SELECT NOT dz23_private.sales_document_editable(d.kind, d.status)
         AND (TG_OP <> 'INSERT' OR d.created_at <> pg_catalog.now()) INTO locked
    FROM public.sales_documents d
   WHERE d.tenant_id = target->>'tenant_id' AND d.company_id = target->>'company_id'
     AND d.id = (target->>'document_id')::uuid;
  IF locked THEN
    RAISE EXCEPTION 'SALE_LOCKED' USING ERRCODE = '42501',
      DETAIL = 'Documento travado: linhas e parcelas não mudam.';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW.updated_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_child_guard() FROM PUBLIC;

-- Conferência dos números na confirmação da transação (gatilho adiado): cada gravação no documento,
-- nas linhas ou nas parcelas confere o documento inteiro.
CREATE FUNCTION dz23_private.sales_document_reconcile() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $check$
DECLARE
  row_data jsonb;
  doc record;
  item_count bigint;
  items_sum numeric;
  allocated_sum numeric;
  installment_count bigint;
  installment_sum numeric;
BEGIN
  row_data := pg_catalog.to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  SELECT d.id, d.tenant_id, d.company_id, d.items_total, d.discount, d.total INTO doc
    FROM public.sales_documents d
   WHERE d.tenant_id = row_data->>'tenant_id' AND d.company_id = row_data->>'company_id'
     AND d.id = (CASE WHEN TG_TABLE_NAME = 'sales_documents' THEN row_data->>'id' ELSE row_data->>'document_id' END)::uuid;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT pg_catalog.count(*), COALESCE(pg_catalog.sum(i.line_total), 0), COALESCE(pg_catalog.sum(i.allocated_discount), 0)
    INTO item_count, items_sum, allocated_sum
    FROM public.sales_document_items i
   WHERE i.tenant_id = doc.tenant_id AND i.company_id = doc.company_id AND i.document_id = doc.id;
  SELECT pg_catalog.count(*), COALESCE(pg_catalog.sum(p.amount), 0)
    INTO installment_count, installment_sum
    FROM public.sales_document_installments p
   WHERE p.tenant_id = doc.tenant_id AND p.company_id = doc.company_id AND p.document_id = doc.id;
  IF item_count = 0 OR items_sum <> doc.items_total OR allocated_sum <> doc.discount
     OR (installment_count > 0 AND installment_sum <> doc.total) THEN
    RAISE EXCEPTION 'SALES_TOTALS_MISMATCH' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('Documento %s: linhas %s/%s, desconto %s/%s, parcelas %s/%s.',
        doc.id, items_sum, doc.items_total, allocated_sum, doc.discount, installment_sum, doc.total);
  END IF;
  RETURN NULL;
END;
$check$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_reconcile() FROM PUBLIC;

CREATE TRIGGER trg_sales_documents_guard BEFORE UPDATE ON public.sales_documents FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_document_guard();
CREATE TRIGGER trg_sales_documents_search_text BEFORE INSERT OR UPDATE ON public.sales_documents FOR EACH ROW EXECUTE FUNCTION dz23_private.set_sales_document_search_text();
CREATE TRIGGER trg_sales_document_items_guard BEFORE INSERT OR UPDATE OR DELETE ON public.sales_document_items FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_document_child_guard();
CREATE TRIGGER trg_sales_document_installments_guard BEFORE INSERT OR UPDATE OR DELETE ON public.sales_document_installments FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_document_child_guard();
CREATE CONSTRAINT TRIGGER trg_sales_documents_reconcile AFTER INSERT OR UPDATE ON public.sales_documents DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_document_reconcile();
CREATE CONSTRAINT TRIGGER trg_sales_document_items_reconcile AFTER INSERT OR UPDATE OR DELETE ON public.sales_document_items DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_document_reconcile();
CREATE CONSTRAINT TRIGGER trg_sales_document_installments_reconcile AFTER INSERT OR UPDATE OR DELETE ON public.sales_document_installments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.sales_document_reconcile();

-- RLS por empresa nas 5 tabelas.
ALTER TABLE public.sales_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_documents_app_select ON public.sales_documents FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_documents_app_insert ON public.sales_documents FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_documents_app_update ON public.sales_documents FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_documents_migrator ON public.sales_documents TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.sales_document_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_document_items FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_document_items_app_select ON public.sales_document_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_document_items_app_insert ON public.sales_document_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_document_items_app_update ON public.sales_document_items FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_document_items_app_delete ON public.sales_document_items FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_document_items_migrator ON public.sales_document_items TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.sales_document_installments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_document_installments FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_document_installments_app_select ON public.sales_document_installments FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_document_installments_app_insert ON public.sales_document_installments FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_document_installments_app_update ON public.sales_document_installments FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_document_installments_app_delete ON public.sales_document_installments FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_document_installments_migrator ON public.sales_document_installments TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.sales_document_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_document_events FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_document_events_app_select ON public.sales_document_events FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_document_events_app_insert ON public.sales_document_events FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_document_events_migrator ON public.sales_document_events TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.sales_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY sales_settings_app_select ON public.sales_settings FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_settings_app_insert ON public.sales_settings FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_settings_app_update ON public.sales_settings FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY sales_settings_migrator ON public.sales_settings TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE ao app)
-- antes do GRANT; UPDATE por coluna, nunca nas colunas de identidade, de chave e de criação.
REVOKE ALL ON TABLE public.sales_documents FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_documents FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sales_documents TO dz23_app;
GRANT UPDATE (status, party_id, salesperson_id, price_list_id, issue_date, valid_until, delivery_date, finance_category_id, cost_center_id, bank_account_id, discount_type, discount_percent_bp, items_total, discount, freight, other_costs, total, notes, internal_notes, fiscal_notes, fiscal_operation_nature, opportunity_id, contract_id, owner_id, approved_discount_by, legacy_source, search_text, updated_at, updated_by, deleted_at) ON TABLE public.sales_documents TO dz23_app;

REVOKE ALL ON TABLE public.sales_document_items FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_document_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, DELETE ON TABLE public.sales_document_items TO dz23_app;
GRANT UPDATE ("position", description, updated_at, updated_by) ON TABLE public.sales_document_items TO dz23_app;

REVOKE ALL ON TABLE public.sales_document_installments FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_document_installments FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, DELETE ON TABLE public.sales_document_installments TO dz23_app;
GRANT UPDATE (due_date, method, updated_at, updated_by) ON TABLE public.sales_document_installments TO dz23_app;

REVOKE ALL ON TABLE public.sales_document_events FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_document_events FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sales_document_events TO dz23_app;

REVOKE ALL ON TABLE public.sales_settings FROM PUBLIC;
REVOKE ALL ON TABLE public.sales_settings FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.sales_settings TO dz23_app;
GRANT UPDATE (max_discount_bp, default_validity_days, default_installments, default_interval_days, quote_footer, updated_at, updated_by) ON TABLE public.sales_settings TO dz23_app;

-- Conferência final: RLS forçado, políticas exatas, privilégio efetivo (tabela e coluna), gatilhos
-- ligados e funções fora do PUBLIC. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_vendas_check$
DECLARE
  table_name text;
  expected_policies text[];
  runtime_role text;
  fixed_column text;
  fixed_columns text[];
  sales_function regprocedure;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['sales_documents', 'sales_document_items', 'sales_document_installments', 'sales_document_events', 'sales_settings'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = pg_catalog.to_regclass('public.' || table_name) AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_VENDAS_RLS_MISSING:%', table_name;
    END IF;

    expected_policies := ARRAY[table_name || '_app_select', table_name || '_app_insert', table_name || '_migrator'];
    IF table_name <> 'sales_document_events' THEN
      expected_policies := expected_policies || (table_name || '_app_update');
    END IF;
    IF table_name IN ('sales_document_items', 'sales_document_installments') THEN
      expected_policies := expected_policies || (table_name || '_app_delete');
    END IF;
    IF (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND p.polname = ANY (expected_policies)
    ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND NOT (p.polname = ANY (expected_policies))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_VENDAS_POLICY_MISSING:%', table_name;
    END IF;

    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'TRUNCATE,REFERENCES,TRIGGER')
         OR pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'REFERENCES')
         OR pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'UPDATE')
         OR (table_name NOT IN ('sales_document_items', 'sales_document_installments') AND pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'DELETE'))
         OR (table_name = 'sales_document_events' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'UPDATE')) THEN
        RAISE EXCEPTION 'DZ23_F2_VENDAS_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
      fixed_columns := CASE
        WHEN table_name = 'sales_settings' THEN ARRAY['tenant_id', 'company_id', 'created_at', 'created_by']
        WHEN table_name = 'sales_documents' THEN ARRAY['id', 'tenant_id', 'company_id', 'kind', 'number', 'origin', 'source_document_id', 'is_demo', 'created_at', 'created_by']
        WHEN table_name = 'sales_document_items' THEN ARRAY['id', 'tenant_id', 'company_id', 'document_id', 'item_id', 'variant_id', 'quantity', 'unit_price', 'discount', 'cost', 'line_total', 'allocated_discount', 'created_at', 'created_by']
        WHEN table_name = 'sales_document_installments' THEN ARRAY['id', 'tenant_id', 'company_id', 'document_id', 'number', 'amount', 'created_at', 'created_by']
        ELSE ARRAY['id', 'tenant_id', 'company_id', 'document_id', 'from_status', 'to_status', 'reason', 'created_at', 'created_by']
      END;
      FOREACH fixed_column IN ARRAY fixed_columns LOOP
        IF pg_catalog.has_column_privilege(runtime_role, 'public.' || table_name, fixed_column, 'UPDATE') THEN
          RAISE EXCEPTION 'DZ23_F2_VENDAS_PRIVILEGE:%:%.%', runtime_role, table_name, fixed_column;
        END IF;
      END LOOP;
      IF runtime_role <> 'dz23_app' AND (
        pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'SELECT,INSERT,UPDATE')
        OR pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'DELETE')
      ) THEN
        RAISE EXCEPTION 'DZ23_F2_VENDAS_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
    END LOOP;

    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'INSERT')
       OR (table_name <> 'sales_document_events' AND NOT pg_catalog.has_column_privilege('dz23_app', 'public.' || table_name, 'updated_at', 'UPDATE'))
       OR (table_name IN ('sales_document_items', 'sales_document_installments') AND NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'DELETE')) THEN
      RAISE EXCEPTION 'DZ23_F2_VENDAS_APP_ACCESS_MISSING:%', table_name;
    END IF;
  END LOOP;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.sales_documents'::pg_catalog.regclass, 'trg_sales_documents_guard'),
           ('public.sales_documents'::pg_catalog.regclass, 'trg_sales_documents_search_text'),
           ('public.sales_document_items'::pg_catalog.regclass, 'trg_sales_document_items_guard'),
           ('public.sales_document_installments'::pg_catalog.regclass, 'trg_sales_document_installments_guard'),
           ('public.sales_documents'::pg_catalog.regclass, 'trg_sales_documents_reconcile'),
           ('public.sales_document_items'::pg_catalog.regclass, 'trg_sales_document_items_reconcile'),
           ('public.sales_document_installments'::pg_catalog.regclass, 'trg_sales_document_installments_reconcile'))) <> 7 THEN
    RAISE EXCEPTION 'DZ23_F2_VENDAS_TRIGGER_MISSING';
  END IF;

  FOREACH sales_function IN ARRAY ARRAY[
    'dz23_private.sales_transition_allowed(text, text, text)',
    'dz23_private.sales_document_editable(text, text)',
    'dz23_private.set_sales_document_search_text()',
    'dz23_private.sales_document_guard()',
    'dz23_private.sales_document_child_guard()',
    'dz23_private.sales_document_reconcile()'
  ]::pg_catalog.regprocedure[] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = sales_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_VENDAS_FUNCTION_PUBLIC:%', sales_function;
    END IF;
  END LOOP;
END
$f2_vendas_check$;

SET LOCAL search_path TO DEFAULT;
