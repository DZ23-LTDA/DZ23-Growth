-- F2-B2: catálogo de produtos, serviços, variações e kits. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Só cria (tabelas, funções, gatilhos, índices); não altera
-- tabela existente nem apaga dado. Os produtos de workspace_records ('products') são copiados para
-- cá na E3 (mesmo id, legacy_source = 'workspace').
--
-- Tabelas (todas por empresa, com as colunas padrão da F2 e a chave (tenant_id, company_id, id)
-- para FK composta — referência a linha de outra empresa é impossível até para o migrador):
--   catalog_categories     categorias (nome único sem caixa na empresa; pai opcional)
--   catalog_items          produto, serviço ou kit; preço numeric(14,2); dados fiscais só com dígitos
--                          (NCM 8, CEST 7, NBS 9, cClassTrib 6, LC 116 "01.07", origem 0–8); busca
--                          (search_text), importação (import_batch_id), demonstração (is_demo) e
--                          origem antiga (legacy_source)
--   catalog_item_variants  variações (atributos objeto não vazio; combinação única sem caixa pela
--                          coluna gerada attributes_key; SKU e GTIN próprios)
--   catalog_kit_components itens do kit (quantidade numeric(14,4) > 0, preço no kit, variação
--                          sempre do próprio componente pela FK composta)
--
-- Regras que o banco garante (última linha de defesa; a aplicação confere antes e dá a mensagem):
--   1. SKU único ativo na empresa entre itens E variações: índice único parcial em cada tabela e o
--      gatilho catalog_sku_guard, que confere a OUTRA tabela sob trava consultiva da transação
--      (pg_advisory_xact_lock por empresa + SKU sem caixa). Duas transações concorrentes com o
--      mesmo SKU (item numa, variação na outra) fazem fila; a segunda vê a primeira confirmada e
--      falha com CATALOG_SKU_DUPLICATE (SQLSTATE 23505).
--   2. Kit não contém kit (KIT_NESTED), nem a si mesmo (CHECK), e só kit tem componente
--      (KIT_NOT_ALLOWED): gatilho catalog_kit_component_guard.
--   3. Tipo do item é imutável (CATALOG_TYPE_IMMUTABLE: kit virar produto deixaria componentes
--      órfãos; produto virar kit poderia aninhar kit). Chave (id, tenant_id, company_id),
--      created_at e created_by imutáveis (CATALOG_KEY_IMMUTABLE); updated_at carimbado pelo banco.
--   4. search_text sempre calculado pelo banco (nome, SKU, GTIN, NCM, SKU compacto e descrição),
--      com dz23_private.search_normalize da F1-G1: "cafe" acha "Café".
--
-- Exclusão: lógica (deleted_at) em categorias, itens e variações — venda, contrato e histórico
-- continuam apontando para o item. Por isso dz23_app NÃO tem DELETE nelas nem política _app_delete
-- (desvio consciente do bloco padrão: um DELETE por engano apagaria o histórico). Só os
-- componentes do kit são trocados por inteiro na edição (apagar e regravar), com _app_delete.
--
-- Funções: todas SECURITY INVOKER com search_path fixo e sem EXECUTE para PUBLIC (gatilho não
-- exige EXECUTE de quem grava). Como invocador, as consultas dos gatilhos passam pelo RLS da
-- empresa da transação e ainda filtram tenant_id/company_id explicitamente (o migrador, na E3,
-- vê tudo pela política _migrator).
--
-- lock_timeout curto: CREATE pega trava rápida; com fila de bloqueio, falha rápido em vez de
-- parar a API. Reversão manual: scripts/down/20261202000500_f2_catalogo.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_catalogo_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_CATALOGO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.search_normalize(text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.search_compact(text)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_namespace n ON n.oid = o.opcnamespace
                     WHERE o.opcname = 'gin_trgm_ops' AND n.nspname = 'public') THEN
    RAISE EXCEPTION 'DZ23_F2_CATALOGO_SEARCH_MISSING'
      USING HINT = 'A busca da F1-G1 (20261201140000_workspace_search.sql) precisa estar aplicada.';
  END IF;
END
$f2_catalogo_role$;

