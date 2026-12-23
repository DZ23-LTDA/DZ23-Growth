-- F7-B4 (REQ-F7-042, 046 e 065; ADR-0011 §3.6, 3.7 e 3.8; R-F7-29, 30, 40 e 41): pedido da loja vira venda. Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Não apaga nem muda linha.
--
--   sales_documents               a origem ganha 'marketplace' (par em SALES_ORIGINS).
--   marketplace_stores            a loja ligada: de qual depósito sai o estoque (sem ele não ativa), prazo do título e estado do token.
--                                 É a mesma linha se a empresa desconectar e conectar de novo: por ela os pedidos não se repetem.
--   marketplace_item_mappings     anúncio (e variação) → produto. A pessoa liga uma vez.
--   marketplace_orders            um por loja + pedido externo. É também a fila: signal_seq > processed_seq = falta consultar a loja.
--                                 Uma venda por pedido; a venda não troca. Sem nome, documento nem endereço do comprador.
--   marketplace_order_events      o que aconteceu com o pedido, só inserção. Entrega repetida (mesmo identificador) entra uma vez.
--   marketplace_sync_cursors      até onde a leitura periódica foi, para continuar da mesma página.
--   dz23_private.marketplace_store_scope(id)  o aviso da loja chega sem sessão: devolve SÓ a empresa da loja já ligada.
--
-- Proteções: FK composta por empresa; RLS ligado e forçado; dz23_app sem DELETE e com UPDATE só nas colunas de andamento; bloco final
-- confere e falha fechado. lock_timeout curto: com sales_documents ocupada a migração desiste inteira (rodar fora do pico).
-- Reversão manual: scripts/down/20270101000500_f7_lojas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f7b4_role$
DECLARE
  v_dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_LOJAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH v_dependency IN ARRAY ARRAY['public.sales_documents', 'public.inventory_locations', 'public.catalog_items', 'public.catalog_item_variants', 'public.parties', 'public.salespeople'] LOOP
    IF pg_catalog.to_regclass(v_dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F7_LOJAS_DEPENDENCY_MISSING:%', v_dependency;
    END IF;
  END LOOP;
END
$f7b4_role$;

-- 1. Origem da venda ----------------------------------------------------------------------------------------------------------

ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_origin_check;
ALTER TABLE public.sales_documents ADD CONSTRAINT sales_documents_origin_check
  CHECK (origin IN ('manual', 'pdv', 'contrato', 'funil', 'importacao', 'ordem_servico', 'marketplace')) NOT VALID;
ALTER TABLE public.sales_documents VALIDATE CONSTRAINT sales_documents_origin_check;

-- 2. Loja ---------------------------------------------------------------------------------------------------------------------

CREATE TABLE public.marketplace_stores (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    marketplace text NOT NULL,
    external_store_id text,
    connection_id uuid NOT NULL,
    display_name text NOT NULL,
    status text DEFAULT 'rascunho'::text NOT NULL,
    location_id uuid,
    salesperson_id uuid,
    payout_term_days integer DEFAULT 30 NOT NULL,
    import_from timestamp with time zone,
    paused_until timestamp with time zone,
    last_error_code text,
    token_state text DEFAULT 'ok'::text NOT NULL,
    token_started_at timestamp with time zone,
    token_connection_ref text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT marketplace_stores_pkey PRIMARY KEY (id),
    CONSTRAINT marketplace_stores_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT marketplace_stores_location_fkey FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations (tenant_id, company_id, id),
    CONSTRAINT marketplace_stores_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople (tenant_id, company_id, id),
    CONSTRAINT marketplace_stores_marketplace_check CHECK (marketplace = ANY (ARRAY['mercado_livre'::text, 'shopee'::text, 'nuvemshop'::text, 'tray'::text, 'shopify'::text, 'loja_integrada'::text, 'hotmart'::text])),
    CONSTRAINT marketplace_stores_status_check CHECK (status = ANY (ARRAY['rascunho'::text, 'ativa'::text, 'pausada'::text])),
    CONSTRAINT marketplace_stores_active_location_check CHECK (status <> 'ativa'::text OR location_id IS NOT NULL AND import_from IS NOT NULL),
    CONSTRAINT marketplace_stores_external_check CHECK (external_store_id IS NULL OR pg_catalog.char_length(external_store_id) BETWEEN 1 AND 200),
    CONSTRAINT marketplace_stores_name_check CHECK (pg_catalog.btrim(display_name) <> ''::text AND pg_catalog.char_length(display_name) <= 120),
    CONSTRAINT marketplace_stores_term_check CHECK (payout_term_days BETWEEN 0 AND 365),
    CONSTRAINT marketplace_stores_token_check CHECK (token_state = ANY (ARRAY['ok'::text, 'renovando'::text, 'incerta'::text, 'recusada'::text])),
    CONSTRAINT marketplace_stores_error_check CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,99}$'::text)
);
COMMENT ON TABLE public.marketplace_stores IS 'F7-B4: loja ligada à empresa. Sem depósito não ativa (R-F7-40). A credencial fica em integration_connections. ADR-0011.';
COMMENT ON COLUMN public.marketplace_stores.payout_term_days IS 'F7-B4: previsão de quando a loja repassa; dá o vencimento do título. Escolha da empresa, não regra da loja.';
CREATE UNIQUE INDEX uq_marketplace_stores_external ON public.marketplace_stores USING btree (tenant_id, company_id, marketplace, external_store_id) NULLS NOT DISTINCT;

