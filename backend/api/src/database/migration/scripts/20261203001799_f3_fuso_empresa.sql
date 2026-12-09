-- F3-FUSO (ADR-0002 D-01, REQ-F3-049): fuso de negócio por empresa. Migração para a frente; roda na transação do
-- motor, como dz23_migrator.
--
-- 1. dz23_private.is_business_time_zone(text): verdadeiro só para nome IANA na forma Área/Lugar (mesmo padrão de
--    backend/shared/src/business-date.ts) que o Postgres conhece. Recusa abreviação (BRT), deslocamento (-03, UTC-3:
--    o POSIX inverte o sinal) e nome inventado. IMMUTABLE para caber no CHECK (o banco de fusos só muda com a versão
--    do servidor; nome que um dia sumir continua gravado e o app falha fechado com BUSINESS_TIME_ZONE_INVALID).
-- 2. public.companies.timezone text NOT NULL DEFAULT 'America/Sao_Paulo' + companies_timezone_check. Toda empresa
--    existente fica em America/Sao_Paulo (o mesmo de antes: nada muda até alguém escolher outro fuso). ADD COLUMN com
--    padrão constante não reescreve a tabela; o CHECK confere as linhas (todas no padrão). A tabela já tem RLS forçado
--    e as políticas companies_app_* (a coluna nova herda o GRANT de tabela; nenhum GRANT novo).
-- 3. dz23_private.finance_worker_company_zones(): a lista do worker do financeiro COM o fuso (tenant_id, company_id,
--    timezone), SECURITY DEFINER, só para dz23_scheduler — como a finance_worker_companies() da 000500, que fica.
--
-- O instante continua em UTC (timestamptz); só a data de negócio ("hoje", atraso, janela da régua, hora do worker,
-- competência derivada de instante) passa a ser calculada no fuso da empresa — pelo TypeScript, com a função única
-- businessToday/businessDateOf. Feriados continuam nacionais (PEND-14).
-- Reversão manual: scripts/down/20261203001799_f3_fuso_empresa.sql (recusa se alguma empresa tiver fuso diferente
-- do padrão).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f3fuso_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F3_FUSO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.companies') IS NULL
     OR pg_catalog.to_regprocedure('dz23_private.finance_worker_companies()') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'dz23_scheduler') THEN
    RAISE EXCEPTION 'DZ23_F3_FUSO_DEPENDENCY_MISSING'
      USING HINT = 'A 20261203000500_f3_conexoes_e_webhooks.sql precisa estar aplicada.';
  END IF;
END
$f3fuso_role$;

-- 1. Nome de fuso válido -------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.is_business_time_zone(p_zone text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $zone$
BEGIN
  IF p_zone IS NULL OR pg_catalog.length(p_zone) > 64
     OR p_zone !~ '^[A-Z][A-Za-z]+(/[A-Za-z0-9][A-Za-z0-9_+-]*){1,2}$' THEN
    RETURN false;
  END IF;
  PERFORM pg_catalog.timezone(p_zone, '2000-01-01 00:00:00+00'::timestamp with time zone);
  RETURN true;
EXCEPTION
  WHEN invalid_parameter_value OR feature_not_supported THEN
    RETURN false;
END;
$zone$;
ALTER FUNCTION dz23_private.is_business_time_zone(text) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.is_business_time_zone(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.is_business_time_zone(text) TO dz23_app;

-- 2. Fuso da empresa -----------------------------------------------------------------------------------------
ALTER TABLE public.companies
  ADD COLUMN timezone text DEFAULT 'America/Sao_Paulo'::text NOT NULL;
ALTER TABLE public.companies
  ADD CONSTRAINT companies_timezone_check CHECK (dz23_private.is_business_time_zone(timezone));
COMMENT ON COLUMN public.companies.timezone IS
  'F3-FUSO: fuso de negócio (nome IANA Área/Lugar) para "hoje", atraso, janela da régua e hora do worker. Instante continua em UTC.';

-- 3. Lista do worker com o fuso ------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.finance_worker_company_zones()
  RETURNS TABLE (tenant_id text, company_id text, timezone text)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog
AS $worker_zones$
  SELECT company.tenant_id, company.id::text, company.timezone
    FROM public.companies AS company
   WHERE company.status = 'active'
   ORDER BY company.tenant_id, company.id
$worker_zones$;
ALTER FUNCTION dz23_private.finance_worker_company_zones() OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.finance_worker_company_zones() FROM PUBLIC;
REVOKE ALL ON FUNCTION dz23_private.finance_worker_company_zones() FROM dz23_app;
GRANT EXECUTE ON FUNCTION dz23_private.finance_worker_company_zones() TO dz23_scheduler;

-- 4. Conferência final: falha (e desfaz tudo) se algo sobrar ou faltar. --------------------------------------
DO $f3fuso_check$
DECLARE
  v_migrator oid := (SELECT role_row.oid FROM pg_catalog.pg_roles AS role_row WHERE role_row.rolname = 'dz23_migrator');
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute AS a
         JOIN pg_catalog.pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = 'public.companies'::pg_catalog.regclass AND a.attname = 'timezone' AND a.attnotnull AND NOT a.attisdropped
          AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) = '''America/Sao_Paulo''::text')
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_constraint AS c
        WHERE c.conrelid = 'public.companies'::pg_catalog.regclass AND c.conname = 'companies_timezone_check' AND c.contype = 'c' AND c.convalidated)
     OR NOT (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.companies'::pg_catalog.regclass)
     OR NOT dz23_private.is_business_time_zone('America/Rio_Branco')
     OR NOT dz23_private.is_business_time_zone('America/Noronha')
     OR dz23_private.is_business_time_zone('BRT')
     OR dz23_private.is_business_time_zone('UTC-3')
     OR dz23_private.is_business_time_zone('America/Nao_Existe')
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
        WHERE p.oid = 'dz23_private.finance_worker_company_zones()'::pg_catalog.regprocedure AND p.prosecdef AND p.proowner = v_migrator)
     OR NOT pg_catalog.has_function_privilege('dz23_scheduler', 'dz23_private.finance_worker_company_zones()', 'EXECUTE')
     OR pg_catalog.has_function_privilege('dz23_app', 'dz23_private.finance_worker_company_zones()', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F3_FUSO_UP_CHECK'
      USING HINT = 'Coluna, restrição, RLS ou privilégios da F3-FUSO fora do esperado.';
  END IF;
END
$f3fuso_check$;

SET LOCAL search_path TO DEFAULT;
