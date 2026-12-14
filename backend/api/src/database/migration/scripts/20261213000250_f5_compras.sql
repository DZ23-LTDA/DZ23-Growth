-- F5-C1: domínio de compras — cotações, pedidos de compra, alçada de aprovação e histórico do pedido.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 9 tabelas, 4 funções de
-- gatilho, gatilhos e índices; não altera tabela existente nem apaga dado. O caminho antigo (pedido em JSON
-- em workspace_records, recurso purchases) continua como está: o corte e a migração dos pedidos abertos são
-- da L1 (coluna legacy_source reservada para ela).
--
-- Tabelas:
--   purchase_sequences            numeração sem buraco do pedido (PC-000001), por empresa e tipo; mesma
--                                 regra de public.document_sequences (F2-A3) e o MESMO gatilho de guarda
--                                 (dz23_private.document_sequences_guard), numa tabela própria para não
--                                 mexer na lista de tipos da F2 nem disputar o CHECK com outras tarefas.
--   purchase_approval_rules       alçada da empresa (uma linha por empresa): valor a partir do qual quem
--                                 aprova precisa ser outra pessoa (decisão 17 do plano; PEND-84). Sem linha
--                                 (ou inativa) = quem tem purchases.approve aprova, inclusive o próprio pedido.
--   purchase_quotations           cotação (aberta | concluida | cancelada), idempotente pela chave.
--   purchase_quotation_items      o que se cota (produto e quantidade); só inserção.
--   purchase_quotation_suppliers  fornecedores convidados (condições e data da resposta).
--   purchase_quotation_proposals  preço e prazo por fornecedor × produto; FK composta para o convidado E para
--                                 o item: proposta de quem não foi convidado ou de item não cotado não entra.
--   purchase_orders               o pedido (rascunho → aguardando_aprovacao → aprovado → parcialmente_recebido
--                                 → recebido; cancelado), com versão otimista, total em centavos e o total
--                                 conferido pelo banco (Σ linhas + frete + seguro + outras − desconto).
--   purchase_order_lines          itens: quantidade numeric(15,3) > 0 na unidade de compra, fator de conversão
--                                 numeric(10,4) > 0 e total da linha conferido pelo banco (meio-par, NBR 5891).
--   purchase_order_events         linha do tempo do pedido, só inserção.
--
-- Proteções:
--   1. RLS ligado e forçado nas 9 tabelas; políticas <tabela>_app_* pela empresa da transação
--      (dz23.tenant_id/dz23.company_id; sem escopo, nada) e <tabela>_migrator.
--   2. FK COMPOSTAS (tenant_id, company_id, <ref>_id): parties (fornecedor), catalog_items (produto),
--      business_units (unidade), inventory_locations (depósito, F5-B1, migração 20261213000200) e as tabelas
--      da própria compra. O fornecedor precisa ter o papel 'supplier' (gatilho).
--   3. Privilégio mínimo: dz23_app com SELECT e INSERT; UPDATE só nas colunas que a API muda; DELETE só nas
--      propostas (a pessoa regrava a proposta do fornecedor) e nas linhas do pedido em rascunho (a edição troca
--      as linhas). Nenhum TRUNCATE/REFERENCES/TRIGGER; os demais papéis de execução não alcançam nada.
--   4. Regras no banco (valem até para o dono, exceto onde dito): pedido nasce em rascunho; transições de
--      estado só as permitidas; conteúdo (fornecedor, depósito, valores, condição, linhas) só muda em
--      rascunho; versão sobe de 1 em 1 a cada alteração; chaves imutáveis; condição de pagamento com parcelas
--      que somam 1.000.000 ppm; total da linha e do pedido conferidos; aprovado/recebido tem quem aprovou;
--      cancelado tem motivo; quantidade recebida só muda com o pedido aprovado ou parcialmente recebido (C2);
--      cotação só aceita proposta enquanto aberta; numeração só avança. FIX-F5-O1: o número é a sequência
--      formatada (PC-000001); a chave de envio (16 a 128) é única por empresa, AUTOR e chave; a origem legada
--      (legacy_source) só o migrador grava; aprovação nos dois sentidos (rascunho e aguardando sem aprovação).
--   5. Histórico só inserção: dz23_private.fin_reject_mutation recusa UPDATE/DELETE/TRUNCATE para todos.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e o
-- dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER pegam trava rápida (tabelas novas e vazias; nenhum índice em
-- tabela com dado). Reversão manual: scripts/down/20261213000250_f5_compras.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5c1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.parties') IS NULL
     OR pg_catalog.to_regclass('public.catalog_items') IS NULL
     OR pg_catalog.to_regclass('public.business_units') IS NULL
     OR pg_catalog.to_regclass('public.inventory_locations') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.fin_reject_mutation()') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.document_sequences_guard()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRAS_DEPENDENCY_MISSING:%', 'pessoas e catálogo (F2), razão (F3) e depósitos (F5-B1, 20261213000200)'
      USING HINT = 'As migrações até a 20261213000200_f5_razao_de_estoque_v2 precisam estar aplicadas.';
  END IF;
END
$f5c1_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.purchase_sequences (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    kind text NOT NULL,
    next_value bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT purchase_sequences_pkey PRIMARY KEY (tenant_id, company_id, kind),
    CONSTRAINT purchase_sequences_kind_check CHECK (kind = ANY (ARRAY['pedido_compra'::text])),
    CONSTRAINT purchase_sequences_next_value_check CHECK (next_value > 0),
    CONSTRAINT purchase_sequences_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200)
);

