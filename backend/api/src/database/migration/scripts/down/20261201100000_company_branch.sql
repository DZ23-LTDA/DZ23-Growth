-- Desfaz a 20261201100000_company_branch.sql (F1-A4). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261201100000_company_branch.sql  COMMIT;
-- Depois apague a linha 20261201100000_company_branch.sql de schema_migrations.
--
-- ATENÇÃO: apaga o ramo, o subtipo, a origem, a confirmação, os CNAEs secundários e o estado do
-- primeiro uso de todas as empresas, e o tipo gravado em companies (que volta a ser lido como
-- services_and_commerce). Não mexe em RLS, políticas nem GRANT.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f1a4_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F1A4_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f1a4_down_role$;

ALTER TABLE public.companies
  DROP CONSTRAINT IF EXISTS companies_type_check,
  DROP COLUMN IF EXISTS type;

ALTER TABLE public.company_settings
  DROP CONSTRAINT IF EXISTS company_settings_onboarding_state_object_check,
  DROP CONSTRAINT IF EXISTS company_settings_branch_source_check,
  DROP CONSTRAINT IF EXISTS company_settings_business_subtype_check,
  DROP CONSTRAINT IF EXISTS company_settings_business_branch_check,
  DROP COLUMN IF EXISTS onboarding_state,
  DROP COLUMN IF EXISTS cnae_secondary,
  DROP COLUMN IF EXISTS branch_confirmed_at,
  DROP COLUMN IF EXISTS branch_source,
  DROP COLUMN IF EXISTS business_subtype,
  DROP COLUMN IF EXISTS business_branch;

SET LOCAL search_path TO DEFAULT;
