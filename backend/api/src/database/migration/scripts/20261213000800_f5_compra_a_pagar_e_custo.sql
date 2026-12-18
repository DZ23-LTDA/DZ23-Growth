-- F5-C4: conta a pagar do recebimento de compra e atualização do último custo de compra. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Não apaga dado.
--
-- 1. public.fin_documents (F3): origem nova 'compra' no fim da lista do CHECK fin_documents_origin_check (= FINANCE_ORIGINS do
--    TypeScript, backend/shared/src/finance.ts) — a conta a pagar de um recebimento SEM nota fiscal; CHECK novo
--    fin_documents_purchase_ref_check (a origem 'compra' exige origin_ref = id do recebimento, uuid) e índice único parcial
--    fin_documents_purchase_receipt_payable_key: UMA conta 'compra' por recebimento (a conta da nota continua única pela
--    fin_documents_received_payable_key da F4). O CHECK fin_documents_fiscal_ref_check da F4 NÃO muda (desvio do plano: o
--    CHECK da compra é próprio, para o down desta migração não tocar no contrato da F4).
--    Índice em tabela com dado: o índice é parcial na origem nova ('compra' não existe antes desta migração: nenhuma linha
--    entra), a criação lê fin_documents uma vez com SHARE (bloqueia escrita só durante a leitura) e lock_timeout curto; o
--    mesmo padrão da 20261210001371 (F4). Sem CONCURRENTLY porque a tabela de uma PME é pequena; runbook: rodar fora do pico.
-- 2. public.catalog_items (F2): last_purchase_cost_cents (custo unitário da última compra, em centavos, só exibição),
--    last_purchase_at (data do recebimento que deu esse custo: a criação do recebimento) e last_purchase_receipt_id (o
--    recebimento). Os três juntos ou nenhum (CHECK). Os mesmos campos em catalog_item_variants (o recebimento da F5 é por
--    produto: a variação não recebe custo de compra nesta fase; o gatilho recusa gravar nela). Gatilho de guarda
--    (SECURITY INVOKER, no INSERT e no UPDATE): o app só grava o último custo a partir de um recebimento CONFIRMADO desta
--    empresa que tem o produto, com a data dele, e nunca para trás (um recebimento mais antigo confirmado depois não regride o
--    custo); item e variação nascem sem último custo.
-- 3. public.purchase_cost_alerts: alerta "o custo de compra subiu mais de 10 %" (o sino lê pela rota de compras), UM por
--    recebimento e produto (UNIQUE), só inserção (gatilho), unidade de negócio copiada do recebimento pelo gatilho; FK
--    compostas para o produto e o recebimento. RLS ENABLE + FORCE pela empresa; dz23_app só SELECT e INSERT.
-- Bloco final (falha fechada): CHECKs, índice, colunas, gatilhos, RLS, políticas, privilégios, funções (dono, search_path,
-- ACL) e o dono de TODA função SECURITY DEFINER dos esquemas da aplicação.
-- lock_timeout curto: ALTER em fin_documents/catalog_items pega trava exclusiva por instantes.
-- Reversão manual: scripts/down/20261213000800_f5_compra_a_pagar_e_custo.sql (recusa com dado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5c4_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fin_documents') IS NULL
     OR pg_catalog.to_regclass('public.fin_documents_received_payable_key') IS NULL
     OR pg_catalog.to_regclass('public.fiscal_received_documents') IS NULL
     OR pg_catalog.to_regclass('public.purchase_receipts') IS NULL
     OR pg_catalog.to_regclass('public.purchase_receipt_lines') IS NULL
     OR pg_catalog.to_regclass('public.catalog_items') IS NULL
     OR pg_catalog.to_regclass('public.catalog_item_variants') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_DEPENDENCY_MISSING:%', 'títulos (F3), conta da nota recebida (F4, 20261210001371), recebimentos (F5-C2) e catálogo (F2)'
      USING HINT = 'As migrações até a 20261213000700 precisam estar aplicadas.';
  END IF;
END
$f5c4_role$;

-- 1. Origem 'compra' no título ------------------------------------------------------------------------------------------

ALTER TABLE public.fin_documents DROP CONSTRAINT fin_documents_origin_check;
ALTER TABLE public.fin_documents
  ADD CONSTRAINT fin_documents_origin_check CHECK (origin = ANY (ARRAY['manual'::text, 'venda'::text, 'contrato'::text, 'pdv'::text, 'comissao'::text, 'conciliacao'::text, 'dda'::text, 'importacao'::text, 'migracao'::text, 'renegociacao'::text, 'recorrencia'::text, 'agente'::text, 'cobranca'::text, 'nota_fiscal'::text, 'nota_recebida'::text, 'compra'::text]));
ALTER TABLE public.fin_documents
  ADD CONSTRAINT fin_documents_purchase_ref_check CHECK ((origin <> 'compra'::text)
    OR (origin_ref IS NOT NULL AND origin_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text));
CREATE UNIQUE INDEX fin_documents_purchase_receipt_payable_key ON public.fin_documents USING btree (tenant_id, company_id, origin_ref) WHERE (origin = 'compra'::text);

-- 2. Último custo de compra no catálogo ---------------------------------------------------------------------------------

ALTER TABLE public.catalog_items ADD COLUMN last_purchase_cost_cents bigint;
ALTER TABLE public.catalog_items ADD COLUMN last_purchase_at timestamp with time zone;
ALTER TABLE public.catalog_items ADD COLUMN last_purchase_receipt_id uuid;
ALTER TABLE public.catalog_items
  ADD CONSTRAINT catalog_items_last_purchase_check CHECK (((last_purchase_cost_cents IS NULL) AND (last_purchase_at IS NULL) AND (last_purchase_receipt_id IS NULL))
    OR ((last_purchase_cost_cents IS NOT NULL) AND (last_purchase_cost_cents >= 0) AND (last_purchase_at IS NOT NULL) AND (last_purchase_receipt_id IS NOT NULL)));
ALTER TABLE public.catalog_item_variants ADD COLUMN last_purchase_cost_cents bigint;
ALTER TABLE public.catalog_item_variants ADD COLUMN last_purchase_at timestamp with time zone;
ALTER TABLE public.catalog_item_variants ADD COLUMN last_purchase_receipt_id uuid;
ALTER TABLE public.catalog_item_variants
  ADD CONSTRAINT catalog_item_variants_last_purchase_check CHECK (((last_purchase_cost_cents IS NULL) AND (last_purchase_at IS NULL) AND (last_purchase_receipt_id IS NULL))
    OR ((last_purchase_cost_cents IS NOT NULL) AND (last_purchase_cost_cents >= 0) AND (last_purchase_at IS NOT NULL) AND (last_purchase_receipt_id IS NOT NULL)));
COMMENT ON COLUMN public.catalog_items.last_purchase_cost_cents IS
  'F5-C4: custo unitário da última compra (custo de aquisição da entrada ÷ quantidade do estoque, meio-par, em centavos). Só exibição: o custo médio é do razão de estoque.';
COMMENT ON COLUMN public.catalog_items.last_purchase_at IS 'F5-C4: data do recebimento que deu o último custo (criação do recebimento); nunca volta para trás.';
COMMENT ON COLUMN public.catalog_items.last_purchase_receipt_id IS 'F5-C4: o recebimento confirmado que deu o último custo.';

-- O app só grava o último custo a partir de um recebimento CONFIRMADO desta empresa com o produto, com a data dele, e nunca
-- para trás. SECURITY INVOKER: com RLS, o app só enxerga o recebimento da empresa da transação. O migrador pode tudo.
CREATE FUNCTION dz23_private.catalog_last_purchase_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  IF CURRENT_USER = 'dz23_migrator' THEN
    RETURN NEW;
  END IF;
  -- INSERT (não há OLD): item e variação nascem SEM último custo; ele só vem do recebimento confirmado, por UPDATE.
  IF TG_OP = 'INSERT' THEN
    IF NEW.last_purchase_cost_cents IS NULL AND NEW.last_purchase_at IS NULL AND NEW.last_purchase_receipt_id IS NULL THEN
      RETURN NEW;
    END IF;
    IF TG_TABLE_NAME = 'catalog_item_variants' THEN
      RAISE EXCEPTION 'CATALOG_LAST_PURCHASE_VARIANT' USING ERRCODE = '23514', HINT = 'DZ23_CATALOG_LAST_PURCHASE_VARIANT',
        DETAIL = 'O recebimento de compra é por produto: a variação não recebe o último custo de compra nesta fase.';
    END IF;
    RAISE EXCEPTION 'CATALOG_LAST_PURCHASE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_CATALOG_LAST_PURCHASE_INVALID',
      DETAIL = 'O produto nasce sem último custo de compra: ele vem só de um recebimento confirmado.';
  END IF;
  IF NEW.last_purchase_cost_cents IS NOT DISTINCT FROM OLD.last_purchase_cost_cents AND NEW.last_purchase_at IS NOT DISTINCT FROM OLD.last_purchase_at
     AND NEW.last_purchase_receipt_id IS NOT DISTINCT FROM OLD.last_purchase_receipt_id THEN
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'catalog_item_variants' THEN
    RAISE EXCEPTION 'CATALOG_LAST_PURCHASE_VARIANT' USING ERRCODE = '23514', HINT = 'DZ23_CATALOG_LAST_PURCHASE_VARIANT',
      DETAIL = 'O recebimento de compra é por produto: a variação não recebe o último custo de compra nesta fase.';
  END IF;
  IF NEW.last_purchase_receipt_id IS NULL OR NEW.last_purchase_at IS NULL OR NEW.last_purchase_cost_cents IS NULL THEN
    RAISE EXCEPTION 'CATALOG_LAST_PURCHASE_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_CATALOG_LAST_PURCHASE_INVALID',
      DETAIL = 'O último custo de compra só muda para o de outro recebimento confirmado (não se apaga).';
  END IF;
  IF OLD.last_purchase_at IS NOT NULL AND NEW.last_purchase_at <= OLD.last_purchase_at THEN
    RAISE EXCEPTION 'CATALOG_LAST_PURCHASE_REGRESSION' USING ERRCODE = '23514', HINT = 'DZ23_CATALOG_LAST_PURCHASE_REGRESSION',
      DETAIL = 'O último custo de compra só muda para um recebimento mais novo que o que já está gravado.';
  END IF;
  PERFORM 1 FROM public.purchase_receipts AS receipt
    JOIN public.purchase_receipt_lines AS line ON line.tenant_id = receipt.tenant_id AND line.company_id = receipt.company_id AND line.receipt_id = receipt.id
   WHERE receipt.tenant_id = NEW.tenant_id AND receipt.company_id = NEW.company_id AND receipt.id = NEW.last_purchase_receipt_id
     AND receipt.status = 'confirmado' AND receipt.created_at = NEW.last_purchase_at AND line.product_id = NEW.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CATALOG_LAST_PURCHASE_RECEIPT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_CATALOG_LAST_PURCHASE_RECEIPT_INVALID',
      DETAIL = 'O último custo de compra vem de um recebimento confirmado desta empresa que tem o produto, com a data do recebimento.';
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.catalog_last_purchase_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.catalog_last_purchase_guard() FROM PUBLIC;

CREATE TRIGGER trg_catalog_items_last_purchase_guard BEFORE INSERT OR UPDATE OF last_purchase_cost_cents, last_purchase_at, last_purchase_receipt_id ON public.catalog_items
  FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_last_purchase_guard();
CREATE TRIGGER trg_catalog_item_variants_last_purchase_guard BEFORE INSERT OR UPDATE OF last_purchase_cost_cents, last_purchase_at, last_purchase_receipt_id ON public.catalog_item_variants
  FOR EACH ROW EXECUTE FUNCTION dz23_private.catalog_last_purchase_guard();

-- 3. Alerta de alta do custo de compra ----------------------------------------------------------------------------------

CREATE TABLE public.purchase_cost_alerts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    product_id uuid NOT NULL,
    receipt_id uuid NOT NULL,
    business_unit_id uuid,
    previous_cost_cents bigint NOT NULL,
    new_cost_cents bigint NOT NULL,
    increase_bp integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text NOT NULL,
    CONSTRAINT purchase_cost_alerts_pkey PRIMARY KEY (id),
    CONSTRAINT purchase_cost_alerts_tenant_company_id_key UNIQUE (tenant_id, company_id, id),
    CONSTRAINT purchase_cost_alerts_receipt_product_key UNIQUE (tenant_id, company_id, receipt_id, product_id),
    CONSTRAINT purchase_cost_alerts_product_fkey FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items(tenant_id, company_id, id),
    CONSTRAINT purchase_cost_alerts_receipt_fkey FOREIGN KEY (tenant_id, company_id, receipt_id) REFERENCES public.purchase_receipts(tenant_id, company_id, id),
    CONSTRAINT purchase_cost_alerts_scope_check CHECK (pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200 AND pg_catalog.char_length(company_id) BETWEEN 1 AND 200),
    CONSTRAINT purchase_cost_alerts_cost_check CHECK (previous_cost_cents > 0 AND new_cost_cents * 100 > previous_cost_cents * 110),
    CONSTRAINT purchase_cost_alerts_increase_check CHECK (increase_bp >= 1000),
    CONSTRAINT purchase_cost_alerts_author_check CHECK (pg_catalog.btrim(created_by) <> '' AND pg_catalog.char_length(created_by) <= 200)
);

