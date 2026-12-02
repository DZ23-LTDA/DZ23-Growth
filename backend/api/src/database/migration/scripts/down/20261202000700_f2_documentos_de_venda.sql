-- Desfaz a 20261202000700_f2_documentos_de_venda.sql (F2-C2). NÃO é aplicado pelo motor (o motor só
-- lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202000700_f2_documentos_de_venda.sql  COMMIT;
-- Depois apague a linha 20261202000700_f2_documentos_de_venda.sql de schema_migrations.
--
-- Só desfaz com as tabelas de documento VAZIAS (inclusive documentos marcados como apagados): com
-- qualquer orçamento, pedido ou venda gravado, recusa (DZ23_SALES_NOT_EMPTY) e nada muda — apagar
-- levaria venda já confirmada e o vínculo com contas a receber e comissões. As configurações de
-- venda (sales_settings) saem junto. Filhos saem antes do pai; DROP TABLE leva junto políticas,
-- índices e gatilhos; as funções saem depois.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_vendas_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_VENDAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_documents) OR EXISTS (SELECT 1 FROM public.sales_document_items)
     OR EXISTS (SELECT 1 FROM public.sales_document_installments) OR EXISTS (SELECT 1 FROM public.sales_document_events) THEN
    RAISE EXCEPTION 'DZ23_SALES_NOT_EMPTY'
      USING HINT = 'Há documentos de venda; desfazer apagaria orçamentos, pedidos e vendas.';
  END IF;
END
$f2_vendas_down$;

DROP TABLE public.sales_document_events;
DROP TABLE public.sales_document_installments;
DROP TABLE public.sales_document_items;
DROP TABLE public.sales_documents;
DROP TABLE public.sales_settings;
DROP FUNCTION dz23_private.sales_document_reconcile();
DROP FUNCTION dz23_private.sales_document_child_guard();
DROP FUNCTION dz23_private.sales_document_guard();
DROP FUNCTION dz23_private.set_sales_document_search_text();
DROP FUNCTION dz23_private.sales_document_editable(text, text);
DROP FUNCTION dz23_private.sales_transition_allowed(text, text, text);

SET LOCAL search_path TO DEFAULT;
