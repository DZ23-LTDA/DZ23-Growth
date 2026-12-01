-- Desfaz a 20261201150000_f1fix1_guardas.sql (F1-FIX1). NÃO é aplicado pelo motor (o motor só lê
-- os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261201150000_f1fix1_guardas.sql  COMMIT;
-- Depois apague a linha 20261201150000_f1fix1_guardas.sql de schema_migrations.
--
-- ATENÇÃO: sem os gatilhos, a aplicação volta a poder alterar perfil pronto e as concessões dele, e
-- a CHECK antiga volta a aceitar subtipo com ramo NULL. Os subtipos órfãos limpos pela subida NÃO
-- voltam (não tinham significado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f1fix1_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F1FIX1_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f1fix1_down_role$;

DROP TRIGGER trg_access_profile_grants_system_guard ON public.access_profile_grants;
DROP TRIGGER trg_access_profiles_system_guard ON public.access_profiles;
DROP FUNCTION dz23_private.guard_system_access_profile_grants();
DROP FUNCTION dz23_private.guard_system_access_profile();

ALTER TABLE public.company_settings
  DROP CONSTRAINT company_settings_business_subtype_check;
ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_business_subtype_check CHECK ((business_subtype IS NULL) OR
    ((business_branch = 'comercio') AND (business_subtype = ANY (ARRAY['varejo', 'atacado', 'alimentacao_varejo', 'loja_virtual']::text[]))) OR
    ((business_branch = 'servicos') AND (business_subtype = ANY (ARRAY['servicos_profissionais', 'assistencia_tecnica', 'obras_instalacoes', 'servicos_gerais']::text[]))) OR
    ((business_branch = 'industria') AND (business_subtype = ANY (ARRAY['fabricacao_leve']::text[]))));

SET LOCAL search_path TO DEFAULT;