COMMENT ON TABLE public.purchase_cost_alerts IS
  'F5-C4: alerta do sino "o custo de compra subiu mais de 10 %", um por recebimento e produto. Só inserção.';

CREATE INDEX purchase_cost_alerts_scope_created_idx ON public.purchase_cost_alerts USING btree (tenant_id, company_id, created_at, id);
CREATE INDEX purchase_cost_alerts_product_idx ON public.purchase_cost_alerts USING btree (tenant_id, company_id, product_id);

-- Só inserção (vale até para o dono).
CREATE FUNCTION dz23_private.purchase_cost_alert_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
BEGIN
  RAISE EXCEPTION 'PURCHASE_COST_ALERT_APPEND_ONLY' USING ERRCODE = '42501', HINT = 'DZ23_PURCHASE_COST_ALERT_APPEND_ONLY',
    DETAIL = 'O alerta de alta do custo de compra é só de inserção.';
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_cost_alert_append_only() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_cost_alert_append_only() FROM PUBLIC;

-- O alerta nasce de um recebimento CONFIRMADO que tem o produto; a unidade de negócio é a do recebimento (o banco copia).
CREATE FUNCTION dz23_private.purchase_cost_alert_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_unit uuid;
BEGIN
  SELECT receipt.business_unit_id INTO v_unit FROM public.purchase_receipts AS receipt
   WHERE receipt.tenant_id = NEW.tenant_id AND receipt.company_id = NEW.company_id AND receipt.id = NEW.receipt_id AND receipt.status = 'confirmado'
     AND EXISTS (SELECT 1 FROM public.purchase_receipt_lines AS line
                  WHERE line.tenant_id = receipt.tenant_id AND line.company_id = receipt.company_id AND line.receipt_id = receipt.id AND line.product_id = NEW.product_id);
  IF NOT FOUND AND CURRENT_USER <> 'dz23_migrator' THEN
    RAISE EXCEPTION 'PURCHASE_COST_ALERT_RECEIPT_INVALID' USING ERRCODE = '23514', HINT = 'DZ23_PURCHASE_COST_ALERT_RECEIPT_INVALID',
      DETAIL = 'O alerta de custo nasce de um recebimento confirmado desta empresa que tem o produto.';
  END IF;
  IF FOUND THEN
    NEW.business_unit_id := v_unit;
  END IF;
  RETURN NEW;
