-- F5-A1: recurso de ordens de serviço, significado das ações da F5 e presets novos (operador de caixa,
-- técnico, estoquista). Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga
-- dado.
--
-- 1. access_profile_grants.resource: o CHECK passa a ser ACCESS_RESOURCES de
--    backend/shared/src/access-control.ts, com service_orders no fim. access_profiles.preset_key: o CHECK
--    passa a ser PRESET_PROFILE_KEYS, com operador_caixa, tecnico e estoquista no fim.
-- 2. Perfis prontos (is_system) de toda empresa que já tem perfis prontos vão para o quadro da F5 de
--    backend/api/src/access-control/presets.ts:
--    a) o que muda nos 8 perfis antigos (financeiro aprova compra; comprador cancela rascunho; vendedor
--       edita só os próprios agendamentos, R-F5-05) — UPDATE só em
--       perfil pronto, que a empresa não edita (o guarda de perfil pronto deixa passar o dono da tabela);
--    b) os 3 presets novos nascem como perfil pronto. Se a empresa já tem um perfil PRÓPRIO com o mesmo
--       nome, o preset nasce com o sufixo " (perfil pronto)" (o perfil da empresa não é renomeado);
--    c) as concessões da F5 (service_orders, as novas dos perfis antigos e todas as dos presets novos).
--    Idempotente: ON CONFLICT DO NOTHING. Perfil próprio (is_system = false) não muda.
-- 3. dz23_private.provision_company_access_presets(p_tenant_id, p_company_id) é recriada com os 11 perfis
--    e a matriz inteira, mantendo a validação da F2/F3/F4 (empresa existe e é do inquilino passado; sem
--    ler as variáveis de sessão dz23.*). Mesma assinatura, SECURITY DEFINER, dono dz23_migrator,
--    search_path fixo, EXECUTE só para dz23_app. Valores conferidos por f5-recursos-de-acesso-migration.test.ts.
-- Bloco final (falha fechada): os dois CHECKs, contagem de concessões de cada perfil pronto, quadro da F5
-- (compras, estoque, caixa, agenda, OS) de cada perfil pronto, 11 perfis prontos por empresa,
-- dono/search_path/ACL da função recriada e dono (proowner), search_path fixo (proconfig) e ACL sem PUBLIC de
-- TODA função SECURITY DEFINER dos esquemas da aplicação (FIX-F5-O0).
-- R-F5-06 (FIX-F5-O0): o vendedor ganha pos ver/criar/editar só os seus (fecha o próprio turno), como o
-- operador de caixa.
--
-- Reversão manual: scripts/down/20261213000100_f5_recursos_de_acesso.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f5a1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.access_profiles') IS NULL
     OR pg_catalog.to_regclass('public.access_profile_grants') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
        WHERE constraint_row.conrelid = pg_catalog.to_regclass('public.access_profile_grants')
          AND constraint_row.conname = 'access_profile_grants_resource_check'
          AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(constraint_row.oid), '''fiscal_received''') > 0) THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_DEPENDENCY_MISSING:%', 'perfis de acesso da F4'
      USING HINT = 'A migração 20261210000100_f4_recursos_de_acesso.sql precisa estar aplicada.';
  END IF;
END
$f5a1_role$;

-- 1. Recursos aceitos nas concessões e perfis prontos aceitos.
ALTER TABLE public.access_profile_grants DROP CONSTRAINT access_profile_grants_resource_check;
ALTER TABLE public.access_profile_grants
  ADD CONSTRAINT access_profile_grants_resource_check CHECK (resource IN ('customers', 'products', 'sales', 'purchases', 'inventory', 'pos', 'finance_receivables', 'finance_payables', 'bank_accounts', 'fiscal', 'reports', 'inbox', 'tasks', 'calendar', 'documents', 'contracts', 'sofia', 'settings', 'users', 'audit', 'suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests', 'charges', 'reconciliation', 'payment_batches', 'finance_setup', 'fiscal_setup', 'fiscal_received', 'service_orders'));
ALTER TABLE public.access_profiles DROP CONSTRAINT access_profiles_preset_key_check;
ALTER TABLE public.access_profiles
  ADD CONSTRAINT access_profiles_preset_key_check CHECK ((preset_key IS NULL) OR (preset_key IN ('dono', 'administrador', 'financeiro', 'vendedor', 'comprador', 'atendente', 'contador', 'somente_leitura', 'operador_caixa', 'tecnico', 'estoquista')));

