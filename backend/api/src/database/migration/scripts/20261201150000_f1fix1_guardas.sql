-- F1-FIX1: guardas que as auditorias das ondas 0 e 1 da F1 pediram. Migração para a frente; roda na
-- transação do motor, como dz23_migrator. Não altera as migrações já aplicadas.
--
-- 1. Perfil pronto (access_profiles.is_system) é imutável para a aplicação. Antes, dz23_app podia
--    trocar is_system/preset_key de um preset (a política de UPDATE só olha o escopo), depois
--    apagá-lo (a de DELETE só barra is_system) e ainda mexer nas concessões dele. Agora:
--    - gatilho em access_profiles recusa mudar is_system ou preset_key de qualquer perfil, mudar
--      o name, a empresa ou o inquilino de um perfil pronto, e apagar perfil pronto;
--    - gatilho em access_profile_grants recusa INSERT, UPDATE e DELETE de concessão de perfil
--      pronto. Exceção: INSERT no perfil pronto criado NA MESMA transação (empresa nova ganhando
--      os 8 presets, C3/C4). O dz23_migrator e superusuário passam (migrações, down/, limpeza).
--    Erro: SQLSTATE 42501, mensagem ACCESS_PROFILE_SYSTEM_IMMUTABLE ou
--    ACCESS_PROFILE_SYSTEM_GRANTS_IMMUTABLE.
-- 2. company_settings_business_subtype_check aceitava subtipo com ramo NULL (comparação com NULL
--    dá NULL, e CHECK com NULL passa). A CHECK nova exige ramo quando há subtipo. Subtipo órfão já
--    gravado (sem ramo, sem significado) é limpo antes, para a CHECK nascer validada.
--
-- Reversão manual: scripts/down/20261201150000_f1fix1_guardas.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f1fix1_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F1FIX1_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.access_profiles') IS NULL
     OR pg_catalog.to_regclass('public.access_profile_grants') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F1FIX1_ACCESS_PROFILES_MISSING'
      USING HINT = 'Aplique a 20261201110000_access_profiles.sql antes.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute
     WHERE attrelid = 'public.company_settings'::pg_catalog.regclass AND attname = 'business_subtype' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'DZ23_F1FIX1_COMPANY_BRANCH_MISSING'
      USING HINT = 'Aplique a 20261201100000_company_branch.sql antes.';
  END IF;
END
$f1fix1_role$;

-- 1a. Perfil pronto: identidade imutável e sem DELETE (o migrador e superusuário passam).
CREATE FUNCTION dz23_private.guard_system_access_profile() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
BEGIN
  IF CURRENT_USER = 'dz23_migrator'
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_system THEN
      RAISE EXCEPTION 'ACCESS_PROFILE_SYSTEM_IMMUTABLE' USING ERRCODE = '42501',
        DETAIL = 'Perfil pronto não pode ser apagado.';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.is_system IS DISTINCT FROM OLD.is_system
     OR NEW.preset_key IS DISTINCT FROM OLD.preset_key
     OR (OLD.is_system AND (
       NEW.name IS DISTINCT FROM OLD.name
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id)) THEN
    RAISE EXCEPTION 'ACCESS_PROFILE_SYSTEM_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'Perfil pronto não muda de nome, tipo nem empresa; crie um perfil próprio.';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION dz23_private.guard_system_access_profile() FROM PUBLIC;

CREATE TRIGGER trg_access_profiles_system_guard BEFORE UPDATE OR DELETE ON public.access_profiles FOR EACH ROW EXECUTE FUNCTION dz23_private.guard_system_access_profile();

-- 1b. Concessões de perfil pronto: imutáveis, salvo INSERT no preset criado nesta transação.
-- Roda com os direitos de quem escreve (função de invocador): o perfil tem o mesmo inquilino e a
-- mesma empresa da concessão (FK composta), então o RLS de quem escreve sempre o enxerga; se não
-- enxergar, recusa (falha fechada).
CREATE FUNCTION dz23_private.guard_system_access_profile_grants() RETURNS trigger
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