CREATE TABLE public.purchase_approval_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    min_total_cents bigint NOT NULL,
    require_different_approver boolean DEFAULT true NOT NULL,
    active boolean DEFAULT true NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT purchase_approval_rules_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_approval_rules_company_key UNIQUE (tenant_id, company_id),
    CONSTRAINT purchase_approval_rules_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_approval_rules_min_total_check CHECK (min_total_cents >= 0 AND min_total_cents <= 99999999999999),
    CONSTRAINT purchase_approval_rules_version_check CHECK (version >= 1),
    CONSTRAINT purchase_approval_rules_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200 AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE TABLE public.purchase_quotations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    status text DEFAULT 'aberta'::text NOT NULL,
    due_on date NOT NULL,
    notes text,
    idempotency_key text NOT NULL,
    request_fingerprint text NOT NULL,
    choice_idempotency_key text,
    choice_fingerprint text,
    cancel_reason text,
    version integer DEFAULT 1 NOT NULL,
    closed_at timestamp with time zone,
    closed_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT purchase_quotations_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_quotations_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_quotations_idempotency_key UNIQUE (tenant_id, company_id, created_by, idempotency_key),
    CONSTRAINT purchase_quotations_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_quotations_status_check CHECK (status = ANY (ARRAY['aberta'::text, 'concluida'::text, 'cancelada'::text])),
    CONSTRAINT purchase_quotations_choice_check CHECK ((status = 'concluida'::text) = (choice_idempotency_key IS NOT NULL AND choice_fingerprint IS NOT NULL)),
    CONSTRAINT purchase_quotations_cancel_check CHECK ((status = 'cancelada'::text) = (cancel_reason IS NOT NULL)),
    CONSTRAINT purchase_quotations_closed_check CHECK ((status = 'aberta'::text) = (closed_at IS NULL AND closed_by IS NULL)),
    CONSTRAINT purchase_quotations_idempotency_check CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128
      AND (choice_idempotency_key IS NULL OR pg_catalog.char_length(choice_idempotency_key) BETWEEN 16 AND 128)),
    CONSTRAINT purchase_quotations_fingerprint_check CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'::text AND (choice_fingerprint IS NULL OR choice_fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT purchase_quotations_text_check CHECK (pg_catalog.char_length(COALESCE(notes, '')) <= 2000 AND pg_catalog.char_length(COALESCE(cancel_reason, '')) <= 500
      AND (cancel_reason IS NULL OR pg_catalog.btrim(cancel_reason) <> '')),
    CONSTRAINT purchase_quotations_version_check CHECK (version >= 1),
    CONSTRAINT purchase_quotations_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200 AND pg_catalog.char_length(COALESCE(closed_by, '')) <= 200)
);

CREATE TABLE public.purchase_quotation_items (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    quotation_id uuid NOT NULL,
    line_no integer NOT NULL,
    product_id uuid NOT NULL,
    qty numeric(15,3) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_quotation_items_pkey PRIMARY KEY (quotation_id, line_no),
    CONSTRAINT purchase_quotation_items_product_key UNIQUE (tenant_id, company_id, quotation_id, product_id),
    CONSTRAINT purchase_quotation_items_quotation_fkey FOREIGN KEY (tenant_id, company_id, quotation_id) REFERENCES public.purchase_quotations(tenant_id, company_id, id),
    CONSTRAINT purchase_quotation_items_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items(tenant_id, company_id, id),
    CONSTRAINT purchase_quotation_items_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_quotation_items_line_check CHECK (line_no BETWEEN 1 AND 200),
    CONSTRAINT purchase_quotation_items_qty_check CHECK (qty > (0)::numeric),
    CONSTRAINT purchase_quotation_items_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.purchase_quotation_suppliers (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    quotation_id uuid NOT NULL,
    supplier_party_id uuid NOT NULL,
    terms text,
    responded_at timestamp with time zone,
    responded_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_quotation_suppliers_pkey PRIMARY KEY (quotation_id, supplier_party_id),
    CONSTRAINT purchase_quotation_suppliers_scope_key UNIQUE (tenant_id, company_id, quotation_id, supplier_party_id),
    CONSTRAINT purchase_quotation_suppliers_quotation_fkey FOREIGN KEY (tenant_id, company_id, quotation_id) REFERENCES public.purchase_quotations(tenant_id, company_id, id),
    CONSTRAINT purchase_quotation_suppliers_party_fkey FOREIGN KEY (tenant_id, company_id, supplier_party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT purchase_quotation_suppliers_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_quotation_suppliers_response_check CHECK ((responded_at IS NULL) = (responded_by IS NULL)),
    CONSTRAINT purchase_quotation_suppliers_text_check CHECK (pg_catalog.char_length(COALESCE(terms, '')) <= 2000),
    CONSTRAINT purchase_quotation_suppliers_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(responded_by, '')) <= 200)
);

