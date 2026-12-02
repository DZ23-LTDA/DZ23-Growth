-- F2-A2: recursos de acesso da F2 e provisionamento sem confiar na sessão. Migração para a frente;
-- roda na transação do motor, como dz23_migrator. Não apaga dado.
--
-- 1. access_profile_grants.resource: o CHECK passa a ser ACCESS_RESOURCES de
--    backend/shared/src/access-control.ts, com os 5 recursos da F2 no fim (suppliers, commissions,
--    credit_checks, data_imports, privacy_requests).
-- 2. Perfis prontos (is_system) de toda empresa existente ganham as concessões da F2 de
--    backend/api/src/access-control/presets.ts (idempotente: ON CONFLICT DO NOTHING). O gatilho de
--    concessões de perfil pronto deixa passar o dono da tabela (este migrador).
-- 3. dz23_private.provision_company_access_presets(p_tenant_id, p_company_id) é recriada com a matriz
--    inteira e SEM ler variáveis de sessão dz23.*: o dz23_app define essas variáveis à vontade, então
--    elas não provam nada (achado MÉDIO da F1). A função confere que a empresa existe e pertence ao
--    inquilino passado e só cria o que falta (perfis e concessões). Valores conferidos por
--    f2-recursos-de-acesso-migration.test.ts.
--
-- Reversão manual: scripts/down/20261202000100_f2_recursos_de_acesso.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2a2_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2A2_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F2A2_F1C3_MISSING'
      USING HINT = 'Aplique a 20261201160000_f1_provisionamento_presets.sql antes.';
  END IF;
END
$f2a2_role$;

-- 1. Recursos aceitos nas concessões.
ALTER TABLE public.access_profile_grants DROP CONSTRAINT access_profile_grants_resource_check;
ALTER TABLE public.access_profile_grants
  ADD CONSTRAINT access_profile_grants_resource_check CHECK (resource IN ('customers', 'products', 'sales', 'purchases', 'inventory', 'pos', 'finance_receivables', 'finance_payables', 'bank_accounts', 'fiscal', 'reports', 'inbox', 'tasks', 'calendar', 'documents', 'contracts', 'sofia', 'settings', 'users', 'audit', 'suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests'));

-- 2. Concessões da F2 nos perfis prontos já existentes (todas as empresas).
INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only)
SELECT profile.id, profile.tenant_id, profile.company_id, preset_grant.resource, preset_grant.actions, preset_grant.own_only
FROM public.access_profiles AS profile
JOIN (VALUES
    ('dono', 'suppliers', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('dono', 'commissions', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('dono', 'credit_checks', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('dono', 'data_imports', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('dono', 'privacy_requests', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('administrador', 'suppliers', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('administrador', 'commissions', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('administrador', 'credit_checks', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('administrador', 'data_imports', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('administrador', 'privacy_requests', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('financeiro', 'suppliers', ARRAY['view', 'create', 'edit']::text[], false),
    ('financeiro', 'commissions', ARRAY['view', 'approve']::text[], false),
    ('financeiro', 'credit_checks', ARRAY['view', 'create']::text[], false),
    ('vendedor', 'commissions', ARRAY['view']::text[], true),
    ('vendedor', 'credit_checks', ARRAY['view']::text[], false),
    ('comprador', 'suppliers', ARRAY['view', 'create', 'edit']::text[], false),
    ('atendente', 'privacy_requests', ARRAY['view', 'create']::text[], false),
    ('contador', 'suppliers', ARRAY['view']::text[], false),
    ('contador', 'commissions', ARRAY['view']::text[], false),
    ('somente_leitura', 'suppliers', ARRAY['view']::text[], false),
    ('somente_leitura', 'commissions', ARRAY['view']::text[], false),
    ('somente_leitura', 'data_imports', ARRAY['view']::text[], false)
) AS preset_grant(preset_key, resource, actions, own_only) ON preset_grant.preset_key = profile.preset_key
WHERE profile.is_system
ON CONFLICT (profile_id, resource) DO NOTHING;

-- 3. Provisionamento dos perfis prontos de uma empresa, sem confiar na sessão.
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
REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;

-- Conferência final: falha (e desfaz tudo) se o resultado não for o esperado.
DO $f2a2_check$
DECLARE
  expected_resources text[] := ARRAY['customers', 'products', 'sales', 'purchases', 'inventory', 'pos', 'finance_receivables', 'finance_payables', 'bank_accounts', 'fiscal', 'reports', 'inbox', 'tasks', 'calendar', 'documents', 'contracts', 'sofia', 'settings', 'users', 'audit', 'suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests']::text[];
  constraint_definition text;
  listed text[];
  bad bigint;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(constraint_row.oid) INTO constraint_definition
  FROM pg_catalog.pg_constraint AS constraint_row
  WHERE constraint_row.conrelid = pg_catalog.to_regclass('public.access_profile_grants')
    AND constraint_row.conname = 'access_profile_grants_resource_check'
    AND constraint_row.contype = 'c'
    AND constraint_row.convalidated;
  SELECT pg_catalog.array_agg(found.match[1] ORDER BY found.position) INTO listed
  FROM pg_catalog.regexp_matches(COALESCE(constraint_definition, ''), '''([a-z_]+)''::text', 'g')
    WITH ORDINALITY AS found(match, position);
  IF listed IS DISTINCT FROM expected_resources THEN
    RAISE EXCEPTION 'DZ23_F2A2_RESOURCE_CHECK:%', COALESCE(constraint_definition, 'ausente');
  END IF;

  SELECT pg_catalog.count(*) INTO bad
  FROM public.access_profiles AS profile
  JOIN (VALUES
      ('dono', 25),
      ('administrador', 25),
      ('financeiro', 12),
      ('vendedor', 8),
      ('comprador', 6),
      ('atendente', 6),
      ('contador', 10),
      ('somente_leitura', 20)
  ) AS expected(preset_key, grant_count) ON expected.preset_key = profile.preset_key
  WHERE profile.is_system
    AND (SELECT pg_catalog.count(*) FROM public.access_profile_grants AS profile_grant
         WHERE profile_grant.profile_id = profile.id) <> expected.grant_count;
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F2A2_PRESET_GRANTS_MISMATCH:%', bad;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND function_row.prosecdef
       AND function_row.proconfig IS NOT NULL
       AND 'search_path=pg_catalog' = ANY (function_row.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F2A2_FUNCTION_UNSAFE:provision_company_access_presets';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_private.provision_company_access_presets(text, text)', 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.provision_company_access_presets(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F2A2_FUNCTION_PRIVILEGE:provision_company_access_presets';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND pg_catalog.strpos(function_row.prosrc, 'current_setting') > 0) THEN
    RAISE EXCEPTION 'DZ23_F2A2_FUNCTION_READS_SESSION:provision_company_access_presets';
  END IF;
END
$f2a2_check$;

SET LOCAL search_path TO DEFAULT;