CREATE TRIGGER trg_access_profile_grants_system_guard BEFORE INSERT OR UPDATE OR DELETE ON public.access_profile_grants FOR EACH ROW EXECUTE FUNCTION dz23_private.guard_system_access_profile_grants();

-- 2. Subtipo exige ramo. Subtipo órfão (ramo NULL) não tem significado e sai antes da CHECK.
UPDATE public.company_settings
   SET business_subtype = NULL
 WHERE business_branch IS NULL AND business_subtype IS NOT NULL;

ALTER TABLE public.company_settings
  DROP CONSTRAINT company_settings_business_subtype_check;
ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_business_subtype_check CHECK ((business_subtype IS NULL) OR ((business_branch IS NOT NULL) AND (
    ((business_branch = 'comercio') AND (business_subtype = ANY (ARRAY['varejo', 'atacado', 'alimentacao_varejo', 'loja_virtual']::text[]))) OR
    ((business_branch = 'servicos') AND (business_subtype = ANY (ARRAY['servicos_profissionais', 'assistencia_tecnica', 'obras_instalacoes', 'servicos_gerais']::text[]))) OR
    ((business_branch = 'industria') AND (business_subtype = ANY (ARRAY['fabricacao_leve']::text[]))))));

-- Conferência final: falha (e desfaz tudo) se o resultado não for o esperado.
DO $f1fix1_check$
DECLARE
  checked record;
  bad bigint;
BEGIN
  FOR checked IN
    SELECT * FROM (VALUES
      ('public.access_profiles', 'trg_access_profiles_system_guard', 'dz23_private.guard_system_access_profile()'),
      ('public.access_profile_grants', 'trg_access_profile_grants_system_guard', 'dz23_private.guard_system_access_profile_grants()')
    ) AS expected(table_name, trigger_name, function_signature)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger AS trigger_row
       WHERE trigger_row.tgrelid = pg_catalog.to_regclass(checked.table_name)
         AND trigger_row.tgname = checked.trigger_name
         AND trigger_row.tgenabled = 'O'
         AND NOT trigger_row.tgisinternal
         AND trigger_row.tgfoid = pg_catalog.to_regprocedure(checked.function_signature)) THEN
      RAISE EXCEPTION 'DZ23_F1FIX1_TRIGGER_MISSING:%', checked.trigger_name;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc AS function_row
       WHERE function_row.oid = pg_catalog.to_regprocedure(checked.function_signature)
         AND (function_row.prosecdef
              OR function_row.proconfig IS NULL
              OR NOT ('search_path=pg_catalog' = ANY (function_row.proconfig))
              OR pg_catalog.has_function_privilege('public', function_row.oid, 'EXECUTE'))) THEN
      RAISE EXCEPTION 'DZ23_F1FIX1_FUNCTION_UNSAFE:%', checked.function_signature;
    END IF;
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint AS constraint_row
     WHERE constraint_row.conrelid = 'public.company_settings'::pg_catalog.regclass
       AND constraint_row.conname = 'company_settings_business_subtype_check'
       AND constraint_row.contype = 'c'
       AND constraint_row.convalidated
       AND pg_catalog.strpos(pg_catalog.pg_get_constraintdef(constraint_row.oid), 'business_branch IS NOT NULL') > 0) THEN
    RAISE EXCEPTION 'DZ23_F1FIX1_SUBTYPE_CHECK_MISSING';
  END IF;

  SELECT pg_catalog.count(*) INTO bad
    FROM public.company_settings
   WHERE business_branch IS NULL AND business_subtype IS NOT NULL;
  IF bad > 0 THEN
    RAISE EXCEPTION 'DZ23_F1FIX1_SUBTYPE_WITHOUT_BRANCH:%', bad;
  END IF;
END
$f1fix1_check$;

SET LOCAL search_path TO DEFAULT;
