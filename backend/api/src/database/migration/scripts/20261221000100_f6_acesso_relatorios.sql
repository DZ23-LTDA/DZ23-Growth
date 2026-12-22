-- F6-A1: acesso dos relatórios — significado das ações de `reports` e presets (plano F6, tarefa A1; decisão 14; PEND-95
-- aceita pelo coordenador). Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga dado e não
-- cria estrutura: sem recurso novo (`reports` já está em ACCESS_RESOURCES; o CHECK de recursos não muda).
--
-- Significado das ações de `reports` (vale para toda a F6; backend/api/src/access-control/presets.ts):
--   view    — abrir a biblioteca e o que foi compartilhado (cada relatório ainda exige o acesso da fonte), salvar visão
--             privada, exportar o que vê (auditado), ver as próprias exportações e os envios de que é destinatário;
--   create  — relatório personalizado, visão e pedido de envio agendado (nasce "aguardando autorização");
--   edit    — editar o que criou (só os seus) ou qualquer um (sem "só os seus"); compartilhar com a empresa exige edit SEM
--             "só os seus" + confirmação vinculada;
--   delete  — arquivar (nunca apagar linha);
--   approve — autorizar envio agendado (confirmação vinculada), pausar/retomar envio de outro, ver todos os agendamentos.
--   "só os seus" (own_only) — só as próprias definições, visões, exportações e agendamentos.
--
-- 1. Perfis PRONTOS (is_system) financeiro e contador de TODAS as empresas: reports de [view] para
--    [view, create, edit, delete] com own_only = true. O modelo de access_profile_grants tem UMA linha por
--    (perfil, recurso) — chave única (profile_id, resource) —, então o "só os seus" vale para a concessão inteira: decisão
--    sem registro (abrir a biblioteca, a DRE, GET /api/finance/dre) continua aberta a view; decisão com registro (definição,
--    visão, exportação, agendamento de outra pessoa) recusa com ACCESS_OWN_ONLY. O que a empresa compartilhou é aberto
--    pelo serviço da F6 sem passar o dono como registro (regra das tarefas B2/D1, escrita no README da A1).
--    UPDATE só na linha EXATAMENTE igual à da F5 ([view], sem "só os seus"). Perfil pronto não é editável pela empresa (o
--    guarda recusa o dz23_app; o dono da tabela passa): uma concessão diferente da F5 e da nova só pode ter vindo de fora
--    das migrações → a migração para ANTES de mudar qualquer coisa (DZ23_F6_ACESSO_RELATORIOS_GRANT_DIVERGENTE). Perfis
--    próprios (is_system = false) não são tocados. Rodar de novo não muda nada.
-- 2. dz23_private.provision_company_access_presets(p_tenant_id, p_company_id) é recriada com a matriz inteira de
--    presets.ts (a da 20261213001300 com as duas linhas novas). Mesma assinatura, validação de escopo idêntica (empresa
--    existe e é do inquilino passado; sem ler as variáveis de sessão dz23.*), SECURITY DEFINER, dono dz23_migrator,
--    search_path fixo, EXECUTE só para dz23_app. Valores conferidos por f6-acesso-relatorios-migration.test.ts.
-- Bloco final (falha fechada): contagem de concessões de cada perfil pronto, reports de cada perfil pronto igual a
-- presets.ts, 11 perfis prontos por empresa e dono/search_path/ACL/corpo da função recriada.
--
-- Reversão manual: scripts/down/20261221000100_f6_acesso_relatorios.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f6a1_role$
DECLARE
  v_divergent bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.access_profiles') IS NULL
     OR pg_catalog.to_regclass('public.access_profile_grants') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS function_row
        WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
          AND pg_catalog.strpos(function_row.prosrc, '(''estoquista'', ''products'', ARRAY[''view'']::text[], false)') > 0) THEN
    RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_DEPENDENCY_MISSING:%', 'provisionamento da F5'
      USING HINT = 'A migração 20261213001300_f5_catalogo_caixa_tecnico.sql precisa estar aplicada.';
  END IF;

  -- Concessão de reports num financeiro ou contador PRONTO que não é nem a da F5 nem a nova: para sem mudar nada (perfil
  -- pronto só muda por migração; a diferença precisa de decisão de quem opera).
  SELECT pg_catalog.count(*) INTO v_divergent
    FROM public.access_profile_grants AS grant_row
    JOIN public.access_profiles AS profile
      ON profile.id = grant_row.profile_id
     AND profile.tenant_id = grant_row.tenant_id
     AND profile.company_id = grant_row.company_id
   WHERE profile.is_system
     AND profile.preset_key IN ('financeiro', 'contador')
     AND grant_row.resource = 'reports'
     AND NOT ((grant_row.actions = ARRAY['view']::text[] AND grant_row.own_only = false)
              OR (grant_row.actions = ARRAY['view', 'create', 'edit', 'delete']::text[] AND grant_row.own_only = true));
  IF v_divergent > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_GRANT_DIVERGENTE: a migração parou sem mudar nada — % perfil(is) pronto(s) (financeiro ou contador) já têm uma concessão de relatórios diferente de "só ver" (F5) e de "ver, criar, editar e arquivar só os seus" (F6).', v_divergent
      USING HINT = 'Perfil pronto só muda por migração. Confira de onde veio essa concessão, devolva-a a [view] sem "só os seus" como dz23_migrator e rode de novo.';
  END IF;
