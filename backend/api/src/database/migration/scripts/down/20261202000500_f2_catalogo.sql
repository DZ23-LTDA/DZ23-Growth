-- Desfaz a 20261202000500_f2_catalogo.sql (F2-B2). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261202000500_f2_catalogo.sql  COMMIT;
-- Depois apague a linha 20261202000500_f2_catalogo.sql de schema_migrations.
--
-- Só desfaz com o catálogo VAZIO (inclusive itens excluídos logicamente): com qualquer linha,
-- recusa (DZ23_CATALOG_NOT_EMPTY) e nada muda — apagar o catálogo apagaria cadastro da empresa e o
-- vínculo de vendas e contratos com o item. Desfaça antes as tarefas que dependem do catálogo
-- (E3 apaga as linhas legacy_source = 'workspace'). DROP TABLE leva junto políticas, índices e
-- gatilhos; as funções saem depois.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_catalogo_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_CATALOGO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.catalog_items)
     OR EXISTS (SELECT 1 FROM public.catalog_categories)
     OR EXISTS (SELECT 1 FROM public.catalog_item_variants)
     OR EXISTS (SELECT 1 FROM public.catalog_kit_components) THEN
    RAISE EXCEPTION 'DZ23_CATALOG_NOT_EMPTY'
      USING HINT = 'O catálogo tem cadastro; desfazer apagaria itens da empresa e o vínculo com vendas.';
  END IF;
END
$f2_catalogo_down$;

DROP TABLE public.catalog_kit_components;
DROP TABLE public.catalog_item_variants;
DROP TABLE public.catalog_items;
DROP TABLE public.catalog_categories;
DROP FUNCTION dz23_private.catalog_sku_guard();
DROP FUNCTION dz23_private.catalog_kit_component_guard();
DROP FUNCTION dz23_private.catalog_row_guard();
DROP FUNCTION dz23_private.set_catalog_item_search_text();

SET LOCAL search_path TO DEFAULT;
