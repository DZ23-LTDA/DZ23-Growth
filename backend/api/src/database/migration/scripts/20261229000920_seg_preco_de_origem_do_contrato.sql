-- SEG-13: preço de origem de cada linha do contrato recorrente, contra o qual o limite de desconto soma todas as mudanças.
-- Migração para a frente; roda na transação do motor, como dz23_migrator. Só acrescenta uma coluna vazia: nenhum valor cobrado muda.
--
-- public.sales_contract_items.origin_unit_price: o preço de tabela quando a linha entrou, ou o último que quem aprova descontos aceitou. Vazia
-- nas linhas de antes desta migração: para elas vale o preço que já tinham, gravado aqui na primeira edição dos itens.
-- Reversão manual: scripts/down/20261229000920_seg_preco_de_origem_do_contrato.sql.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $seg_origem_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_PRECO_ORIGEM_ROLE:%', CURRENT_USER USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
END
$seg_origem_role$;

ALTER TABLE public.sales_contract_items ADD COLUMN origin_unit_price numeric(14,2);
ALTER TABLE public.sales_contract_items ADD CONSTRAINT sales_contract_items_origin_check CHECK (origin_unit_price IS NULL OR origin_unit_price >= 0);
COMMENT ON COLUMN public.sales_contract_items.origin_unit_price IS 'Preço de tabela na entrada da linha, ou o último aprovado: base do limite de desconto.';

SET LOCAL search_path TO DEFAULT;
