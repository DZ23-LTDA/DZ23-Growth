-- F5-C2: recebimento de compra (parcial ou total), conferência e entrada no estoque com custo.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Cria 3 tabelas, 3 funções de gatilho,
-- gatilhos e índices; não altera tabela existente nem apaga dado.
--
-- Tabelas:
--   purchase_receipts             o recebimento (rascunho → em_conferencia → confirmado; rascunho/em_conferencia →
--                                 cancelado), com versão otimista, despesas do cabeçalho (só o que não veio por item),
--                                 Σ produtos e Σ custos, a chave de envio (de quem envia) e a do confirm. Colunas
--                                 RESERVADAS: received_fiscal_document_id (C3, nota recebida) e payable_document_id
--                                 (C4, conta a pagar): cada uma grava UMA vez e não muda mais.
--   purchase_receipt_lines        itens conferidos: linha do pedido (ou nenhuma = item não pedido), quantidade na unidade
--                                 de compra, fator, quantidade do estoque, preço, desconto/IPI/ST, produto (meio-par)
--                                 e custo de aquisição rateado; lote informado; depois do confirm, o movimento do razão
--                                 (purchase_receipt) e o lote — o gatilho confere que o movimento é DESTA linha, com a
--                                 mesma quantidade e o mesmo custo.
--   purchase_receipt_divergences  divergências da conferência (a mais, a menos, preço, não pedido); as que pedem aceite
--                                 guardam quem aceitou e quando (purchases.approve, no confirm). Registradas não somem.
--
-- Proteções:
--   1. RLS ligado e forçado nas 3 tabelas; políticas <tabela>_app_* pela empresa da transação (dz23.tenant_id/
--      dz23.company_id; sem escopo, nada) e <tabela>_migrator.
--   2. FK COMPOSTAS (tenant_id, company_id, <ref>_id): pedido e linha do pedido (F5-C1), pessoa (fornecedor), depósito
--      e unidade, catálogo e título (F3); lote com o produto (F5-B1). O movimento do razão é conferido pelo gatilho (o
--      razão é só inserção; sem FK, o down/ da F5-B1 não depende desta migração). A nota recebida (F4) fica SEM FK aqui:
--      public.fiscal_received_documents tem tenant_id/company_id em uuid (as daqui são texto) e a C3 grava o vínculo
--      com FK e índice único em purchase_xml_entries (20261213000700); esta coluna só é reservada e não troca depois de
--      gravada (gatilho).
--   3. Privilégio mínimo: dz23_app com SELECT e INSERT; UPDATE só nas colunas que a API muda; DELETE só em itens e
--      divergências (a conferência é regravada enquanto não confirmada). Nenhum TRUNCATE/REFERENCES/TRIGGER.
--   4. Regras no banco (valem até para o dono, exceto onde dito): recebimento nasce em rascunho, versão 1; transições só
--      as permitidas; versão sobe de 1 em 1; chaves imutáveis; confirmado/cancelado não muda (fora as duas colunas
--      reservadas, uma vez); confirmar exige todos os itens com movimento, Σ custos e Σ produtos iguais ao cabeçalho e
--      nenhuma divergência que pede aceite sem aceite; itens e divergências só mudam com o recebimento aberto.
-- Bloco final (falha fechada): RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e o dono de TODA
-- função SECURITY DEFINER dos esquemas da aplicação.
--
-- lock_timeout curto: CREATE TABLE/INDEX/TRIGGER em tabelas novas e vazias. Reversão manual:
-- scripts/down/20261213000500_f5_recebimentos.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5c2_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.purchase_orders') IS NULL
     OR pg_catalog.to_regclass('public.purchase_order_lines') IS NULL
     OR pg_catalog.to_regclass('public.inventory_stock_movements') IS NULL
     OR pg_catalog.to_regclass('public.inventory_lots') IS NULL
     OR pg_catalog.to_regclass('public.inventory_locations') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_received_documents') IS NULL
     OR pg_catalog.to_regclass('public.fin_documents') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_DEPENDENCY_MISSING:%', 'compras (F5-C1, 20261213000250), razão v2 (F5-B1, 20261213000200), notas recebidas (F4) e títulos (F3)'
      USING HINT = 'As migrações até a 20261213000450 precisam estar aplicadas.';
  END IF;
END
$f5c2_role$;

-- 1. Tabelas -----------------------------------------------------------------------------------------