CREATE TABLE public.catalog_categories (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    parent_id uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT catalog_categories_pkey PRIMARY KEY (id),
    CONSTRAINT catalog_categories_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT catalog_categories_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT catalog_categories_name_check CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 80),
    CONSTRAINT catalog_categories_parent_check CHECK ((parent_id IS NULL) OR (parent_id <> id)),
    CONSTRAINT catalog_categories_parent_fkey FOREIGN KEY (tenant_id, company_id, parent_id) REFERENCES public.catalog_categories(tenant_id, company_id, id)
);

CREATE TABLE public.catalog_items (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    type text NOT NULL,
    format text DEFAULT 'simples' NOT NULL,
    name text NOT NULL,
    sku text NOT NULL,
    gtin text,
    unit text DEFAULT 'UN' NOT NULL,
    sale_price numeric(14,2) DEFAULT 0 NOT NULL,
    cost_price numeric(14,2),
    category_id uuid,
    description text,
    ncm text,
    cest text,
    origin smallint,
    nbs text,
    cclasstrib text,
    ind_op text,
    service_code_lc116 text,
    gross_weight_kg numeric(14,4),
    net_weight_kg numeric(14,4),
    kit_pricing text,
    active boolean DEFAULT true NOT NULL,
    owner_id text NOT NULL,
    import_batch_id uuid,
    is_demo boolean DEFAULT false NOT NULL,
    legacy_source text,
    search_text text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT catalog_items_pkey PRIMARY KEY (id),
    CONSTRAINT catalog_items_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT catalog_items_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT catalog_items_type_check CHECK (type IN ('produto', 'servico', 'kit')),
    CONSTRAINT catalog_items_format_check CHECK (format IN ('simples', 'com_variacao')),
    CONSTRAINT catalog_items_variation_check CHECK ((type = 'produto') OR (format = 'simples')),
    CONSTRAINT catalog_items_kit_pricing_check CHECK ((type = 'kit') = (kit_pricing IS NOT NULL)),
    CONSTRAINT catalog_items_kit_pricing_value_check CHECK ((kit_pricing IS NULL) OR (kit_pricing IN ('soma', 'fixo'))),
    CONSTRAINT catalog_items_name_check CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
    CONSTRAINT catalog_items_sku_check CHECK (pg_catalog.char_length(pg_catalog.btrim(sku)) BETWEEN 1 AND 60),
    CONSTRAINT catalog_items_gtin_check CHECK ((gtin IS NULL) OR (gtin ~ '^([0-9]{8}|[0-9]{12,14})$'::text)),
    CONSTRAINT catalog_items_unit_check CHECK (unit ~ '^[A-Z0-9]{1,6}$'::text),
    CONSTRAINT catalog_items_sale_price_check CHECK (sale_price >= (0)::numeric),
    CONSTRAINT catalog_items_cost_price_check CHECK ((cost_price IS NULL) OR (cost_price >= (0)::numeric)),
    CONSTRAINT catalog_items_description_check CHECK ((description IS NULL) OR (pg_catalog.char_length(description) <= 10000)),
    CONSTRAINT catalog_items_ncm_check CHECK ((ncm IS NULL) OR (ncm ~ '^[0-9]{8}$'::text)),
    CONSTRAINT catalog_items_cest_check CHECK ((cest IS NULL) OR (cest ~ '^[0-9]{7}$'::text)),
    CONSTRAINT catalog_items_origin_check CHECK ((origin IS NULL) OR ((origin >= 0) AND (origin <= 8))),
    CONSTRAINT catalog_items_nbs_check CHECK ((nbs IS NULL) OR (nbs ~ '^[0-9]{9}$'::text)),
    CONSTRAINT catalog_items_cclasstrib_check CHECK ((cclasstrib IS NULL) OR (cclasstrib ~ '^[0-9]{6}$'::text)),
    CONSTRAINT catalog_items_ind_op_check CHECK ((ind_op IS NULL) OR (pg_catalog.char_length(ind_op) BETWEEN 1 AND 20)),
    CONSTRAINT catalog_items_service_code_check CHECK ((service_code_lc116 IS NULL) OR (service_code_lc116 ~ '^[0-9]{2}\.[0-9]{2}$'::text)),
    CONSTRAINT catalog_items_weight_check CHECK (((gross_weight_kg IS NULL) OR (gross_weight_kg >= (0)::numeric)) AND ((net_weight_kg IS NULL) OR (net_weight_kg >= (0)::numeric))),
    CONSTRAINT catalog_items_owner_check CHECK (pg_catalog.char_length(owner_id) BETWEEN 1 AND 200),
    CONSTRAINT catalog_items_legacy_source_check CHECK ((legacy_source IS NULL) OR (pg_catalog.char_length(legacy_source) BETWEEN 1 AND 40)),
    CONSTRAINT catalog_items_category_fkey FOREIGN KEY (tenant_id, company_id, category_id) REFERENCES public.catalog_categories(tenant_id, company_id, id)
);