-- 2a. O que muda no quadro da F5 dos perfis PRONTOS já existentes (todas as empresas).
UPDATE public.access_profile_grants AS grant_row
   SET actions = preset_change.actions,
       own_only = preset_change.own_only
  FROM public.access_profiles AS profile
  JOIN (VALUES
    ('financeiro', 'purchases', ARRAY['view', 'approve']::text[], false),
    ('vendedor', 'calendar', ARRAY['view', 'create', 'edit']::text[], true),
    ('comprador', 'purchases', ARRAY['view', 'create', 'edit', 'delete']::text[], false)
  ) AS preset_change(preset_key, resource, actions, own_only) ON preset_change.preset_key = profile.preset_key
 WHERE grant_row.profile_id = profile.id
   AND grant_row.tenant_id = profile.tenant_id
   AND grant_row.company_id = profile.company_id
   AND profile.is_system
   AND grant_row.resource = preset_change.resource;

-- 2b. Presets novos em toda empresa que já tem perfis prontos. Nome ocupado por perfil próprio: sufixo.
INSERT INTO public.access_profiles (tenant_id, company_id, name, preset_key, is_system)
SELECT company_scope.tenant_id,
       company_scope.company_id,
       CASE WHEN EXISTS (
              SELECT 1 FROM public.access_profiles AS taken
               WHERE taken.tenant_id = company_scope.tenant_id
                 AND taken.company_id = company_scope.company_id
                 AND taken.name = preset.name)
            THEN preset.name || ' (perfil pronto)'
            ELSE preset.name
       END,
       preset.preset_key,
       true
FROM (
  SELECT DISTINCT profile.tenant_id, profile.company_id
  FROM public.access_profiles AS profile
  WHERE profile.is_system
) AS company_scope
CROSS JOIN (VALUES
      ('operador_caixa', 'Operador de caixa'),
      ('tecnico', 'Técnico'),
      ('estoquista', 'Estoquista')
) AS preset(preset_key, name)
ORDER BY company_scope.tenant_id, company_scope.company_id, preset.preset_key
ON CONFLICT DO NOTHING;