CREATE TABLE public.purchase_receipts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    purchase_order_id uuid,
    supplier_party_id uuid NOT NULL,
    location_id uuid NOT NULL,
    business_unit_id uuid,
    status text DEFAULT 'rascunho'::text NOT NULL,
    source text DEFAULT 'manual'::text NOT NULL,
    freight_cents bigint DEFAULT 0 NOT NULL,
    insurance_cents bigint DEFAULT 0 NOT NULL,
    other_cents bigint DEFAULT 0 NOT NULL,
    discount_cents bigint DEFAULT 0 NOT NULL,
    goods_cents bigint DEFAULT 0 NOT NULL,
    total_cost_cents bigint DEFAULT 0 NOT NULL,
    received_fiscal_document_id uuid,
    payable_document_id uuid,
    idempotency_key text NOT NULL,
    request_fingerprint text NOT NULL,
    confirm_idempotency_key text,
    confirm_fingerprint text,
    version integer DEFAULT 1 NOT NULL,
    confirmed_at timestamp with time zone,
    confirmed_by text,
    cancelled_at timestamp with time zone,
    cancelled_by text,
    cancel_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT purchase_receipts_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_receipts_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_receipts_order_fkey FOREIGN KEY (tenant_id, company_id, purchase_order_id) REFERENCES public.purchase_orders(tenant_id, company_id, id),
    CONSTRAINT purchase_receipts_supplier_fkey FOREIGN KEY (tenant_id, company_id, supplier_party_id) REFERENCES public.parties(tenant_id, company_id, id),
    CONSTRAINT purchase_receipts_location_fkey FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations(tenant_id, company_id, id),
    CONSTRAINT purchase_receipts_business_unit_fkey FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units(tenant_id, company_id, id),
    CONSTRAINT purchase_receipts_payable_fkey FOREIGN KEY (tenant_id, company_id, payable_document_id) REFERENCES public.fin_documents(tenant_id, company_id, id),
    CONSTRAINT purchase_receipts_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_receipts_status_check CHECK (status = ANY (ARRAY['rascunho'::text, 'em_conferencia'::text, 'confirmado'::text, 'cancelado'::text])),
    CONSTRAINT purchase_receipts_source_check CHECK (source = ANY (ARRAY['manual'::text, 'xml'::text])),
    CONSTRAINT purchase_receipts_money_check CHECK (freight_cents >= 0 AND insurance_cents >= 0 AND other_cents >= 0 AND discount_cents >= 0 AND goods_cents >= 0
      AND total_cost_cents >= 0 AND freight_cents <= 99999999999999 AND insurance_cents <= 99999999999999 AND other_cents <= 99999999999999
      AND discount_cents <= 99999999999999 AND goods_cents <= 99999999999999 AND total_cost_cents <= 9007199254740991),
    CONSTRAINT purchase_receipts_confirm_check CHECK ((status = 'confirmado'::text) = (confirmed_at IS NOT NULL AND confirmed_by IS NOT NULL
      AND confirm_idempotency_key IS NOT NULL AND confirm_fingerprint IS NOT NULL)),
    CONSTRAINT purchase_receipts_cancel_check CHECK ((status = 'cancelado'::text) = (cancel_reason IS NOT NULL AND cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL)),
    CONSTRAINT purchase_receipts_payable_check CHECK (payable_document_id IS NULL OR status = 'confirmado'::text),
    CONSTRAINT purchase_receipts_idempotency_check CHECK (pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128 AND request_fingerprint ~ '^[0-9a-f]{64}$'::text
      AND (confirm_idempotency_key IS NULL OR pg_catalog.char_length(confirm_idempotency_key) BETWEEN 16 AND 128)
      AND (confirm_fingerprint IS NULL OR confirm_fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT purchase_receipts_text_check CHECK (pg_catalog.char_length(COALESCE(cancel_reason, '')) <= 500 AND (cancel_reason IS NULL OR pg_catalog.btrim(cancel_reason) <> '')),
    CONSTRAINT purchase_receipts_version_check CHECK (version >= 1),
    CONSTRAINT purchase_receipts_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200 AND pg_catalog.char_length(COALESCE(confirmed_by, '')) <= 200
      AND pg_catalog.char_length(COALESCE(cancelled_by, '')) <= 200)
);

