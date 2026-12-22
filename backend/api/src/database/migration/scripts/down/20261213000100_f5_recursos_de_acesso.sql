-- Desfaz a 20261213000100_f5_recursos_de_acesso.sql (F5-A1). NÃO é aplicado pelo motor (o motor só
-- lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261213000100_f5_recursos_de_acesso.sql  COMMIT;
-- Depois apague a linha 20261213000100_f5_recursos_de_acesso.sql de schema_migrations e volte o
-- código (ACCESS_RESOURCES, PRESET_PROFILE_KEYS, presets.ts e os rótulos) para a F4.
--
-- ATENÇÃO: quem está com um perfil pronto novo (operador de caixa, técnico, estoquista) passa para o
-- "Somente leitura" pronto da mesma empresa (o menor acesso; falha fechada) e os 3 presets novos saem.
-- Apaga TODAS as concessões de service_orders (perfis prontos e perfis próprios), apaga as concessões que a
-- F5 acrescentou aos perfis PRONTOS antigos, devolve o quadro da F4 do que mudou (perfil próprio não muda),
-- volta os CHECKs da F4 e a função de provisionamento da 20261210000100 (corpo idêntico).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- FIX-F5-O2: marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA MESMA transação: o psql sem
-- BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o arquivo numa transação
-- explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5a1_down$
BEGIN
  -- FIX-F5-O1: fora de transação explícita cada comando se confirmaria sozinho e um erro no meio deixaria o quadro de
  -- acesso pela metade; recusa ANTES de mudar qualquer coisa.
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000100_f5_recursos_de_acesso.sql  depois  COMMIT;';
  END IF;

-- 0. FIX-F5-O0: antes de mudar qualquer coisa, toda pessoa num preset novo precisa ter para onde ir (o "Somente
--    leitura" pronto da mesma empresa). Sem isso o DELETE dos presets parava num 23503 obscuro; agora a reversão
--    para aqui, sem mudar nada, com a contagem e o que fazer.
<<f5a1_down_guard>>
DECLARE
  stranded bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO stranded
    FROM public.company_memberships AS member_row
    JOIN public.access_profiles AS profile
      ON profile.id = member_row.access_profile_id
     AND profile.tenant_id = member_row.tenant_id
     AND profile.company_id = member_row.company_id
   WHERE profile.is_system
     AND profile.preset_key IN ('operador_caixa', 'tecnico', 'estoquista')
     AND NOT EXISTS (
       SELECT 1 FROM public.access_profiles AS fallback
        WHERE fallback.tenant_id = profile.tenant_id
          AND fallback.company_id = profile.company_id
          AND fallback.is_system
          AND fallback.preset_key = 'somente_leitura');
  IF stranded > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_DOWN_SEM_SOMENTE_LEITURA: a reversão parou sem mudar nada — % pessoa(s) usam um perfil pronto novo (operador de caixa, técnico ou estoquista) numa empresa sem o perfil pronto "Somente leitura" para onde iriam.', stranded
      USING HINT = 'Recrie o perfil pronto "Somente leitura" dessas empresas (SELECT dz23_private.provision_company_access_presets(inquilino, empresa)) ou troque o perfil dessas pessoas, e rode a reversão de novo.';
  END IF;
END f5a1_down_guard;

-- 1. Membros com perfil pronto novo vão para o "Somente leitura" pronto da mesma empresa; depois os presets
--    novos saem (as concessões deles saem junto, ON DELETE CASCADE).
UPDATE public.company_memberships AS membership
   SET access_profile_id = fallback.id
  FROM public.access_profiles AS profile
  JOIN public.access_profiles AS fallback
    ON fallback.tenant_id = profile.tenant_id
   AND fallback.company_id = profile.company_id
   AND fallback.is_system
   AND fallback.preset_key = 'somente_leitura'
 WHERE membership.access_profile_id = profile.id
   AND membership.tenant_id = profile.tenant_id
   AND membership.company_id = profile.company_id
   AND profile.is_system
   AND profile.preset_key IN ('operador_caixa', 'tecnico', 'estoquista');

DELETE FROM public.access_profiles AS profile
 WHERE profile.is_system
   AND profile.preset_key IN ('operador_caixa', 'tecnico', 'estoquista');

-- 2. Concessões do recurso da F5 saem antes do CHECK antigo voltar.
DELETE FROM public.access_profile_grants WHERE resource IN ('service_orders');

-- 3. Concessões que a F5 acrescentou aos perfis PRONTOS antigos (o dono da tabela passa no guarda).
DELETE FROM public.access_profile_grants AS grant_row
 USING public.access_profiles AS profile,
       (VALUES
    ('financeiro', 'inventory', ARRAY['view']::text[], false),
    ('financeiro', 'pos', ARRAY['view']::text[], false),
    ('vendedor', 'pos', ARRAY['view', 'create', 'edit']::text[], true),
    ('vendedor', 'inventory', ARRAY['view']::text[], false),
    ('contador', 'inventory', ARRAY['view']::text[], false),
    ('contador', 'pos', ARRAY['view']::text[], false)
       ) AS preset_added(preset_key, resource, actions, own_only)
 WHERE grant_row.profile_id = profile.id
   AND grant_row.tenant_id = profile.tenant_id
   AND grant_row.company_id = profile.company_id
   AND profile.is_system
   AND profile.preset_key = preset_added.preset_key
   AND grant_row.resource = preset_added.resource;

-- 4. O que mudou nos perfis PRONTOS volta ao quadro da F4.
UPDATE public.access_profile_grants AS grant_row
   SET actions = preset_change.actions,
       own_only = preset_change.own_only
  FROM public.access_profiles AS profile
  JOIN (VALUES
    ('financeiro', 'purchases', ARRAY['view']::text[], false),
    ('vendedor', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
    ('comprador', 'purchases', ARRAY['view', 'create', 'edit']::text[], false)
  ) AS preset_change(preset_key, resource, actions, own_only) ON preset_change.preset_key = profile.preset_key
 WHERE grant_row.profile_id = profile.id
   AND grant_row.tenant_id = profile.tenant_id
   AND grant_row.company_id = profile.company_id
   AND profile.is_system
   AND grant_row.resource = preset_change.resource;

-- 5. CHECKs da F4.
ALTER TABLE public.access_profile_grants DROP CONSTRAINT access_profile_grants_resource_check;
ALTER TABLE public.access_profile_grants
  ADD CONSTRAINT access_profile_grants_resource_check CHECK (resource IN ('customers', 'products', 'sales', 'purchases', 'inventory', 'pos', 'finance_receivables', 'finance_payables', 'bank_accounts', 'fiscal', 'reports', 'inbox', 'tasks', 'calendar', 'documents', 'contracts', 'sofia', 'settings', 'users', 'audit', 'suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests', 'charges', 'reconciliation', 'payment_batches', 'finance_setup', 'fiscal_setup', 'fiscal_received'));
ALTER TABLE public.access_profiles DROP CONSTRAINT access_profiles_preset_key_check;
ALTER TABLE public.access_profiles
  ADD CONSTRAINT access_profiles_preset_key_check CHECK ((preset_key IS NULL) OR (preset_key IN ('dono', 'administrador', 'financeiro', 'vendedor', 'comprador', 'atendente', 'contador', 'somente_leitura')));

-- 6. Função de provisionamento como na 20261210000100 (corpo idêntico).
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
      ('dono', 'charges', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'reconciliation', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'payment_batches', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'finance_setup', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'fiscal_setup', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('dono', 'fiscal_received', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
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
      ('financeiro', 'finance_receivables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'finance_payables', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'bank_accounts', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('financeiro', 'purchases', ARRAY['view']::text[], false),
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
      ('vendedor', 'customers', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'products', ARRAY['view']::text[], false),
      ('vendedor', 'sales', ARRAY['view', 'create', 'edit']::text[], true),
      ('vendedor', 'inbox', ARRAY['view', 'create']::text[], false),
      ('vendedor', 'tasks', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'calendar', ARRAY['view', 'create', 'edit']::text[], false),
      ('vendedor', 'commissions', ARRAY['view']::text[], true),
      ('vendedor', 'finance_receivables', ARRAY['view']::text[], true),
      ('vendedor', 'charges', ARRAY['view', 'create']::text[], true),
      ('vendedor', 'fiscal', ARRAY['view']::text[], true),
      ('comprador', 'purchases', ARRAY['view', 'create', 'edit']::text[], false),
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
      ('somente_leitura', 'fiscal_received', ARRAY['view']::text[], false)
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

-- 6b. FIX-F5-O1: as três SECURITY DEFINER antigas voltam ao search_path de antes da up ('pg_catalog, public').
ALTER FUNCTION public.record_workspace_activity() SET search_path TO 'pg_catalog', 'public';
ALTER FUNCTION dz23_private.list_active_automation_scopes() SET search_path TO 'pg_catalog', 'public';
ALTER FUNCTION public.create_provisioning_tenant(uuid, text, text) SET search_path TO 'pg_catalog', 'public';

-- 7. FIX-F5-O0: conferência final (falha fechada e desfaz tudo): CHECKs da F4 (31 recursos, 8 presets), nada da F5
--    sobrando, 8 perfis prontos por empresa e a função de provisionamento igual à da 20261210000100.
<<f5a1_down_check>>
DECLARE
  expected_resources text[] := ARRAY['customers', 'products', 'sales', 'purchases', 'inventory', 'pos', 'finance_receivables', 'finance_payables', 'bank_accounts', 'fiscal', 'reports', 'inbox', 'tasks', 'calendar', 'documents', 'contracts', 'sofia', 'settings', 'users', 'audit', 'suppliers', 'commissions', 'credit_checks', 'data_imports', 'privacy_requests', 'charges', 'reconciliation', 'payment_batches', 'finance_setup', 'fiscal_setup', 'fiscal_received']::text[];
  expected_presets text[] := ARRAY['dono', 'administrador', 'financeiro', 'vendedor', 'comprador', 'atendente', 'contador', 'somente_leitura']::text[];
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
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
    RAISE EXCEPTION 'DZ23_F5_ACESSO_DOWN_RESOURCE_CHECK:%', COALESCE(constraint_definition, 'ausente');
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
    RAISE EXCEPTION 'DZ23_F5_ACESSO_DOWN_PRESET_KEY_CHECK:%', COALESCE(constraint_definition, 'ausente');
  END IF;

  -- Nada da F5 sobra: preset novo, concessão de service_orders, e toda empresa com perfis prontos tem os 8.
  SELECT (SELECT pg_catalog.count(*) FROM public.access_profiles AS profile
           WHERE profile.preset_key IN ('operador_caixa', 'tecnico', 'estoquista'))
       + (SELECT pg_catalog.count(*) FROM public.access_profile_grants AS profile_grant
           WHERE profile_grant.resource = 'service_orders')
       + (SELECT pg_catalog.count(*) FROM (
            SELECT profile.tenant_id, profile.company_id FROM public.access_profiles AS profile
             WHERE profile.is_system GROUP BY profile.tenant_id, profile.company_id
            HAVING pg_catalog.count(*) <> 8) AS incomplete)
    INTO bad;
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_DOWN_F5_LEFT:%', bad;
  END IF;

  -- A função: SECURITY DEFINER, dono dz23_migrator, search_path fixo, EXECUTE só para dz23_app.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND function_row.prosecdef
       AND function_row.proowner = v_migrator
       AND function_row.proconfig IS NOT NULL
       AND 'search_path=pg_catalog' = ANY (function_row.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_DOWN_FUNCTION_UNSAFE:provision_company_access_presets';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND (function_row.proacl IS NULL
            OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(function_row.proacl) AS acl
                        WHERE acl.grantee <> v_app AND acl.grantee <> function_row.proowner)))
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.provision_company_access_presets(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_DOWN_FUNCTION_PRIVILEGE:provision_company_access_presets';
  END IF;
  -- Corpo igual ao da 20261210000100 (md5 do corpo entre os $provision$ daquele arquivo, conferido no teste estático).
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND (pg_catalog.md5(function_row.prosrc) <> '9349e091c938b875e0cc39c0af6d28d4'
            OR pg_catalog.strpos(function_row.prosrc, 'IF presets <> 8 THEN') = 0
            OR pg_catalog.strpos(function_row.prosrc, 'service_orders') > 0)) THEN
    RAISE EXCEPTION 'DZ23_F5_ACESSO_DOWN_FUNCTION_NOT_F4:provision_company_access_presets';
  END IF;
END f5a1_down_check;
END
$f5a1_down$;

SET LOCAL search_path TO DEFAULT;
