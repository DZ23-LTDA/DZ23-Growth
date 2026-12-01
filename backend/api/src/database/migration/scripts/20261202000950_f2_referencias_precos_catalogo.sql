-- F2-C3 (achado da auditoria da onda 1): referências de preços e pessoas com FK composta.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Não cria tabela, não
-- apaga nem conserta dado e não mexe em privilégio.
--
-- A C1 (preços, 000600) e a B1 (pessoas, 000400) rodaram em paralelo com o catálogo (B2, 000500)
-- e entre si, então nasceram sem FK para o que ainda não existia. Agora tudo existe, e o banco passa
-- a recusar (23503) referência inexistente ou de OUTRA empresa:
--
--   price_list_items (tenant_id, company_id, item_id)             → catalog_items
--   price_list_items (tenant_id, company_id, item_id, variant_id) → catalog_item_variants (a variação
--                                                                   precisa ser DO item da linha)
--   commission_rules (tenant_id, company_id, item_id)             → catalog_items
--   commission_rules (tenant_id, company_id, category_id)         → catalog_categories
--   parties (tenant_id, company_id, default_price_list_id)        → price_lists
--   parties (tenant_id, company_id, default_salesperson_id)       → salespeople
--
-- E (auditoria Codex da onda 2) a linha de venda: sales_document_items_variant_fkey era só por
-- (tenant_id, company_id, variant_id), então uma linha podia juntar o item X com a variação do item
-- Y. Vira (tenant_id, company_id, item_id, variant_id) → catalog_item_variants(tenant_id,
-- company_id, item_id, id) — o mesmo dos contratos (000800) —, com o MESMO nome (a tradução de
-- erro do repositório de vendas continua valendo). O único catalog_item_variants_item_key
-- (tenant_id, company_id, item_id, id) da 000500 é o alvo.
--
-- MATCH SIMPLE (padrão): coluna nula não é conferida (variação, item/categoria da regra e os
-- padrões da pessoa são opcionais). Sem ação em cascata: o app nunca apaga item, categoria, lista nem
-- vendedor (sai por deleted_at); a API (C3/B3) recusa com 422 referência apagada antes de gravar.
--
-- Antes de cada FK, uma conferência recusa com mensagem clara (DZ23_F2_REFERENCIAS_ORPHAN) se já
-- houver linha apontando para o que não existe — nada é apagado nem consertado aqui.
--
-- lock_timeout curto: ADD CONSTRAINT ... FOREIGN KEY pega SHARE ROW EXCLUSIVE nas duas tabelas;
-- com fila de bloqueio, falha rápido em vez de parar a API.
--
-- Reversão manual: scripts/down/20261202000950_f2_referencias_precos_catalogo.sql (tira as FK novas
-- e devolve a FK antiga da linha de venda).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f2_referencias_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F2_REFERENCIAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$f2_referencias_role$;

-- Referência órfã já gravada: recusa com o nome da restrição que ia nascer (nada muda).
DO $f2_referencias_orphans$
DECLARE
  orphan text;
BEGIN
  SELECT name INTO orphan FROM (
    SELECT 'price_list_items_item_fkey' AS name WHERE EXISTS (
      SELECT 1 FROM public.price_list_items r
       WHERE NOT EXISTS (SELECT 1 FROM public.catalog_items t
                          WHERE t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.id = r.item_id))
    UNION ALL
    SELECT 'price_list_items_variant_fkey' WHERE EXISTS (
      SELECT 1 FROM public.price_list_items r
       WHERE r.variant_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM public.catalog_item_variants t
                          WHERE t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.item_id = r.item_id AND t.id = r.variant_id))
    UNION ALL
    SELECT 'commission_rules_item_fkey' WHERE EXISTS (
      SELECT 1 FROM public.commission_rules r
       WHERE r.item_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM public.catalog_items t
                          WHERE t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.id = r.item_id))
    UNION ALL
    SELECT 'commission_rules_category_fkey' WHERE EXISTS (
      SELECT 1 FROM public.commission_rules r
       WHERE r.category_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM public.catalog_categories t
                          WHERE t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.id = r.category_id))
    UNION ALL
    SELECT 'parties_default_price_list_fkey' WHERE EXISTS (
      SELECT 1 FROM public.parties r
       WHERE r.default_price_list_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM public.price_lists t
                          WHERE t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.id = r.default_price_list_id))
    UNION ALL
    SELECT 'parties_default_salesperson_fkey' WHERE EXISTS (
      SELECT 1 FROM public.parties r
       WHERE r.default_salesperson_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM public.salespeople t
                          WHERE t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.id = r.default_salesperson_id))
    UNION ALL
    SELECT 'sales_document_items_variant_fkey' WHERE EXISTS (
      SELECT 1 FROM public.sales_document_items r
       WHERE r.variant_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM public.catalog_item_variants t
                          WHERE t.tenant_id = r.tenant_id AND t.company_id = r.company_id AND t.item_id = r.item_id AND t.id = r.variant_id))
  ) AS found
  LIMIT 1;
  IF orphan IS NOT NULL THEN
    RAISE EXCEPTION 'DZ23_F2_REFERENCIAS_ORPHAN:%', orphan
      USING HINT = 'Há linha apontando para item, categoria, tabela de preço ou vendedor que não existe nesta empresa. Corrija o dado antes de migrar.';
  END IF;
