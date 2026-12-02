-- Desfaz a 20261202001300_f2_funil.sql (F2-C7). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202001300_f2_funil.sql  COMMIT;
-- Depois apague a linha 20261202001300_f2_funil.sql de schema_migrations.
--
-- Só desfaz sem oportunidade nem histórico e sem documento de venda apontando oportunidade: com
-- qualquer um, recusa (DZ23_CRM_NOT_EMPTY) e nada muda. F2-FIX9: funil ou etapa criado/alterado
-- pela empresa também recusa — só sai junto o funil PADRÃO intocado (nasce sozinho na primeira
-- leitura, com as etapas na mesma transação: mesmo created_at, updated_at = created_at, sem
-- exclusão lógica), que a primeira leitura recria igual. Qualquer outro funil, funil padrão
-- renomeado/excluído, etapa nova (created_at diferente do funil), alterada ou excluída: recusa.
-- A coluna sales_documents.opportunity_id é da C2 (20261202000700) e fica; aqui sai só a FK e o
-- índice que esta migração criou. Tira a FK da venda primeiro e apaga dos filhos para o pai; DROP
-- TABLE leva junto políticas, índices e o gatilho de busca.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_funil_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_FUNIL_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.crm_stage_history) THEN
    RAISE EXCEPTION 'DZ23_CRM_NOT_EMPTY:%', 'crm_stage_history';
  END IF;
  IF EXISTS (SELECT 1 FROM public.crm_opportunities) THEN
    RAISE EXCEPTION 'DZ23_CRM_NOT_EMPTY:%', 'crm_opportunities';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_documents WHERE opportunity_id IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_CRM_NOT_EMPTY:%', 'sales_documents.opportunity_id';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.crm_pipelines AS pipeline
     WHERE NOT pipeline.is_default OR pipeline.deleted_at IS NOT NULL OR pipeline.updated_at <> pipeline.created_at
  ) THEN
    RAISE EXCEPTION 'DZ23_CRM_NOT_EMPTY:%', 'crm_pipelines'
      USING HINT = 'Há funil criado ou alterado pela empresa; desfazer apagaria a configuração.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.crm_stages AS stage
      LEFT JOIN public.crm_pipelines AS pipeline
        ON pipeline.tenant_id = stage.tenant_id AND pipeline.company_id = stage.company_id AND pipeline.id = stage.pipeline_id
     WHERE pipeline.id IS NULL OR NOT pipeline.is_default
        OR stage.deleted_at IS NOT NULL OR stage.updated_at <> stage.created_at OR stage.created_at <> pipeline.created_at
  ) THEN
    RAISE EXCEPTION 'DZ23_CRM_NOT_EMPTY:%', 'crm_stages'
      USING HINT = 'Há etapa criada ou alterada pela empresa; desfazer apagaria a configuração.';
  END IF;
END
$f2_funil_down$;

ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_opportunity_fkey;
DROP INDEX public.idx_sales_documents_opportunity;
DROP TABLE public.crm_stage_history;
DROP TABLE public.crm_opportunities;
DROP TABLE public.crm_stages;
DROP TABLE public.crm_pipelines;
DROP FUNCTION dz23_private.set_crm_opportunity_search_text();

SET LOCAL search_path TO DEFAULT;