END;
$guard$;
ALTER FUNCTION dz23_private.purchase_cost_alert_guard() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.purchase_cost_alert_guard() FROM PUBLIC;

CREATE TRIGGER trg_purchase_cost_alerts_append_only BEFORE UPDATE OR DELETE ON public.purchase_cost_alerts FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_cost_alert_append_only();
CREATE TRIGGER trg_purchase_cost_alerts_guard BEFORE INSERT ON public.purchase_cost_alerts FOR EACH ROW EXECUTE FUNCTION dz23_private.purchase_cost_alert_guard();

ALTER TABLE public.purchase_cost_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.purchase_cost_alerts FORCE ROW LEVEL SECURITY;
CREATE POLICY purchase_cost_alerts_app_select ON public.purchase_cost_alerts FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY purchase_cost_alerts_app_insert ON public.purchase_cost_alerts FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY purchase_cost_alerts_migrator ON public.purchase_cost_alerts TO dz23_migrator USING (true) WITH CHECK (true);
-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria UPDATE/DELETE ao app) antes do GRANT.
REVOKE ALL ON TABLE public.purchase_cost_alerts FROM PUBLIC;
REVOKE ALL ON TABLE public.purchase_cost_alerts FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT ON TABLE public.purchase_cost_alerts TO dz23_app;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. ----------------------------------------------------
DO $f5c4_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_def text;
  v_role text;
  v_name text;
  v_function text;
  v_privilege text;
  v_column text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_def FROM pg_catalog.pg_constraint AS c
   WHERE c.conrelid = 'public.fin_documents'::pg_catalog.regclass AND c.conname = 'fin_documents_origin_check' AND c.convalidated;
  IF v_def IS NULL OR pg_catalog.strpos(v_def, '''compra''::text') = 0 OR pg_catalog.strpos(v_def, '''nota_recebida''::text') = 0 THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_CONSTRAINT_MISSING:origin:%', COALESCE(v_def, 'ausente');
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_constraint AS c
       WHERE c.contype = 'c' AND c.convalidated AND (c.conrelid, c.conname) IN (
         ('public.fin_documents'::pg_catalog.regclass, 'fin_documents_purchase_ref_check'),
         ('public.fin_documents'::pg_catalog.regclass, 'fin_documents_fiscal_ref_check'),
         ('public.catalog_items'::pg_catalog.regclass, 'catalog_items_last_purchase_check'),
         ('public.catalog_item_variants'::pg_catalog.regclass, 'catalog_item_variants_last_purchase_check'),
         ('public.purchase_cost_alerts'::pg_catalog.regclass, 'purchase_cost_alerts_cost_check'),
         ('public.purchase_cost_alerts'::pg_catalog.regclass, 'purchase_cost_alerts_increase_check'))) <> 6 THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_CONSTRAINT_MISSING';
  END IF;
  SELECT pg_catalog.pg_get_indexdef(i.indexrelid) INTO v_def FROM pg_catalog.pg_index AS i
   WHERE i.indexrelid = pg_catalog.to_regclass('public.fin_documents_purchase_receipt_payable_key') AND i.indisunique AND i.indisvalid;
  IF v_def IS NULL OR pg_catalog.strpos(v_def, '(tenant_id, company_id, origin_ref) WHERE (origin = ''compra''::text)') = 0 THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_INDEX_MISSING:%', COALESCE(v_def, 'ausente');
  END IF;
  FOREACH v_name IN ARRAY ARRAY['catalog_items', 'catalog_item_variants'] LOOP
    FOREACH v_column IN ARRAY ARRAY['last_purchase_cost_cents', 'last_purchase_at', 'last_purchase_receipt_id'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute AS a
                      WHERE a.attrelid = ('public.' || v_name)::pg_catalog.regclass AND a.attname = v_column AND NOT a.attisdropped) THEN
        RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_COLUMN_MISSING:%.%', v_name, v_column;
      END IF;
    END LOOP;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_class AS c
                  WHERE c.oid = 'public.purchase_cost_alerts'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_RLS_MISSING:purchase_cost_alerts';
  END IF;
  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.purchase_cost_alerts'::pg_catalog.regclass
        AND p.polname = ANY (ARRAY['purchase_cost_alerts_app_select', 'purchase_cost_alerts_app_insert', 'purchase_cost_alerts_migrator'])) <> 3
     OR (SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy AS p WHERE p.polrelid = 'public.purchase_cost_alerts'::pg_catalog.regclass) <> 3 THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_POLICY_MISSING:purchase_cost_alerts';
  END IF;
  -- Um privilégio por chamada (FIX-O9: a lista com vírgula vale se QUALQUER um existir).
  FOREACH v_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH v_privilege IN ARRAY ARRAY['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF pg_catalog.has_table_privilege(v_role, 'public.purchase_cost_alerts', v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_PRIVILEGE:%:purchase_cost_alerts:%', v_role, v_privilege;
      END IF;
    END LOOP;
    FOREACH v_privilege IN ARRAY ARRAY['UPDATE', 'REFERENCES'] LOOP
      IF pg_catalog.has_any_column_privilege(v_role, 'public.purchase_cost_alerts', v_privilege) THEN
        RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_PRIVILEGE:%:purchase_cost_alerts:%', v_role, v_privilege;
      END IF;
    END LOOP;
    IF v_role <> 'dz23_app' THEN
      FOREACH v_privilege IN ARRAY ARRAY['SELECT', 'INSERT'] LOOP
        IF pg_catalog.has_any_column_privilege(v_role, 'public.purchase_cost_alerts', v_privilege) THEN
          RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_PRIVILEGE:%:purchase_cost_alerts:%', v_role, v_privilege;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.purchase_cost_alerts', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.purchase_cost_alerts', 'INSERT') THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_PRIVILEGE:dz23_app:purchase_cost_alerts:faltando';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM pg_catalog.pg_trigger AS t
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D'
         AND (t.tgrelid, t.tgname) IN (
           ('public.catalog_items'::pg_catalog.regclass, 'trg_catalog_items_last_purchase_guard'),
           ('public.catalog_item_variants'::pg_catalog.regclass, 'trg_catalog_item_variants_last_purchase_guard'),
           ('public.purchase_cost_alerts'::pg_catalog.regclass, 'trg_purchase_cost_alerts_append_only'),
           ('public.purchase_cost_alerts'::pg_catalog.regclass, 'trg_purchase_cost_alerts_guard'))) <> 4 THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_TRIGGER_MISSING';
  END IF;

  -- Funções de guarda: dono dz23_migrator, search_path fixo, SECURITY INVOKER e nada para PUBLIC.
  FOREACH v_function IN ARRAY ARRAY['dz23_private.catalog_last_purchase_guard()', 'dz23_private.purchase_cost_alert_append_only()',
                                    'dz23_private.purchase_cost_alert_guard()'] LOOP
    IF NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure AND p.proowner = v_migrator AND NOT p.prosecdef
            AND p.proconfig IS NOT NULL AND 'search_path=pg_catalog' = ANY (p.proconfig)) THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_FUNCTION_UNSAFE:%', v_function;
    END IF;
    IF EXISTS (
         SELECT 1 FROM pg_catalog.pg_proc AS p
          WHERE p.oid = v_function::pg_catalog.regprocedure
            AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))) THEN
      RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_FUNCTION_PUBLIC:%', v_function;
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
    RAISE EXCEPTION 'DZ23_F5_COMPRA_A_PAGAR_SECURITY_DEFINER_OWNER:%', v_name;
  END IF;
END
$f5c4_check$;

SET LOCAL search_path TO DEFAULT;