CREATE TABLE public.purchase_quotation_proposals (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    quotation_id uuid NOT NULL,
    supplier_party_id uuid NOT NULL,
    product_id uuid NOT NULL,
    unit_price_cents bigint NOT NULL,
    lead_time_days integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_quotation_proposals_pkey PRIMARY KEY (quotation_id, supplier_party_id, product_id),
    CONSTRAINT purchase_quotation_proposals_supplier_fkey FOREIGN KEY (tenant_id, company_id, quotation_id, supplier_party_id)
      REFERENCES public.purchase_quotation_suppliers(tenant_id, company_id, quotation_id, supplier_party_id),
    CONSTRAINT purchase_quotation_proposals_item_fkey FOREIGN KEY (tenant_id, company_id, quotation_id, product_id)
      REFERENCES public.purchase_quotation_items(tenant_id, company_id, quotation_id, product_id),
    CONSTRAINT purchase_quotation_proposals_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_quotation_proposals_price_check CHECK (unit_price_cents >= 0 AND unit_price_cents <= 99999999999999),
    CONSTRAINT purchase_quotation_proposals_lead_time_check CHECK (lead_time_days IS NULL OR lead_time_days BETWEEN 0 AND 3650),
    CONSTRAINT purchase_quotation_proposals_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

CREATE TABLE public.purchase_orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    number text NOT NULL,
    sequence_number bigint NOT NULL,
    status text DEFAULT 'rascunho'::text NOT NULL,
    supplier_party_id uuid NOT NULL,
    business_unit_id uuid,
    location_id uuid NOT NULL,
    expected_on date,
    payment_terms jsonb NOT NULL,
    goods_cents bigint NOT NULL,
    freight_cents bigint DEFAULT 0 NOT NULL,
    insurance_cents bigint DEFAULT 0 NOT NULL,
    other_cents bigint DEFAULT 0 NOT NULL,
    discount_cents bigint DEFAULT 0 NOT NULL,
    total_cents bigint NOT NULL,
    quotation_id uuid,
    notes text,
    idempotency_key text,
    request_fingerprint text,
    approval_idempotency_key text,
    approval_preview_hash text,
    version integer DEFAULT 1 NOT NULL,
    submitted_at timestamp with time zone,
    submitted_by text,
    approved_at timestamp with time zone,
    approved_by text,
    cancelled_at timestamp with time zone,
    cancelled_by text,
    cancel_reason text,
    legacy_source text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT purchase_orders_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_orders_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_orders_number_key UNIQUE (tenant_id, company_id, number),
    CONSTRAINT purchase_orders_sequence_key UNIQUE (tenant_id, company_id, sequence_number),
    CONSTRAINT purchase_orders_supplier_fkey FOREIGN KEY (tenant_id, company_id, supplier_party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT purchase_orders_business_unit_fkey FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id),
    CONSTRAINT purchase_orders_location_fkey FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations(tenant_id, company_id, id),
    CONSTRAINT purchase_orders_quotation_fkey FOREIGN KEY (tenant_id, company_id, quotation_id) REFERENCES public.purchase_quotations(tenant_id, company_id, id),
    CONSTRAINT purchase_orders_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    -- O número é a sequência formatada (PC- + 6 dígitos, mais quando passar de 999999), igual ao serviço (padStart(6, '0')).
    CONSTRAINT purchase_orders_number_check CHECK (sequence_number > 0 AND number = ('PC-'::text || CASE WHEN pg_catalog.length((sequence_number)::text) >= 6 THEN (sequence_number)::text ELSE pg_catalog.lpad((sequence_number)::text, 6, '0'::text) END)),
    CONSTRAINT purchase_orders_status_check CHECK (status = ANY (ARRAY['rascunho'::text, 'aguardando_aprovacao'::text, 'aprovado'::text,
      'parcialmente_recebido'::text, 'recebido'::text, 'cancelado'::text])),
    CONSTRAINT purchase_orders_money_check CHECK (goods_cents >= 0 AND freight_cents >= 0 AND insurance_cents >= 0 AND other_cents >= 0
      AND discount_cents >= 0 AND total_cents >= 0 AND total_cents <= 99999999999999),
    CONSTRAINT purchase_orders_total_check CHECK (total_cents = goods_cents + freight_cents + insurance_cents + other_cents - discount_cents),
    CONSTRAINT purchase_orders_terms_check CHECK (pg_catalog.jsonb_typeof(payment_terms) = 'array'::text
      AND pg_catalog.jsonb_array_length(payment_terms) BETWEEN 1 AND 60 AND pg_catalog.octet_length(payment_terms::text) <= 8192),
    -- Aprovação nos dois sentidos: quem e quando juntos; aprovado/recebido tem aprovação; rascunho e aguardando não têm
    -- (cancelado pode ter ou não: cancela-se antes ou depois de aprovar).
    CONSTRAINT purchase_orders_approved_check CHECK (((approved_at IS NULL) = (approved_by IS NULL))
      AND ((status <> ALL (ARRAY['aprovado'::text, 'parcialmente_recebido'::text, 'recebido'::text])) OR approved_at IS NOT NULL)
      AND ((status <> ALL (ARRAY['rascunho'::text, 'aguardando_aprovacao'::text])) OR approved_at IS NULL)),
    CONSTRAINT purchase_orders_submitted_check CHECK (status = ANY (ARRAY['rascunho'::text, 'cancelado'::text]) OR (submitted_at IS NOT NULL AND submitted_by IS NOT NULL)),
    CONSTRAINT purchase_orders_cancel_check CHECK ((status = 'cancelado'::text) = (cancel_reason IS NOT NULL AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL)),
    CONSTRAINT purchase_orders_idempotency_check CHECK ((idempotency_key IS NULL) = (request_fingerprint IS NULL)
      AND (idempotency_key IS NULL OR pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128)
      AND (request_fingerprint IS NULL OR request_fingerprint ~ '^[0-9a-f]{64}$'::text)
      AND (approval_idempotency_key IS NULL OR pg_catalog.char_length(approval_idempotency_key) BETWEEN 16 AND 128)
      AND (approval_idempotency_key IS NULL) = (approval_preview_hash IS NULL)
      AND (approval_preview_hash IS NULL OR approval_preview_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT purchase_orders_origin_check CHECK (idempotency_key IS NOT NULL OR legacy_source IS NOT NULL),
    CONSTRAINT purchase_orders_text_check CHECK (pg_catalog.char_length(COALESCE(notes, '')) <= 2000
      AND pg_catalog.char_length(COALESCE(cancel_reason, '')) <= 500 AND (cancel_reason IS NULL OR pg_catalog.btrim(cancel_reason) <> '')
      AND pg_catalog.char_length(COALESCE(legacy_source, '')) <= 200),
    CONSTRAINT purchase_orders_version_check CHECK (version >= 1),
    CONSTRAINT purchase_orders_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200 AND pg_catalog.char_length(COALESCE(submitted_by, '')) <= 200
      AND pg_catalog.char_length(COALESCE(approved_by, '')) <= 200 AND pg_catalog.char_length(COALESCE(cancelled_by, '')) <= 200)
);

CREATE TABLE public.purchase_order_lines (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    order_id uuid NOT NULL,
    line_no integer NOT NULL,
    product_id uuid NOT NULL,
    description text NOT NULL,
    qty numeric(15,3) NOT NULL,
    purchase_unit text NOT NULL,
    conversion_factor numeric(10,4) NOT NULL,
    unit_price_cents bigint NOT NULL,
    discount_cents bigint DEFAULT 0 NOT NULL,
    ipi_cents bigint DEFAULT 0 NOT NULL,
    icms_st_cents bigint DEFAULT 0 NOT NULL,
    line_total_cents bigint NOT NULL,
    received_qty numeric(15,3) DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT purchase_order_lines_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_order_lines_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_order_lines_line_key UNIQUE (tenant_id, company_id, order_id, line_no),
    CONSTRAINT purchase_order_lines_order_fkey FOREIGN KEY (tenant_id, company_id, order_id) REFERENCES public.purchase_orders(tenant_id, company_id, id),
    CONSTRAINT purchase_order_lines_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items(tenant_id, company_id, id),
    CONSTRAINT purchase_order_lines_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_order_lines_line_check CHECK (line_no BETWEEN 1 AND 500),
    CONSTRAINT purchase_order_lines_description_check CHECK (pg_catalog.btrim(description) <> '' AND pg_catalog.char_length(description) <= 300),
    CONSTRAINT purchase_order_lines_qty_check CHECK (qty > (0)::numeric),
    CONSTRAINT purchase_order_lines_received_qty_check CHECK (received_qty >= (0)::numeric),
    CONSTRAINT purchase_order_lines_unit_check CHECK (purchase_unit ~ '^[A-Z0-9]{1,6}$'::text),
    CONSTRAINT purchase_order_lines_conversion_factor_check CHECK (conversion_factor > (0)::numeric),
    CONSTRAINT purchase_order_lines_money_check CHECK (unit_price_cents >= 0 AND discount_cents >= 0 AND ipi_cents >= 0 AND icms_st_cents >= 0
      AND line_total_cents >= 0 AND unit_price_cents <= 99999999999999 AND line_total_cents <= 99999999999999),
    -- Total da linha = quantidade × preço unitário arredondado meio-par (NBR 5891) − desconto + IPI + ST.
    CONSTRAINT purchase_order_lines_total_check CHECK (line_total_cents = (
      pg_catalog.floor(qty * (unit_price_cents)::numeric)
      + CASE
          WHEN qty * (unit_price_cents)::numeric - pg_catalog.floor(qty * (unit_price_cents)::numeric) > 0.5 THEN (1)::numeric
          WHEN qty * (unit_price_cents)::numeric - pg_catalog.floor(qty * (unit_price_cents)::numeric) = 0.5
            THEN pg_catalog.mod(pg_catalog.floor(qty * (unit_price_cents)::numeric), (2)::numeric)
          ELSE (0)::numeric
        END)::bigint - discount_cents + ipi_cents + icms_st_cents),
    CONSTRAINT purchase_order_lines_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE TABLE public.purchase_order_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    order_id uuid NOT NULL,
    kind text NOT NULL,
    from_status text,
    to_status text,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_order_events_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_order_events_order_fkey FOREIGN KEY (tenant_id, company_id, order_id) REFERENCES public.purchase_orders(tenant_id, company_id, id),
    CONSTRAINT purchase_order_events_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_order_events_kind_check CHECK (kind = ANY (ARRAY['criado'::text, 'alterado'::text, 'enviado'::text, 'aprovado'::text,
      'recusado'::text, 'cancelado'::text, 'recebimento'::text, 'devolucao'::text])),
    CONSTRAINT purchase_order_events_status_check CHECK ((from_status IS NULL OR from_status = ANY (ARRAY['rascunho'::text, 'aguardando_aprovacao'::text,
      'aprovado'::text, 'parcialmente_recebido'::text, 'recebido'::text, 'cancelado'::text]))
      AND (to_status IS NULL OR to_status = ANY (ARRAY['rascunho'::text, 'aguardando_aprovacao'::text, 'aprovado'::text, 'parcialmente_recebido'::text,
      'recebido'::text, 'cancelado'::text]))),
    CONSTRAINT purchase_order_events_details_check CHECK (pg_catalog.jsonb_typeof(details) = 'object'::text AND pg_catalog.octet_length(details::text) <= 16384),
    CONSTRAINT purchase_order_events_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

-- A chave de envio é DE QUEM ENVIA (empresa, autor, chave): a chave usada por outra pessoa não revela o pedido dela.
CREATE UNIQUE INDEX purchase_orders_idempotency_key ON public.purchase_orders USING btree (tenant_id, company_id, created_by, idempotency_key) WHERE (idempotency_key IS NOT NULL);
-- Uma cotação escolhida gera no máximo UM pedido por fornecedor (a escolha repetida não duplica).
CREATE UNIQUE INDEX purchase_orders_quotation_supplier_key ON public.purchase_orders USING btree (tenant_id, company_id, quotation_id, supplier_party_id) WHERE (quotation_id IS NOT NULL);
CREATE INDEX purchase_orders_scope_status_idx ON public.purchase_orders USING btree (tenant_id, company_id, status, created_at, id);
CREATE INDEX purchase_orders_scope_created_idx ON public.purchase_orders USING btree (tenant_id, company_id, created_at, id);
CREATE INDEX purchase_orders_scope_supplier_idx ON public.purchase_orders USING btree (tenant_id, company_id, supplier_party_id);
CREATE INDEX purchase_orders_scope_location_idx ON public.purchase_orders USING btree (tenant_id, company_id, location_id);
CREATE INDEX purchase_orders_scope_business_unit_idx ON public.purchase_orders USING btree (tenant_id, company_id, business_unit_id) WHERE (business_unit_id IS NOT NULL);
CREATE INDEX purchase_orders_scope_quotation_idx ON public.purchase_orders USING btree (tenant_id, company_id, quotation_id) WHERE (quotation_id IS NOT NULL);
CREATE INDEX purchase_order_lines_scope_product_idx ON public.purchase_order_lines USING btree (tenant_id, company_id, product_id);
CREATE INDEX purchase_order_events_scope_order_idx ON public.purchase_order_events USING btree (tenant_id, company_id, order_id, occurred_at, id);
CREATE INDEX purchase_quotations_scope_created_idx ON public.purchase_quotations USING btree (tenant_id, company_id, created_at, id);
CREATE INDEX purchase_quotation_items_scope_product_idx ON public.purchase_quotation_items USING btree (tenant_id, company_id, product_id);
CREATE INDEX purchase_quotation_suppliers_scope_party_idx ON public.purchase_quotation_suppliers USING btree (tenant_id, company_id, supplier_party_id);

-- 2. Gatilhos -----------------------------------------------------------------------------------------

-- Pedido: nasce em rascunho; chaves imutáveis; versão sobe de 1 em 1; conteúdo só muda em rascunho;
-- transições só as permitidas; fornecedor com papel 'supplier' na MESMA empresa; condição de pagamento com
-- parcelas válidas que somam 1.000.000 ppm. O migrador (manutenção e a migração do legado na L1) pode gravar
-- pedido em outro estado e sem subir a versão; o resto vale para ele também. SECURITY INVOKER: com RLS, o app
-- só enxerga a pessoa da empresa da transação.
CREATE FUNCTION dz23_private.purchase_order_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_count bigint;
  v_valid bigint;
  v_sum numeric;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.number IS DISTINCT FROM OLD.number OR NEW.sequence_number IS DISTINCT FROM OLD.sequence_number
       OR NEW.quotation_id IS DISTINCT FROM OLD.quotation_id OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint OR NEW.legacy_source IS DISTINCT FROM OLD.legacy_source
       OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'PURCHASE_ORDER_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_ORDER_KEY_IMMUTABLE',
        DETAIL = 'Id, empresa, número, cotação de origem, chave e criação de um pedido de compra não mudam.';
    END IF;
    IF NEW.version IS DISTINCT FROM OLD.version + 1 AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_ORDER_VERSION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_ORDER_VERSION_INVALID',
        DETAIL = 'Cada alteração do pedido sobe a versão em 1 (controle de edição simultânea).';
    END IF;
    IF (NEW.supplier_party_id IS DISTINCT FROM OLD.supplier_party_id OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id
        OR NEW.location_id IS DISTINCT FROM OLD.location_id OR NEW.expected_on IS DISTINCT FROM OLD.expected_on
        OR NEW.payment_terms IS DISTINCT FROM OLD.payment_terms OR NEW.goods_cents IS DISTINCT FROM OLD.goods_cents
        OR NEW.freight_cents IS DISTINCT FROM OLD.freight_cents OR NEW.insurance_cents IS DISTINCT FROM OLD.insurance_cents
        OR NEW.other_cents IS DISTINCT FROM OLD.other_cents OR NEW.discount_cents IS DISTINCT FROM OLD.discount_cents
        OR NEW.total_cents IS DISTINCT FROM OLD.total_cents OR NEW.notes IS DISTINCT FROM OLD.notes)
       AND NOT (OLD.status = 'rascunho' AND NEW.status = 'rascunho') THEN
      RAISE EXCEPTION 'PURCHASE_ORDER_NOT_EDITABLE' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_ORDER_NOT_EDITABLE',
        DETAIL = 'Só o pedido em rascunho muda de fornecedor, depósito, valores, condição ou observação.';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NOT ((OLD.status, NEW.status) IN (
         ('rascunho', 'aguardando_aprovacao'), ('rascunho', 'cancelado'),
         ('aguardando_aprovacao', 'aprovado'), ('aguardando_aprovacao', 'rascunho'), ('aguardando_aprovacao', 'cancelado'),
         ('aprovado', 'parcialmente_recebido'), ('aprovado', 'recebido'), ('aprovado', 'cancelado'),
         ('parcialmente_recebido', 'recebido'))) THEN
      RAISE EXCEPTION 'PURCHASE_ORDER_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_ORDER_TRANSITION_INVALID',
        DETAIL = pg_catalog.format('O pedido não passa de %s para %s.', OLD.status, NEW.status);
    END IF;
    IF (NEW.approved_at IS DISTINCT FROM OLD.approved_at OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
        OR NEW.approval_idempotency_key IS DISTINCT FROM OLD.approval_idempotency_key
        OR NEW.approval_preview_hash IS DISTINCT FROM OLD.approval_preview_hash)
       AND NOT (OLD.status = 'aguardando_aprovacao' AND NEW.status = 'aprovado') AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_ORDER_APPROVAL_IMMUTABLE' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_ORDER_APPROVAL_IMMUTABLE',
        DETAIL = 'Quem aprovou e quando só se grava na aprovação.';
    END IF;
    NEW.updated_at := pg_catalog.now();
  ELSE
    -- A origem legada é só da migração do caminho antigo (L1, como dz23_migrator); o app nunca a grava.
    IF NEW.legacy_source IS NOT NULL AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_ORDER_LEGACY_SOURCE_FORBIDDEN' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_ORDER_LEGACY_SOURCE_FORBIDDEN',
        DETAIL = 'A origem legada (legacy_source) só é gravada pela migração do caminho antigo.';
    END IF;
    IF NEW.status <> 'rascunho' AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_ORDER_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_ORDER_TRANSITION_INVALID',
        DETAIL = 'Todo pedido de compra nasce em rascunho.';
    END IF;
    IF NEW.version <> 1 AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_ORDER_VERSION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_ORDER_VERSION_INVALID',
        DETAIL = 'Todo pedido de compra nasce na versão 1.';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' OR NEW.supplier_party_id IS DISTINCT FROM OLD.supplier_party_id THEN
    PERFORM 1 FROM public.parties AS party
     WHERE party.tenant_id = NEW.tenant_id AND party.company_id = NEW.company_id AND party.id = NEW.supplier_party_id
       AND party.roles @> ARRAY['supplier'::text];
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PURCHASE_SUPPLIER_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_SUPPLIER_INVALID',
        DETAIL = 'O fornecedor do pedido precisa ser uma pessoa desta empresa com o papel de fornecedor.';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' OR NEW.payment_terms IS DISTINCT FROM OLD.payment_terms THEN
    SELECT pg_catalog.count(*),
           pg_catalog.count(*) FILTER (WHERE pg_catalog.jsonb_typeof(item.value) = 'object'
             AND pg_catalog.jsonb_typeof(item.value -> 'days') = 'number' AND (item.value ->> 'days') ~ '^[0-9]{1,4}$'
             AND (item.value ->> 'days')::integer <= 3650
             AND pg_catalog.jsonb_typeof(item.value -> 'percentPpm') = 'number' AND (item.value ->> 'percentPpm') ~ '^[1-9][0-9]{0,6}$'
             AND (item.value ->> 'percentPpm')::integer <= 1000000),
           pg_catalog.sum(CASE WHEN (item.value ->> 'percentPpm') ~ '^[1-9][0-9]{0,6}$' THEN (item.value ->> 'percentPpm')::numeric ELSE 0 END)
      INTO v_count, v_valid, v_sum
      FROM pg_catalog.jsonb_array_elements(NEW.payment_terms) AS item(value);
    IF v_count = 0 OR v_valid <> v_count OR v_sum <> 1000000 THEN
      RAISE EXCEPTION 'PURCHASE_TERMS_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_TERMS_INVALID',
        DETAIL = 'Cada parcela tem days (0 a 3650) e percentPpm (1 a 1.000.000), e as parcelas somam 1.000.000 ppm (100%).';
    END IF;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_order_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_order_guard() FROM PUBLIC;

-- Linhas do pedido: incluir, excluir ou mudar o conteúdo só com o pedido em rascunho; a quantidade recebida
-- (C2) só muda com o pedido aprovado ou parcialmente recebido; chaves imutáveis; updated_at pelo banco.
CREATE FUNCTION dz23_private.purchase_order_line_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_row public.purchase_order_lines%ROWTYPE;
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN v_row := OLD; ELSE v_row := NEW; END IF;
  SELECT purchase.status INTO v_status FROM public.purchase_orders AS purchase
   WHERE purchase.tenant_id = v_row.tenant_id AND purchase.company_id = v_row.company_id AND purchase.id = v_row.order_id;
  IF TG_OP = 'INSERT' OR TG_OP = 'DELETE' THEN
    IF v_status IS DISTINCT FROM 'rascunho' AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_ORDER_NOT_EDITABLE' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_ORDER_NOT_EDITABLE',
        DETAIL = 'Itens só entram ou saem com o pedido em rascunho.';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.order_id IS DISTINCT FROM OLD.order_id OR NEW.line_no IS DISTINCT FROM OLD.line_no OR NEW.product_id IS DISTINCT FROM OLD.product_id
     OR NEW.description IS DISTINCT FROM OLD.description OR NEW.qty IS DISTINCT FROM OLD.qty OR NEW.purchase_unit IS DISTINCT FROM OLD.purchase_unit
     OR NEW.conversion_factor IS DISTINCT FROM OLD.conversion_factor OR NEW.unit_price_cents IS DISTINCT FROM OLD.unit_price_cents
     OR NEW.discount_cents IS DISTINCT FROM OLD.discount_cents OR NEW.ipi_cents IS DISTINCT FROM OLD.ipi_cents
     OR NEW.icms_st_cents IS DISTINCT FROM OLD.icms_st_cents OR NEW.line_total_cents IS DISTINCT FROM OLD.line_total_cents
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'PURCHASE_ORDER_LINE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_ORDER_LINE_IMMUTABLE',
      DETAIL = 'O item do pedido não muda no lugar; em rascunho, a edição troca os itens.';
  END IF;
  IF NEW.received_qty IS DISTINCT FROM OLD.received_qty
     AND v_status IS DISTINCT FROM 'aprovado' AND v_status IS DISTINCT FROM 'parcialmente_recebido' AND CURRENT_USER <> 'dz23_migrator' THEN
    RAISE EXCEPTION 'PURCHASE_ORDER_NOT_RECEIVABLE' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_ORDER_NOT_RECEIVABLE',
      DETAIL = 'Só o pedido aprovado ou parcialmente recebido recebe itens.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_order_line_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_order_line_guard() FROM PUBLIC;

-- Cotação: chaves imutáveis; só sai de aberta (para concluida ou cancelada) e não volta; versão sobe de 1 em 1.
-- Filhos (itens, convidados, propostas): só mudam com a cotação aberta.
CREATE FUNCTION dz23_private.purchase_quotation_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_status text;
  v_tenant text;
  v_company text;
  v_quotation uuid;
BEGIN
  IF TG_TABLE_NAME = 'purchase_quotations' THEN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.due_on IS DISTINCT FROM OLD.due_on OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
       OR NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint
       OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'PURCHASE_QUOTATION_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_QUOTATION_KEY_IMMUTABLE',
        DETAIL = 'Id, empresa, prazo, chave e criação de uma cotação não mudam.';
    END IF;
    IF OLD.status <> 'aberta' AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_QUOTATION_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_QUOTATION_CLOSED',
        DETAIL = 'Cotação concluída ou cancelada não muda.';
    END IF;
    IF NEW.version IS DISTINCT FROM OLD.version + 1 AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_QUOTATION_VERSION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_QUOTATION_VERSION_INVALID',
        DETAIL = 'Cada alteração da cotação sobe a versão em 1.';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    v_tenant := OLD.tenant_id; v_company := OLD.company_id; v_quotation := OLD.quotation_id;
  ELSE
    v_tenant := NEW.tenant_id; v_company := NEW.company_id; v_quotation := NEW.quotation_id;
  END IF;
  SELECT quotation.status INTO v_status FROM public.purchase_quotations AS quotation
   WHERE quotation.tenant_id = v_tenant AND quotation.company_id = v_company AND quotation.id = v_quotation;
  IF v_status IS DISTINCT FROM 'aberta' AND CURRENT_USER <> 'dz23_migrator' THEN
    RAISE EXCEPTION 'PURCHASE_QUOTATION_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_QUOTATION_CLOSED',
      DETAIL = 'Itens, convidados e propostas só mudam com a cotação aberta.';
  END IF;
  -- Condições aninhadas: o PL/pgSQL resolve os campos de NEW de uma expressão inteira, e só a tabela de convidados
  -- tem supplier_party_id E é alterada (a de itens não tem a coluna).
  IF TG_TABLE_NAME = 'purchase_quotation_suppliers' AND TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.quotation_id IS DISTINCT FROM OLD.quotation_id OR NEW.supplier_party_id IS DISTINCT FROM OLD.supplier_party_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'PURCHASE_QUOTATION_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_QUOTATION_KEY_IMMUTABLE',
        DETAIL = 'O convidado de uma cotação não muda; só as condições e a data da resposta.';
    END IF;
  END IF;
  IF TG_TABLE_NAME = 'purchase_quotation_suppliers' AND TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public.parties AS party
     WHERE party.tenant_id = NEW.tenant_id AND party.company_id = NEW.company_id AND party.id = NEW.supplier_party_id
       AND party.roles @> ARRAY['supplier'::text];
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PURCHASE_SUPPLIER_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_SUPPLIER_INVALID',
        DETAIL = 'Só se convida para a cotação uma pessoa desta empresa com o papel de fornecedor.';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_quotation_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_quotation_guard() FROM PUBLIC;

-- Alçada: chaves imutáveis, versão sobe de 1 em 1, updated_at pelo banco.
CREATE FUNCTION dz23_private.purchase_approval_rule_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'PURCHASE_APPROVAL_RULE_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_APPROVAL_RULE_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa e criação da alçada não mudam.';
  END IF;
  IF NEW.version IS DISTINCT FROM OLD.version + 1 AND CURRENT_USER <> 'dz23_migrator' THEN
    RAISE EXCEPTION 'PURCHASE_APPROVAL_RULE_VERSION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_APPROVAL_RULE_VERSION_INVALID',
      DETAIL = 'Cada alteração da alçada sobe a versão em 1.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_approval_rule_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_approval_rule_guard() FROM PUBLIC;

CREATE TRIGGER trg_purchase_sequences_guard BEFORE UPDATE ON public.purchase_sequences FOR EACH ROW EXECUTE FUNCTION dz23_private.document_sequences_guard();
CREATE TRIGGER trg_purchase_approval_rules_guard BEFORE UPDATE ON public.purchase_approval_rules FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_approval_rule_guard();
CREATE TRIGGER trg_purchase_quotations_guard BEFORE UPDATE ON public.purchase_quotations FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_quotation_guard();
CREATE TRIGGER trg_purchase_quotation_items_guard BEFORE INSERT ON public.purchase_quotation_items FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_quotation_guard();
CREATE TRIGGER trg_purchase_quotation_suppliers_guard BEFORE INSERT OR UPDATE ON public.purchase_quotation_suppliers FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_quotation_guard();
CREATE TRIGGER trg_purchase_quotation_proposals_guard BEFORE INSERT OR DELETE ON public.purchase_quotation_proposals FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_quotation_guard();
CREATE TRIGGER trg_purchase_orders_guard BEFORE INSERT OR UPDATE ON public.purchase_orders FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_order_guard();
CREATE TRIGGER trg_purchase_order_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON public.purchase_order_lines FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_order_line_guard();
CREATE TRIGGER trg_purchase_order_events_append_only BEFORE UPDATE OR DELETE ON public.purchase_order_events FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_reject_mutation();
CREATE TRIGGER trg_purchase_order_events_no_truncate BEFORE TRUNCATE ON public.purchase_order_events FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.fin_reject_mutation();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

DO $f5c1_rls$
DECLARE
  v_table text;
  v_scope constant text := '(tenant_id = pg_catalog.current_setting(''dz23.tenant_id''::text, true)) AND (company_id = pg_catalog.current_setting(''dz23.company_id''::text, true))';
BEGIN
  FOREACH v_table IN ARRAY ARRAY['purchase_sequences', 'purchase_approval_rules', 'purchase_quotations', 'purchase_quotation_items',
                                 'purchase_quotation_suppliers', 'purchase_quotation_proposals', 'purchase_orders', 'purchase_order_lines',
                                 'purchase_order_events'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR SELECT TO dz23_app USING (%s)', v_table || '_app_select', v_table, v_scope);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR INSERT TO dz23_app WITH CHECK (%s)', v_table || '_app_insert', v_table, v_scope);
    IF v_table IN ('purchase_sequences', 'purchase_approval_rules', 'purchase_quotations', 'purchase_quotation_suppliers', 'purchase_orders', 'purchase_order_lines') THEN
      EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR UPDATE TO dz23_app USING (%s) WITH CHECK (%s)', v_table || '_app_update', v_table, v_scope, v_scope);
    END IF;
    IF v_table IN ('purchase_quotation_proposals', 'purchase_order_lines') THEN
      EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR DELETE TO dz23_app USING (%s)', v_table || '_app_delete', v_table, v_scope);
    END IF;
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I TO dz23_migrator USING (true) WITH CHECK (true)', v_table || '_migrator', v_table);
    -- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE ao app) antes do GRANT.
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker', v_table);
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app', v_table);
  END LOOP;
END
$f5c1_rls$;

GRANT UPDATE (next_value, updated_at) ON TABLE public.purchase_sequences TO dz23_app;
GRANT UPDATE (min_total_cents, require_different_approver, active, version, updated_by) ON TABLE public.purchase_approval_rules TO dz23_app;
GRANT UPDATE (status, choice_idempotency_key, choice_fingerprint, cancel_reason, version, closed_at, closed_by, updated_by) ON TABLE public.purchase_quotations TO dz23_app;
GRANT UPDATE (terms, responded_at, responded_by) ON TABLE public.purchase_quotation_suppliers TO dz23_app;
GRANT DELETE ON TABLE public.purchase_quotation_proposals TO dz23_app;
GRANT UPDATE (status, supplier_party_id, business_unit_id, location_id, expected_on, payment_terms, goods_cents, freight_cents, insurance_cents,
              other_cents, discount_cents, total_cents, notes, approval_idempotency_key, approval_preview_hash, version, submitted_at, submitted_by, approved_at,
              approved_by, cancelled_at, cancelled_by, cancel_reason, updated_by) ON TABLE public.purchase_orders TO dz23_app;
GRANT DELETE ON TABLE public.purchase_order_lines TO dz23_app;
GRANT UPDATE (received_qty, updated_by) ON TABLE public.purchase_order_lines TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f5c1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_policies text[];
  v_role text;
  v_column text;
  v_name text;
  v_function text;
  v_privilege text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['purchase_sequences', 'purchase_approval_rules', 'purchase_quotations', 'purchase_quotation_items',
                                 'purchase_quotation_suppliers', 'purchase_quotation_proposals', 'purchase_orders', 'purchase_order_lines',
                                 'purchase_order_events'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRAS_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_migrator'];
    IF v_table IN ('purchase_sequences', 'purchase_approval_rules', 'purchase_quotations', 'purchase_quotation_suppliers', 'purchase_orders', 'purchase_order_lines') THEN
      v_policies := v_policies || (v_table || '_app_update');
    END IF;
    IF v_table IN ('purchase_quotation_proposals', 'purchase_order_lines') THEN
      v_policies := v_policies || (v_table || '_app_delete');
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRAS_POLICY_MISSING:%', v_table;
    END IF;
    -- Um privilégio por chamada (FIX-O9: a lista com vírgula vale se QUALQUER um existir).
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER', 'UPDATE'] LOOP
        IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_COMPRAS_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
        END IF;
      END LOOP;
      IF (v_role <> 'dz23_app' OR v_table NOT IN ('purchase_quotation_proposals', 'purchase_order_lines'))
         AND pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE') THEN
        RAISE EXCEPTION 'DZ23_F5_COMPRAS_PRIVILEGE:%:%:DELETE', v_role, v_table;
      END IF;
      IF v_role <> 'dz23_app' THEN
        FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
          IF pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, v_privilege) THEN
            RAISE EXCEPTION 'DZ23_F5_COMPRAS_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRAS_PRIVILEGE:dz23_app:%:faltando', v_table;
    END IF;
  END LOOP;

  -- Só inserção para o app: itens da cotação, propostas (regravadas por DELETE + INSERT) e histórico.
  FOREACH v_table IN ARRAY ARRAY['purchase_quotation_items', 'purchase_quotation_proposals', 'purchase_order_events'] LOOP
    IF pg_catalog.has_any_column_privilege('dz23_app', 'public.' || v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRAS_PRIVILEGE:dz23_app:%:update', v_table;
    END IF;
  END LOOP;
  -- Chaves nunca alteráveis pelo app.
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'number', 'sequence_number', 'quotation_id', 'idempotency_key',
                                  'request_fingerprint', 'legacy_source', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.purchase_orders', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRAS_PRIVILEGE:dz23_app:purchase_orders.%', v_column;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'order_id', 'line_no', 'product_id', 'qty', 'unit_price_cents',
                                  'line_total_cents', 'created_at', 'created_by'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.purchase_order_lines', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRAS_PRIVILEGE:dz23_app:purchase_order_lines.%', v_column;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'due_on', 'idempotency_key', 'request_fingerprint', 'created_at', 'created_by'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.purchase_quotations', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRAS_PRIVILEGE:dz23_app:purchase_quotations.%', v_column;
    END IF;
  END LOOP;
  IF pg_catalog.has_column_privilege('dz23_app', 'public.purchase_sequences', 'kind', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.purchase_approval_rules', 'company_id', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_orders', 'status', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_order_lines', 'received_qty', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_sequences', 'next_value', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRAS_PRIVILEGE:dz23_app:colunas';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.purchase_sequences'::pg_catalog.regclass, 'trg_purchase_sequences_guard'),
           ('public.purchase_approval_rules'::pg_catalog.regclass, 'trg_purchase_approval_rules_guard'),
           ('public.purchase_quotations'::pg_catalog.regclass, 'trg_purchase_quotations_guard'),
           ('public.purchase_quotation_items'::pg_catalog.regclass, 'trg_purchase_quotation_items_guard'),
           ('public.purchase_quotation_suppliers'::pg_catalog.regclass, 'trg_purchase_quotation_suppliers_guard'),
           ('public.purchase_quotation_proposals'::pg_catalog.regclass, 'trg_purchase_quotation_proposals_guard'),
           ('public.purchase_orders'::pg_catalog.regclass, 'trg_purchase_orders_guard'),
           ('public.purchase_order_lines'::pg_catalog.regclass, 'trg_purchase_order_lines_guard'),
           ('public.purchase_order_events'::pg_catalog.regclass, 'trg_purchase_order_events_append_only'),
           ('public.purchase_order_events'::pg_catalog.regclass, 'trg_purchase_order_events_no_truncate'))) <> 10 THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRAS_TRIGGER_MISSING';
  END IF;

  -- Funções de guarda: dono dz23_migrator, search_path fixo, SECURITY INVOKER e nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.purchase_order_guard()', 'dz23_private.purchase_order_line_guard()',
                                    'dz23_private.purchase_quotation_guard()', 'dz23_private.purchase_approval_rule_guard()'] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRAS_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRAS_FUNCTION_PUBLIC:%', v_function;
    END IF;
  END LOOP;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRAS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5c1_check$;

SET LOCAL search_path TO DEFAULT;