END
$f6a1_role$;

-- 1. reports do financeiro e do contador PRONTOS (todas as empresas), só onde a linha é exatamente a da F5. O dono da
--    tabela passa no guarda de perfil pronto.
UPDATE public.access_profile_grants AS grant_row
   SET actions = preset_change.actions,
       own_only = preset_change.own_only
  FROM public.access_profiles AS profile
  JOIN (VALUES
    ('financeiro', 'reports', ARRAY['view', 'create', 'edit', 'delete']::text[], true),
    ('contador', 'reports', ARRAY['view', 'create', 'edit', 'delete']::text[], true)
  ) AS preset_change(preset_key, resource, actions, own_only) ON preset_change.preset_key = profile.preset_key
 WHERE grant_row.profile_id = profile.id
   AND grant_row.tenant_id = profile.tenant_id
   AND grant_row.company_id = profile.company_id
   AND profile.is_system
   AND grant_row.resource = preset_change.resource
   AND grant_row.resource = 'reports'
   AND grant_row.actions = ARRAY['view']::text[]
   AND grant_row.own_only = false;

-- 2. Provisionamento dos perfis prontos de uma empresa com a matriz atual (a da 20261213001300 + reports "só os seus" do
--    financeiro e do contador), sem confiar na sessão.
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
      ('financeiro', 'reports', ARRAY['view', 'create', 'edit', 'delete']::text[], true),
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
      ('contador', 'reports', ARRAY['view', 'create', 'edit', 'delete']::text[], true),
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
      ('operador_caixa', 'products', ARRAY['view']::text[], false),
      ('tecnico', 'calendar', ARRAY['view', 'edit']::text[], true),
      ('tecnico', 'inventory', ARRAY['view']::text[], false),
      ('tecnico', 'service_orders', ARRAY['view', 'edit']::text[], true),
      ('tecnico', 'products', ARRAY['view']::text[], false),
      ('estoquista', 'inventory', ARRAY['view', 'create', 'edit']::text[], false),
      ('estoquista', 'purchases', ARRAY['view', 'create', 'edit']::text[], false),
      ('estoquista', 'products', ARRAY['view']::text[], false)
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

-- Conferência final: falha (e desfaz tudo) se o resultado não for o esperado.
DO $f6a1_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
  v_app oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_app');
  bad bigint;