CREATE TABLE public.purchase_receipt_lines (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    receipt_id uuid NOT NULL,
    line_no integer NOT NULL,
    order_line_id uuid,
    product_id uuid NOT NULL,
    qty numeric(15,3) NOT NULL,
    purchase_unit text NOT NULL,
    conversion_factor numeric(10,4) NOT NULL,
    stock_qty numeric(15,3) NOT NULL,
    unit_price_cents bigint NOT NULL,
    discount_cents bigint DEFAULT 0 NOT NULL,
    ipi_cents bigint DEFAULT 0 NOT NULL,
    icms_st_cents bigint DEFAULT 0 NOT NULL,
    product_cents bigint NOT NULL,
    cost_cents bigint NOT NULL,
    lot_code text,
    lot_expires_on date,
    lot_manufactured_on date,
    stock_movement_id uuid,
    lot_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT purchase_receipt_lines_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_receipt_lines_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_receipt_lines_line_key UNIQUE (tenant_id, company_id, receipt_id, line_no),
    CONSTRAINT purchase_receipt_lines_receipt_fkey FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES public.purchase_receipts(tenant_id, company_id, id),
    CONSTRAINT purchase_receipt_lines_order_line_fkey FOREIGN KEY (tenant_id, company_id, order_line_id) REFERENCES public.purchase_order_lines(tenant_id, company_id, id),
    CONSTRAINT purchase_receipt_lines_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items(tenant_id, company_id, id),
    CONSTRAINT purchase_receipt_lines_lot_fkey FOREIGN KEY (tenant_id, company_id, lot_id, product_id) REFERENCES public.inventory_lots(tenant_id, company_id, id, product_id),
    CONSTRAINT purchase_receipt_lines_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_receipt_lines_line_check CHECK (line_no BETWEEN 1 AND 500),
    CONSTRAINT purchase_receipt_lines_qty_check CHECK (qty > (0)::numeric AND stock_qty > (0)::numeric),
    CONSTRAINT purchase_receipt_lines_unit_check CHECK (purchase_unit ~ '^[A-Z0-9]{1,6}$'::text),
    CONSTRAINT purchase_receipt_lines_conversion_factor_check CHECK (conversion_factor > (0)::numeric),
    CONSTRAINT purchase_receipt_lines_money_check CHECK (unit_price_cents >= 0 AND discount_cents >= 0 AND ipi_cents >= 0 AND icms_st_cents >= 0 AND product_cents >= 0
      AND cost_cents >= 0 AND unit_price_cents <= 99999999999999 AND product_cents <= 99999999999999 AND cost_cents <= 9007199254740991 AND discount_cents <= product_cents),
    -- Produto da linha = quantidade × preço unitário arredondado meio-par (NBR 5891), a mesma conta do pedido (F5-C1).
    CONSTRAINT purchase_receipt_lines_product_check CHECK (product_cents = (
      pg_catalog.floor(qty * (unit_price_cents)::numeric)
      + CASE
          WHEN qty * (unit_price_cents)::numeric - pg_catalog.floor(qty * (unit_price_cents)::numeric) > 0.5 THEN (1)::numeric
          WHEN qty * (unit_price_cents)::numeric - pg_catalog.floor(qty * (unit_price_cents)::numeric) = 0.5
            THEN pg_catalog.mod(pg_catalog.floor(qty * (unit_price_cents)::numeric), (2)::numeric)
          ELSE (0)::numeric
        END)::bigint),
    CONSTRAINT purchase_receipt_lines_lot_check CHECK ((lot_code IS NULL AND lot_expires_on IS NULL AND lot_manufactured_on IS NULL)
      OR (lot_code IS NOT NULL AND pg_catalog.char_length(lot_code) BETWEEN 1 AND 60 AND pg_catalog.btrim(lot_code) = lot_code)),
    CONSTRAINT purchase_receipt_lines_posted_check CHECK (lot_id IS NULL OR stock_movement_id IS NOT NULL),
    CONSTRAINT purchase_receipt_lines_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(updated_by, '')) <= 200)
);

CREATE TABLE public.purchase_receipt_divergences (
    id uuid NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    receipt_id uuid NOT NULL,
    receipt_line_id uuid NOT NULL,
    kind text NOT NULL,
    expected text NOT NULL,
    received text NOT NULL,
    blocking boolean NOT NULL,
    accepted_at timestamp with time zone,
    accepted_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_receipt_divergences_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_receipt_divergences_line_kind_key UNIQUE (tenant_id, company_id, receipt_id, receipt_line_id, kind),
    CONSTRAINT purchase_receipt_divergences_receipt_fkey FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES public.purchase_receipts(tenant_id, company_id, id),
    CONSTRAINT purchase_receipt_divergences_line_fkey FOREIGN KEY (tenant_id, company_id, receipt_line_id) REFERENCES public.purchase_receipt_lines(tenant_id, company_id, id),
    CONSTRAINT purchase_receipt_divergences_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_receipt_divergences_kind_check CHECK (kind = ANY (ARRAY['quantidade_a_mais'::text, 'quantidade_a_menos'::text, 'preco_diferente'::text, 'item_nao_pedido'::text])),
    -- A menos é informativa (o saldo do pedido fica em aberto); as outras pedem aceite de quem aprova compras.
    CONSTRAINT purchase_receipt_divergences_blocking_check CHECK (blocking = (kind <> 'quantidade_a_menos'::text)),
    CONSTRAINT purchase_receipt_divergences_accept_check CHECK (((accepted_at IS NULL) = (accepted_by IS NULL)) AND (accepted_at IS NULL OR blocking)),
    CONSTRAINT purchase_receipt_divergences_text_check CHECK (pg_catalog.char_length(expected) BETWEEN 1 AND 40 AND pg_catalog.char_length(received) BETWEEN 1 AND 40
      AND expected ~ '^[0-9]+(\.[0-9]{3})?$'::text AND received ~ '^[0-9]+(\.[0-9]{3})?$'::text),
    CONSTRAINT purchase_receipt_divergences_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200
      AND pg_catalog.char_length(COALESCE(accepted_by, '')) <= 200)
);

