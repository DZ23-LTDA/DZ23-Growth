-- Desfaz a 20261201160000_f1_provisionamento_presets.sql (F1-C3). NÃO é aplicado pelo motor (o motor
-- só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261201160000_f1_provisionamento_presets.sql  COMMIT;
-- Depois apague a linha 20261201160000_f1_provisionamento_presets.sql de schema_migrations.
--
-- ATENÇÃO: volta o gatilho de concessões da 20261201150000 (com o contorno por xmin), escopos de
-- perfil pronto voltam sem trava, a aplicação volta a poder criar perfil marcado como pronto e a
-- criação de empresa deixa de ter a função de provisionamento (o código da C3 passa a falhar).
-- Perfis e concessões já gravados ficam.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f1c3_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F1C3_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f1c3_down_role$;

DROP TRIGGER trg_access_profiles_system_insert_guard ON public.access_profiles;
DROP TRIGGER trg_access_profile_scopes_system_guard ON public.access_profile_scopes;
DROP FUNCTION dz23_private.guard_system_access_profile_insert();
DROP FUNCTION dz23_private.guard_system_access_profile_scopes();
DROP FUNCTION dz23_private.provision_company_access_presets(text, text);

-- Gatilho de concessões como na 20261201150000.
CREATE OR REPLACE FUNCTION dz23_private.guard_system_access_profile_grants() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
DECLARE
  profile_id_checked uuid;
  profile_is_system boolean;
  profile_created_now boolean;
BEGIN
  IF CURRENT_USER = 'dz23_migrator'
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
    SELECT profile.is_system, profile.xmin = pg_catalog.pg_current_xact_id()::xid
      INTO profile_is_system, profile_created_now
      FROM public.access_profiles AS profile
     WHERE profile.id = profile_id_checked;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'Perfil da concessão não encontrado no escopo atual.';
    END IF;
    IF profile_is_system AND NOT (TG_OP = 'INSERT' AND profile_created_now) THEN
      RAISE EXCEPTION 'ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'As permissões de um perfil pronto não mudam; crie um perfil próprio.';
    END IF;
  END LOOP;
  RETURN COALESCE(NEW, OLD);
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.guard_system_access_profile_grants() FROM PUBLIC;

SET LOCAL search_path TO DEFAULT;
