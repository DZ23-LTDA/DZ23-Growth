-- F2-I3: corte dos recursos antigos de workspace_records (contacts, products, deals, contracts,
-- pos-quotes, pos-commission-rules, pos-commissions). Migração para a frente; roda na transação do
-- motor, como dz23_migrator. Nada antigo é apagado: o legado fica onde está, só para de ser lido e
-- gravado (as rotas antigas respondem 410 RESOURCE_MOVED; o banco recusa gravação).
--
-- O que faz, nesta ordem:
--   1. Última sincronização (F2-E3): dz23_private.f2_sync_legacy_records para toda empresa com
--      registro antigo, trazendo o que mudou no legado depois da 20261202001800. Orçamento do PDV e
--      contrato SEM cliente (clientId ausente) entram no "Consumidor final" da empresa — a mesma
--      pessoa (mesmo id) que o PDV da F2-F1 usa (posConsumerPartyId); criada aqui se ainda não
--      existe. O clientId do legado é trocado só durante a chamada e volta exatamente como era.
--      Cliente informado que não migrou (cliente_nao_migrado) continua fora, como na E3.
--      O gatilho de atividade fica desligado só durante a cópia (a marca __migratedTo não é edição de
--      usuário) e o gatilho adiado de estoque dos produtos dispara (SET CONSTRAINTS ... IMMEDIATE)
--      antes de religar, senão o ALTER TABLE é recusado com evento pendente (55006).
--   2. Gatilho trg_workspace_records_moved_resources: INSERT/UPDATE desses recursos (inclusive
--      trocar o recurso de/para um deles) é recusado com WORKSPACE_RESOURCE_MOVED (42501) para todo
--      papel de execução (dz23_app, agendador, workers). Só o migrador (dz23_migrator ou superusuário)
--      passa: é ele que grava a marca __migratedTo (de dentro da função SECURITY DEFINER da E3) e
--      que roda reversões e manutenção. Exceção única do app: a remoção lógica (só deleted_at) de
--      linha de demonstração (__demo) de lote carregado antes da F2 (DELETE /api/demo-data, F2-I1).
--   3. Saldo de estoque no domínio novo: tabela public.inventory_item_stock (saldo da EMPRESA por item
--      ou variação do catálogo; o saldo por unidade continua em inventory_stock_balances). O saldo e
--      o mínimo de cada produto antigo (data.stock / data.minStock) são copiados para o item do
--      catálogo de MESMO id (E3) — nada se perde. Depois da cópia, o gatilho adiado
--      trg_inventory_item_stock_ledger exige, como o do produto antigo, um movimento em
--      inventory_stock_movements na mesma transação para cada mudança de saldo.
--
-- lock_timeout curto: CREATE TRIGGER e ALTER TABLE pegam trava rápida; com fila de bloqueio, falha
-- rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202002600_f2_corte_recursos_legados.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_corte_role$
DECLARE
  dependency text;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  FOREACH dependency IN ARRAY ARRAY['public.workspace_records', 'public.parties', 'public.catalog_items', 'public.catalog_item_variants',
    'public.sales_documents', 'public.sales_contracts', 'public.inventory_stock_movements'] LOOP
    IF pg_catalog.to_regclass(dependency) IS NULL THEN
      RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_DEPENDENCY_MISSING:%', dependency
        USING HINT = 'As migrações da F2 até a 20261202001900 precisam estar aplicadas.';
    END IF;
  END LOOP;
  IF pg_catalog.to_regprocedure('dz23_private.f2_sync_legacy_records(text, text)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f2_e3_text(jsonb, integer)') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.f2_e3_decimal(jsonb)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_DEPENDENCY_MISSING:%', 'dz23_private.f2_sync_legacy_records'
      USING HINT = 'A 20261202001800_f2_migra_registros_legados.sql (F2-E3) precisa estar aplicada.';
  END IF;
END
$f2_corte_role$;

-- ------------------------------------------------------------------------------------------------
-- 1. Última sincronização do legado (E3), com "Consumidor final" para orçamento/contrato sem cliente.
-- ------------------------------------------------------------------------------------------------
ALTER TABLE public.workspace_records DISABLE TRIGGER trg_workspace_activity;
DO $f2_corte_sync$
DECLARE
  scope record;
  v_hex text;
  v_consumer uuid;