-- A chave de envio é DE QUEM ENVIA (empresa, autor, chave).
CREATE UNIQUE INDEX purchase_receipts_idempotency_key ON public.purchase_receipts USING btree (tenant_id, company_id, created_by, idempotency_key);
-- Um movimento do razão liga a uma linha só.
CREATE UNIQUE INDEX purchase_receipt_lines_movement_key ON public.purchase_receipt_lines USING btree (tenant_id, company_id, stock_movement_id) WHERE (stock_movement_id IS NOT NULL);
CREATE INDEX purchase_receipts_scope_created_idx ON public.purchase_receipts USING btree (tenant_id, company_id, created_at, id);
CREATE INDEX purchase_receipts_scope_order_idx ON public.purchase_receipts USING btree (tenant_id, company_id, purchase_order_id) WHERE (purchase_order_id IS NOT NULL);
CREATE INDEX purchase_receipts_scope_supplier_idx ON public.purchase_receipts USING btree (tenant_id, company_id, supplier_party_id);
CREATE INDEX purchase_receipts_scope_location_idx ON public.purchase_receipts USING btree (tenant_id, company_id, location_id);
CREATE INDEX purchase_receipts_scope_business_unit_idx ON public.purchase_receipts USING btree (tenant_id, company_id, business_unit_id) WHERE (business_unit_id IS NOT NULL);
CREATE INDEX purchase_receipts_scope_fiscal_document_idx ON public.purchase_receipts USING btree (tenant_id, company_id, received_fiscal_document_id) WHERE (received_fiscal_document_id IS NOT NULL);
CREATE INDEX purchase_receipts_scope_payable_idx ON public.purchase_receipts USING btree (tenant_id, company_id, payable_document_id) WHERE (payable_document_id IS NOT NULL);
CREATE INDEX purchase_receipt_lines_scope_order_line_idx ON public.purchase_receipt_lines USING btree (tenant_id, company_id, order_line_id) WHERE (order_line_id IS NOT NULL);
CREATE INDEX purchase_receipt_lines_scope_product_idx ON public.purchase_receipt_lines USING btree (tenant_id, company_id, product_id);
CREATE INDEX purchase_receipt_lines_scope_lot_idx ON public.purchase_receipt_lines USING btree (tenant_id, company_id, lot_id, product_id) WHERE (lot_id IS NOT NULL);
CREATE INDEX purchase_receipt_divergences_scope_line_idx ON public.purchase_receipt_divergences USING btree (tenant_id, company_id, receipt_line_id);

-- 2. Gatilhos -----------------------------------------------------------------------------------------

