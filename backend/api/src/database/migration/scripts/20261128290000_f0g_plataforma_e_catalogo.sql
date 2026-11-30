-- F0-G (revisão focada do fechamento da F0, achados B1 e B3). Migração para a frente sobre a
-- 20261128280000; roda na transação do motor, como dz23_migrator. Não apaga dado.
--
-- 1. B1: dz23_api.list_platform_tenant_inventory() é SECURITY DEFINER, executável pelo dz23_app,
--    e listava TODOS os inquilinos sem a guarda de escopo de plataforma que a C4b pôs nas outras
--    funções entre inquilinos. Ela TEM chamador (GET /api/platform/aggregate, só platform_owner,
--    SqlPlatformAggregateRepository), então não sai nem perde o GRANT: ganha
--    PERFORM dz23_private.assert_platform_scope() (recusa transação sem dz23.platform_actor_id)
--    e o repositório passa a chamar dentro de withPlatformScope. Mesma assinatura e retorno.
-- 2. B3: public.plans e public.plan_features são o catálogo GLOBAL de planos (sem tenant_id, sem
--    RLS). O dz23_app tinha INSERT/UPDATE/DELETE: uma falha na API mudaria limites de todos os
--    clientes. Fica só SELECT; quem grava é o migrador (billing-plans-seed no CMD da imagem, com
--    DATABASE_MIGRATION_URL). Justificativa da ausência de RLS em rls-coverage.integration.test.ts.
--
-- lock_timeout curto: REVOKE e CREATE OR REPLACE pegam trava; com fila de bloqueio, falha rápido
-- em vez de parar a API.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0g_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0G_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regprocedure('dz23_private.assert_platform_scope()') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F0G_PLATFORM_SCOPE_GUARD_MISSING'
      USING HINT = 'A 20261128250000 (C4b) cria dz23_private.assert_platform_scope(); aplique-a antes.';
  END IF;
END
$f0g_role$;

-- 1. B1: inventário de inquilinos só no escopo de plataforma.
CREATE OR REPLACE FUNCTION dz23_api.list_platform_tenant_inventory() RETURNS TABLE(id uuid, slug text, name text, status text, created_at timestamp with time zone)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
#variable_conflict use_column
BEGIN
  PERFORM dz23_private.assert_platform_scope();
  RETURN QUERY
  SELECT tenant.id::uuid, tenant.slug::text, tenant.name::text, tenant.status::text, tenant.created_at::timestamp with time zone
  FROM dz23_api.tenants AS tenant
  WHERE tenant.status IN ('active', 'trial', 'past_due', 'suspended')
  ORDER BY tenant.name, tenant.id;
END;
$$;
REVOKE ALL ON FUNCTION dz23_api.list_platform_tenant_inventory() FROM PUBLIC;
GRANT ALL ON FUNCTION dz23_api.list_platform_tenant_inventory() TO dz23_app;

-- 2. B3: catálogo global de planos somente leitura para o app.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.plans FROM dz23_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.plan_features FROM dz23_app;
GRANT SELECT ON TABLE public.plans TO dz23_app;
GRANT SELECT ON TABLE public.plan_features TO dz23_app;

-- Conferência final: falha (e desfaz tudo) se o resultado não for o esperado.
DO $f0g_check$
DECLARE
  inventory_body text;
BEGIN
  SELECT pg_catalog.pg_get_functiondef('dz23_api.list_platform_tenant_inventory()'::pg_catalog.regprocedure) INTO inventory_body;
  IF pg_catalog.strpos(inventory_body, 'dz23_private.assert_platform_scope()') = 0
     OR pg_catalog.strpos(inventory_body, 'SECURITY DEFINER') = 0 THEN
    RAISE EXCEPTION 'DZ23_F0G_INVENTORY_GUARD_MISSING';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_api.list_platform_tenant_inventory()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F0G_INVENTORY_PUBLIC_EXECUTE';
  END IF;
  IF pg_catalog.has_table_privilege('dz23_app', 'public.plans', 'INSERT,UPDATE,DELETE,TRUNCATE')
     OR pg_catalog.has_table_privilege('dz23_app', 'public.plan_features', 'INSERT,UPDATE,DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'DZ23_F0G_PLAN_CATALOG_STILL_WRITABLE';
  END IF;
  IF NOT pg_catalog.has_table_privilege('dz23_app', 'public.plans', 'SELECT')
     OR NOT pg_catalog.has_table_privilege('dz23_app', 'public.plan_features', 'SELECT') THEN
    RAISE EXCEPTION 'DZ23_F0G_PLAN_CATALOG_NOT_READABLE';
  END IF;
END
$f0g_check$;

SET LOCAL search_path TO DEFAULT;