-- 3. Anúncio → produto ----------------------------------------------------------------------------------------------------------

CREATE TABLE public.marketplace_item_mappings (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    store_id uuid NOT NULL,
    match_key text NOT NULL,
    item_id uuid NOT NULL,
    variant_id uuid,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT marketplace_item_mappings_pkey PRIMARY KEY (id),
    CONSTRAINT marketplace_item_mappings_key UNIQUE (tenant_id, company_id, store_id, match_key),
    CONSTRAINT marketplace_item_mappings_store_fkey FOREIGN KEY (tenant_id, company_id, store_id) REFERENCES public.marketplace_stores (tenant_id, company_id, id),
    CONSTRAINT marketplace_item_mappings_item_fkey FOREIGN KEY (tenant_id, company_id, item_id) REFERENCES public.catalog_items (tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT marketplace_item_mappings_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id) REFERENCES public.catalog_item_variants (tenant_id, company_id, item_id, id) ON DELETE CASCADE,
    CONSTRAINT marketplace_item_mappings_match_check CHECK (match_key ~ '^(anuncio|sku):.'::text AND pg_catalog.char_length(match_key) <= 520)
);
COMMENT ON TABLE public.marketplace_item_mappings IS 'F7-B4: anúncio e variação da loja (ou SKU, sem anúncio) → produto. Só uma pessoa liga; nada é criado sozinho.';

-- 4. Pedido e fila ---------------------------------------------------------------------------------------------------------------

