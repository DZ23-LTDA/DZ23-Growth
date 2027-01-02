-- Reversão manual da 20261229000920 (não roda no motor). Tira o preço de origem das linhas de contrato; itens, preços e cobranças ficam como estão.
-- Recusa se alguma linha já tem a origem gravada: sem ela, o limite de desconto recomeçaria do preço atual. Antes: volte o código da API para a
-- versão anterior.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_origem_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_PRECO_ORIGEM_DOWN_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF EXISTS (SELECT 1 FROM public.sales_contract_items AS i WHERE i.origin_unit_price IS NOT NULL) THEN
    RAISE EXCEPTION 'DZ23_SEG_PRECO_ORIGEM_DOWN_DATA' USING HINT = 'Já há preço de origem gravado. Corrija para a frente.';
  END IF;
END
$seg_origem_down$;

ALTER TABLE public.sales_contract_items DROP CONSTRAINT sales_contract_items_origin_check;
ALTER TABLE public.sales_contract_items DROP COLUMN origin_unit_price;

SET LOCAL search_path TO DEFAULT;
