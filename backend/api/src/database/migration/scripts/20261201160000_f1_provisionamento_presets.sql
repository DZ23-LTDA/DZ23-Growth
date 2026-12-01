-- F1-C3: provisionamento dos perfis prontos por função e travas sem xmin (decisão do coordenador
-- após a auditoria do FIX1). Migração para a frente; roda na transação do motor, como dz23_migrator.
--
-- Problema: a 20261201150000 liberava concessão em perfil pronto quando o xmin do perfil era o da
-- transação atual. Um "UPDATE access_profiles SET updated_at = now()" troca o xmin e abre a porta;
-- e, dentro de SAVEPOINT, o caso legítimo (empresa nova) falhava.
--
-- 1. dz23_private.provision_company_access_presets(p_tenant_id, p_company_id): SECURITY DEFINER,
--    dona dz23_migrator, search_path fixo, sem EXECUTE para PUBLIC, só dz23_app executa. Confere
--    que os parâmetros são o escopo da transação (dz23.tenant_id/dz23.company_id), grava os 8
--    perfis prontos e as concessões de backend/api/src/access-control/presets.ts (valores no SQL,
--    conferidos pelo teste f1-provisionamento-presets-migration.test.ts) e é idempotente.
-- 2. Gatilhos sem xmin. Para quem não é dono da tabela (nem superusuário):
--    - access_profile_grants: qualquer INSERT/UPDATE/DELETE de concessão de perfil pronto é recusado;
--    - access_profile_scopes: idem (antes não tinha trava);
--    - access_profiles: a aplicação não cria perfil marcado como pronto (is_system/preset_key).
--    A função acima roda como a dona das tabelas e passa.
--
-- Reversão manual: scripts/down/20261201160000_f1_provisionamento_presets.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f1c3_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F1C3_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.guard_system_access_profile_grants()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F1C3_FIX1_MISSING'
      USING HINT = 'Aplique a 20261201150000_f1fix1_guardas.sql antes.';
  END IF;
END
$f1c3_role$;

-- 1. Provisionamento dos perfis prontos de uma empresa.
CREATE FUNCTION dz23_private.provision_company_access_presets(p_tenant_id text, p_company_id text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $provision$
DECLARE
  created integer;
  presets integer;
BEGIN
  IF p_tenant_id IS NULL OR p_company_id IS NULL OR p_tenant_id = '' OR p_company_id = ''
     OR p_tenant_id IS DISTINCT FROM pg_catalog.current_setting('dz23.tenant_id', true)
     OR p_company_id IS DISTINCT FROM pg_catalog.current_setting('dz23.company_id', true) THEN
    RAISE EXCEPTION 'ACCESS_PRESETS_SCOPE_MISMATCH' USING ERRCODE = '42501',
      DETAIL = 'A empresa pedida não é a do escopo da transação.';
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
      ('financeiro', 'finance_receivables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'finance_payables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'bank_accounts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('financeiro', 'purchases', ARRAY['view']::text[], false),
      ('financeiro', 'fiscal', ARRAY['view']::text[], false),
      ('financeiro', 'reports', ARRAY['view']::text[], false),
      ('financeiro', 'audit', ARRAY['view']::text[], false),
      ('financeiro', 'documents', ARRAY['view', 'create']::text[], false),
      ('vendedor', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'products', ARRAY['view']::text[], false),
      ('vendedor', 'sales', ARRAY['view', 'create', 'edit']::text[], true),
      ('vendedor', 'inbox', ARRAY['view', 'create']::text[], false),
      ('vendedor', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'purchases', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'products', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'inventory', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'finance_payables', ARRAY['view', 'create']::text[], false),
      ('atendente', 'inbox', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'sales', ARRAY['view']::text[], false),
      ('contador', 'finance_receivables', ARRAY['view']::text[], false),
      ('contador', 'finance_payables', ARRAY['view']::text[], false),
      ('contador', 'bank_accounts', ARRAY['view']::text[], false),
      ('contador', 'fiscal', ARRAY['view']::text[], false),
      ('contador', 'reports', ARRAY['view']::text[], false),
      ('contador', 'audit', ARRAY['view']::text[], false),
      ('contador', 'customers', ARRAY['view']::text[], false),
      ('contador', 'purchases', ARRAY['view']::text[], false),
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
      ('somente_leitura', 'sofia', ARRAY['view']::text[], false)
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
REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;

-- 2a. Concessões de perfil pronto: só a dona da tabela (função de provisionamento, migrador) ou
-- superusuário. Função de invocador: CURRENT_USER é quem escreve.
CREATE OR REPLACE FUNCTION dz23_private.guard_system_access_profile_grants() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  profile_id_checked uuid;
  profile_is_system boolean;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(relation.relowner) FROM pg_catalog.pg_class AS relation WHERE relation.oid = TG_RELID)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  FOREACH profile_id_checked IN ARRAY (
    CASE TG_OP
      WHEN 'INSERT' THEN ARRAY[NEW.profile_id]
      WHEN 'DELETE' THEN ARRAY[OLD.profile_id]
      ELSE ARRAY[OLD.profile_id, NEW.profile_id]
    END
  ) LOOP
    SELECT profile.is_system INTO profile_is_system
      FROM public.access_profiles AS profile
     WHERE profile.id = profile_id_checked;
    IF NOT FOUND OR profile_is_system THEN
      RAISE EXCEPTION 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'As permissões de um perfil pronto não mudam; crie um perfil próprio.';
    END IF;
  END LOOP;
  RETURN COALESCE(NEW, OLD);
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.guard_system_access_profile_grants() FROM PUBLIC;

-- 2b. Escopos de perfil pronto: mesma regra (antes sem trava).
CREATE FUNCTION dz23_private.guard_system_access_profile_scopes() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  profile_id_checked uuid;
  profile_is_system boolean;
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(relation.relowner) FROM pg_catalog.pg_class AS relation WHERE relation.oid = TG_RELID)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  FOREACH profile_id_checked IN ARRAY (
    CASE TG_OP
      WHEN 'INSERT' THEN ARRAY[NEW.profile_id]
      WHEN 'DELETE' THEN ARRAY[OLD.profile_id]
      ELSE ARRAY[OLD.profile_id, NEW.profile_id]
    END
  ) LOOP
    SELECT profile.is_system INTO profile_is_system
      FROM public.access_profiles AS profile
     WHERE profile.id = profile_id_checked;
    IF NOT FOUND OR profile_is_system THEN
      RAISE EXCEPTION 'ACCESS_PROFILE_SYSTEM_SCOPES_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'Perfil pronto vê todas as contas e centros de custo; crie um perfil próprio para limitar.';
    END IF;
  END LOOP;
  RETURN COALESCE(NEW, OLD);
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.guard_system_access_profile_scopes() FROM PUBLIC;