BEGIN
  FOR scope IN
    SELECT DISTINCT w.tenant_id, w.company_id FROM public.workspace_records w
     WHERE w.resource IN ('contacts', 'products', 'pos-commission-rules', 'deals', 'pos-quotes', 'contracts') AND w.deleted_at IS NULL
     ORDER BY w.tenant_id, w.company_id
  LOOP
    -- Orçamento/contrato ainda não migrado e sem cliente informado (o motivo 'cliente_ausente' da E3).
    IF EXISTS (
      SELECT 1 FROM public.workspace_records w
       WHERE w.tenant_id = scope.tenant_id AND w.company_id = scope.company_id AND w.deleted_at IS NULL
         AND w.resource IN ('pos-quotes', 'contracts')
         AND dz23_private.f2_e3_text(w.data -> 'clientId', 200) IS NULL
         AND NOT EXISTS (SELECT 1 FROM public.sales_documents d WHERE d.id = w.id)
         AND NOT EXISTS (SELECT 1 FROM public.sales_contracts c WHERE c.id = w.id)
    ) THEN
      -- Mesmo id do "Consumidor final" do PDV (posConsumerPartyId, F2-F1): SHA-256 de
      -- 'f2-f1:consumidor-final' NUL inquilino NUL empresa, em forma de UUID versão 8.
      v_hex := pg_catalog.encode(pg_catalog.sha256(
        pg_catalog.convert_to('f2-f1:consumidor-final', 'UTF8') || '\x00'::bytea
        || pg_catalog.convert_to(scope.tenant_id, 'UTF8') || '\x00'::bytea
        || pg_catalog.convert_to(scope.company_id, 'UTF8')), 'hex');
      v_consumer := (pg_catalog.substr(v_hex, 1, 8) || '-' || pg_catalog.substr(v_hex, 9, 4) || '-8' || pg_catalog.substr(v_hex, 14, 3) || '-'
        || pg_catalog.to_hex((('x' || pg_catalog.lpad(pg_catalog.substr(v_hex, 17, 1), 8, '0'))::bit(32)::integer & 3) | 8)
        || pg_catalog.substr(v_hex, 18, 3) || '-' || pg_catalog.substr(v_hex, 21, 12))::uuid;
      -- Já existe (criado pelo PDV da F2-F1)? Fica como está.
      INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, notes, owner_id, created_by, updated_by)
      VALUES (v_consumer, scope.tenant_id, scope.company_id, 'pf', ARRAY['customer'], 'Consumidor final',
              'Cliente das vendas do PDV sem cliente informado (criado automaticamente).', 'sistema:pdv',
              'system:migracao-f2-i3', 'system:migracao-f2-i3')
      ON CONFLICT (id) DO NOTHING;
      -- Troca temporária: o clientId vira o consumidor só durante a cópia; o valor original (ou a
      -- ausência da chave) fica em __i3ClientSwap e volta logo abaixo.
      UPDATE public.workspace_records w
         SET data = w.data || pg_catalog.jsonb_build_object(
               'clientId', v_consumer::text,
               '__i3ClientSwap', pg_catalog.jsonb_build_object('had', w.data ? 'clientId', 'value', w.data -> 'clientId'))
       WHERE w.tenant_id = scope.tenant_id AND w.company_id = scope.company_id AND w.deleted_at IS NULL
         AND w.resource IN ('pos-quotes', 'contracts')
         AND dz23_private.f2_e3_text(w.data -> 'clientId', 200) IS NULL
         AND NOT EXISTS (SELECT 1 FROM public.sales_documents d WHERE d.id = w.id)
         AND NOT EXISTS (SELECT 1 FROM public.sales_contracts c WHERE c.id = w.id);
    END IF;

    PERFORM dz23_private.f2_sync_legacy_records(scope.tenant_id, scope.company_id);

    UPDATE public.workspace_records w
       SET data = (w.data - 'clientId' - '__i3ClientSwap')
         || CASE WHEN (w.data -> '__i3ClientSwap' ->> 'had')::boolean
                 THEN pg_catalog.jsonb_build_object('clientId', w.data -> '__i3ClientSwap' -> 'value')
                 ELSE '{}'::jsonb END
     WHERE w.tenant_id = scope.tenant_id AND w.company_id = scope.company_id AND w.data ? '__i3ClientSwap';
  END LOOP;
  -- A marca nos produtos (e a troca acima) enfileira o gatilho adiado de estoque
  -- (trg_product_stock_ledger; o estoque não muda, então ele só confere e sai). Com evento pendente o
  -- ALTER/CREATE TRIGGER abaixo é recusado (55006): dispara agora e volta a adiar na conferência final.
  SET CONSTRAINTS public.trg_product_stock_ledger IMMEDIATE;
