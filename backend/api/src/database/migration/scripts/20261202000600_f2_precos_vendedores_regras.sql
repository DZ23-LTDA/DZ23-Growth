-- F2-C1: tabelas de preço, vendedores e regras de comissão. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Não altera tabela existente nem apaga dado.
--
-- 1. price_lists: tabela de preço "percentual" (ajuste em pontos-base sobre o preço do item, acima
--    de −100 % e até +1000 %) ou "fixa" (preço por item em price_list_items); vale para produtos,
--    serviços ou todos, com validade opcional (datas inclusivas).
-- 2. price_list_items: preço por item (e variação) de uma lista, numeric(14,2). Troca em lote pela
--    API (C3): é a única tabela em que o app apaga linha.
-- 3. salespeople: vendedores, com vínculo opcional a um membro da empresa (user_id) e comissão
--    padrão em pontos-base; legacy_source para os vendedores copiados do PDV (E3).
-- 4. commission_rules: regra por vendedor (ou todos, salesperson_id nulo) e alvo (geral,
--    categoria ou item), percentual em pontos-base, base faturamento/recebimento e validade;
--    legacy_source para as regras do PDV (pos-commission-rules, E3).
--
-- Precedência de preço e de regra: backend/api/src/pricing/{resolve-price,resolve-commission-rule}.ts.
--
-- item_id, variant_id e category_id NÃO têm FK para o catálogo: a C1 roda em paralelo com a B2
-- (catálogo) e não depende dela na ordem das ondas; quem grava (C3/E3) confere a existência.
-- Filhos apontam para o pai por FK composta (tenant_id, company_id, id): um item de lista ou uma
-- regra nunca aponta para lista ou vendedor de outra empresa.
--
-- Proteções:
--   1. RLS ligado e forçado nas 4 tabelas, políticas <tabela>_app_* pela empresa da transação
--      (sem escopo, nada) e <tabela>_migrator.
--   2. Privilégio mínimo: dz23_app lê e insere; UPDATE só nas colunas editáveis (nunca id,
--      tenant_id, company_id, created_at, created_by); DELETE só em price_list_items. Listas,
--      vendedores e regras saem por deleted_at (comissão e venda já calculadas guardam o id).
--      Os demais papéis de execução não alcançam as tabelas.
--   3. Únicos parciais entre os ativos: nome da lista e usuário do vendedor por empresa.
--
-- lock_timeout curto: CREATE TABLE/INDEX/POLICY pegam trava rápida; com fila de bloqueio, falha
-- rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202000600_f2_precos_vendedores_regras.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_precos_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_PRECOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$f2_precos_role$;