CREATE TABLE public.catalog_item_variants (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    item_id uuid NOT NULL,
    attributes jsonb NOT NULL,
    attributes_key text GENERATED ALWAYS AS (((pg_catalog.lower((attributes)::text))::jsonb)::text) STORED,
    sku text NOT NULL,
    gtin text,
    sale_price numeric(14,2),
    cost_price numeric(14,2),
    active boolean DEFAULT true NOT NULL,
    position integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT catalog_item_variants_pkey PRIMARY KEY (id),
    CONSTRAINT catalog_item_variants_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT catalog_item_variants_item_key UNIQUE (tenant_id, company_id, item_id, id),
    CONSTRAINT catalog_item_variants_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT catalog_item_variants_attributes_check CHECK ((pg_catalog.jsonb_typeof(attributes) = 'object'::text) AND (attributes <> '{}'::jsonb)),
    CONSTRAINT catalog_item_variants_sku_check CHECK (pg_catalog.char_length(pg_catalog.btrim(sku)) BETWEEN 1 AND 60),
    CONSTRAINT catalog_item_variants_gtin_check CHECK ((gtin IS NULL) OR (gtin ~ '^([0-9]{8}|[0-9]{12,14})$'::text)),
    CONSTRAINT catalog_item_variants_price_check CHECK (((sale_price IS NULL) OR (sale_price >= (0)::numeric)) AND ((cost_price IS NULL) OR (cost_price >= (0)::numeric))),
    CONSTRAINT catalog_item_variants_item_fkey FOREIGN KEY (tenant_id, company_id, item_id) REFERENCES public.catalog_items(tenant_id, company_id, id) ON DELETE CASCADE
);