END
$f2_corte_sync$;
ALTER TABLE public.workspace_records ENABLE TRIGGER trg_workspace_activity;

-- ------------------------------------------------------------------------------------------------
-- 2. O banco recusa gravação dos recursos movidos (menos para o migrador).
-- ------------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.refuse_moved_workspace_resource() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_moved CONSTANT text[] := ARRAY['contacts', 'products', 'deals', 'contracts', 'pos-quotes', 'pos-commission-rules', 'pos-commissions'];
  v_resource text;
BEGIN
  IF NEW.resource = ANY (v_moved) THEN
    v_resource := NEW.resource;
  ELSIF TG_OP = 'UPDATE' AND OLD.resource = ANY (v_moved) THEN
    v_resource := OLD.resource;
  ELSE
    RETURN NEW;
  END IF;
  -- Só o migrador (manutenção, reversão e a marca __migratedTo da E3) grava no legado.
  IF CURRENT_USER = 'dz23_migrator' OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper) THEN
    RETURN NEW;
  END IF;
  -- Única exceção do app: tirar (remoção lógica) uma linha de DEMONSTRAÇÃO de um lote carregado antes
  -- da F2 (DELETE /api/demo-data, F2-I1) — só deleted_at muda; o conteúdo fica como estava.
  IF TG_OP = 'UPDATE' AND NEW.resource = OLD.resource AND NEW.data = OLD.data
     AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
     AND (OLD.data -> '__demo') = 'true'::jsonb THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING
    ERRCODE = '42501',
    MESSAGE = 'WORKSPACE_RESOURCE_MOVED',
    DETAIL = 'O recurso ' || v_resource || ' saiu de workspace_records na F2 (domínio próprio).',
    HINT = CASE v_resource
      WHEN 'contacts' THEN 'Use /api/parties.'
      WHEN 'products' THEN 'Use /api/catalog/items.'
      WHEN 'deals' THEN 'Use /api/crm/opportunities.'
      WHEN 'contracts' THEN 'Use /api/sales/contracts.'
      WHEN 'pos-quotes' THEN 'Use /api/sales/documents.'
      WHEN 'pos-commission-rules' THEN 'Use /api/commission-rules.'
      ELSE 'Use /api/commissions.' END;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.refuse_moved_workspace_resource() FROM PUBLIC;

CREATE TRIGGER trg_workspace_records_moved_resources BEFORE INSERT OR UPDATE ON public.workspace_records
  FOR EACH ROW EXECUTE FUNCTION dz23_private.refuse_moved_workspace_resource();

-- ------------------------------------------------------------------------------------------------
-- 3. Saldo de estoque da empresa por item/variação do catálogo.
-- ------------------------------------------------------------------------------------------------
CREATE TABLE public.inventory_item_stock (
    id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL,
    tenant_id text NOT NULL,
    company_id text NOT NULL,
    product_id uuid NOT NULL,
    item_id uuid NOT NULL,
    variant_id uuid,
    stock numeric(15,3) DEFAULT 0 NOT NULL,
    min_stock numeric(15,3),
    legacy_source text,
    created_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    updated_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL,
    created_by text,
    updated_by text,
    CONSTRAINT inventory_item_stock_pkey PRIMARY KEY (id),
    CONSTRAINT inventory_item_stock_product_key UNIQUE (tenant_id, company_id, product_id),
    CONSTRAINT inventory_item_stock_scope_check CHECK ((pg_catalog.char_length(tenant_id) BETWEEN 1 AND 200) AND (pg_catalog.char_length(company_id) BETWEEN 1 AND 200)),
    CONSTRAINT inventory_item_stock_product_check CHECK (product_id = COALESCE(variant_id, item_id)),
    CONSTRAINT inventory_item_stock_stock_check CHECK (stock >= (0)::numeric),
    CONSTRAINT inventory_item_stock_min_stock_check CHECK ((min_stock IS NULL) OR (min_stock >= (0)::numeric)),
    CONSTRAINT inventory_item_stock_legacy_source_check CHECK ((legacy_source IS NULL) OR (pg_catalog.char_length(legacy_source) BETWEEN 1 AND 40)),
    CONSTRAINT inventory_item_stock_item_fkey FOREIGN KEY (tenant_id, company_id, item_id) REFERENCES public.catalog_items(tenant_id, company_id, id),
    CONSTRAINT inventory_item_stock_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, item_id, id)
);