-- 1. Tabelas de preço.
CREATE TABLE public.price_lists (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    kind text NOT NULL,
    adjustment_bp integer,
    applies_to text DEFAULT 'todos'::text NOT NULL,
    valid_from date,
    valid_to date,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT price_lists_pkey PRIMARY KEY (id),
    CONSTRAINT price_lists_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT price_lists_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT price_lists_name_check CHECK (((pg_catalog.char_length(pg_catalog.btrim(name)) >= 1) AND (pg_catalog.char_length(name) <= 120))),
    CONSTRAINT price_lists_kind_check CHECK (kind IN ('percentual', 'fixa')),
    CONSTRAINT price_lists_applies_to_check CHECK (applies_to IN ('produtos', 'servicos', 'todos')),
    CONSTRAINT price_lists_adjustment_check CHECK ((((kind = 'percentual'::text) AND (adjustment_bp IS NOT NULL) AND (adjustment_bp > '-10000'::integer) AND (adjustment_bp <= 100000)) OR ((kind = 'fixa'::text) AND (adjustment_bp IS NULL)))),
    CONSTRAINT price_lists_validity_check CHECK (((valid_from IS NULL) OR (valid_to IS NULL) OR (valid_to >= valid_from))),
    CONSTRAINT price_lists_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE UNIQUE INDEX uq_price_lists_name ON public.price_lists USING btree (tenant_id, company_id, pg_catalog.lower(pg_catalog.btrim(name))) WHERE (deleted_at IS NULL);

-- 2. Preço por item (e variação) da lista.
CREATE TABLE public.price_list_items (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    price_list_id uuid NOT NULL,
    item_id uuid NOT NULL,
    variant_id uuid,
    price numeric(14,2) NOT NULL,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT price_list_items_pkey PRIMARY KEY (id),
    CONSTRAINT price_list_items_price_list_fkey FOREIGN KEY (tenant_id, company_id, price_list_id) REFERENCES public.price_lists(tenant_id, company_id, id) ON DELETE CASCADE,
    CONSTRAINT price_list_items_target_key UNIQUE NULLS NOT DISTINCT (tenant_id, company_id, price_list_id, item_id, variant_id),
    CONSTRAINT price_list_items_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT price_list_items_price_check CHECK (price >= (0)::numeric),
    CONSTRAINT price_list_items_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

-- O único (tenant_id, company_id, price_list_id, ...) já serve a leitura dos itens de uma lista.
CREATE INDEX idx_price_list_items_item ON public.price_list_items USING btree (tenant_id, company_id, item_id);

-- 3. Vendedores.
CREATE TABLE public.salespeople (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    name text NOT NULL,
    user_id text,
    email text,
    default_commission_bp integer,
    active boolean DEFAULT true NOT NULL,
    legacy_source text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT salespeople_pkey PRIMARY KEY (id),
    CONSTRAINT salespeople_scope_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT salespeople_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT salespeople_name_check CHECK (((pg_catalog.char_length(pg_catalog.btrim(name)) >= 1) AND (pg_catalog.char_length(name) <= 120))),
    CONSTRAINT salespeople_user_check CHECK (((user_id IS NULL) OR ((pg_catalog.char_length(user_id) >= 1) AND (pg_catalog.char_length(user_id) <= 200)))),
    CONSTRAINT salespeople_email_check CHECK (((email IS NULL) OR ((pg_catalog.char_length(email) >= 3) AND (pg_catalog.char_length(email) <= 254) AND (pg_catalog.strpos(email, '@'::text) > 1)))),
    CONSTRAINT salespeople_default_commission_check CHECK (((default_commission_bp IS NULL) OR ((default_commission_bp >= 0) AND (default_commission_bp <= 10000)))),
    CONSTRAINT salespeople_legacy_source_check CHECK (((legacy_source IS NULL) OR ((pg_catalog.char_length(legacy_source) >= 1) AND (pg_catalog.char_length(legacy_source) <= 100)))),
    CONSTRAINT salespeople_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE UNIQUE INDEX uq_salespeople_user ON public.salespeople USING btree (tenant_id, company_id, user_id) WHERE ((user_id IS NOT NULL) AND (deleted_at IS NULL));
CREATE INDEX idx_salespeople_scope ON public.salespeople USING btree (tenant_id, company_id, active) WHERE (deleted_at IS NULL);

-- 4. Regras de comissão. Sem ON DELETE: vendedor sai por deleted_at, nunca por DELETE do app.
CREATE TABLE public.commission_rules (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    salesperson_id uuid,
    scope text NOT NULL,
    category_id uuid,
    item_id uuid,
    percent_bp integer NOT NULL,
    base text DEFAULT 'faturamento'::text NOT NULL,
    valid_from date,
    valid_to date,
    active boolean DEFAULT true NOT NULL,
    legacy_source text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    deleted_at timestamp with time zone,
    CONSTRAINT commission_rules_pkey PRIMARY KEY (id),
    CONSTRAINT commission_rules_salesperson_fkey FOREIGN KEY (tenant_id, company_id, salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id),
    CONSTRAINT commission_rules_scope_check CHECK (((pg_catalog.char_length(tenant_id) >= 1) AND (pg_catalog.char_length(tenant_id) <= 200) AND (pg_catalog.char_length(company_id) >= 1) AND (pg_catalog.char_length(company_id) <= 200))),
    CONSTRAINT commission_rules_scope_kind_check CHECK (scope IN ('geral', 'categoria', 'item')),
    CONSTRAINT commission_rules_base_check CHECK (base IN ('faturamento', 'recebimento')),
    CONSTRAINT commission_rules_percent_check CHECK (((percent_bp >= 0) AND (percent_bp <= 10000))),
    CONSTRAINT commission_rules_target_check CHECK ((((scope = 'geral'::text) AND (category_id IS NULL) AND (item_id IS NULL)) OR ((scope = 'categoria'::text) AND (category_id IS NOT NULL) AND (item_id IS NULL)) OR ((scope = 'item'::text) AND (item_id IS NOT NULL) AND (category_id IS NULL)))),
    CONSTRAINT commission_rules_validity_check CHECK (((valid_from IS NULL) OR (valid_to IS NULL) OR (valid_to >= valid_from))),
    CONSTRAINT commission_rules_legacy_source_check CHECK (((legacy_source IS NULL) OR ((pg_catalog.char_length(legacy_source) >= 1) AND (pg_catalog.char_length(legacy_source) <= 100)))),
    CONSTRAINT commission_rules_actor_check CHECK ((((created_by IS NULL) OR (pg_catalog.char_length(created_by) <= 200)) AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) <= 200))))
);

CREATE INDEX idx_commission_rules_scope ON public.commission_rules USING btree (tenant_id, company_id, salesperson_id) WHERE (deleted_at IS NULL);

-- RLS por empresa nas 4 tabelas.
ALTER TABLE public.price_lists ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_lists FORCE ROW LEVEL SECURITY;
CREATE POLICY price_lists_app_select ON public.price_lists FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY price_lists_app_insert ON public.price_lists FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY price_lists_app_update ON public.price_lists FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY price_lists_migrator ON public.price_lists TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.price_list_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_list_items FORCE ROW LEVEL SECURITY;
CREATE POLICY price_list_items_app_select ON public.price_list_items FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY price_list_items_app_insert ON public.price_list_items FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY price_list_items_app_update ON public.price_list_items FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY price_list_items_app_delete ON public.price_list_items FOR DELETE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY price_list_items_migrator ON public.price_list_items TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.salespeople ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.salespeople FORCE ROW LEVEL SECURITY;
CREATE POLICY salespeople_app_select ON public.salespeople FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY salespeople_app_insert ON public.salespeople FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY salespeople_app_update ON public.salespeople FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY salespeople_migrator ON public.salespeople TO dz23_migrator
  USING (true) WITH CHECK (true);

