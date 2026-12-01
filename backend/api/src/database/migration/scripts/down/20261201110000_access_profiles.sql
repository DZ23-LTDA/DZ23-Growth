-- Reversão manual da 20261201110000_access_profiles.sql (F1-C1). O motor NÃO roda esta pasta.
-- Uso: como dz23_migrator, numa transação (BEGIN; \i este arquivo; COMMIT;). APAGA os perfis de
-- acesso, as concessões, os escopos e o vínculo dos membros; a linha do ledger sai junto para a
-- migração poder ser reaplicada.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f1c1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F1C1_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
END
$f1c1_down_role$;

-- Ordem inversa: primeiro o vínculo dos membros (leva a FK e o índice), depois os filhos.
ALTER TABLE public.company_memberships DROP CONSTRAINT IF EXISTS company_memberships_access_profile_fkey;
DROP INDEX IF EXISTS public.idx_company_memberships_access_profile;
ALTER TABLE public.company_memberships DROP COLUMN IF EXISTS access_profile_id;
DROP TABLE IF EXISTS public.access_profile_scopes;
DROP TABLE IF EXISTS public.access_profile_grants;
DROP TABLE IF EXISTS public.access_profiles;

DO $f1c1_down_ledger$
BEGIN
  IF pg_catalog.to_regclass('public.schema_migrations') IS NOT NULL THEN
    DELETE FROM public.schema_migrations WHERE filename = '20261201110000_access_profiles.sql';
  END IF;
END
$f1c1_down_ledger$;

DO $f1c1_down_check$
BEGIN
  IF pg_catalog.to_regclass('public.access_profiles') IS NOT NULL
     OR pg_catalog.to_regclass('public.access_profile_grants') IS NOT NULL
     OR pg_catalog.to_regclass('public.access_profile_scopes') IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute
       WHERE attrelid = 'public.company_memberships'::pg_catalog.regclass
         AND attname = 'access_profile_id' AND NOT attisdropped
     ) THEN
    RAISE EXCEPTION 'DZ23_F1C1_DOWN_INCOMPLETE';
  END IF;
END
$f1c1_down_check$;

SET LOCAL search_path TO DEFAULT;