COMMENT ON TABLE public.inventory_item_stock IS 'F2-I3: saldo de estoque da empresa por item (ou variação) do catálogo; antes ficava em workspace_records.products.data.stock. Toda mudança de saldo exige movimento em inventory_stock_movements na mesma transação.';

-- Cópia do saldo antigo para o item de MESMO id (E3). Antes do gatilho do razão: é a abertura.
INSERT INTO public.inventory_item_stock (tenant_id, company_id, product_id, item_id, stock, min_stock, legacy_source, created_by, updated_by)
SELECT w.tenant_id, w.company_id, i.id, i.id,
       pg_catalog.round(dz23_private.f2_e3_decimal(w.data -> 'stock'), 3),
       CASE WHEN COALESCE(dz23_private.f2_e3_decimal(w.data -> 'minStock'), dz23_private.f2_e3_decimal(w.data -> 'minimumStock')) > 0
             AND COALESCE(dz23_private.f2_e3_decimal(w.data -> 'minStock'), dz23_private.f2_e3_decimal(w.data -> 'minimumStock')) < 1000000000000
            THEN pg_catalog.round(COALESCE(dz23_private.f2_e3_decimal(w.data -> 'minStock'), dz23_private.f2_e3_decimal(w.data -> 'minimumStock')), 3) END,
       'workspace', 'system:migracao-f2-i3', 'system:migracao-f2-i3'
  FROM public.workspace_records w
  JOIN public.catalog_items i ON i.tenant_id = w.tenant_id AND i.company_id = w.company_id AND i.id = w.id
 WHERE w.resource = 'products' AND w.deleted_at IS NULL AND i.type = 'produto'
   AND dz23_private.f2_e3_decimal(w.data -> 'stock') >= 0
   AND dz23_private.f2_e3_decimal(w.data -> 'stock') < 1000000000000
ON CONFLICT (tenant_id, company_id, product_id) DO NOTHING;

CREATE INDEX idx_inventory_item_stock_scope_item ON public.inventory_item_stock USING btree (tenant_id, company_id, item_id);

-- Razão: mudança de saldo sem movimento da mesma transação é recusada (como trg_product_stock_ledger).
CREATE FUNCTION dz23_private.enforce_inventory_item_stock_ledger() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  v_previous numeric(15,3);
BEGIN
  v_previous := CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE OLD.stock END;
  IF v_previous = NEW.stock THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.inventory_stock_movements m
     WHERE m.tenant_id = NEW.tenant_id AND m.company_id = NEW.company_id AND m.product_id = NEW.product_id
       AND m.previous_stock = v_previous AND m.resulting_stock = NEW.stock
       AND m.xmin = pg_catalog.pg_current_xact_id()::text::xid
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PRODUCT_STOCK_LEDGER_REQUIRED';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.enforce_inventory_item_stock_ledger() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER trg_inventory_item_stock_ledger AFTER INSERT OR UPDATE OF stock ON public.inventory_item_stock
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION dz23_private.enforce_inventory_item_stock_ledger();

-- RLS: ligado e forçado; app só na empresa da transação (sem escopo, nada); migrador vê tudo.
ALTER TABLE public.inventory_item_stock ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_item_stock FORCE ROW LEVEL SECURITY;
CREATE POLICY inventory_item_stock_app_select ON public.inventory_item_stock FOR SELECT TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_item_stock_app_insert ON public.inventory_item_stock FOR INSERT TO dz23_app
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_item_stock_app_update ON public.inventory_item_stock FOR UPDATE TO dz23_app
  USING ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)))
  WITH CHECK ((tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true)));
CREATE POLICY inventory_item_stock_migrator ON public.inventory_item_stock TO dz23_migrator
  USING (true) WITH CHECK (true);

