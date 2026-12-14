-- F5-B6 (ADR-0007 §2.2, §2.9 (f), §2.10; plano: Tarefa B6): ficha técnica versionada e produção simples. Migração para
-- a frente (expand); roda na transação do motor, como dz23_migrator. Nenhum dado existente muda.
--
-- 1. public.inventory_bills_of_materials: a ficha técnica de um produto (item ou variação do catálogo), uma linha por
--    VERSÃO. A versão nova vale a partir de valid_from e a anterior passa a terminar na véspera (valid_to = valid_from − 1;
--    no mesmo dia a anterior fica com período vazio, valid_to = valid_from − 1). Uma só versão aberta (valid_to nulo) por
--    produto. Versão gravada é imutável: só valid_to muda, uma vez, de nulo para a véspera da seguinte. Chave idempotente da
--    criação única por empresa (com a impressão do pedido). Nada é apagado.
-- 2. public.inventory_bom_items: os componentes da versão (produto e quantidade numeric(14,4) POR UNIDADE do acabado).
--    Só-inserção, e só na MESMA transação que criou a versão (versão gravada não ganha componente). O banco recusa o
--    componente igual ao próprio produto (BOM_SELF_REFERENCE); o ciclo indireto (A→B→A) é recusado pelo serviço, com as
--    gravações de ficha da empresa em fila (pg_advisory_xact_lock só na ficha — não é caminho de estoque).
-- 3. public.production_orders: a ordem de produção (T1 da ordem de travas). rascunho → concluida (UMA chamada ao razão
--    com os production_consume e o production_output da mesma origem, na mesma transação) | cancelada; concluida →
--    estornada (UMA chamada ao razão com o estorno de cada movimento, pelo valor exato). Quantidade numeric(15,3) > 0, um
--    depósito (consome e entra no mesmo), lote do acabado quando o produto controla lote. Valores REAIS gravados na
--    conclusão (consumido, custo adicional informado, acabado = consumido + adicional) e no estorno; a prévia é estimada e
--    não é gravada. Chaves idempotentes da criação, da conclusão e do estorno únicas por empresa. Nada é apagado.
-- 4. public.production_order_items: o retrato do consumo calculado na criação (componente, fator 4 casas da versão,
--    quantidade em 3 casas pela NBR 5891 por componente; 0,000 = arredondou para zero e não gera movimento, ADR-0007 §2.2).
--    Só-inserção, só na transação que criou a ordem.
-- RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id; GRANT mínimo ao dz23_app (sem DELETE; UPDATE só em valid_to da
-- ficha e nas colunas de estado da ordem). Funções SECURITY INVOKER, dono dz23_migrator, search_path=pg_catalog, sem
-- EXECUTE para PUBLIC.
--
-- Tamanho: quatro tabelas novas e vazias; nenhuma tabela existente é alterada (só ganham FKs que apontam para elas).
-- Reversão manual: scripts/down/20261213000650_f5_ficha_tecnica_producao.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5b6_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.inventory_locations', 'public.inventory_lots', 'public.inventory_item_stock', 'public.catalog_items',
    'public.catalog_item_variants'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'A migração 20261213000200 (razão de estoque v2, F5-B1) precisa estar aplicada.';
    END IF;
  END LOOP;
END
$f5b6_role$;

