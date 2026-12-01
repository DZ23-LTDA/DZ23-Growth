-- Desfaz a 20261202000950_f2_referencias_precos_catalogo.sql (F2-C3). NÃO é aplicado pelo motor (o
-- motor só lê os .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como
-- dz23_migrator:
--   BEGIN; \i down/20261202000950_f2_referencias_precos_catalogo.sql  COMMIT;
-- Depois apague a linha 20261202000950_f2_referencias_precos_catalogo.sql de schema_migrations.
--
-- Tira as 6 FK novas e devolve a FK antiga (só pela variação) da linha de venda, na ordem inversa
-- da criação; tabelas e dados ficam como estão. Precisa rodar
-- ANTES do down/ da 000600 (preços) e da 000500 (catálogo): com estas FK no lugar, a remoção das tabelas
-- delas é recusada pelo Postgres.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_referencias_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_REFERENCIAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f2_referencias_down$;

ALTER TABLE public.sales_document_items DROP CONSTRAINT sales_document_items_variant_fkey;
ALTER TABLE public.sales_document_items ADD CONSTRAINT sales_document_items_variant_fkey FOREIGN KEY (tenant_id, company_id, variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, id);
ALTER TABLE public.parties DROP CONSTRAINT parties_default_salesperson_fkey;
ALTER TABLE public.parties DROP CONSTRAINT parties_default_price_list_fkey;
ALTER TABLE public.commission_rules DROP CONSTRAINT commission_rules_category_fkey;
ALTER TABLE public.commission_rules DROP CONSTRAINT commission_rules_item_fkey;
ALTER TABLE public.price_list_items DROP CONSTRAINT price_list_items_variant_fkey;
ALTER TABLE public.price_list_items DROP CONSTRAINT price_list_items_item_fkey;

SET LOCAL search_path TO DEFAULT;