CREATE TRIGGER trg_access_profile_scopes_system_guard BEFORE INSERT OR UPDATE OR DELETE ON public.access_profile_scopes FOR EACH ROW EXECUTE FUNCTION dz23_private.guard_system_access_profile_scopes();

-- 2c. A aplicação não cria perfil marcado como pronto (só o provisionamento).
CREATE FUNCTION dz23_private.guard_system_access_profile_insert() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF CURRENT_USER = (SELECT pg_catalog.pg_get_userbyid(relation.relowner) FROM pg_catalog.pg_class AS relation WHERE relation.oid = TG_RELID)
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RETURN NEW;
  END IF;
  IF NEW.is_system OR NEW.preset_key IS NOT NULL THEN
    RAISE EXCEPTION 'ACCESS_PROFILE_SYSTEM_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Perfil pronto só nasce pelo provisionamento da empresa.';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.guard_system_access_profile_insert() FROM PUBLIC;

CREATE TRIGGER trg_access_profiles_system_insert_guard BEFORE INSERT ON public.access_profiles FOR EACH ROW EXECUTE FUNCTION dz23_private.guard_system_access_profile_insert();

-- Conferência final: falha (e desfaz tudo) se o resultado não for o esperado.
DO $f1c3_check$
DECLARE
  checked record;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND function_row.prosecdef
       AND function_row.proconfig IS NOT NULL
       AND 'search_path=pg_catalog' = ANY (function_row.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F1C3_FUNCTION_UNSAFE:provision_company_access_presets';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_private.provision_company_access_presets(text, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.provision_company_access_presets(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F1C3_FUNCTION_PRIVILEGE:provision_company_access_presets';
  END IF;

  FOR checked IN
    SELECT * FROM (VALUES
      ('public.access_profile_grants', 'trg_access_profile_grants_system_guard', 'dz23_private.guard_system_access_profile_grants()'),
      ('public.access_profile_scopes', 'trg_access_profile_scopes_system_guard', 'dz23_private.guard_system_access_profile_scopes()'),
      ('public.access_profiles', 'trg_access_profiles_system_insert_guard', 'dz23_private.guard_system_access_profile_insert()')
    ) AS expected(table_name, trigger_name, function_signature)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
       WHERE trigger_row.tgrelid = pg_catalog.to_regclass(checked.table_name)
         AND trigger_row.tgname = checked.trigger_name
         AND trigger_row.tgenabled = 'O'
         AND NOT trigger_row.tgisinternal
         AND trigger_row.tgfoid = pg_catalog.to_regprocedure(checked.function_signature)) THEN
      RAISE EXCEPTION 'DZ23_F1C3_TRIGGER_MISSING:%', checked.trigger_name;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS function_row
       WHERE function_row.oid = pg_catalog.to_regprocedure(checked.function_signature)
         AND (function_row.prosecdef
              OR function_row.proconfig IS NULL
              OR NOT ('search_path=pg_catalog' = ANY (function_row.proconfig))
              OR pg_catalog.has_function_privilege('public', function_row.oid, 'EXECUTE'))) THEN
      RAISE EXCEPTION 'DZ23_F1C3_FUNCTION_UNSAFE:%', checked.function_signature;
    END IF;
  END LOOP;
END
$f1c3_check$;

SET LOCAL search_path TO DEFAULT;
