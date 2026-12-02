-- Desfaz a 20261202003400_f2_fix18_vendedor_credito_guardas.sql (F2-FIX18). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202003400_f2_fix18_vendedor_credito_guardas.sql  COMMIT;
-- Depois apague a linha 20261202003400_f2_fix18_vendedor_credito_guardas.sql de schema_migrations.
--
-- Volta: o perfil pronto "vendedor" de toda empresa ganha de novo credit_checks: view (e o
-- provisionamento volta a dar), o guarda do documento de venda volta a deixar ligar o vendedor em
-- QUALQUER documento travado sem vendedor (como na FIX16), e saem os gatilhos que recusam linha de venda
-- ou contrato para item/variação excluídos e título do Financeiro para pessoa excluída. Nenhuma linha de
-- negócio é alterada. Reverta junto o código da FIX18 (presets.ts sem a concessão do vendedor).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_fix18_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FIX18_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_fix18_down$;

DROP TRIGGER trg_workspace_records_finance_party_alive ON public.workspace_records;
DROP FUNCTION dz23_private.finance_party_alive();
DROP TRIGGER trg_sales_contract_items_catalog_alive ON public.sales_contract_items;
DROP TRIGGER trg_sales_document_items_catalog_alive ON public.sales_document_items;
DROP FUNCTION dz23_private.catalog_reference_alive();

-- Guarda do documento de venda como na 20261202003200.
CREATE OR REPLACE FUNCTION dz23_private.sales_document_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $guard$
DECLARE
  v_free text[] := ARRAY['status', 'notes', 'internal_notes', 'updated_at', 'updated_by', 'search_text'];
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
  IF NOT dz23_private.sales_document_editable(OLD.kind, OLD.status) THEN
    -- F2-FIX16: o vendedor só pode ser LIGADO numa venda que ficou sem nenhum (PDV); trocar ou tirar, não.
    IF OLD.salesperson_id IS NULL AND NEW.salesperson_id IS NOT NULL THEN
      v_free := v_free || ARRAY['salesperson_id'];
    END IF;
    -- F2-FIX13: a anonimização do titular (LGPD) também reescreve as observações fiscais do documento
    -- travado — só com a chave local da transação ligada e só de pessoa (desta empresa) já anonimizada.
    IF NEW.fiscal_notes IS DISTINCT FROM OLD.fiscal_notes
       AND pg_catalog.current_setting('dz23.privacy_sales_redaction', true) = 'on'
       AND EXISTS (SELECT 1 FROM public.parties p
                    WHERE p.tenant_id = OLD.tenant_id AND p.company_id = OLD.company_id AND p.id = OLD.party_id
                      AND p.anonymized_at IS NOT NULL) THEN
      v_free := v_free || ARRAY['fiscal_notes'];
    END IF;
    -- F2-FIX16: remoção lógica de documento de DEMONSTRAÇÃO travado (convertido/recusado/decidido), só
    -- com a chave local da transação ligada pelo repositório da demonstração; nunca de documento real.
    IF OLD.is_demo AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
       AND pg_catalog.current_setting('dz23.demo_removal', true) = 'on' THEN
      v_free := v_free || ARRAY['deleted_at'];
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_free) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_free) THEN
      RAISE EXCEPTION 'SALE_LOCKED' USING ERRCODE = '42501',
        DETAIL = 'Documento travado: só mudam estado e observações.';
    END IF;
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$guard$;
REVOKE ALL ON FUNCTION dz23_private.sales_document_guard() FROM PUBLIC;
ALTER FUNCTION dz23_private.sales_document_guard() OWNER TO dz23_migrator;