CREATE TABLE public.marketplace_orders (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    store_id uuid NOT NULL,
    external_id text NOT NULL,
    state text DEFAULT 'recebido'::text NOT NULL,
    attention_code text,
    attention_detail jsonb,
    notices text[] DEFAULT '{}'::text[] NOT NULL,
    order_status text,
    payment_status text,
    shipping_status text,
    currency text,
    total_cents bigint,
    snapshot jsonb,
    fingerprint text,
    imported_fingerprint text,
    informed_payers jsonb,
    external_created_at timestamp with time zone,
    external_updated_at timestamp with time zone,
    paid_at timestamp with time zone,
    buyer_external_id text,
    party_id uuid,
    sales_document_id uuid,
    imported_at timestamp with time zone,
    resolved_key text,
    resolution_note text,
    resolved_by text,
    resolved_at timestamp with time zone,
    signal_seq bigint DEFAULT 1 NOT NULL,
    processed_seq bigint DEFAULT 0 NOT NULL,
    last_signal_at timestamp with time zone NOT NULL,
    next_attempt_at timestamp with time zone NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    lease_token uuid,
    lease_expires_at timestamp with time zone,
    last_error_code text,
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT marketplace_orders_pkey PRIMARY KEY (id),
    CONSTRAINT marketplace_orders_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT marketplace_orders_external_key UNIQUE (tenant_id, company_id, store_id, external_id),
    CONSTRAINT marketplace_orders_sale_key UNIQUE (tenant_id, company_id, sales_document_id),
    CONSTRAINT marketplace_orders_store_fkey FOREIGN KEY (tenant_id, company_id, store_id) REFERENCES public.marketplace_stores (tenant_id, company_id, id),
    CONSTRAINT marketplace_orders_party_fkey FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties (tenant_id, company_id, id),
    CONSTRAINT marketplace_orders_sale_fkey FOREIGN KEY (tenant_id, company_id, sales_document_id) REFERENCES public.sales_documents (tenant_id, company_id, id),
    CONSTRAINT marketplace_orders_external_check CHECK (external_id ~ '^[A-Za-z0-9._:~-]{1,200}$'::text),
    CONSTRAINT marketplace_orders_state_check CHECK (state = ANY (ARRAY['recebido'::text, 'aguardando_pagamento'::text, 'importado'::text, 'precisa_atencao'::text, 'cancelado'::text, 'descartado'::text])),
    CONSTRAINT marketplace_orders_imported_check CHECK (state <> 'importado'::text OR sales_document_id IS NOT NULL),
    CONSTRAINT marketplace_orders_attention_check CHECK (state <> 'precisa_atencao'::text OR attention_code IS NOT NULL),
    CONSTRAINT marketplace_orders_code_check CHECK (attention_code IS NULL OR attention_code ~ '^[A-Z][A-Z0-9_]{0,99}$'::text),
    CONSTRAINT marketplace_orders_error_check CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z][A-Z0-9_]{0,99}$'::text),
    CONSTRAINT marketplace_orders_payers_check CHECK (informed_payers IS NULL OR pg_catalog.jsonb_typeof(informed_payers) = 'object'::text),
    CONSTRAINT marketplace_orders_queue_check CHECK (processed_seq <= signal_seq AND attempts >= 0 AND (lease_token IS NULL) = (lease_expires_at IS NULL)),
    CONSTRAINT marketplace_orders_resolution_check CHECK ((resolved_key IS NULL) = (resolved_by IS NULL) AND (resolved_key IS NULL) = (resolved_at IS NULL) AND (resolution_note IS NULL OR pg_catalog.char_length(resolution_note) <= 500))
);
COMMENT ON TABLE public.marketplace_orders IS 'F7-B4: pedido da loja, um por loja + pedido externo, e a fila de consulta. A loja que intermediou a venda é a do store_id. Sem dado pessoal do comprador. ADR-0011.';
COMMENT ON COLUMN public.marketplace_orders.informed_payers IS 'F7-B4 (R-F7-50): quem pagou desconto, frete ou tarifa, dito por uma pessoa quando a loja não informa. Vale só para a impressão digital gravada junto.';
CREATE INDEX idx_marketplace_orders_queue ON public.marketplace_orders USING btree (tenant_id, company_id, store_id, next_attempt_at) WHERE (processed_seq < signal_seq);
CREATE INDEX idx_marketplace_orders_list ON public.marketplace_orders USING btree (tenant_id, company_id, created_at DESC, id DESC);
CREATE INDEX idx_marketplace_orders_attention ON public.marketplace_orders USING btree (tenant_id, company_id, store_id, attention_code) WHERE (state = 'precisa_atencao'::text);
CREATE INDEX idx_marketplace_orders_party ON public.marketplace_orders USING btree (tenant_id, company_id, party_id) WHERE (party_id IS NOT NULL);

CREATE FUNCTION dz23_private.marketplace_order_sale_fixed() RETURNS trigger
    LANGUAGE plpgsql SECURITY INVOKER
    SET search_path TO 'pg_catalog'
    AS $fixed$