-- Recebimento: nasce em rascunho e versão 1; chaves imutáveis; versão sobe de 1 em 1; transições só as permitidas;
-- confirmado/cancelado não muda (fora a nota e a conta reservadas, gravadas UMA vez); confirmar exige os itens no razão,
-- os totais iguais à soma dos itens e as divergências que pedem aceite aceitas. SECURITY INVOKER: com RLS, o app só
-- enxerga os itens e divergências da empresa da transação. O migrador (manutenção) pode gravar fora da ordem.
CREATE FUNCTION dz23_private.purchase_receipt_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_lines bigint;
  v_unposted bigint;
  v_goods numeric;
  v_cost numeric;
  v_location_unit uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF CURRENT_USER <> 'dz23_migrator' AND (NEW.status <> 'rascunho' OR NEW.version <> 1 OR NEW.payable_document_id IS NOT NULL) THEN
      RAISE EXCEPTION 'PURCHASE_RECEIPT_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_TRANSITION_INVALID',
        DETAIL = 'Todo recebimento nasce em rascunho, na versão 1 e sem conta a pagar.';
    END IF;
    -- FIX-F5-O3 (B1): a unidade do recebimento é a do depósito (o serviço copia; o banco confere). O depósito é visível a
    -- toda a empresa da sessão (RLS só por empresa). Depósito que a sessão não enxerga (outra empresa) fica para a FK e para a
    -- política de inserção recusarem, como antes.
    SELECT location.business_unit_id INTO v_location_unit FROM public.inventory_locations AS location
     WHERE location.tenant_id = NEW.tenant_id AND location.company_id = NEW.company_id AND location.id = NEW.location_id;
    IF FOUND AND v_location_unit IS DISTINCT FROM NEW.business_unit_id THEN
      RAISE EXCEPTION 'PURCHASE_RECEIPT_UNIT_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_UNIT_MISMATCH',
        DETAIL = 'A unidade de negócio do recebimento precisa ser a unidade do depósito de entrada.';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.purchase_order_id IS DISTINCT FROM OLD.purchase_order_id OR NEW.supplier_party_id IS DISTINCT FROM OLD.supplier_party_id
     OR NEW.location_id IS DISTINCT FROM OLD.location_id OR NEW.business_unit_id IS DISTINCT FROM OLD.business_unit_id OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.request_fingerprint IS DISTINCT FROM OLD.request_fingerprint
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_KEY_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_RECEIPT_KEY_IMMUTABLE',
      DETAIL = 'Id, empresa, pedido, fornecedor, depósito, origem, chave e criação de um recebimento não mudam.';
  END IF;
  IF (OLD.received_fiscal_document_id IS NOT NULL AND NEW.received_fiscal_document_id IS DISTINCT FROM OLD.received_fiscal_document_id)
     OR (OLD.payable_document_id IS NOT NULL AND NEW.payable_document_id IS DISTINCT FROM OLD.payable_document_id) THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_LINK_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_RECEIPT_LINK_IMMUTABLE',
      DETAIL = 'A nota recebida e a conta a pagar ligadas ao recebimento não trocam.';
  END IF;
  IF NEW.version IS DISTINCT FROM OLD.version + 1 AND CURRENT_USER <> 'dz23_migrator' THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_VERSION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_VERSION_INVALID',
      DETAIL = 'Cada alteração do recebimento sobe a versão em 1 (controle de edição simultânea).';
  END IF;

  IF OLD.status IN ('confirmado', 'cancelado') THEN
    -- Fechado: só a nota e a conta reservadas (uma vez cada), com a versão e quem alterou.
    IF NEW.status IS DISTINCT FROM OLD.status OR NEW.freight_cents IS DISTINCT FROM OLD.freight_cents OR NEW.insurance_cents IS DISTINCT FROM OLD.insurance_cents
       OR NEW.other_cents IS DISTINCT FROM OLD.other_cents OR NEW.discount_cents IS DISTINCT FROM OLD.discount_cents OR NEW.goods_cents IS DISTINCT FROM OLD.goods_cents
       OR NEW.total_cost_cents IS DISTINCT FROM OLD.total_cost_cents OR NEW.confirm_idempotency_key IS DISTINCT FROM OLD.confirm_idempotency_key
       OR NEW.confirm_fingerprint IS DISTINCT FROM OLD.confirm_fingerprint OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at
       OR NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by OR NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at OR NEW.cancelled_by IS DISTINCT FROM OLD.cancelled_by
       OR NEW.cancel_reason IS DISTINCT FROM OLD.cancel_reason THEN
      RAISE EXCEPTION 'PURCHASE_RECEIPT_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_CLOSED',
        DETAIL = 'Recebimento confirmado ou cancelado não muda; o confirmado se corrige pela devolução de compra.';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status AND NOT ((OLD.status, NEW.status) IN (
       ('rascunho', 'em_conferencia'), ('rascunho', 'cancelado'), ('em_conferencia', 'confirmado'), ('em_conferencia', 'cancelado'))) THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('O recebimento não passa de %s para %s.', OLD.status, NEW.status);
  END IF;
  IF NEW.status = 'confirmado' AND NEW.payable_document_id IS NOT NULL AND OLD.payable_document_id IS NULL THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_TRANSITION_INVALID',
      DETAIL = 'A conta a pagar se liga depois da confirmação, numa alteração própria.';
  END IF;

  IF NEW.status = 'confirmado' THEN
    SELECT pg_catalog.count(*), pg_catalog.count(*) FILTER (WHERE line.stock_movement_id IS NULL),
           COALESCE(pg_catalog.sum(line.product_cents), 0), COALESCE(pg_catalog.sum(line.cost_cents), 0)
      INTO v_lines, v_unposted, v_goods, v_cost
      FROM public.purchase_receipt_lines AS line
     WHERE line.tenant_id = NEW.tenant_id AND line.company_id = NEW.company_id AND line.receipt_id = NEW.id;
    IF v_lines = 0 OR v_unposted > 0 THEN
      RAISE EXCEPTION 'PURCHASE_RECEIPT_NOT_POSTED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_NOT_POSTED',
        DETAIL = 'Só se confirma o recebimento com itens e com a entrada de cada item no razão de estoque.';
    END IF;
    IF v_goods <> NEW.goods_cents OR v_cost <> NEW.total_cost_cents THEN
      RAISE EXCEPTION 'PURCHASE_RECEIPT_TOTAL_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_TOTAL_MISMATCH',
        DETAIL = 'O total dos produtos e o custo do recebimento precisam ser a soma dos itens.';
    END IF;
    PERFORM 1 FROM public.purchase_receipt_divergences AS divergence
     WHERE divergence.tenant_id = NEW.tenant_id AND divergence.company_id = NEW.company_id AND divergence.receipt_id = NEW.id
       AND divergence.blocking AND divergence.accepted_at IS NULL;
    IF FOUND THEN
      RAISE EXCEPTION 'PURCHASE_DIVERGENCE_NOT_ACCEPTED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_DIVERGENCE_NOT_ACCEPTED',
        DETAIL = 'Divergência da conferência que pede aceite precisa ser aceita por quem aprova compras antes de confirmar.';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_receipt_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_receipt_guard() FROM PUBLIC;