-- 2c. Concessões da F5 nos perfis prontos (todas as empresas).
INSERT INTO public.access_profile_grants (profile_id, tenant_id, company_id, resource, actions, own_only)
SELECT profile.id, profile.tenant_id, profile.company_id, preset_grant.resource, preset_grant.actions, preset_grant.own_only
FROM public.access_profiles AS profile
JOIN (VALUES
    ('dono', 'service_orders', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('administrador', 'service_orders', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
    ('financeiro', 'inventory', ARRAY['view']::text[], false),
    ('financeiro', 'pos', ARRAY['view']::text[], false),
    ('financeiro', 'service_orders', ARRAY['view', 'approve']::text[], false),
    ('vendedor', 'pos', ARRAY['view', 'create', 'edit']::text[], true),
    ('vendedor', 'inventory', ARRAY['view']::text[], false),
    ('vendedor', 'service_orders', ARRAY['view', 'create']::text[], true),
    ('atendente', 'service_orders', ARRAY['view']::text[], false),
    ('contador', 'inventory', ARRAY['view']::text[], false),
    ('contador', 'pos', ARRAY['view']::text[], false),
    ('contador', 'service_orders', ARRAY['view']::text[], false),
    ('somente_leitura', 'service_orders', ARRAY['view']::text[], false),
    ('operador_caixa', 'pos', ARRAY['view', 'create', 'edit']::text[], true),
    ('operador_caixa', 'inventory', ARRAY['view']::text[], false),
    ('tecnico', 'calendar', ARRAY['view', 'edit']::text[], true),
    ('tecnico', 'inventory', ARRAY['view']::text[], false),
    ('tecnico', 'service_orders', ARRAY['view', 'edit']::text[], true),
    ('estoquista', 'inventory', ARRAY['view', 'create', 'edit']::text[], false),
    ('estoquista', 'purchases', ARRAY['view', 'create', 'edit']::text[], false)
) AS preset_grant(preset_key, resource, actions, own_only) ON preset_grant.preset_key = profile.preset_key
WHERE profile.is_system
ON CONFLICT (profile_id, resource) DO NOTHING;

-- 3. Provisionamento dos perfis prontos de uma empresa com a matriz da F5, sem confiar na sessão.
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

  -- Nome ocupado por um perfil próprio da empresa: o perfil pronto nasce com o sufixo (o da empresa fica).
  INSERT INTO public.access_profiles (tenant_id, company_id, name, preset_key, is_system)
  SELECT p_tenant_id, p_company_id,
         CASE WHEN EXISTS (
                SELECT 1 FROM public.access_profiles AS taken
                 WHERE taken.tenant_id = p_tenant_id
                   AND taken.company_id = p_company_id
                   AND taken.name = preset.name)
              THEN preset.name || ' (perfil pronto)'
              ELSE preset.name
         END,
         preset.preset_key, true
  FROM (VALUES
      ('dono', 'Dono'),
      ('administrador', 'Administrador'),
      ('financeiro', 'Financeiro'),
      ('vendedor', 'Vendedor'),
      ('comprador', 'Comprador'),
      ('atendente', 'Atendente'),
      ('contador', 'Contador'),
      ('somente_leitura', 'Somente leitura'),
      ('operador_caixa', 'Operador de caixa'),
      ('tecnico', 'Técnico'),
      ('estoquista', 'Estoquista')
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
      ('dono', 'charges', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'reconciliation', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'payment_batches', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'finance_setup', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'fiscal_setup', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'fiscal_received', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'service_orders', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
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
      ('administrador', 'charges', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'reconciliation', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'payment_batches', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'finance_setup', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'fiscal_setup', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'fiscal_received', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'service_orders', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'finance_receivables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'finance_payables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'bank_accounts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('financeiro', 'purchases', ARRAY['view', 'approve']::text[], false),
      ('financeiro', 'fiscal', ARRAY['view', 'create', 'edit']::text[], false),
      ('financeiro', 'reports', ARRAY['view']::text[], false),
      ('financeiro', 'audit', ARRAY['view']::text[], false),
      ('financeiro', 'documents', ARRAY['view', 'create']::text[], false),
      ('financeiro', 'suppliers', ARRAY['view', 'create', 'edit']::text[], false),
      ('financeiro', 'commissions', ARRAY['view', 'approve']::text[], false),
      ('financeiro', 'credit_checks', ARRAY['view', 'create']::text[], false),
      ('financeiro', 'charges', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'reconciliation', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'payment_batches', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'finance_setup', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'fiscal_setup', ARRAY['view']::text[], false),
      ('financeiro', 'fiscal_received', ARRAY['view', 'create', 'edit']::text[], false),
      ('financeiro', 'inventory', ARRAY['view']::text[], false),
      ('financeiro', 'pos', ARRAY['view']::text[], false),
      ('financeiro', 'service_orders', ARRAY['view', 'approve']::text[], false),
      ('vendedor', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'products', ARRAY['view']::text[], false),
      ('vendedor', 'sales', ARRAY['view', 'create', 'edit']::text[], true),
      ('vendedor', 'inbox', ARRAY['view', 'create']::text[], false),
      ('vendedor', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'calendar', ARRAY['view', 'create', 'edit']::text[], true),
      ('vendedor', 'commissions', ARRAY['view']::text[], true),
      ('vendedor', 'finance_receivables', ARRAY['view']::text[], true),
      ('vendedor', 'charges', ARRAY['view', 'create']::text[], true),
      ('vendedor', 'fiscal', ARRAY['view']::text[], true),
      ('vendedor', 'pos', ARRAY['view', 'create', 'edit']::text[], true),
      ('vendedor', 'inventory', ARRAY['view']::text[], false),
      ('vendedor', 'service_orders', ARRAY['view', 'create']::text[], true),
      ('comprador', 'purchases', ARRAY['view', 'create', 'edit', 'delete']::text[], false),
      ('comprador', 'products', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'inventory', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'finance_payables', ARRAY['view', 'create']::text[], false),
      ('comprador', 'suppliers', ARRAY['view', 'create', 'edit']::text[], false),
      ('comprador', 'fiscal_received', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'inbox', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'sales', ARRAY['view']::text[], false),
      ('atendente', 'privacy_requests', ARRAY['view', 'create']::text[], false),
      ('atendente', 'service_orders', ARRAY['view']::text[], false),
      ('contador', 'finance_receivables', ARRAY['view']::text[], false),
      ('contador', 'finance_payables', ARRAY['view']::text[], false),
      ('contador', 'bank_accounts', ARRAY['view']::text[], false),
      ('contador', 'fiscal', ARRAY['view', 'edit']::text[], false),
      ('contador', 'reports', ARRAY['view']::text[], false),
      ('contador', 'audit', ARRAY['view']::text[], false),
      ('contador', 'customers', ARRAY['view']::text[], false),
      ('contador', 'purchases', ARRAY['view']::text[], false),
      ('contador', 'suppliers', ARRAY['view']::text[], false),
      ('contador', 'commissions', ARRAY['view']::text[], false),
      ('contador', 'charges', ARRAY['view']::text[], false),
      ('contador', 'reconciliation', ARRAY['view']::text[], false),
      ('contador', 'payment_batches', ARRAY['view']::text[], false),
      ('contador', 'finance_setup', ARRAY['view']::text[], false),
      ('contador', 'fiscal_setup', ARRAY['view', 'edit']::text[], false),
      ('contador', 'fiscal_received', ARRAY['view', 'edit']::text[], false),
      ('contador', 'inventory', ARRAY['view']::text[], false),
      ('contador', 'pos', ARRAY['view']::text[], false),
      ('contador', 'service_orders', ARRAY['view']::text[], false),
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
      ('somente_leitura', 'data_imports', ARRAY['view']::text[], false),
      ('somente_leitura', 'charges', ARRAY['view']::text[], false),
      ('somente_leitura', 'reconciliation', ARRAY['view']::text[], false),
      ('somente_leitura', 'fiscal_received', ARRAY['view']::text[], false),
      ('somente_leitura', 'service_orders', ARRAY['view']::text[], false),
      ('operador_caixa', 'pos', ARRAY['view', 'create', 'edit']::text[], true),
      ('operador_caixa', 'inventory', ARRAY['view']::text[], false),
      ('tecnico', 'calendar', ARRAY['view', 'edit']::text[], true),
      ('tecnico', 'inventory', ARRAY['view']::text[], false),
      ('tecnico', 'service_orders', ARRAY['view', 'edit']::text[], true),
      ('estoquista', 'inventory', ARRAY['view', 'create', 'edit']::text[], false),
      ('estoquista', 'purchases', ARRAY['view', 'create', 'edit']::text[], false)
  ) AS preset_grant(preset_key, resource, actions, own_only) ON preset_grant.preset_key = profile.preset_key
  WHERE profile.tenant_id = p_tenant_id
    AND profile.company_id = p_company_id
    AND profile.is_system
  ON CONFLICT (profile_id, resource) DO NOTHING;

  SELECT pg_catalog.count(*) INTO presets
  FROM public.access_profiles AS profile
  WHERE profile.tenant_id = p_tenant_id AND profile.company_id = p_company_id AND profile.is_system;
  IF presets <> 11 THEN
    RAISE EXCEPTION 'ACCESS_PRESETS_INCOMPLETE' USING ERRCODE = '23514',
      DETAIL = pg_catalog.format('A empresa ficou com %s perfis prontos em vez de 11.', presets);
  END IF;
  RETURN created;
END;
$provision$;
ALTER FUNCTION dz23_private.provision_company_access_presets(text, text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.provision_company_access_presets(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.provision_company_access_presets(text, text) TO dz23_app;

-- 4. FIX-F5-O1: as três SECURITY DEFINER antigas que ainda tinham search_path 'pg_catalog, public' passam a 'pg_catalog'
--    (o portão da conferência final agora exige exatamente pg_catalog, ou pg_catalog, pg_temp). Os corpos já qualificam
--    toda tabela e tipo (public.workspace_records, public.workspace_activity_events, dz23_private.scheduler_scope_registry,
--    dz23_api.tenants); o resto é do pg_catalog. O down/ devolve o valor antigo.
ALTER FUNCTION public.record_workspace_activity() SET search_path TO 'pg_catalog';
ALTER FUNCTION dz23_private.list_active_automation_scopes() SET search_path TO 'pg_catalog';
ALTER FUNCTION public.create_provisioning_tenant(uuid, text, text) SET search_path TO 'pg_catalog';

-- Conferência final: falha (e desfaz tudo) se o resultado não for o esperado.
DO $f5a1_check$
DECLARE
  expected_resources text[] := ARRAY['customers', 'products', 'sales', 'purchases', 'inventory', 'pos', 'finance_receivables', 'finance_payables', 'bank_accounts', 'fiscal', 'reports', 'inbox', 'tasks', 'calendar', 'documents', 'contracts', 'sofia', 'settings', 'users', 'audit', 'suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests', 'charges', 'reconciliation', 'payment_batches', 'finance_setup', 'fiscal_setup', 'fiscal_received', 'service_orders']::text[];
  expected_presets text[] := ARRAY['dono', 'administrador', 'financeiro', 'vendedor', 'comprador', 'atendente', 'contador', 'somente_leitura', 'operador_caixa', 'tecnico', 'estoquista']::text[];
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  constraint_definition text;
  listed text[];
  bad bigint;
  v_function text;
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
    RAISE EXCEPTION 'DZ23_F5_ACESSO_RESOURCE_CHECK:%', COALESCE(constraint_definition, 'ausente');
  END IF;

  constraint_definition := NULL;
  SELECT pg_catalog.pg_get_constraintdef(constraint_row.oid) INTO constraint_definition
  FROM pg_catalog.pg_constraint AS constraint_row
  WHERE constraint_row.conrelid = pg_catalog.to_regclass('public.access_profiles')
    AND constraint_row.conname = 'access_profiles_preset_key_check'
    AND constraint_row.contype = 'c'
    AND constraint_row.convalidated;
  SELECT pg_catalog.array_agg(found.match[1] ORDER BY found.position) INTO listed
  FROM pg_catalog.regexp_matches(COALESCE(constraint_definition, ''), '''([a-z_]+)''::text', 'g')
    WITH ORDINALITY AS found(match, position);
  IF listed IS DISTINCT FROM expected_presets THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_PRESET_KEY_CHECK:%', COALESCE(constraint_definition, 'ausente');
  END IF;

  SELECT pg_catalog.count(*) INTO bad
  FROM public.access_profiles AS profile
  JOIN (VALUES
      ('dono', 32),
      ('administrador', 32),
      ('financeiro', 21),
      ('vendedor', 13),
      ('comprador', 7),
      ('atendente', 7),
      ('contador', 19),
      ('somente_leitura', 24),
      ('operador_caixa', 2),
      ('tecnico', 3),
      ('estoquista', 2)
  ) AS expected(preset_key, grant_count) ON expected.preset_key = profile.preset_key
  WHERE profile.is_system
    AND (SELECT pg_catalog.count(*) FROM public.access_profile_grants AS profile_grant
         WHERE profile_grant.profile_id = profile.id) <> expected.grant_count;
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_PRESET_GRANTS_MISMATCH:%', bad;
  END IF;

  -- Quadro da F5 (compras, estoque, caixa, agenda, OS) de cada perfil pronto exatamente como em presets.ts
  -- (ações e "só os seus"); perfil pronto sem a concessão no quadro não pode tê-la.
  SELECT pg_catalog.count(*) INTO bad
  FROM public.access_profiles AS profile
  CROSS JOIN (VALUES ('purchases'), ('inventory'), ('pos'), ('calendar'), ('service_orders')) AS area(resource)
  LEFT JOIN (VALUES
      ('dono', 'purchases', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'inventory', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'pos', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'calendar', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'service_orders', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'purchases', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'inventory', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'pos', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'calendar', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', 'service_orders', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'purchases', ARRAY['view', 'approve']::text[], false),
      ('financeiro', 'inventory', ARRAY['view']::text[], false),
      ('financeiro', 'pos', ARRAY['view']::text[], false),
      ('financeiro', 'service_orders', ARRAY['view', 'approve']::text[], false),
      ('vendedor', 'calendar', ARRAY['view', 'create', 'edit']::text[], true),
      ('vendedor', 'pos', ARRAY['view', 'create', 'edit']::text[], true),
      ('vendedor', 'inventory', ARRAY['view']::text[], false),
      ('vendedor', 'service_orders', ARRAY['view', 'create']::text[], true),
      ('comprador', 'purchases', ARRAY['view', 'create', 'edit', 'delete']::text[], false),
      ('comprador', 'inventory', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
      ('atendente', 'service_orders', ARRAY['view']::text[], false),
      ('contador', 'purchases', ARRAY['view']::text[], false),
      ('contador', 'inventory', ARRAY['view']::text[], false),
      ('contador', 'pos', ARRAY['view']::text[], false),
      ('contador', 'service_orders', ARRAY['view']::text[], false),
      ('somente_leitura', 'purchases', ARRAY['view']::text[], false),
      ('somente_leitura', 'inventory', ARRAY['view']::text[], false),
      ('somente_leitura', 'pos', ARRAY['view']::text[], false),
      ('somente_leitura', 'calendar', ARRAY['view']::text[], false),
      ('somente_leitura', 'service_orders', ARRAY['view']::text[], false),
      ('operador_caixa', 'pos', ARRAY['view', 'create', 'edit']::text[], true),
      ('operador_caixa', 'inventory', ARRAY['view']::text[], false),
      ('tecnico', 'calendar', ARRAY['view', 'edit']::text[], true),
      ('tecnico', 'inventory', ARRAY['view']::text[], false),
      ('tecnico', 'service_orders', ARRAY['view', 'edit']::text[], true),
      ('estoquista', 'inventory', ARRAY['view', 'create', 'edit']::text[], false),
      ('estoquista', 'purchases', ARRAY['view', 'create', 'edit']::text[], false)
  ) AS expected_area(preset_key, resource, actions, own_only)
    ON expected_area.preset_key = profile.preset_key AND expected_area.resource = area.resource
  LEFT JOIN public.access_profile_grants AS profile_grant
    ON profile_grant.profile_id = profile.id AND profile_grant.resource = area.resource
  WHERE profile.is_system
    AND (profile_grant.actions IS DISTINCT FROM expected_area.actions
         OR profile_grant.own_only IS DISTINCT FROM expected_area.own_only);
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_AREA_GRANTS_MISMATCH:%', bad;
  END IF;

  -- Toda empresa com perfis prontos tem os 11 (o CHECK de preset_key e o índice único garantem 11 distintos).
  SELECT pg_catalog.count(*) INTO bad
  FROM (
    SELECT profile.tenant_id, profile.company_id
    FROM public.access_profiles AS profile
    WHERE profile.is_system
    GROUP BY profile.tenant_id, profile.company_id
    HAVING pg_catalog.count(*) <> 11
  ) AS incomplete;
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_PRESETS_INCOMPLETE:%', bad;
  END IF;

  -- A função recriada: SECURITY DEFINER, dono dz23_migrator e search_path fixo.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND function_row.prosecdef
       AND function_row.proowner = v_migrator
       AND function_row.proconfig IS NOT NULL
       AND 'search_path=pg_catalog' = ANY (function_row.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_FUNCTION_UNSAFE:provision_company_access_presets';
  END IF;
  -- ACL: EXECUTE só para dz23_app (e o dono); nada para PUBLIC nem para outro papel.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND (function_row.proacl IS NULL
            OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(function_row.proacl) AS acl
                        WHERE acl.grantee <> v_app AND acl.grantee <> function_row.proowner)))
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.provision_company_access_presets(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_FUNCTION_PRIVILEGE:provision_company_access_presets';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND pg_catalog.strpos(function_row.prosrc, 'current_setting') > 0) THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_FUNCTION_READS_SESSION:provision_company_access_presets';
  END IF;

  -- Dono (proowner) de TODA função SECURITY DEFINER dos esquemas da aplicação: dz23_migrator.
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_function
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND p.proowner IS DISTINCT FROM v_migrator
   LIMIT 1;
  IF v_function IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_SECURITY_DEFINER_OWNER:%', v_function;
  END IF;

  -- Toda SECURITY DEFINER: search_path fixo EXATAMENTE pg_catalog (ou pg_catalog, pg_temp) no proconfig, dos esquemas da
  -- aplicação. FIX-F5-O1: a conferência por prefixo aceitava 'pg_catalog, public' e afins.
  v_function := NULL;
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_function
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(COALESCE(p.proconfig, ARRAY[]::text[])) AS config(setting)
                      WHERE config.setting IN ('search_path=pg_catalog', 'search_path=pg_catalog, pg_temp'))
   LIMIT 1;
  IF v_function IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_SECURITY_DEFINER_CONFIG:%', v_function;
  END IF;

  -- Toda SECURITY DEFINER: ACL explícita (nula = EXECUTE para PUBLIC) e nada para PUBLIC (grantee 0).
  v_function := NULL;
  SELECT pg_catalog.format('%I.%I(%s)', n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid))
    INTO v_function
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
   WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')
     AND (p.proacl IS NULL
          OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(p.proacl) AS acl WHERE acl.grantee = 0))
   LIMIT 1;
  IF v_function IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_SECURITY_DEFINER_ACL:%', v_function;
  END IF;
END
$f5a1_check$;

SET LOCAL search_path TO DEFAULT;