BEGIN
  IF OLD.sales_document_id IS NOT NULL AND NEW.sales_document_id IS DISTINCT FROM OLD.sales_document_id THEN
    RAISE EXCEPTION 'DZ23_MARKETPLACE_ORDER_SALE_FIXED' USING ERRCODE = '23514', HINT = 'O pedido já virou esta venda; ela não troca.';
  END IF;
  IF NEW.signal_seq < OLD.signal_seq OR NEW.processed_seq < OLD.processed_seq THEN
    RAISE EXCEPTION 'DZ23_MARKETPLACE_ORDER_QUEUE_BACKWARD' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$fixed$;
ALTER FUNCTION dz23_private.marketplace_order_sale_fixed() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.marketplace_order_sale_fixed() FROM PUBLIC;
CREATE TRIGGER trg_marketplace_orders_sale_fixed BEFORE UPDATE ON public.marketplace_orders
  FOR EACH ROW EXECUTE FUNCTION dz23_private.marketplace_order_sale_fixed();

-- 5. O que aconteceu com o pedido ----------------------------------------------------------------------------------------------------

CREATE TABLE public.marketplace_order_events (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    store_id uuid NOT NULL,
    order_id uuid NOT NULL,
    kind text NOT NULL,
    delivery_id text,
    from_state text,
    to_state text,
    code text,
    actor_id text NOT NULL,
    occurred_at timestamp with time zone NOT NULL,
    CONSTRAINT marketplace_order_events_pkey PRIMARY KEY (id),
    CONSTRAINT marketplace_order_events_order_fkey FOREIGN KEY (tenant_id, company_id, order_id) REFERENCES public.marketplace_orders (tenant_id, company_id, id),
    CONSTRAINT marketplace_order_events_store_fkey FOREIGN KEY (tenant_id, company_id, store_id) REFERENCES public.marketplace_stores (tenant_id, company_id, id),
    CONSTRAINT marketplace_order_events_kind_check CHECK (kind = ANY (ARRAY['aviso'::text, 'consulta'::text, 'venda'::text, 'cancelamento'::text, 'atencao'::text, 'pessoa'::text])),
    CONSTRAINT marketplace_order_events_delivery_check CHECK (delivery_id IS NULL OR kind = 'aviso'::text AND pg_catalog.char_length(delivery_id) BETWEEN 1 AND 200),
    CONSTRAINT marketplace_order_events_code_check CHECK (code IS NULL OR code ~ '^[A-Z][A-Z0-9_]{0,99}$'::text)
);
COMMENT ON TABLE public.marketplace_order_events IS 'F7-B4: história do pedido da loja, só inserção. Códigos e estados; nada do comprador nem do corpo do aviso.';
CREATE UNIQUE INDEX uq_marketplace_order_events_delivery ON public.marketplace_order_events USING btree (tenant_id, company_id, store_id, delivery_id) WHERE (delivery_id IS NOT NULL);
CREATE INDEX idx_marketplace_order_events_order ON public.marketplace_order_events USING btree (tenant_id, company_id, order_id, occurred_at);

-- 6. Leitura periódica -----------------------------------------------------------------------------------------------------------------

CREATE TABLE public.marketplace_sync_cursors (
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    store_id uuid NOT NULL,
    cursor text,
    since timestamp with time zone,
    round_started_at timestamp with time zone,
    next_run_at timestamp with time zone NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    CONSTRAINT marketplace_sync_cursors_pkey PRIMARY KEY (tenant_id, company_id, store_id),
    CONSTRAINT marketplace_sync_cursors_store_fkey FOREIGN KEY (tenant_id, company_id, store_id) REFERENCES public.marketplace_stores (tenant_id, company_id, id),
    CONSTRAINT marketplace_sync_cursors_cursor_check CHECK ((cursor IS NULL OR round_started_at IS NOT NULL) AND (cursor IS NULL OR pg_catalog.char_length(cursor) <= 2000) AND attempts >= 0)
);
COMMENT ON TABLE public.marketplace_sync_cursors IS 'F7-B4: leitura periódica dos pedidos (acha o aviso que se perdeu). cursor = próxima página da rodada aberta; since = desde quando a rodada lê.';