-- Itens: entram e saem só com o recebimento aberto (rascunho/em conferência); no lugar, só o movimento do razão e o
-- lote, UMA vez, com o recebimento em conferência — e o movimento precisa ser o purchase_receipt DESTA linha (origem
-- recebimento/linha, mesmo produto e depósito, quantidade = stock_qty e valor = cost_cents).
CREATE FUNCTION dz23_private.purchase_receipt_line_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_row public.purchase_receipt_lines%ROWTYPE;
  v_status text;
  v_location uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN v_row := OLD; ELSE v_row := NEW; END IF;
  SELECT receipt.status, receipt.location_id INTO v_status, v_location FROM public.purchase_receipts AS receipt
   WHERE receipt.tenant_id = v_row.tenant_id AND receipt.company_id = v_row.company_id AND receipt.id = v_row.receipt_id;
  IF TG_OP = 'INSERT' OR TG_OP = 'DELETE' THEN
    IF v_status IS DISTINCT FROM 'rascunho' AND v_status IS DISTINCT FROM 'em_conferencia' AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_RECEIPT_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_CLOSED',
        DETAIL = 'Itens só entram ou saem com o recebimento em rascunho ou em conferência.';
    END IF;
    IF TG_OP = 'INSERT' AND (NEW.stock_movement_id IS NOT NULL OR NEW.lot_id IS NOT NULL) AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_RECEIPT_MOVEMENT_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_MOVEMENT_MISMATCH',
        DETAIL = 'O item nasce sem movimento; a entrada no razão se liga na confirmação.';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.receipt_id IS DISTINCT FROM OLD.receipt_id OR NEW.line_no IS DISTINCT FROM OLD.line_no OR NEW.order_line_id IS DISTINCT FROM OLD.order_line_id
     OR NEW.product_id IS DISTINCT FROM OLD.product_id OR NEW.qty IS DISTINCT FROM OLD.qty OR NEW.purchase_unit IS DISTINCT FROM OLD.purchase_unit
     OR NEW.conversion_factor IS DISTINCT FROM OLD.conversion_factor OR NEW.stock_qty IS DISTINCT FROM OLD.stock_qty
     OR NEW.unit_price_cents IS DISTINCT FROM OLD.unit_price_cents OR NEW.discount_cents IS DISTINCT FROM OLD.discount_cents
     OR NEW.ipi_cents IS DISTINCT FROM OLD.ipi_cents OR NEW.icms_st_cents IS DISTINCT FROM OLD.icms_st_cents OR NEW.product_cents IS DISTINCT FROM OLD.product_cents
     OR NEW.cost_cents IS DISTINCT FROM OLD.cost_cents OR NEW.lot_code IS DISTINCT FROM OLD.lot_code OR NEW.lot_expires_on IS DISTINCT FROM OLD.lot_expires_on
     OR NEW.lot_manufactured_on IS DISTINCT FROM OLD.lot_manufactured_on OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_LINE_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_RECEIPT_LINE_IMMUTABLE',
      DETAIL = 'O item conferido não muda no lugar; enquanto aberto, a conferência troca os itens.';
  END IF;
  IF v_status IS DISTINCT FROM 'em_conferencia' OR OLD.stock_movement_id IS NOT NULL OR NEW.stock_movement_id IS NULL THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_CLOSED',
      DETAIL = 'O movimento do razão se liga uma vez, na confirmação do recebimento em conferência.';
  END IF;
  PERFORM 1 FROM public.inventory_stock_movements AS movement
   WHERE movement.tenant_id = NEW.tenant_id AND movement.company_id = NEW.company_id AND movement.id = NEW.stock_movement_id
     AND movement.product_id = NEW.product_id AND movement.location_id = v_location
     AND movement.movement_type = 'purchase_receipt' AND movement.origin_kind = 'purchase_receipt'
     AND movement.origin_id = (NEW.receipt_id)::text AND movement.origin_line_id = (NEW.id)::text
     AND movement.quantity = NEW.stock_qty AND movement.value_cents = NEW.cost_cents
     AND movement.lot_id IS NOT DISTINCT FROM NEW.lot_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_MOVEMENT_MISMATCH' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_MOVEMENT_MISMATCH',
      DETAIL = 'O movimento ligado ao item precisa ser a entrada de compra deste item, com a mesma quantidade, o mesmo custo e o mesmo lote.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_receipt_line_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_receipt_line_guard() FROM PUBLIC;