-- Privilégio mínimo: desfaz o ALTER DEFAULT PRIVILEGES do ambiente (que daria DELETE ao app) antes do
-- GRANT. Sem DELETE (o saldo não se apaga), sem TRUNCATE/REFERENCES/TRIGGER.
REVOKE ALL ON TABLE public.inventory_item_stock FROM PUBLIC;
REVOKE ALL ON TABLE public.inventory_item_stock FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.inventory_item_stock TO dz23_app;

-- Conferência final: gatilhos ligados, RLS forçado, as políticas exatas, privilégio efetivo e
-- funções sem EXECUTE público. Se algo sobrar ou faltar, a migração falha e desfaz tudo.
DO $f2_corte_check$
DECLARE
  runtime_role text;
  expected_policies text[] := ARRAY['inventory_item_stock_app_select', 'inventory_item_stock_app_insert', 'inventory_item_stock_app_update', 'inventory_item_stock_migrator'];
  internal_function regprocedure;
BEGIN
  SET CONSTRAINTS public.trg_product_stock_ledger DEFERRED;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.workspace_records'::pg_catalog.regclass AND t.tgname = 'trg_workspace_records_moved_resources' AND t.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_TRIGGER_MISSING' USING DETAIL = 'trg_workspace_records_moved_resources';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.workspace_records'::pg_catalog.regclass AND t.tgname = 'trg_workspace_activity' AND t.tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_TRIGGER_MISSING' USING DETAIL = 'trg_workspace_activity';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = 'public.inventory_item_stock'::pg_catalog.regclass AND t.tgname = 'trg_inventory_item_stock_ledger' AND t.tgenabled = 'O'
       AND t.tgdeferrable AND t.tginitdeferred
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_TRIGGER_MISSING' USING DETAIL = 'trg_inventory_item_stock_ledger';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
     WHERE c.oid = 'public.inventory_item_stock'::pg_catalog.regclass AND c.relrowsecurity AND c.relforcerowsecurity
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_RLS_MISSING' USING DETAIL = 'inventory_item_stock';
  END IF;
  IF (
    SELECT pg_catalog.count(*) FROM pg_catalog.pg_policy p
     WHERE p.polrelid = 'public.inventory_item_stock'::pg_catalog.regclass AND p.polname = ANY (expected_policies)
  ) <> pg_catalog.cardinality(expected_policies) OR EXISTS (
    SELECT 1 FROM pg_catalog.pg_policy p
     WHERE p.polrelid = 'public.inventory_item_stock'::pg_catalog.regclass AND NOT (p.polname = ANY (expected_policies))
  ) THEN
    RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_POLICY_MISSING' USING DETAIL = 'inventory_item_stock';
  END IF;
  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    IF pg_catalog.has_table_privilege(runtime_role, 'public.inventory_item_stock', 'DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR pg_catalog.has_any_column_privilege(runtime_role, 'public.inventory_item_stock', 'REFERENCES') THEN
      RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_PRIVILEGE:%', runtime_role USING DETAIL = 'inventory_item_stock';
    END IF;
    IF runtime_role <> 'dz23_app' AND pg_catalog.has_any_column_privilege(runtime_role, 'public.inventory_item_stock', 'SELECT,INSERT,UPDATE') THEN
      RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_PRIVILEGE:%', runtime_role USING DETAIL = 'inventory_item_stock';
    END IF;
  END LOOP;
  IF NOT (pg_catalog.has_table_privilege('dz23_app', 'public.inventory_item_stock', 'SELECT')
          AND pg_catalog.has_table_privilege('dz23_app', 'public.inventory_item_stock', 'INSERT')
          AND pg_catalog.has_table_privilege('dz23_app', 'public.inventory_item_stock', 'UPDATE')) THEN
    RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_APP_ACCESS_MISSING' USING DETAIL = 'inventory_item_stock';
  END IF;
  FOREACH internal_function IN ARRAY ARRAY[
    'dz23_private.refuse_moved_workspace_resource()',
    'dz23_private.enforce_inventory_item_stock_ledger()'
  ]::pg_catalog.regprocedure[] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p
       WHERE p.oid = internal_function
         AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) acl WHERE acl.grantee = 0))
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_CORTE_LEGADOS_FUNCTION_EXPOSED:%', internal_function;
    END IF;
  END LOOP;
END
$f2_corte_check$;

SET LOCAL search_path TO DEFAULT;