-- 7. RLS e privilégios --------------------------------------------------------------------------------------------------------------------

ALTER TABLE public.marketplace_stores ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_stores FORCE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_item_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_item_mappings FORCE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_orders FORCE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_order_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_order_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_sync_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.marketplace_sync_cursors FORCE ROW LEVEL SECURITY;

CREATE POLICY marketplace_stores_app_select ON public.marketplace_stores FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_stores_app_insert ON public.marketplace_stores FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_stores_app_update ON public.marketplace_stores FOR UPDATE TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_stores_migrator ON public.marketplace_stores TO dz23_migrator USING (true) WITH CHECK (true);
CREATE POLICY marketplace_item_mappings_app_select ON public.marketplace_item_mappings FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_item_mappings_app_insert ON public.marketplace_item_mappings FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_item_mappings_app_update ON public.marketplace_item_mappings FOR UPDATE TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_item_mappings_migrator ON public.marketplace_item_mappings TO dz23_migrator USING (true) WITH CHECK (true);
CREATE POLICY marketplace_orders_app_select ON public.marketplace_orders FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_orders_app_insert ON public.marketplace_orders FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_orders_app_update ON public.marketplace_orders FOR UPDATE TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_orders_migrator ON public.marketplace_orders TO dz23_migrator USING (true) WITH CHECK (true);
CREATE POLICY marketplace_order_events_app_select ON public.marketplace_order_events FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_order_events_app_insert ON public.marketplace_order_events FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_order_events_migrator ON public.marketplace_order_events TO dz23_migrator USING (true) WITH CHECK (true);
CREATE POLICY marketplace_sync_cursors_app_select ON public.marketplace_sync_cursors FOR SELECT TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_sync_cursors_app_insert ON public.marketplace_sync_cursors FOR INSERT TO dz23_app WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_sync_cursors_app_update ON public.marketplace_sync_cursors FOR UPDATE TO dz23_app USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))) WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY marketplace_sync_cursors_migrator ON public.marketplace_sync_cursors TO dz23_migrator USING (true) WITH CHECK (true);

-- Os privilégios padrão do esquema dão tudo ao dz23_app em tabela nova: tira antes do mínimo.
REVOKE ALL ON TABLE public.marketplace_stores FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.marketplace_item_mappings FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.marketplace_orders FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.marketplace_order_events FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
REVOKE ALL ON TABLE public.marketplace_sync_cursors FROM PUBLIC, dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.marketplace_stores TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.marketplace_item_mappings TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.marketplace_orders TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.marketplace_order_events TO dz23_app;
GRANT SELECT, INSERT ON TABLE public.marketplace_sync_cursors TO dz23_app;
GRANT UPDATE (connection_id, display_name, status, location_id, salesperson_id, payout_term_days, import_from, paused_until, last_error_code, token_state, token_started_at, token_connection_ref, updated_at, updated_by)
  ON TABLE public.marketplace_stores TO dz23_app;
GRANT UPDATE (item_id, variant_id, updated_at, updated_by) ON TABLE public.marketplace_item_mappings TO dz23_app;
GRANT UPDATE (state, attention_code, attention_detail, notices, order_status, payment_status, shipping_status, currency, total_cents, snapshot, fingerprint, imported_fingerprint, informed_payers, external_created_at,
  external_updated_at, paid_at, buyer_external_id, party_id, sales_document_id, imported_at, resolved_key, resolution_note, resolved_by, resolved_at, signal_seq, processed_seq, last_signal_at,
  next_attempt_at, attempts, lease_token, lease_expires_at, last_error_code, updated_at) ON TABLE public.marketplace_orders TO dz23_app;
GRANT UPDATE (cursor, since, round_started_at, next_run_at, attempts, updated_at) ON TABLE public.marketplace_sync_cursors TO dz23_app;

