-- Desfaz a 20261210001200_f4_focus_por_modelo.sql (F4-FOCUS-PONTE). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001200_f4_focus_por_modelo.sql  COMMIT;
-- Depois apague a linha 20261210001200_f4_focus_por_modelo.sql de schema_migrations e volte o código
-- (fiscal/profile, fiscal/providers/router.ts e routing-sources.ts).
--
-- RECUSA (DZ23_F4_FOCUS_POR_MODELO_DOWN_HAS_ROWS) enquanto alguma versão do perfil fiscal tiver lista de modelos gravada:
-- sem a coluna, essa versão passaria a mandar TODOS os modelos para a Focus (o histórico mudaria de sentido).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4fp_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_FOCUS_POR_MODELO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4fp_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4fp_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.fiscal_profile_versions WHERE fiscal_provider_models IS NOT NULL;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_FOCUS_POR_MODELO_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há versão do perfil fiscal com a Focus escolhida por modelo; sem a coluna ela valeria para todos os modelos.';
  END IF;
END
$f4fp_down_data$;

ALTER TABLE public.fiscal_profile_versions DROP CONSTRAINT fiscal_profile_versions_provider_models_check;
ALTER TABLE public.fiscal_profile_versions DROP COLUMN fiscal_provider_models;
DROP FUNCTION dz23_private.f4_fiscal_provider_models_is_valid(text[]);

SET LOCAL search_path TO DEFAULT;