BEGIN
  -- Contagem de concessões de cada perfil pronto (presets.ts): a F6-A1 não acrescenta nem tira concessão.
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
      ('operador_caixa', 3),
      ('tecnico', 4),
      ('estoquista', 3)
  ) AS expected(preset_key, grant_count) ON expected.preset_key = profile.preset_key
  WHERE profile.is_system
    AND (SELECT pg_catalog.count(*) FROM public.access_profile_grants AS profile_grant
         WHERE profile_grant.profile_id = profile.id) <> expected.grant_count;
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_GRANTS_MISMATCH:%', bad;
  END IF;

  -- reports de cada perfil pronto igual a presets.ts (perfil pronto sem reports no quadro não pode tê-la).
  SELECT pg_catalog.count(*) INTO bad
  FROM public.access_profiles AS profile
  LEFT JOIN (VALUES
      ('dono', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('administrador', ARRAY['view', 'create', 'edit', 'delete', 'approve']::text[], false),
      ('financeiro', ARRAY['view', 'create', 'edit', 'delete']::text[], true),
      ('contador', ARRAY['view', 'create', 'edit', 'delete']::text[], true),
      ('somente_leitura', ARRAY['view']::text[], false)
  ) AS expected_reports(preset_key, actions, own_only) ON expected_reports.preset_key = profile.preset_key
  LEFT JOIN public.access_profile_grants AS profile_grant
    ON profile_grant.profile_id = profile.id AND profile_grant.resource = 'reports'
  WHERE profile.is_system
    AND (profile_grant.actions IS DISTINCT FROM expected_reports.actions
         OR profile_grant.own_only IS DISTINCT FROM expected_reports.own_only);
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_REPORTS_MISMATCH:%', bad;
  END IF;

  -- Toda empresa com perfis prontos continua com os 11.
  SELECT pg_catalog.count(*) INTO bad
  FROM (
    SELECT profile.tenant_id, profile.company_id
    FROM public.access_profiles AS profile
    WHERE profile.is_system
    GROUP BY profile.tenant_id, profile.company_id
    HAVING pg_catalog.count(*) <> 11
  ) AS incomplete;
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_PRESETS_INCOMPLETE:%', bad;
  END IF;

  -- A função recriada: SECURITY DEFINER, dono dz23_migrator e search_path fixo.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND function_row.prosecdef
       AND function_row.proowner = v_migrator
       AND function_row.proconfig IS NOT NULL
       AND 'search_path=pg_catalog' = ANY (function_row.proconfig)) THEN
    RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_FUNCTION_UNSAFE:provision_company_access_presets';
  END IF;
  -- ACL: EXECUTE só para dz23_app (e o dono); nada para PUBLIC nem para outro papel.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND (function_row.proacl IS NULL
            OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(function_row.proacl) AS acl
                        WHERE acl.grantee <> v_app AND acl.grantee <> function_row.proowner)))
     OR NOT pg_catalog.has_function_privilege('dz23_app', 'dz23_private.provision_company_access_presets(text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_FUNCTION_PRIVILEGE:provision_company_access_presets';
  END IF;
  -- Corpo: sem ler a sessão, 11 perfis e as duas concessões novas.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc AS function_row
     WHERE function_row.oid = pg_catalog.to_regprocedure('dz23_private.provision_company_access_presets(text, text)')
       AND (pg_catalog.strpos(function_row.prosrc, 'current_setting') > 0
            OR pg_catalog.strpos(function_row.prosrc, 'IF presets <> 11 THEN') = 0
            OR pg_catalog.strpos(function_row.prosrc, '(''financeiro'', ''reports'', ARRAY[''view'', ''create'', ''edit'', ''delete'']::text[], true)') = 0
            OR pg_catalog.strpos(function_row.prosrc, '(''contador'', ''reports'', ARRAY[''view'', ''create'', ''edit'', ''delete'']::text[], true)') = 0)) THEN
    RAISE EXCEPTION 'DZ23_F6_ACESSO_RELATORIOS_FUNCTION_BODY:provision_company_access_presets';
  END IF;
END
$f6a1_check$;

SET LOCAL search_path TO DEFAULT;
