-- Desfaz a 20261210000615_f4_subtipos_de_ramo.sql (F4-M7). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210000615_f4_subtipos_de_ramo.sql  COMMIT;
-- Depois apague a linha 20261210000615_f4_subtipos_de_ramo.sql de schema_migrations e volte o código
-- (backend/shared/src/business-branch.ts) para a lista de subtipos da F1.
--
-- RECUSA se alguma empresa já gravou um dos quatro subtipos novos (transporte_carga, transporte_passageiros, telecom,
-- gas_canalizado): a CHECK antiga não os aceita e apagar a escolha da empresa seria perder dado. Troque o subtipo dessas
-- empresas antes (PATCH /api/companies/:id/settings) e rode de novo.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4m7_down$
DECLARE
  used bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_SUBTIPOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  SELECT pg_catalog.count(*) INTO used
    FROM public.company_settings
   WHERE business_subtype IN ('transporte_carga', 'transporte_passageiros', 'telecom', 'gas_canalizado');
  IF used > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_SUBTIPOS_IN_USE:%', used
      USING HINT = 'Há empresas com subtipo fiscal gravado. Troque o subtipo delas antes de desfazer.';
  END IF;
END
$f4m7_down$;

ALTER TABLE public.company_settings
  DROP CONSTRAINT company_settings_business_subtype_check;
ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_business_subtype_check CHECK ((business_subtype IS NULL) OR ((business_branch IS NOT NULL) AND (
    ((business_branch = 'comercio') AND (business_subtype = ANY (ARRAY['varejo', 'atacado', 'alimentacao_varejo', 'loja_virtual']::text[]))) OR
    ((business_branch = 'servicos') AND (business_subtype = ANY (ARRAY['servicos_profissionais', 'assistencia_tecnica', 'obras_instalacoes', 'servicos_gerais']::text[]))) OR
    ((business_branch = 'industria') AND (business_subtype = ANY (ARRAY['fabricacao_leve']::text[]))))));

SET LOCAL search_path TO DEFAULT;