END
$f2_referencias_orphans$;

-- 1. Itens da tabela de preço → catálogo (variação sempre do item da linha).
ALTER TABLE public.price_list_items ADD CONSTRAINT price_list_items_item_fkey FOREIGN KEY (tenant_id, company_id, item_id) REFERENCES public.catalog_items(tenant_id, company_id, id);
ALTER TABLE public.price_list_items ADD CONSTRAINT price_list_items_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, item_id, id);

-- 2. Regras de comissão → catálogo.
ALTER TABLE public.commission_rules ADD CONSTRAINT commission_rules_item_fkey FOREIGN KEY (tenant_id, company_id, item_id) REFERENCES public.catalog_items(tenant_id, company_id, id);
ALTER TABLE public.commission_rules ADD CONSTRAINT commission_rules_category_fkey FOREIGN KEY (tenant_id, company_id, category_id) REFERENCES public.catalog_categories(tenant_id, company_id, id);

-- 3. Padrões da pessoa → preços e vendedores.
ALTER TABLE public.parties ADD CONSTRAINT parties_default_price_list_fkey FOREIGN KEY (tenant_id, company_id, default_price_list_id) REFERENCES public.price_lists(tenant_id, company_id, id);
ALTER TABLE public.parties ADD CONSTRAINT parties_default_salesperson_fkey FOREIGN KEY (tenant_id, company_id, default_salesperson_id) REFERENCES public.salespeople(tenant_id, company_id, id);

-- 4. Linha de venda: a variação precisa ser DO item da linha (troca da FK da 000700, mesmo nome).
ALTER TABLE public.sales_document_items DROP CONSTRAINT sales_document_items_variant_fkey;
ALTER TABLE public.sales_document_items ADD CONSTRAINT sales_document_items_variant_fkey FOREIGN KEY (tenant_id, company_id, item_id, variant_id) REFERENCES public.catalog_item_variants(tenant_id, company_id, item_id, id);

-- Conferência final: as 7 FK existem, validadas, na tabela certa; o app não ganhou REFERENCES.
DO $f2_referencias_check$
DECLARE
  expected text[][] := ARRAY[
    ARRAY['price_list_items_item_fkey', 'price_list_items', 'catalog_items'],
    ARRAY['price_list_items_variant_fkey', 'price_list_items', 'catalog_item_variants'],
    ARRAY['commission_rules_item_fkey', 'commission_rules', 'catalog_items'],
    ARRAY['commission_rules_category_fkey', 'commission_rules', 'catalog_categories'],
    ARRAY['parties_default_price_list_fkey', 'parties', 'price_lists'],
    ARRAY['parties_default_salesperson_fkey', 'parties', 'salespeople'],
    ARRAY['sales_document_items_variant_fkey', 'sales_document_items', 'catalog_item_variants']
  ];
  entry text[];
  runtime_role text;
  table_name text;
BEGIN
  FOREACH entry SLICE 1 IN ARRAY expected LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c
       WHERE c.conname = entry[1]
         AND c.contype = 'f'
         AND c.convalidated
         AND c.conrelid = pg_catalog.to_regclass('public.' || entry[2])
         AND c.confrelid = pg_catalog.to_regclass('public.' || entry[3])
    ) THEN
      RAISE EXCEPTION 'DZ23_F2_REFERENCIAS_FK_MISSING:%', entry[1];
    END IF;
  END LOOP;
  -- A da linha de venda inclui o item (4 colunas), não só a variação.
  IF (SELECT pg_catalog.cardinality(c.conkey) FROM pg_catalog.pg_constraint c
       WHERE c.conname = 'sales_document_items_variant_fkey' AND c.conrelid = pg_catalog.to_regclass('public.sales_document_items')) IS DISTINCT FROM 4 THEN
    RAISE EXCEPTION 'DZ23_F2_REFERENCIAS_FK_MISSING:%', 'sales_document_items_variant_fkey(item_id)';
  END IF;

  FOREACH runtime_role IN ARRAY ARRAY['dz23_app', 'dz23_scheduler', 'dz23_rotation_verifier', 'dz23_omnichannel_worker'] LOOP
    FOREACH table_name IN ARRAY ARRAY['price_list_items', 'commission_rules', 'parties', 'catalog_items', 'catalog_item_variants', 'catalog_categories', 'price_lists', 'salespeople', 'sales_document_items'] LOOP
      IF pg_catalog.has_any_column_privilege(runtime_role, 'public.' || table_name, 'REFERENCES') THEN
        RAISE EXCEPTION 'DZ23_F2_REFERENCIAS_PRIVILEGE:%:%', runtime_role, table_name;
      END IF;
    END LOOP;
  END LOOP;
END
$f2_referencias_check$;

SET LOCAL search_path TO DEFAULT;