ALTER TABLE public.commission_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.commission_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY commission_rules_app_select ON public.commission_rules FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_rules_app_insert ON public.commission_rules FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_rules_app_update ON public.commission_rules FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY commission_rules_migrator ON public.commission_rules TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE ao app)
-- antes do GRANT; UPDATE por coluna, nunca nas colunas de identidade e de criação.
REVOKE ALL ON TABLE public.price_lists FROM PUBLIC;
REVOKE ALL ON TABLE public.price_lists FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.price_lists TO dz23_app;
GRANT UPDATE (name, kind, adjustment_bp, applies_to, valid_from, valid_to, active, updated_at, updated_by, deleted_at) ON TABLE public.price_lists TO dz23_app;

REVOKE ALL ON TABLE public.price_list_items FROM PUBLIC;
REVOKE ALL ON TABLE public.price_list_items FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, DELETE ON TABLE public.price_list_items TO dz23_app;
GRANT UPDATE (price, updated_at, updated_by) ON TABLE public.price_list_items TO dz23_app;

REVOKE ALL ON TABLE public.salespeople FROM PUBLIC;
REVOKE ALL ON TABLE public.salespeople FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.salespeople TO dz23_app;
GRANT UPDATE (name, user_id, email, default_commission_bp, active, legacy_source, updated_at, updated_by, deleted_at) ON TABLE public.salespeople TO dz23_app;

REVOKE ALL ON TABLE public.commission_rules FROM PUBLIC;
REVOKE ALL ON TABLE public.commission_rules FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.commission_rules TO dz23_app;
GRANT UPDATE (salesperson_id, scope, category_id, item_id, percent_bp, base, valid_from, valid_to, active, legacy_source, updated_at, updated_by, deleted_at) ON TABLE public.commission_rules TO dz23_app;

-- Conferência final: RLS forçado, políticas exatas e privilégio efetivo (tabela e coluna). Se algo
-- sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_precos_check$
DECLARE
  table_name text;
  expected_policies text[];
  runtime_role text;
  fixed_column text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['price_lists', 'price_list_items', 'salespeople', 'commission_rules'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_class c
      WHERE c.oid = pg_catalog.to_regclass('public.' || table_name) AND c.relrowsecurity AND c.relforcerowsecurity
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_PRECOS_RLS_MISSING:%', table_name;
    END IF;

    expected_policies := ARRAY[table_name || '_app_select', table_name || '_app_insert', table_name || '_app_update', table_name || '_migrator'];
    IF table_name = 'price_list_items' THEN
      expected_policies := expected_policies || (table_name || '_app_delete');
    END IF;
    IF (
      SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND p.polname = ANY (expected_policies)
    ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = pg_catalog.to_regclass('public.' || table_name) AND NOT (p.polname = ANY (expected_policies))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_PRECOS_POLICY_MISSING:%', table_name;
    END IF;

    FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
      IF pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'TRUNCATE,REFERENCES,TRIGGER')
         OR pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'REFERENCES')
         OR pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'UPDATE')
         OR (table_name <> 'price_list_items' AND pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'DELETE')) THEN
        RAISE EXCEPTION 'DZ23_F2_PRECOS_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
      FOREACH fixed_column IN ARRAY ARRAY['id', 'tenant_id', 'company_id', 'created_at', 'created_by'] LOOP
        IF pg_catalog.has_column_privilege(runtime_role, 'public.' || table_name, fixed_column, 'UPDATE') THEN
          RAISE EXCEPTION 'DZ23_F2_PRECOS_PRIVILEGE:%:%.%', runtime_role, table_name, fixed_column;
        END IF;
      END LOOP;
      IF runtime_role <> 'dz23_app' AND (
        pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'SELECT,INSERT,UPDATE')
        OR pg_catalog.has_table_privilege(runtime_role, 'public.' || table_name, 'DELETE')
      ) THEN
        RAISE EXCEPTION 'DZ23_F2_PRECOS_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
    END LOOP;

    IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'SELECT')
       OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'INSERT')
       OR NOT pg_catalog.has_column_privilege('dz23_app', 'public.' || table_name, 'updated_at', 'UPDATE')
       OR (table_name = 'price_list_items' AND NOT pg_catalog.has_table_privilege('dz23_app', 'public.' || table_name, 'DELETE')) THEN
      RAISE EXCEPTION 'DZ23_F2_PRECOS_APP_ACCESS_MISSING:%', table_name;
    END IF;
  END LOOP;
END
$f2_precos_check$;

SET LOCAL search_path TO DEFAULT;