-- Divergências: entram e saem só com o recebimento aberto; no lugar, só o aceite (uma vez, de divergência que pede
-- aceite, com o recebimento em conferência). Depois de confirmado, ficam registradas.
CREATE FUNCTION dz23_private.purchase_receipt_divergence_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_row public.purchase_receipt_divergences%ROWTYPE;
  v_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN v_row := OLD; ELSE v_row := NEW; END IF;
  SELECT receipt.status INTO v_status FROM public.purchase_receipts AS receipt
   WHERE receipt.tenant_id = v_row.tenant_id AND receipt.company_id = v_row.company_id AND receipt.id = v_row.receipt_id;
  IF TG_OP = 'INSERT' OR TG_OP = 'DELETE' THEN
    IF v_status IS DISTINCT FROM 'rascunho' AND v_status IS DISTINCT FROM 'em_conferencia' AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_RECEIPT_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_CLOSED',
        DETAIL = 'A conferência registrada não some nem ganha divergência depois de confirmada ou cancelada.';
    END IF;
    IF TG_OP = 'INSERT' AND NEW.accepted_at IS NOT NULL AND CURRENT_USER <> 'dz23_migrator' THEN
      RAISE EXCEPTION 'PURCHASE_RECEIPT_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_TRANSITION_INVALID',
        DETAIL = 'A divergência nasce sem aceite; quem aprova aceita na confirmação.';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.receipt_id IS DISTINCT FROM OLD.receipt_id OR NEW.receipt_line_id IS DISTINCT FROM OLD.receipt_line_id OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.expected IS DISTINCT FROM OLD.expected OR NEW.received IS DISTINCT FROM OLD.received OR NEW.blocking IS DISTINCT FROM OLD.blocking
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR OLD.accepted_at IS NOT NULL OR v_status IS DISTINCT FROM 'em_conferencia' THEN
    RAISE EXCEPTION 'PURCHASE_RECEIPT_CLOSED' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_RECEIPT_CLOSED',
      DETAIL = 'A divergência registrada só recebe o aceite, uma vez, com o recebimento em conferência.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_receipt_divergence_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_receipt_divergence_guard() FROM PUBLIC;

CREATE TRIGGER trg_purchase_receipts_guard BEFORE INSERT OR UPDATE ON public.purchase_receipts FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_receipt_guard();
CREATE TRIGGER trg_purchase_receipt_lines_guard BEFORE INSERT OR UPDATE OR DELETE ON public.purchase_receipt_lines FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_receipt_line_guard();
CREATE TRIGGER trg_purchase_receipt_divergences_guard BEFORE INSERT OR UPDATE OR DELETE ON public.purchase_receipt_divergences FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_receipt_divergence_guard();

-- 3. RLS e privilégios -------------------------------------------------------------------------------

DO $f5c2_rls$
DECLARE
  v_table text;
  v_scope constant text := '(tenant_id = pg_catalog.current_setting(''dz23.tenant_id''::text, true)) AND (company_id = pg_catalog.current_setting(''dz23.company_id''::text, true))';
BEGIN
  FOREACH v_table IN ARRAY ARRAY['purchase_receipts', 'purchase_receipt_lines', 'purchase_receipt_divergences'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR SELECT TO dz23_app USING (%s)', v_table || '_app_select', v_table, v_scope);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR INSERT TO dz23_app WITH CHECK (%s)', v_table || '_app_insert', v_table, v_scope);
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR UPDATE TO dz23_app USING (%s) WITH CHECK (%s)', v_table || '_app_update', v_table, v_scope, v_scope);
    IF v_table IN ('purchase_receipt_lines', 'purchase_receipt_divergences') THEN
      EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I FOR DELETE TO dz23_app USING (%s)', v_table || '_app_delete', v_table, v_scope);
    END IF;
    EXECUTE pg_catalog.format('CREATE POLICY %I ON public.%I TO dz23_migrator USING (true) WITH CHECK (true)', v_table || '_migrator', v_table);
    -- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE ao app) antes do GRANT.
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', v_table);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker', v_table);
    EXECUTE pg_catalog.format('GRANT SELECT, INSERT ON TABLE public.%I TO dz23_app', v_table);
  END LOOP;