-- 8. A empresa do aviso --------------------------------------------------------------------------------------------------------------------

CREATE FUNCTION dz23_private.marketplace_store_scope(p_store_id uuid) RETURNS TABLE(tenant_id text, company_id text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $scope$
  SELECT store.tenant_id, store.company_id FROM public.marketplace_stores AS store WHERE store.id = p_store_id AND store.status <> 'rascunho'::text
$scope$;
ALTER FUNCTION dz23_private.marketplace_store_scope(uuid) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.marketplace_store_scope(uuid) FROM PUBLIC, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT EXECUTE ON FUNCTION dz23_private.marketplace_store_scope(uuid) TO dz23_app;

-- 9. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------------------------------
DO $f7b4_check$
DECLARE
  v_name text;
  v_role text;
  v_table pg_catalog.regclass;
  v_owner oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_migrator');
  v_app oid := (SELECT r.oid FROM pg_catalog.pg_roles AS r WHERE r.rolname = 'dz23_app');
  v_function oid := 'dz23_private.marketplace_store_scope(uuid)'::pg_catalog.regprocedure;
BEGIN
  FOREACH v_name IN ARRAY ARRAY['marketplace_stores', 'marketplace_item_mappings', 'marketplace_orders', 'marketplace_order_events', 'marketplace_sync_cursors'] LOOP
    v_table := pg_catalog.to_regclass('public.' || v_name);
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c WHERE c.oid = v_table AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'DZ23_F7_LOJAS_RLS_MISSING:%', v_name;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = v_table) <> (CASE WHEN v_name = 'marketplace_order_events' THEN 3 ELSE 4 END) THEN
      RAISE EXCEPTION 'DZ23_F7_LOJAS_POLICY:%', v_name;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(v_role, v_table, 'DELETE') OR pg_catalog.has_table_privilege(v_role, v_table, 'TRUNCATE')
         OR (v_role <> 'dz23_app' AND (pg_catalog.has_any_column_privilege(v_role, v_table, 'SELECT') OR pg_catalog.has_any_column_privilege(v_role, v_table, 'INSERT')
                                       OR pg_catalog.has_any_column_privilege(v_role, v_table, 'UPDATE'))) THEN
        RAISE EXCEPTION 'DZ23_F7_LOJAS_PRIVILEGE:%:%', v_name, v_role;
      END IF;
    END LOOP;
    IF pg_catalog.has_column_privilege('dz23_app', v_table, 'tenant_id', 'UPDATE') OR pg_catalog.has_column_privilege('dz23_app', v_table, 'company_id', 'UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F7_LOJAS_PRIVILEGE:%:identidade', v_name;
    END IF;
  END LOOP;
  IF pg_catalog.has_any_column_privilege('dz23_app', 'public.marketplace_order_events'::pg_catalog.regclass, 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.marketplace_orders'::pg_catalog.regclass, 'external_id', 'UPDATE')
     OR pg_catalog.has_column_privilege('dz23_app', 'public.marketplace_orders'::pg_catalog.regclass, 'store_id', 'UPDATE') THEN
    RAISE EXCEPTION 'DZ23_F7_LOJAS_PRIVILEGE:%', 'historico-ou-identidade';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc AS p WHERE p.oid = v_function AND p.proowner = v_owner AND p.prosecdef AND p.proconfig = ARRAY['search_path=pg_catalog'] AND p.proacl IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee NOT IN (v_owner, v_app))) THEN
    RAISE EXCEPTION 'DZ23_F7_LOJAS_FUNCTION_UNSAFE:%', 'marketplace_store_scope';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'sales_documents_origin_check' AND convalidated AND pg_catalog.pg_get_constraintdef(oid) LIKE '%marketplace%') THEN
    RAISE EXCEPTION 'DZ23_F7_LOJAS_CONSTRAINT_MISSING:%', 'sales_documents_origin_check';
  END IF;
END
$f7b4_check$;

SET LOCAL search_path TO DEFAULT;