-- Provisionamento como na 20261202000100 (com o dono dz23_migrator, regra da FIX13).
CREATE OR REPLACE FUNCTION dz23_private.provision_company_access_presets(p_tenant_id text, p_company_id text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $provision$
DECLARE
  created integer;
  presets integer;
BEGIN
  -- A empresa tem de existir e ser do inquilino passado. Não lê variáveis de sessão: quem chama
  -- (dz23_app) pode defini-las. A função só cria os perfis prontos e as concessões que faltam.
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_tenant_id = '' OR p_company_id = ''
     OR NOT EXISTS (
       SELECT 1
       FROM public.companies AS company
       WHERE company.id::text = p_company_id
         AND company.tenant_id = p_tenant_id
     ) THEN
    RAISE EXCEPTION 'ACCESS_PRESETS_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A empresa pedida não existe ou não é do inquilino informado.';
  END IF;

  INSERT INTO public.access_profiles (tenant_id, company_id, name, preset_key, is_system)
  SELECT p_tenant_id, p_company_id, preset.name, preset.preset_key, true
  FROM (VALUES
      ('dono', 'Dono'),
      ('administrador', 'Administrador'),
      ('financeiro', 'Financeiro'),
      ('vendedor', 'Vendedor'),
      ('comprador', 'Comprador'),
      ('atendente', 'Atendente'),
      ('contador', 'Contador'),
      ('somente_leitura', 'Somente leitura')
  ) AS preset(preset_key, name)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS created = ROW_COUNT;

  INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only)
  SELECT profile.id, profile.tenant_id, profile.company_id, preset_grant.resource, preset_grant.actions, preset_grant.own_only
  FROM public.access_profiles AS profile
  JOIN (VALUES
      ('dono', 'customers', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'products', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'sales', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'purchases', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'inventory', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'pos', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'finance_receivables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'finance_payables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'bank_accounts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'fiscal', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'reports', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'inbox', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'tasks', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'calendar', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'documents', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'contracts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'sofia', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'settings', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'users', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'audit', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'suppliers', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'commissions', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'credit_checks', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'data_imports', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'privacy_requests', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'customers', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'products', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'sales', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'purchases', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'inventory', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'pos', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'finance_receivables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'finance_payables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'bank_accounts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'fiscal', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'reports', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'inbox', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'tasks', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'calendar', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'documents', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'contracts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'sofia', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'settings', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'users', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'audit', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'suppliers', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'commissions', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'credit_checks', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'data_imports', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'privacy_requests', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'finance_receivables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'finance_payables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'bank_accounts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('financeiro', 'purchases', ARRAY['view']::text[], false),
      ('financeiro', 'fiscal', ARRAY['view']::text[], false),
      ('financeiro', 'reports', ARRAY['view']::text[], false),
      ('financeiro', 'audit', ARRAY['view']::text[], false),
      ('financeiro', 'documents', ARRAY['view', 'create']::text[], false),
      ('financeiro', 'suppliers', ARRAY['view', 'create', 'edit']::text[], false),
      ('financeiro', 'commissions', ARRAY['view', 'approve']::text[], false),
      ('financeiro', 'credit_checks', ARRAY['view', 'create']::text[], false),
      ('vendedor', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'products', ARRAY['view']::text[], false),
      ('vendedor', 'sales', ARRAY['view', 'create', 'edit']::text[], true),
      ('vendedor', 'inbox', ARRAY['view', 'create']::text[], false),
      ('vendedor', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'commissions', ARRAY['view']::text[], true),
      ('vendedor', 'credit_checks', ARRAY['view']::text[], false),
      ('comprador', 'purchases', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'products', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'inventory', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'finance_payables', ARRAY['view', 'create']::text[], false),
      ('comprador', 'suppliers', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'inbox', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'sales', ARRAY['view']::text[], false),
      ('atendente', 'privacy_requests', ARRAY['view', 'create']::text[], false),
      ('contador', 'finance_receivables', ARRAY['view']::text[], false),
      ('contador', 'finance_payables', ARRAY['view']::text[], false),
      ('contador', 'bank_accounts', ARRAY['view']::text[], false),
      ('contador', 'fiscal', ARRAY['view']::text[], false),
      ('contador', 'reports', ARRAY['view']::text[], false),
      ('contador', 'audit', ARRAY['view']::text[], false),
      ('contador', 'customers', ARRAY['view']::text[], false),
      ('contador', 'purchases', ARRAY['view']::text[], false),
      ('contador', 'suppliers', ARRAY['view']::text[], false),
      ('contador', 'commissions', ARRAY['view']::text[], false),
      ('somente_leitura', 'customers', ARRAY['view']::text[], false),
      ('somente_leitura', 'products', ARRAY['view']::text[], false),
      ('somente_leitura', 'sales', ARRAY['view']::text[], false),
      ('somente_leitura', 'purchases', ARRAY['view']::text[], false),
      ('somente_leitura', 'inventory', ARRAY['view']::text[], false),
      ('somente_leitura', 'pos', ARRAY['view']::text[], false),
      ('somente_leitura', 'finance_receivables', ARRAY['view']::text[], false),
      ('somente_leitura', 'finance_payables', ARRAY['view']::text[], false),
      ('somente_leitura', 'bank_accounts', ARRAY['view']::text[], false),
      ('somente_leitura', 'fiscal', ARRAY['view']::text[], false),
      ('somente_leitura', 'reports', ARRAY['view']::text[], false),
      ('somente_leitura', 'inbox', ARRAY['view']::text[], false),
      ('somente_leitura', 'tasks', ARRAY['view']::text[], false),
      ('somente_leitura', 'calendar', ARRAY['view']::text[], false),
      ('somente_leitura', 'documents', ARRAY['view']::text[], false),
      ('somente_leitura', 'contracts', ARRAY['view']::text[], false),
      ('somente_leitura', 'sofia', ARRAY['view']::text[], false),
      ('somente_leitura', 'suppliers', ARRAY['view']::text[], false),
      ('somente_leitura', 'commissions', ARRAY['view']::text[], false),
      ('somente_leitura', 'data_imports', ARRAY['view']::text[], false)
  ) AS preset_grant(preset_key, resource, actions, own_only) ON preset_grant.preset_key = profile.preset_key
  WHERE profile.tenant_id = p_tenant_id
    AND profile.company_id = p_company_id
    AND profile.is_system
  ON CONFLICT (profile_id, resource) DO NOTHING;

  SELECT pg_catalog.count(*) INTO presets
  FROM public.access_profiles AS profile
  WHERE profile.tenant_id = p_tenant_id AND profile.company_id = p_company_id AND profile.is_system;
  IF presets <> 8 THEN
    RAISE EXCEPTION 'ACCESS_PRESETS_INCOMPLETE' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('A empresa ficou com %s perfis prontos em vez de 8.', presets);
  END IF;
  RETURN created;
END;
$provision$;
ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;

-- Perfis prontos "vendedor" voltam a ter credit_checks: view.
INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only)
SELECT profile.id, profile.tenant_id, profile.company_id, 'credit_checks', ARRAY['view']::text[], false
  FROM public.access_profiles AS profile
 WHERE profile.is_system AND profile.preset_key = 'vendedor'
ON CONFLICT (profile_id, resource) DO NOTHING;

SET LOCAL search_path TO DEFAULT;