-- 1. Ficha técnica (uma linha por versão) ------------------------------------------------------------------------------
CREATE TABLE public.inventory_bills_of_materials (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    product_id uuid NOT NULL,
    item_id uuid NOT NULL,
    variant_id uuid,
    version integer NOT NULL,
    valid_from date NOT NULL,
    valid_to date,
    notes text,
    idempotency_key text NOT NULL,
    request_sha256 text NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT inventory_bills_of_materials_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_bills_of_materials_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT inventory_bills_of_materials_scope_product_id_key UNIQUE (tenant_id, company_id, id, product_id),
    CONSTRAINT inventory_bills_of_materials_version_key UNIQUE (tenant_id, company_id, product_id, version),
    CONSTRAINT inventory_bills_of_materials_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT inventory_bills_of_materials_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT inventory_bills_of_materials_product_check CHECK ((product_id = COALESCE(variant_id, item_id))),
    CONSTRAINT inventory_bills_of_materials_version_check CHECK ((version >= 1)),
    CONSTRAINT inventory_bills_of_materials_validity_check CHECK (((valid_to IS NULL) OR (valid_to >= (valid_from - 1)))),
    CONSTRAINT inventory_bills_of_materials_notes_check CHECK (((notes IS NULL) OR ((pg_catalog.btrim(notes) <> ''::text) AND (pg_catalog.char_length(notes) <= 500)))),
    CONSTRAINT inventory_bills_of_materials_idempotency_check CHECK (((pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128) AND (request_sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT inventory_bills_of_materials_actor_check CHECK ((pg_catalog.btrim(created_by) <> ''::text) AND (pg_catalog.char_length(created_by) <= 200)
      AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))),
    CONSTRAINT inventory_bills_of_materials_item_fkey FOREIGN KEY (tenant_id, company_id, item_id)
      REFERENCES public.catalog_items (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inventory_bills_of_materials_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id)
      REFERENCES public.catalog_item_variants (tenant_id, company_id, item_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_bills_of_materials IS
  'F5-B6 (ADR-0007 §2.2): ficha técnica de um produto, uma linha por versão. A nova vale a partir de valid_from; a anterior termina na véspera. Versão gravada é imutável (só valid_to fecha, uma vez). Nunca apagada.';
COMMENT ON COLUMN public.inventory_bills_of_materials.valid_to IS 'Último dia de vigência (a véspera da versão seguinte). Nulo = versão aberta (só uma por produto). valid_to = valid_from − 1 = período vazio (substituída no mesmo dia).';
CREATE UNIQUE INDEX inventory_bills_of_materials_open_key ON public.inventory_bills_of_materials USING btree (tenant_id, company_id, product_id)
  WHERE (valid_to IS NULL);
CREATE INDEX inventory_bills_of_materials_product_idx ON public.inventory_bills_of_materials USING btree (tenant_id, company_id, product_id, valid_from DESC, version DESC, id DESC);
CREATE INDEX inventory_bills_of_materials_variant_idx ON public.inventory_bills_of_materials USING btree (tenant_id, company_id, item_id, variant_id);

-- 2. Componentes da versão (só-inserção) ------------------------------------------------------------------------------
CREATE TABLE public.inventory_bom_items (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    bom_id uuid NOT NULL,
    line_no integer NOT NULL,
    product_id uuid NOT NULL,
    item_id uuid NOT NULL,
    variant_id uuid,
    quantity numeric(14,4) NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT inventory_bom_items_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_bom_items_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT inventory_bom_items_line_key UNIQUE (tenant_id, company_id, bom_id, line_no),
    CONSTRAINT inventory_bom_items_product_key UNIQUE (tenant_id, company_id, bom_id, product_id),
    CONSTRAINT inventory_bom_items_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT inventory_bom_items_product_check CHECK ((product_id = COALESCE(variant_id, item_id))),
    CONSTRAINT inventory_bom_items_line_check CHECK ((line_no BETWEEN 1 AND 100)),
    CONSTRAINT inventory_bom_items_quantity_check CHECK ((quantity > (0)::numeric)),
    CONSTRAINT inventory_bom_items_actor_check CHECK ((pg_catalog.btrim(created_by) <> ''::text) AND (pg_catalog.char_length(created_by) <= 200)),
    CONSTRAINT inventory_bom_items_bom_fkey FOREIGN KEY (tenant_id, company_id, bom_id)
      REFERENCES public.inventory_bills_of_materials (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inventory_bom_items_item_fkey FOREIGN KEY (tenant_id, company_id, item_id)
      REFERENCES public.catalog_items (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT inventory_bom_items_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id)
      REFERENCES public.catalog_item_variants (tenant_id, company_id, item_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.inventory_bom_items IS
  'F5-B6: componentes de uma versão da ficha técnica (quantidade com 4 casas por unidade do acabado). Só-inserção, na transação que criou a versão; componente igual ao produto é recusado pelo banco.';
CREATE INDEX inventory_bom_items_component_idx ON public.inventory_bom_items USING btree (tenant_id, company_id, product_id);
CREATE INDEX inventory_bom_items_variant_idx ON public.inventory_bom_items USING btree (tenant_id, company_id, item_id, variant_id);

-- 3. Ordem de produção ----------------------------------------------------------------------------------------------------
CREATE TABLE public.production_orders (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    product_id uuid NOT NULL,
    item_id uuid NOT NULL,
    variant_id uuid,
    bom_id uuid NOT NULL,
    location_id uuid NOT NULL,
    quantity numeric(15,3) NOT NULL,
    output_lot_code text,
    output_lot_expires_on date,
    output_lot_manufactured_on date,
    status text DEFAULT 'rascunho'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    reason text,
    idempotency_key text NOT NULL,
    request_sha256 text NOT NULL,
    completed_at timestamp with time zone,
    completed_by text,
    complete_idempotency_key text,
    complete_request_sha256 text,
    extra_cost_cents bigint,
    consumed_value_cents bigint,
    output_value_cents bigint,
    cancelled_at timestamp with time zone,
    cancelled_by text,
    cancel_reason text,
    reversed_at timestamp with time zone,
    reversed_by text,
    reverse_idempotency_key text,
    reverse_request_sha256 text,
    reverse_reason text,
    reversed_output_value_cents bigint,
    reversed_consumed_value_cents bigint,
    reverse_cost_difference_cents bigint,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text,
    CONSTRAINT production_orders_pkey PRIMARY KEY (id),
    CONSTRAINT production_orders_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT production_orders_idempotency_key UNIQUE (tenant_id, company_id, idempotency_key),
    CONSTRAINT production_orders_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT production_orders_product_check CHECK ((product_id = COALESCE(variant_id, item_id))),
    CONSTRAINT production_orders_status_check CHECK ((status = ANY (ARRAY['rascunho'::text, 'concluida'::text, 'cancelada'::text, 'estornada'::text]))),
    CONSTRAINT production_orders_quantity_check CHECK ((quantity > (0)::numeric)),
    CONSTRAINT production_orders_version_check CHECK ((version >= 1)),
    CONSTRAINT production_orders_reason_check CHECK (((reason IS NULL) OR ((pg_catalog.btrim(reason) <> ''::text) AND (pg_catalog.char_length(reason) <= 500)))),
    CONSTRAINT production_orders_output_lot_check CHECK (
      ((output_lot_code IS NULL) AND (output_lot_expires_on IS NULL) AND (output_lot_manufactured_on IS NULL))
      OR ((output_lot_code IS NOT NULL) AND (pg_catalog.btrim(output_lot_code) = output_lot_code) AND (output_lot_code <> ''::text)
          AND (pg_catalog.char_length(output_lot_code) <= 60)
          AND ((output_lot_expires_on IS NULL) OR (output_lot_manufactured_on IS NULL) OR (output_lot_manufactured_on <= output_lot_expires_on)))),
    CONSTRAINT production_orders_idempotency_check CHECK (((pg_catalog.char_length(idempotency_key) BETWEEN 16 AND 128) AND (request_sha256 ~ '^[0-9a-f]{64}$'::text))),
    CONSTRAINT production_orders_completed_check CHECK (
      ((status = ANY (ARRAY['concluida'::text, 'estornada'::text])) = (completed_at IS NOT NULL))
      AND ((completed_at IS NULL) = (completed_by IS NULL)) AND ((completed_at IS NULL) = (complete_idempotency_key IS NULL))
      AND ((completed_at IS NULL) = (complete_request_sha256 IS NULL)) AND ((completed_at IS NULL) = (extra_cost_cents IS NULL))
      AND ((completed_at IS NULL) = (consumed_value_cents IS NULL)) AND ((completed_at IS NULL) = (output_value_cents IS NULL))
      AND ((complete_idempotency_key IS NULL) OR (pg_catalog.char_length(complete_idempotency_key) BETWEEN 16 AND 128))
      AND ((complete_request_sha256 IS NULL) OR (complete_request_sha256 ~ '^[0-9a-f]{64}$'::text))
      AND ((completed_by IS NULL) OR (pg_catalog.char_length(completed_by) BETWEEN 1 AND 200))
      AND ((extra_cost_cents IS NULL) OR ((extra_cost_cents >= 0) AND (extra_cost_cents <= '9007199254740991'::bigint)))
      AND ((consumed_value_cents IS NULL) OR ((consumed_value_cents >= 0) AND (consumed_value_cents <= '9007199254740991'::bigint)))
      AND ((output_value_cents IS NULL) OR (output_value_cents = (consumed_value_cents + extra_cost_cents)))),
    CONSTRAINT production_orders_cancelled_check CHECK (
      ((status = 'cancelada'::text) = (cancelled_at IS NOT NULL)) AND ((status = 'cancelada'::text) = (cancelled_by IS NOT NULL))
      AND ((status = 'cancelada'::text) = (cancel_reason IS NOT NULL))
      AND ((cancel_reason IS NULL) OR ((pg_catalog.btrim(cancel_reason) <> ''::text) AND (pg_catalog.char_length(cancel_reason) <= 500)))
      AND ((cancelled_by IS NULL) OR (pg_catalog.char_length(cancelled_by) BETWEEN 1 AND 200))),
    CONSTRAINT production_orders_reversed_check CHECK (
      ((status = 'estornada'::text) = (reversed_at IS NOT NULL)) AND ((reversed_at IS NULL) = (reversed_by IS NULL))
      AND ((reversed_at IS NULL) = (reverse_idempotency_key IS NULL)) AND ((reversed_at IS NULL) = (reverse_request_sha256 IS NULL))
      AND ((reversed_at IS NULL) = (reverse_reason IS NULL)) AND ((reversed_at IS NULL) = (reversed_output_value_cents IS NULL))
      AND ((reversed_at IS NULL) = (reversed_consumed_value_cents IS NULL)) AND ((reversed_at IS NULL) = (reverse_cost_difference_cents IS NULL))
      AND ((reverse_idempotency_key IS NULL) OR (pg_catalog.char_length(reverse_idempotency_key) BETWEEN 16 AND 128))
      AND ((reverse_request_sha256 IS NULL) OR (reverse_request_sha256 ~ '^[0-9a-f]{64}$'::text))
      AND ((reverse_reason IS NULL) OR ((pg_catalog.btrim(reverse_reason) <> ''::text) AND (pg_catalog.char_length(reverse_reason) <= 500)))
      AND ((reversed_by IS NULL) OR (pg_catalog.char_length(reversed_by) BETWEEN 1 AND 200))
      AND ((reversed_output_value_cents IS NULL) OR ((reversed_output_value_cents >= 0) AND (reversed_output_value_cents <= '9007199254740991'::bigint)))
      AND ((reversed_consumed_value_cents IS NULL) OR (reversed_consumed_value_cents = consumed_value_cents))
      AND ((reverse_cost_difference_cents IS NULL)
           OR (reverse_cost_difference_cents BETWEEN '-9007199254740991'::bigint AND '9007199254740991'::bigint))),
    CONSTRAINT production_orders_actor_check CHECK ((pg_catalog.btrim(created_by) <> ''::text) AND (pg_catalog.char_length(created_by) <= 200)
      AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200))),
    CONSTRAINT production_orders_bom_fkey FOREIGN KEY (tenant_id, company_id, bom_id, product_id)
      REFERENCES public.inventory_bills_of_materials (tenant_id, company_id, id, product_id) ON DELETE RESTRICT,
    CONSTRAINT production_orders_location_fkey FOREIGN KEY (tenant_id, company_id, location_id)
      REFERENCES public.inventory_locations (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT production_orders_item_fkey FOREIGN KEY (tenant_id, company_id, item_id)
      REFERENCES public.catalog_items (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT production_orders_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id)
      REFERENCES public.catalog_item_variants (tenant_id, company_id, item_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.production_orders IS
  'F5-B6 (ADR-0007 §2.9 (f)): ordem de produção. rascunho → concluida (um post do razão: production_consume + production_output da mesma origem, na mesma transação) | cancelada; concluida → estornada (estorno de cada movimento pelo valor exato, uma vez). T1 da ordem de travas. Nunca apagada.';
COMMENT ON COLUMN public.production_orders.output_value_cents IS 'Valor REAL do acabado = Σ consumos gravados pelo razão (custo médio) + custo adicional informado. A prévia mostra só o estimado.';
COMMENT ON COLUMN public.production_orders.reverse_cost_difference_cents IS 'Estorno: valor desejado do acabado − valor que saiu (a saída do acabado é limitada ao valor em estoque; ADR-0007 §2.5 (3)). Fora do razão.';
COMMENT ON COLUMN public.production_orders.version IS 'Sobe a cada mudança de estado; o previewHash da conclusão e do estorno cobre id e versão (os valores estimados ficam fora).';
CREATE UNIQUE INDEX production_orders_complete_key ON public.production_orders USING btree (tenant_id, company_id, complete_idempotency_key)
  WHERE (complete_idempotency_key IS NOT NULL);
CREATE UNIQUE INDEX production_orders_reverse_key ON public.production_orders USING btree (tenant_id, company_id, reverse_idempotency_key)
  WHERE (reverse_idempotency_key IS NOT NULL);
CREATE INDEX production_orders_recent_idx ON public.production_orders USING btree (tenant_id, company_id, created_at DESC, id DESC);
CREATE INDEX production_orders_location_idx ON public.production_orders USING btree (tenant_id, company_id, location_id);
CREATE INDEX production_orders_bom_idx ON public.production_orders USING btree (tenant_id, company_id, bom_id, product_id);
CREATE INDEX production_orders_variant_idx ON public.production_orders USING btree (tenant_id, company_id, item_id, variant_id);

-- 4. Retrato do consumo da ordem (só-inserção) -----------------------------------------------------------------------
CREATE TABLE public.production_order_items (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    production_order_id uuid NOT NULL,
    line_no integer NOT NULL,
    product_id uuid NOT NULL,
    item_id uuid NOT NULL,
    variant_id uuid,
    factor numeric(14,4) NOT NULL,
    quantity numeric(15,3) NOT NULL,
    rounded_to_zero boolean NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT production_order_items_pkey PRIMARY KEY (id),
    CONSTRAINT production_order_items_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT production_order_items_line_key UNIQUE (tenant_id, company_id, production_order_id, line_no),
    CONSTRAINT production_order_items_product_key UNIQUE (tenant_id, company_id, production_order_id, product_id),
    CONSTRAINT production_order_items_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT production_order_items_product_check CHECK ((product_id = COALESCE(variant_id, item_id))),
    CONSTRAINT production_order_items_line_check CHECK ((line_no BETWEEN 1 AND 100)),
    CONSTRAINT production_order_items_factor_check CHECK ((factor > (0)::numeric)),
    CONSTRAINT production_order_items_quantity_check CHECK (((quantity >= (0)::numeric) AND (rounded_to_zero = (quantity = (0)::numeric)))),
    CONSTRAINT production_order_items_actor_check CHECK ((pg_catalog.btrim(created_by) <> ''::text) AND (pg_catalog.char_length(created_by) <= 200)),
    CONSTRAINT production_order_items_order_fkey FOREIGN KEY (tenant_id, company_id, production_order_id)
      REFERENCES public.production_orders (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT production_order_items_item_fkey FOREIGN KEY (tenant_id, company_id, item_id)
      REFERENCES public.catalog_items (tenant_id, company_id, id) ON DELETE RESTRICT,
    CONSTRAINT production_order_items_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id)
      REFERENCES public.catalog_item_variants (tenant_id, company_id, item_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.production_order_items IS
  'F5-B6: consumo calculado na criação da ordem (fator da versão da ficha × quantidade, 3 casas pela NBR 5891 por componente). quantity 0 = arredondou para zero (sem movimento, com trilha inventory.component.rounded_to_zero). Só-inserção; o movimento do razão aponta a linha (origin_line_id).';
CREATE INDEX production_order_items_component_idx ON public.production_order_items USING btree (tenant_id, company_id, product_id);
CREATE INDEX production_order_items_variant_idx ON public.production_order_items USING btree (tenant_id, company_id, item_id, variant_id);

-- 5. Guardas ------------------------------------------------------------------------------------------------------------
-- Ficha: nasce aberta (valid_to nulo); depois só valid_to fecha, uma vez. Recusa até o dono da tabela.
CREATE FUNCTION dz23_private.f5_inventory_boms_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $bom_guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.valid_to IS NOT NULL THEN
      RAISE EXCEPTION 'INVENTORY_BOM_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_BOM_TRANSITION_INVALID',
        DETAIL = 'Toda versão da ficha técnica nasce aberta (sem fim de vigência).';
    END IF;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.product_id IS DISTINCT FROM OLD.product_id OR NEW.item_id IS DISTINCT FROM OLD.item_id OR NEW.variant_id IS DISTINCT FROM OLD.variant_id
     OR NEW.version IS DISTINCT FROM OLD.version OR NEW.valid_from IS DISTINCT FROM OLD.valid_from OR NEW.notes IS DISTINCT FROM OLD.notes
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.request_sha256 IS DISTINCT FROM OLD.request_sha256
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'INVENTORY_BOM_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_BOM_IMMUTABLE',
      DETAIL = 'Versão gravada da ficha técnica não muda: crie uma versão nova.';
  END IF;
  IF OLD.valid_to IS NOT NULL OR NEW.valid_to IS NULL THEN
    RAISE EXCEPTION 'INVENTORY_BOM_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_INVENTORY_BOM_TRANSITION_INVALID',
      DETAIL = 'Só a versão aberta ganha fim de vigência, uma vez (a véspera da versão seguinte).';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$bom_guard$;
ALTER FUNCTION dz23_private.f5_inventory_boms_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_boms_guard() FROM PUBLIC;

CREATE FUNCTION dz23_private.f5_inventory_production_no_delete() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $production_no_delete$
BEGIN
  RAISE EXCEPTION 'INVENTORY_PRODUCTION_NO_DELETE' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_PRODUCTION_NO_DELETE',
    DETAIL = pg_catalog.format('%s em %s: ficha técnica e ordem de produção são documentos do estoque e nunca são apagadas (crie versão nova, cancele o rascunho ou estorne a produção).', TG_OP, TG_TABLE_NAME);
END;
$production_no_delete$;
ALTER FUNCTION dz23_private.f5_inventory_production_no_delete() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_production_no_delete() FROM PUBLIC;

-- Linhas só-inserção (componentes da ficha e retrato da ordem).
CREATE FUNCTION dz23_private.f5_inventory_production_lines_reject() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $production_lines_reject$
BEGIN
  RAISE EXCEPTION 'INVENTORY_PRODUCTION_LINE_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_PRODUCTION_LINE_APPEND_ONLY',
    DETAIL = pg_catalog.format('%s em %s: as linhas da ficha técnica e da ordem de produção só recebem inserção.', TG_OP, TG_TABLE_NAME);
END;
$production_lines_reject$;
ALTER FUNCTION dz23_private.f5_inventory_production_lines_reject() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_production_lines_reject() FROM PUBLIC;

-- Componente: só na transação que criou a versão (created_at = now() da transação) e nunca o próprio produto.
CREATE FUNCTION dz23_private.f5_inventory_bom_items_insert_check() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $bom_items_check$
DECLARE
  v_product uuid;
  v_created timestamp with time zone;
BEGIN
  SELECT b.product_id, b.created_at INTO v_product, v_created
    FROM public.inventory_bills_of_materials AS b
   WHERE b.tenant_id = NEW.tenant_id AND b.company_id = NEW.company_id AND b.id = NEW.bom_id;
  IF v_product IS NOT NULL AND v_product = NEW.product_id THEN
    RAISE EXCEPTION 'BOM_SELF_REFERENCE' USING ERRCODE = '23514', HINT = 'DZ23_BOM_SELF_REFERENCE',
      DETAIL = 'O componente não pode ser o próprio produto da ficha técnica.';
  END IF;
  IF v_created IS NOT NULL AND v_created <> pg_catalog.now() THEN
    RAISE EXCEPTION 'INVENTORY_BOM_ITEMS_FROZEN' USING ERRCODE = '42501', HINT = 'DZ23_INVENTORY_BOM_ITEMS_FROZEN',
      DETAIL = 'Versão gravada da ficha técnica não ganha componente: crie uma versão nova.';
  END IF;
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$bom_items_check$;
ALTER FUNCTION dz23_private.f5_inventory_bom_items_insert_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_inventory_bom_items_insert_check() FROM PUBLIC;

-- Ordem: nasce rascunho, versão 1; depois rascunho → concluida | cancelada e concluida → estornada, versão + 1.
CREATE FUNCTION dz23_private.f5_production_orders_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $production_guard$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'rascunho' OR NEW.version <> 1 OR NEW.completed_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL OR NEW.reversed_at IS NOT NULL THEN
      RAISE EXCEPTION 'PRODUCTION_ORDER_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PRODUCTION_ORDER_TRANSITION_INVALID',
        DETAIL = 'Toda ordem de produção nasce em rascunho, na versão 1.';
    END IF;
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := NEW.created_at;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.product_id IS DISTINCT FROM OLD.product_id OR NEW.item_id IS DISTINCT FROM OLD.item_id OR NEW.variant_id IS DISTINCT FROM OLD.variant_id
     OR NEW.bom_id IS DISTINCT FROM OLD.bom_id OR NEW.location_id IS DISTINCT FROM OLD.location_id OR NEW.quantity IS DISTINCT FROM OLD.quantity
     OR NEW.output_lot_code IS DISTINCT FROM OLD.output_lot_code OR NEW.output_lot_expires_on IS DISTINCT FROM OLD.output_lot_expires_on
     OR NEW.output_lot_manufactured_on IS DISTINCT FROM OLD.output_lot_manufactured_on OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR NEW.request_sha256 IS DISTINCT FROM OLD.request_sha256
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'PRODUCTION_ORDER_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PRODUCTION_ORDER_IMMUTABLE',
      DETAIL = 'Produto, ficha, depósito, quantidade, lote e pedido de uma ordem de produção não mudam: cancele e crie outra.';
  END IF;
  IF NOT ((OLD.status = 'rascunho' AND NEW.status IN ('concluida', 'cancelada')) OR (OLD.status = 'concluida' AND NEW.status = 'estornada'))
     OR NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'PRODUCTION_ORDER_TRANSITION_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PRODUCTION_ORDER_TRANSITION_INVALID',
      DETAIL = pg_catalog.format('Transição de %s para %s não permitida (ou versão fora de sequência).', OLD.status, NEW.status);
  END IF;
  IF OLD.status = 'concluida' AND (NEW.completed_at IS DISTINCT FROM OLD.completed_at OR NEW.completed_by IS DISTINCT FROM OLD.completed_by
     OR NEW.complete_idempotency_key IS DISTINCT FROM OLD.complete_idempotency_key OR NEW.complete_request_sha256 IS DISTINCT FROM OLD.complete_request_sha256
     OR NEW.extra_cost_cents IS DISTINCT FROM OLD.extra_cost_cents OR NEW.consumed_value_cents IS DISTINCT FROM OLD.consumed_value_cents
     OR NEW.output_value_cents IS DISTINCT FROM OLD.output_value_cents) THEN
    RAISE EXCEPTION 'PRODUCTION_ORDER_IMMUTABLE' USING ERRCODE = '42501', HINT = 'DZ23_PRODUCTION_ORDER_IMMUTABLE',
      DETAIL = 'A conclusão gravada de uma ordem de produção não muda; o estorno é registrado à parte.';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$production_guard$;
ALTER FUNCTION dz23_private.f5_production_orders_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_production_orders_guard() FROM PUBLIC;

-- Retrato da ordem: só na transação que criou a ordem (ainda em rascunho, versão 1).
CREATE FUNCTION dz23_private.f5_production_order_items_insert_check() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $production_items_check$
DECLARE
  v_created timestamp with time zone;
  v_status text;
BEGIN
  SELECT o.created_at, o.status INTO v_created, v_status
    FROM public.production_orders AS o
   WHERE o.tenant_id = NEW.tenant_id AND o.company_id = NEW.company_id AND o.id = NEW.production_order_id;
  IF v_created IS NOT NULL AND (v_created <> pg_catalog.now() OR v_status <> 'rascunho') THEN
    RAISE EXCEPTION 'PRODUCTION_ORDER_ITEMS_FROZEN' USING ERRCODE = '42501', HINT = 'DZ23_PRODUCTION_ORDER_ITEMS_FROZEN',
      DETAIL = 'O consumo da ordem é calculado na criação e não muda depois: cancele e crie outra ordem.';
  END IF;
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$production_items_check$;
ALTER FUNCTION dz23_private.f5_production_order_items_insert_check() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f5_production_order_items_insert_check() FROM PUBLIC;

CREATE TRIGGER trg_inventory_boms_guard BEFORE INSERT OR UPDATE ON public.inventory_bills_of_materials
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_boms_guard();
CREATE TRIGGER trg_inventory_boms_no_delete BEFORE DELETE ON public.inventory_bills_of_materials
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_production_no_delete();
CREATE TRIGGER trg_inventory_boms_no_truncate BEFORE TRUNCATE ON public.inventory_bills_of_materials
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_inventory_production_no_delete();
CREATE TRIGGER trg_inventory_bom_items_insert_check BEFORE INSERT ON public.inventory_bom_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_bom_items_insert_check();
CREATE TRIGGER trg_inventory_bom_items_append_only BEFORE UPDATE OR DELETE ON public.inventory_bom_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_production_lines_reject();
CREATE TRIGGER trg_inventory_bom_items_no_truncate BEFORE TRUNCATE ON public.inventory_bom_items
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_inventory_production_lines_reject();
CREATE TRIGGER trg_production_orders_guard BEFORE INSERT OR UPDATE ON public.production_orders
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_production_orders_guard();
CREATE TRIGGER trg_production_orders_no_delete BEFORE DELETE ON public.production_orders
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_production_no_delete();
CREATE TRIGGER trg_production_orders_no_truncate BEFORE TRUNCATE ON public.production_orders
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_inventory_production_no_delete();
CREATE TRIGGER trg_production_order_items_insert_check BEFORE INSERT ON public.production_order_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_production_order_items_insert_check();
CREATE TRIGGER trg_production_order_items_append_only BEFORE UPDATE OR DELETE ON public.production_order_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_inventory_production_lines_reject();
CREATE TRIGGER trg_production_order_items_no_truncate BEFORE TRUNCATE ON public.production_order_items
  FOR EACH STATEMENT EXECUTE FUNCTION dz23_private.f5_inventory_production_lines_reject();

-- 6. RLS e privilégios ---------------------------------------------------------------------------------------------------
ALTER TABLE public.inventory_bills_of_materials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_bills_of_materials FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_bills_of_materials_app_select ON public.inventory_bills_of_materials FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_bills_of_materials_app_insert ON public.inventory_bills_of_materials FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_bills_of_materials_app_update ON public.inventory_bills_of_materials FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_bills_of_materials_migrator ON public.inventory_bills_of_materials TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.inventory_bom_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_bom_items FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_bom_items_app_select ON public.inventory_bom_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_bom_items_app_insert ON public.inventory_bom_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_bom_items_migrator ON public.inventory_bom_items TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.production_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.production_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY production_orders_app_select ON public.production_orders FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY production_orders_app_insert ON public.production_orders FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY production_orders_app_update ON public.production_orders FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY production_orders_migrator ON public.production_orders TO dz23_migrator USING (true) WITH CHECK (true);

ALTER TABLE public.production_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.production_order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY production_order_items_app_select ON public.production_order_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY production_order_items_app_insert ON public.production_order_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY production_order_items_migrator ON public.production_order_items TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão SELECT/INSERT/UPDATE/DELETE a dz23_app em tabela nova: tira tudo antes do GRANT
-- mínimo. Sem DELETE; UPDATE só no fim de vigência da ficha e nas colunas de estado da ordem.
REVOKE ALL ON TABLE public.inventory_bills_of_materials FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_bills_of_materials FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.inventory_bills_of_materials TO dz23_app;
GRANT UPDATE (valid_to, updated_by) ON TABLE public.inventory_bills_of_materials TO dz23_app;
REVOKE ALL ON TABLE public.inventory_bom_items FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_bom_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.inventory_bom_items TO dz23_app;
REVOKE ALL ON TABLE public.production_orders FROM PUBLIC;
REVOKE ALL ON TABLE public.production_orders FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.production_orders TO dz23_app;
GRANT UPDATE (status, version, completed_at, completed_by, complete_idempotency_key, complete_request_sha256, extra_cost_cents, consumed_value_cents,
  output_value_cents, cancelled_at, cancelled_by, cancel_reason, reversed_at, reversed_by, reverse_idempotency_key, reverse_request_sha256, reverse_reason,
  reversed_output_value_cents, reversed_consumed_value_cents, reverse_cost_difference_cents, updated_by) ON TABLE public.production_orders TO dz23_app;
REVOKE ALL ON TABLE public.production_order_items FROM PUBLIC;
REVOKE ALL ON TABLE public.production_order_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.production_order_items TO dz23_app;

-- 7. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------
DO $f5b6_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_table text;
  v_role text;
  v_privilege text;
  v_column text;
  v_name text;
  v_function pg_catalog.regprocedure;
  v_trigger text;
  v_count bigint;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['inventory_bills_of_materials', 'inventory_bom_items', 'production_orders', 'production_order_items'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                    WHERE c.oid = ('public.' || v_table)::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_RLS_MISSING:%', v_table;
    END IF;
  END LOOP;
  FOREACH v_table IN ARRAY ARRAY['inventory_bills_of_materials', 'production_orders'] LOOP
    SELECT pg_catalog.count(*) INTO v_count FROM pg_catalog.pg_policy AS p WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass;
    IF v_count <> 4 THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_POLICY_MISSING:%:%', v_table, v_count;
    END IF;
  END LOOP;
  FOREACH v_table IN ARRAY ARRAY['inventory_bom_items', 'production_order_items'] LOOP
    SELECT pg_catalog.count(*) INTO v_count FROM pg_catalog.pg_policy AS p WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass;
    IF v_count <> 3 OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy AS p WHERE p.polrelid = ('public.' || v_table)::pg_catalog.regclass AND p.polcmd = 'w') THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_POLICY_MISSING:%:%', v_table, v_count;
    END IF;
  END LOOP;

  -- Privilégios: sem DELETE/TRUNCATE para ninguém da aplicação; outros papéis sem nada; o app só com o mínimo.
  FOREACH v_table IN ARRAY ARRAY['public.inventory_bills_of_materials', 'public.inventory_bom_items', 'public.production_orders', 'public.production_order_items'] LOOP
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      -- Um privilégio por chamada (lista separada por vírgula responde "algum deles", FIX-O9).
      FOREACH v_privilege IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF pg_catalog.has_table_privilege(v_role, v_table, v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_PRIVILEGE:%:%:%', v_table, v_role, v_privilege;
        END IF;
      END LOOP;
      IF v_role <> 'dz23_app' THEN
        FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE'] LOOP
          IF pg_catalog.has_any_column_privilege(v_role, v_table, v_privilege) THEN
            RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_PRIVILEGE:%:%:%', v_table, v_role, v_privilege;
          END IF;
        END LOOP;
      END IF;
    END LOOP;
    IF NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'SELECT') OR NOT pg_catalog.has_table_privilege('dz23_app', v_table, 'INSERT')
       OR pg_catalog.has_table_privilege('dz23_app', v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_PRIVILEGE:dz23_app:%:acesso-minimo', v_table;
    END IF;
  END LOOP;
  FOREACH v_table IN ARRAY ARRAY['public.inventory_bom_items', 'public.production_order_items'] LOOP
    IF pg_catalog.has_any_column_privilege('dz23_app', v_table, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_PRIVILEGE:dz23_app:%:UPDATE', v_table;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'product_id', 'item_id', 'variant_id', 'version', 'valid_from', 'notes',
    'idempotency_key', 'request_sha256', 'created_at', 'created_by', 'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.inventory_bills_of_materials', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_PRIVILEGE:dz23_app:inventory_bills_of_materials.%', v_column;
    END IF;
  END LOOP;
  FOREACH v_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'product_id', 'item_id', 'variant_id', 'bom_id', 'location_id', 'quantity',
    'output_lot_code', 'output_lot_expires_on', 'output_lot_manufactured_on', 'reason', 'idempotency_key', 'request_sha256', 'created_at', 'created_by',
    'updated_at'] LOOP
    IF pg_catalog.has_column_privilege('dz23_app', 'public.production_orders', v_column, 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_PRIVILEGE:dz23_app:production_orders.%', v_column;
    END IF;
  END LOOP;

  FOREACH v_trigger IN ARRAY ARRAY['inventory_bills_of_materials:trg_inventory_boms_guard', 'inventory_bills_of_materials:trg_inventory_boms_no_delete',
    'inventory_bills_of_materials:trg_inventory_boms_no_truncate', 'inventory_bom_items:trg_inventory_bom_items_insert_check',
    'inventory_bom_items:trg_inventory_bom_items_append_only', 'inventory_bom_items:trg_inventory_bom_items_no_truncate',
    'production_orders:trg_production_orders_guard', 'production_orders:trg_production_orders_no_delete', 'production_orders:trg_production_orders_no_truncate',
    'production_order_items:trg_production_order_items_insert_check', 'production_order_items:trg_production_order_items_append_only',
    'production_order_items:trg_production_order_items_no_truncate'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger AS t
                    WHERE t.tgrelid = ('public.' || pg_catalog.split_part(v_trigger, ':', 1))::pg_catalog.regclass
                      AND t.tgname = pg_catalog.split_part(v_trigger, ':', 2) AND NOT t.tgisinternal AND t.tgenabled <> 'D') THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_TRIGGER_MISSING:%', v_trigger;
    END IF;
  END LOOP;

  -- Funções novas: dono dz23_migrator, search_path fixo, nenhuma SECURITY DEFINER, nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.f5_inventory_boms_guard()', 'dz23_private.f5_inventory_production_no_delete()',
    'dz23_private.f5_inventory_production_lines_reject()', 'dz23_private.f5_inventory_bom_items_insert_check()',
    'dz23_private.f5_production_orders_guard()', 'dz23_private.f5_production_order_items_insert_check()']::pg_catalog.regprocedure[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function AND p.proowner = v_migrator AND NOT p.prosecdef
         AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid = v_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee <> p.proowner))) THEN
      RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_FUNCTION_UNSAFE:acl:%', v_function;
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = 'inventory_bills_of_materials_open_key')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = 'production_orders_complete_key')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND indexname = 'production_orders_reverse_key')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'production_orders_bom_fkey' AND contype = 'f') THEN
    RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_INDEX_MISSING';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_name
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_name IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5b6_check$;

SET LOCAL search_path TO DEFAULT;