END
$f5c2_rls$;

GRANT UPDATE (status, freight_cents, insurance_cents, other_cents, discount_cents, goods_cents, total_cost_cents, received_fiscal_document_id, payable_document_id,
              confirm_idempotency_key, confirm_fingerprint, version, confirmed_at, confirmed_by, cancelled_at, cancelled_by, cancel_reason, updated_by) ON TABLE public.purchase_receipts TO dz23_app;
GRANT UPDATE (stock_movement_id, lot_id, updated_by) ON TABLE public.purchase_receipt_lines TO dz23_app;
GRANT UPDATE (accepted_at, accepted_by) ON TABLE public.purchase_receipt_divergences TO dz23_app;
GRANT DELETE ON TABLE public.purchase_receipt_lines TO dz23_app;
GRANT DELETE ON TABLE public.purchase_receipt_divergences TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ---------------------------------
DO $f5c2_check$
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
  FOREACH v_table IN ARRAY ARRAY['purchase_receipts', 'purchase_receipt_lines', 'purchase_receipt_divergences'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class AS c
       WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_RLS_MISSING:%', v_table;
    END IF;
    v_policies := ARRAY[v_table || '_app_select', v_table || '_app_insert', v_table || '_app_update', v_table || '_migrator'];
    IF v_table IN ('purchase_receipt_lines', 'purchase_receipt_divergences') THEN
      v_policies := v_policies || (v_table || '_app_delete');
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p
         WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polname = ANY (v_policies)) <> pg_catalog.cardinality(v_policies)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p
                   WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND NOT (p.polname = ANY (v_policies))) THEN
      RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_POLICY_MISSING:%', v_table;
    END IF;
    -- Um privilégio por chamada (FIX-O9: a lista com vírgula vale se QUALQUER um existir).
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      FOREACH v_privilege IN ARRAY ARRAY['TRUNCATE', 'REFERENCES', 'TRIGGER', 'UPDATE'] LOOP
        IF pg_catalog.has_table_privilege(v_role, 'public.' || v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
        END IF;
      END LOOP;
      IF (v_role <> 'dz23_app' OR v_table = 'purchase_receipts') AND pg_catalog.has_table_privilege(v_role, 'public.' || v_table, 'DELETE') THEN
        RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_PRIVILEGE:%:%:DELETE', v_role, v_table;
      END IF;
      IF v_role <> 'dz23_app' THEN
        FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
          IF pg_catalog.has_any_column_privilege(v_role, 'public.' || v_table, v_privilege) THEN
            RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_PRIVILEGE:%:%:%', v_role, v_table, v_privilege;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || v_table, 'INSERT') THEN
      RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_PRIVILEGE:dz23_app:%:faltando', v_table;
    END IF;
  END LOOP;

  -- Chaves nunca alteráveis pelo app.
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'purchase_order_id', 'supplier_party_id', 'location_id', 'business_unit_id', 'source',
                                  'idempotency_key', 'request_fingerprint', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.purchase_receipts', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_PRIVILEGE:dz23_app:purchase_receipts.%', v_column;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'receipt_id', 'line_no', 'order_line_id', 'product_id', 'qty', 'stock_qty', 'unit_price_cents',
                                  'product_cents', 'cost_cents', 'lot_code', 'created_at', 'created_by'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.purchase_receipt_lines', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_PRIVILEGE:dz23_app:purchase_receipt_lines.%', v_column;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'receipt_id', 'receipt_line_id', 'kind', 'expected', 'received', 'blocking', 'created_at', 'created_by'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.purchase_receipt_divergences', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_PRIVILEGE:dz23_app:purchase_receipt_divergences.%', v_column;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_receipts', 'status', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_receipts', 'payable_document_id', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_receipt_lines', 'stock_movement_id', 'UPDATE')
     OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.purchase_receipt_divergences', 'accepted_at', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_PRIVILEGE:dz23_app:colunas';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.purchase_receipts'::pg_catalog.regclass, 'trg_purchase_receipts_guard'),
           ('public.purchase_receipt_lines'::pg_catalog.regclass, 'trg_purchase_receipt_lines_guard'),
           ('public.purchase_receipt_divergences'::pg_catalog.regclass, 'trg_purchase_receipt_divergences_guard'))) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_TRIGGER_MISSING';
  END IF;

  -- Funções de guarda: dono dz23_migrator, search_path fixo, SECURITY INVOKER e nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.purchase_receipt_guard()', 'dz23_private.purchase_receipt_line_guard()',
                                    'dz23_private.purchase_receipt_divergence_guard()'] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_FUNCTION_PUBLIC:%', v_function;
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
    RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5c2_check$;

SET LOCAL search_path TO DEFAULT;