CREATE TABLE public.catalog_kit_components (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    kit_item_id uuid NOT NULL,
    component_item_id uuid NOT NULL,
    component_variant_id uuid,
    quantity numeric(14,4) NOT NULL,
    unit_price numeric(14,2) DEFAULT 0 NOT NULL,
    position integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT catalog_kit_components_pkey PRIMARY KEY (id),
    CONSTRAINT catalog_kit_components_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT catalog_kit_components_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT catalog_kit_components_quantity_check CHECK (quantity > (0)::numeric),
    CONSTRAINT catalog_kit_components_unit_price_check CHECK (unit_price >= (0)::numeric),
    CONSTRAINT catalog_kit_components_self_check CHECK (kit_item_id <> component_item_id),
    CONSTRAINT catalog_kit_components_kit_fkey FOREIGN KEY (tenant_id, company_id, kit_item_id) REFERENCES public.catalog_items(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT catalog_kit_components_component_fkey FOREIGN KEY (tenant_id, company_id, component_item_id) REFERENCES public.catalog_items(tenant_id, company_id, id),
    CONSTRAINT catalog_kit_components_variant_fkey FOREIGN KEY (tenant_id, company_id, component_item_id, component_variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, item_id, id)
);

-- Índices: lista por empresa, FKs e unicidade ativa (deleted_at IS NULL libera o SKU e o nome).
CREATE UNIQUE INDEX uq_catalog_categories_name ON public.catalog_categories USING btree (tenant_id, company_id, pg_catalog.lower(name)) WHERE (deleted_at IS NULL);
CREATE INDEX idx_catalog_categories_scope_parent ON public.catalog_categories USING btree (tenant_id, company_id, parent_id) WHERE (parent_id IS NOT NULL);
CREATE UNIQUE INDEX uq_catalog_items_sku ON public.catalog_items USING btree (tenant_id, company_id, pg_catalog.lower(sku)) WHERE (deleted_at IS NULL);
CREATE INDEX idx_catalog_items_scope_name ON public.catalog_items USING btree (tenant_id, company_id, name) WHERE (deleted_at IS NULL);
CREATE INDEX idx_catalog_items_scope_category ON public.catalog_items USING btree (tenant_id, company_id, category_id) WHERE ((deleted_at IS NULL) AND (category_id IS NOT NULL));
CREATE INDEX idx_catalog_items_scope_import_batch ON public.catalog_items USING btree (tenant_id, company_id, import_batch_id) WHERE (import_batch_id IS NOT NULL);
CREATE INDEX idx_catalog_items_search_text ON public.catalog_items USING gin (search_text public.gin_trgm_ops) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX uq_catalog_item_variants_sku ON public.catalog_item_variants USING btree (tenant_id, company_id, pg_catalog.lower(sku)) WHERE (deleted_at IS NULL);
CREATE UNIQUE INDEX uq_catalog_item_variants_combination ON public.catalog_item_variants USING btree (tenant_id, company_id, item_id, attributes_key) WHERE (deleted_at IS NULL);
CREATE INDEX idx_catalog_item_variants_scope_item ON public.catalog_item_variants USING btree (tenant_id, company_id, item_id);
CREATE INDEX idx_catalog_kit_components_scope_kit ON public.catalog_kit_components USING btree (tenant_id, company_id, kit_item_id);
CREATE INDEX idx_catalog_kit_components_scope_component ON public.catalog_kit_components USING btree (tenant_id, company_id, component_item_id);

-- 1. SKU único entre itens e variações (a outra tabela, sob trava consultiva por empresa + SKU).
CREATE FUNCTION dz23_private.catalog_sku_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $sku_guard$
DECLARE
  sku_key text;
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN
    RETURN NEW;
  END IF;
  sku_key := pg_catalog.lower(NEW.sku);
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    pg_catalog.concat_ws('|', 'dz23.catalog_sku', NEW.tenant_id, NEW.company_id, sku_key), 0));
  IF TG_TABLE_NAME = 'catalog_items' THEN
    IF EXISTS (
      SELECT 1 FROM public.catalog_item_variants v
       WHERE v.tenant_id = NEW.tenant_id AND v.company_id = NEW.company_id
         AND pg_catalog.lower(v.sku) = sku_key AND v.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'CATALOG_SKU_DUPLICATE' USING ERRCODE = '23505',
        DETAIL = 'O código (SKU) já é de uma variação nesta empresa.';
    END IF;
  ELSE
    IF EXISTS (
      SELECT 1 FROM public.catalog_items i
       WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id
         AND pg_catalog.lower(i.sku) = sku_key AND i.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'CATALOG_SKU_DUPLICATE' USING ERRCODE = '23505',
        DETAIL = 'O código (SKU) já é de um item nesta empresa.';
    END IF;
  END IF;
  RETURN NEW;
END;
$sku_guard$;
REVOKE ALL ON FUNCTION dz23_private.catalog_sku_guard() FROM PUBLIC;

-- 2. Componente de kit: o dono é kit e o componente não é kit.
CREATE FUNCTION dz23_private.catalog_kit_component_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $kit_guard$
DECLARE
  kit_type text;
  component_type text;
BEGIN
  SELECT i.type INTO kit_type FROM public.catalog_items i
   WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.kit_item_id;
  SELECT i.type INTO component_type FROM public.catalog_items i
   WHERE i.tenant_id = NEW.tenant_id AND i.company_id = NEW.company_id AND i.id = NEW.component_item_id;
  IF kit_type IS DISTINCT FROM 'kit' THEN
    RAISE EXCEPTION 'KIT_NOT_ALLOWED' USING ERRCODE = '23514',
      DETAIL = 'Só um kit tem itens dentro.';
  END IF;
  IF component_type = 'kit' THEN
    RAISE EXCEPTION 'KIT_NESTED' USING ERRCODE = '23514',
      DETAIL = 'Um kit não pode conter outro kit.';
  END IF;
  RETURN NEW;
END;
$kit_guard$;
REVOKE ALL ON FUNCTION dz23_private.catalog_kit_component_guard() FROM PUBLIC;

-- 3. Linha: chave e criação imutáveis, tipo do item imutável, updated_at do banco.
CREATE FUNCTION dz23_private.catalog_row_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $row_guard$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'CATALOG_KEY_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Empresa, identificador e criação de um registro do catálogo não mudam.';
  END IF;
  -- IF aninhado: o PL/pgSQL não para no primeiro falso do AND, e NEW.type só existe em catalog_items.
  IF TG_TABLE_NAME = 'catalog_items' THEN
    IF NEW.type IS DISTINCT FROM OLD.type THEN
      RAISE EXCEPTION 'CATALOG_TYPE_IMMUTABLE' USING ERRCODE = '23514',
        DETAIL = 'O tipo do item (produto, serviço ou kit) não muda; duplique o item com o tipo certo.';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$row_guard$;
REVOKE ALL ON FUNCTION dz23_private.catalog_row_guard() FROM PUBLIC;

-- 4. search_text: campos curtos e SKU compacto primeiro; a descrição por último (corte em 4000).
CREATE FUNCTION dz23_private.set_catalog_item_search_text() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $search$
BEGIN
  NEW.search_text := pg_catalog.left(pg_catalog.concat_ws(' ',
    NULLIF(dz23_private.search_normalize(pg_catalog.concat_ws(' ', NEW.name, NEW.sku, NEW.gtin, NEW.ncm)), ''),
    NULLIF(dz23_private.search_compact(NEW.sku), ''),
    NULLIF(dz23_private.search_normalize(NEW.description), '')), 4000);
  RETURN NEW;
END;
$search$;
REVOKE ALL ON FUNCTION dz23_private.set_catalog_item_search_text() FROM PUBLIC;

CREATE TRIGGER trg_catalog_items_sku_guard BEFORE INSERT OR UPDATE OF sku, deleted_at ON public.catalog_items FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_sku_guard();
CREATE TRIGGER trg_catalog_item_variants_sku_guard BEFORE INSERT OR UPDATE OF sku, deleted_at ON public.catalog_item_variants FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_sku_guard();
CREATE TRIGGER trg_catalog_kit_components_guard BEFORE INSERT OR UPDATE ON public.catalog_kit_components FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_kit_component_guard();
CREATE TRIGGER trg_catalog_items_search_text BEFORE INSERT OR UPDATE ON public.catalog_items FOR EACH ROW EXECUTE FUNCTION dz23_private.set_catalog_item_search_text();
CREATE TRIGGER trg_catalog_categories_row_guard BEFORE UPDATE ON public.catalog_categories FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_row_guard();
CREATE TRIGGER trg_catalog_items_row_guard BEFORE UPDATE ON public.catalog_items FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_row_guard();
CREATE TRIGGER trg_catalog_item_variants_row_guard BEFORE UPDATE ON public.catalog_item_variants FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_row_guard();
CREATE TRIGGER trg_catalog_kit_components_row_guard BEFORE UPDATE ON public.catalog_kit_components FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_row_guard();

-- RLS: ligado e forçado; app só na empresa da transação (sem escopo, nada); migrador vê tudo.
ALTER TABLE public.catalog_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.catalog_categories FORCE ROW LEVEL SECURITY;
CREATE POLICY catalog_categories_app_select ON public.catalog_categories FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_categories_app_insert ON public.catalog_categories FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_categories_app_update ON public.catalog_categories FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_categories_migrator ON public.catalog_categories TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.catalog_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.catalog_items FORCE ROW LEVEL SECURITY;
CREATE POLICY catalog_items_app_select ON public.catalog_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_items_app_insert ON public.catalog_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_items_app_update ON public.catalog_items FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_items_migrator ON public.catalog_items TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.catalog_item_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.catalog_item_variants FORCE ROW LEVEL SECURITY;
CREATE POLICY catalog_item_variants_app_select ON public.catalog_item_variants FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_item_variants_app_insert ON public.catalog_item_variants FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_item_variants_app_update ON public.catalog_item_variants FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_item_variants_migrator ON public.catalog_item_variants TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.catalog_kit_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.catalog_kit_components FORCE ROW LEVEL SECURITY;
CREATE POLICY catalog_kit_components_app_select ON public.catalog_kit_components FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_kit_components_app_insert ON public.catalog_kit_components FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_kit_components_app_update ON public.catalog_kit_components FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_kit_components_app_delete ON public.catalog_kit_components FOR DELETE TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY catalog_kit_components_migrator ON public.catalog_kit_components TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE ao app)
-- antes do GRANT. Sem DELETE fora dos componentes, sem TRUNCATE/REFERENCES/TRIGGER.
REVOKE ALL ON TABLE public.catalog_categories FROM PUBLIC;
REVOKE ALL ON TABLE public.catalog_categories FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.catalog_items FROM PUBLIC;
REVOKE ALL ON TABLE public.catalog_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.catalog_item_variants FROM PUBLIC;
REVOKE ALL ON TABLE public.catalog_item_variants FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.catalog_kit_components FROM PUBLIC;
REVOKE ALL ON TABLE public.catalog_kit_components FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.catalog_categories TO dz23_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.catalog_items TO dz23_app;
GRANT SELECT, INSERT, UPDATE ON TABLE public.catalog_item_variants TO dz23_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.catalog_kit_components TO dz23_app;

-- Conferência final: RLS forçado, as políticas exatas, privilégio efetivo e gatilhos ligados.
-- Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_catalogo_check$
DECLARE
  catalog_table text;
  runtime_role text;
  expected_policies text[];
  expected_trigger text;
BEGIN
  FOREACH catalog_table IN ARRAY ARRAY['catalog_categories', 'catalog_items', 'catalog_item_variants', 'catalog_kit_components'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = pg_catalog.to_regclass('public.' || catalog_table) AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_CATALOGO_RLS_MISSING' USING DETAIL = catalog_table;
    END IF;
    expected_policies := ARRAY[catalog_table || '_app_select', catalog_table || '_app_insert', catalog_table || '_app_update', catalog_table || '_migrator'];
    IF catalog_table = 'catalog_kit_components' THEN
      expected_policies := expected_policies || (catalog_table || '_app_delete');
    END IF;
    IF (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || catalog_table) AND p.polname = ANY (expected_policies)
    ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || catalog_table) AND NOT (p.polname = ANY (expected_policies))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_CATALOGO_POLICY_MISSING' USING DETAIL = catalog_table;
    END IF;
    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.' || catalog_table, 'TRUNCATE,REFERENCES,TRIGGER')
         OR pg_catalog.has_any_column_privilege(runtime_role, 'public.' || catalog_table, 'REFERENCES')
         OR (catalog_table <> 'catalog_kit_components' AND pg_catalog.has_table_privilege(runtime_role, 'public.' || catalog_table, 'DELETE')) THEN
        RAISE EXCEPTION 'DZ23_F2_CATALOGO_PRIVILEGE:%', runtime_role USING DETAIL = catalog_table;
      END IF;
      IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.' || catalog_table, 'SELECT,INSERT,UPDATE') THEN
        RAISE EXCEPTION 'DZ23_F2_CATALOGO_PRIVILEGE:%', runtime_role USING DETAIL = catalog_table;
      END IF;
    END LOOP;
    IF NOT (pg_catalog.has_table_privilege('dz23_app', 'public.' || catalog_table, 'SELECT')
            AND pg_catalog.has_table_privilege('dz23_app', 'public.' || catalog_table, 'INSERT')
            AND pg_catalog.has_table_privilege('dz23_app', 'public.' || catalog_table, 'UPDATE')) THEN
      RAISE EXCEPTION 'DZ23_F2_CATALOGO_APP_ACCESS_MISSING' USING DETAIL = catalog_table;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid = pg_catalog.to_regclass('public.' || catalog_table) AND NOT t.tgisinternal AND t.tgenabled <> 'D'
        AND t.tgname = 'trg_' || catalog_table || '_row_guard'
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_CATALOGO_TRIGGER_MISSING' USING DETAIL = catalog_table;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.catalog_kit_components', 'DELETE') THEN
    RAISE EXCEPTION 'DZ23_F2_CATALOGO_APP_ACCESS_MISSING' USING DETAIL = 'catalog_kit_components DELETE';
  END IF;
  FOREACH expected_trigger IN ARRAY ARRAY['trg_catalog_items_sku_guard', 'trg_catalog_item_variants_sku_guard', 'trg_catalog_kit_components_guard', 'trg_catalog_items_search_text'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger t
      WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND t.tgname = expected_trigger
        AND t.tgrelid IN ('public.catalog_items'::pg_catalog.regclass, 'public.catalog_item_variants'::pg_catalog.regclass, 'public.catalog_kit_components'::pg_catalog.regclass)
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_CATALOGO_TRIGGER_MISSING' USING DETAIL = expected_trigger;
    END IF;
  END LOOP;
END
$f2_catalogo_check$;

SET LOCAL search_path TO DEFAULT;
