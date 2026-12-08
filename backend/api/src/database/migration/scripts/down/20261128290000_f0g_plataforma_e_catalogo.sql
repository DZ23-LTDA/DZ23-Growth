-- Desfaz a 20261128290000_f0g_plataforma_e_catalogo.sql (F0-G, inventário de inquilinos e catálogo de planos).
-- NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa
-- transação, como dz23_migrator:
--   BEGIN; \i down/20261128290000_f0g_plataforma_e_catalogo.sql  COMMIT;
-- Depois apague a linha 20261128290000_f0g_plataforma_e_catalogo.sql de schema_migrations.
-- Escrito na F3-DOWNS (docs/database/plano-downs-f0.md); provado no ciclo up → down → up de
-- backend/tests/migration-cycle.integration.test.ts.
--
-- dz23_api.list_platform_tenant_inventory() volta ao corpo da linha de base (sem a guarda de escopo de
-- plataforma) e dz23_app volta a ter INSERT, UPDATE e DELETE em public.plans e public.plan_features.
--
-- REABRE BRECHAS B1 e B3 (inventário de todos os inquilinos sem escopo de plataforma; catálogo global
-- gravável pela aplicação): só roda com a chave dz23.allow_weaker_security_down = 'on' na transação.
--
-- RECUSA (não muda nada) quando:
--   - falta a chave dz23.allow_weaker_security_down = 'on' (sempre, antes de mudar qualquer coisa).
-- O que se perde: nada de dado.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f0g_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f0g_down_role$;

-- Reabre uma brecha que a up fechou: só com a chave explícita na transação (banco descartável, ou
-- reversão decidida com revisão). Sem a chave, recusa antes de mudar qualquer coisa.
DO $f0g_down_weaker$
BEGIN
  IF pg_catalog.current_setting('dz23.allow_weaker_security_down', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'DZ23_F0_DOWN_WEAKENS_SECURITY:F0-G'
      USING HINT = 'Este down volta uma proteção mais fraca. Se for mesmo o caso, rode na mesma transação: SELECT pg_catalog.set_config(''dz23.allow_weaker_security_down'', ''on'', true);';
  END IF;
END
$f0g_down_weaker$;

CREATE OR REPLACE FUNCTION dz23_api.list_platform_tenant_inventory() RETURNS TABLE(id uuid, slug text, name text, status text, created_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  SELECT tenant.id, tenant.slug, tenant.name, tenant.status, tenant.created_at
  FROM dz23_api.tenants AS tenant
  WHERE tenant.status IN ('active', 'trial', 'past_due', 'suspended')
  ORDER BY tenant.name, tenant.id
$$;

GRANT INSERT, UPDATE, DELETE ON TABLE public.plans TO dz23_app;
GRANT INSERT, UPDATE, DELETE ON TABLE public.plan_features TO dz23_app;

SET LOCAL search_path TO DEFAULT;
