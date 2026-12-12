-- F4-FOCUS-PONTE (DEC-69 + decisão da dona de 10/12/2026): a Focus NFe como PONTE escolhida por estabelecimento E por
-- modelo. Migração para a frente; roda na transação do motor, como dz23_migrator. Não apaga nem muda dado existente.
--
-- 1. public.fiscal_profile_versions ganha `fiscal_provider_models text[]` (NULL por padrão):
--    - com `fiscal_provider_override = 'focus_nfe'`: NULL = todos os modelos saem pela Focus (o comportamento de antes);
--      lista = SÓ esses modelos saem pela Focus, os outros continuam no open_notas_br (padrão);
--    - sem reserva (`fiscal_provider_override` NULL): tem de ser NULL (o banco recusa lista solta);
--    - lista com 1 a 11 modelos distintos, só os modelos com motor do catálogo único (`DOCUMENT_KINDS` do TS).
--    A versão é imutável como as outras colunas (gatilho dz23_private.f4_fiscal_profile_guard da C2); mudar = versão nova
--    pela ativação (fiscal_setup aprovar + prévia + confirmação), com trilha.
-- 2. dz23_private.f4_fiscal_provider_models_is_valid(text[]): a conferência da lista (IMMUTABLE, sem SECURITY DEFINER).
--
-- Reversão manual: scripts/down/20261210001200_f4_focus_por_modelo.sql (recusa com lista gravada).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4fp_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FOCUS_POR_MODELO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.to_regclass('public.fiscal_profile_versions') IS NULL THEN
    RAISE EXCEPTION 'DZ23_F4_FOCUS_POR_MODELO_DEPENDENCY_MISSING:%', 'public.fiscal_profile_versions'
      USING HINT = 'A migração 20261210000500 (perfil fiscal) precisa estar aplicada.';
  END IF;
END
$f4fp_role$;

-- 2. Conferência da lista ---------------------------------------------------------------------------------------------
CREATE FUNCTION dz23_private.f4_fiscal_provider_models_is_valid(p_models text[]) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $models$
  SELECT p_models IS NULL OR (
    pg_catalog.array_ndims(p_models) = 1
    AND pg_catalog.cardinality(p_models) BETWEEN 1 AND 11
    AND p_models <@ ARRAY['nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas']::text[]
    AND (SELECT pg_catalog.count(DISTINCT model) FROM pg_catalog.unnest(p_models) AS model) = pg_catalog.cardinality(p_models)
  );
$models$;
ALTER FUNCTION dz23_private.f4_fiscal_provider_models_is_valid(text[]) OWNER TO dz23_migrator;
REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_provider_models_is_valid(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION dz23_private.f4_fiscal_provider_models_is_valid(text[]) TO dz23_app;

-- 1. Coluna e regras ---------------------------------------------------------------------------------------------------
ALTER TABLE public.fiscal_profile_versions ADD COLUMN fiscal_provider_models text[];
ALTER TABLE public.fiscal_profile_versions
  ADD CONSTRAINT fiscal_profile_versions_provider_models_check CHECK (
    dz23_private.f4_fiscal_provider_models_is_valid(fiscal_provider_models)
    AND ((fiscal_provider_models IS NULL) OR (fiscal_provider_override = 'focus_nfe'::text)));

COMMENT ON COLUMN public.fiscal_profile_versions.fiscal_provider_models IS
  'F4-FOCUS-PONTE: modelos que saem pela reserva escolhida (fiscal_provider_override). NULL = todos; lista = só eles (os outros no open_notas_br).';

-- Falha fechada: coluna, regra e função como esperado ------------------------------------------------------------------
DO $f4fp_check$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                  WHERE attrelid = 'public.fiscal_profile_versions'::regclass AND attname = 'fiscal_provider_models' AND NOT attisdropped
                    AND atttypid = 'text[]'::regtype AND NOT attnotnull) THEN
    RAISE EXCEPTION 'DZ23_F4_FOCUS_POR_MODELO_CHECK:coluna';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = 'public.fiscal_profile_versions'::regclass AND conname = 'fiscal_profile_versions_provider_models_check') THEN
    RAISE EXCEPTION 'DZ23_F4_FOCUS_POR_MODELO_CHECK:regra';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc
              WHERE oid = 'dz23_private.f4_fiscal_provider_models_is_valid(text[])'::regprocedure
                AND (prosecdef OR pg_catalog.pg_get_userbyid(proowner) <> 'dz23_migrator' OR provolatile <> 'i')) THEN
    RAISE EXCEPTION 'DZ23_F4_FOCUS_POR_MODELO_CHECK:funcao';
  END IF;
  IF pg_catalog.has_function_privilege('public', 'dz23_private.f4_fiscal_provider_models_is_valid(text[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'DZ23_F4_FOCUS_POR_MODELO_CHECK:funcao_publica';
  END IF;
END
$f4fp_check$;

SET LOCAL search_path TO DEFAULT;