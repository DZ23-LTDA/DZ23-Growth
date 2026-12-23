-- Reversão de 20270101000500_f7_lojas.sql (F7-B4): tira as cinco tabelas, as duas funções e a origem 'marketplace', nada mais. RECUSA
-- antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver loja, pedido ou venda de loja.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7b4_down$
DECLARE
  v_stores bigint;
  v_orders bigint;
  v_sales bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_LOJAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_LOJAS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101000500_f7_lojas.sql  depois  COMMIT;';
  END IF;
  SELECT pg_catalog.count(*) INTO v_stores FROM public.marketplace_stores;
  SELECT pg_catalog.count(*) INTO v_orders FROM public.marketplace_orders;
  -- O RLS forçado pode esconder as vendas do migrador e a contagem mentiria: o FORCE sai e volta aqui dentro.
  ALTER TABLE public.sales_documents NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_sales FROM public.sales_documents WHERE origin = 'marketplace';
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.sales_documents FORCE ROW LEVEL SECURITY;
  IF v_stores + v_orders + v_sales > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_LOJAS_DOWN_COM_DADOS:lojas=% pedidos=% vendas=%', v_stores, v_orders, v_sales
      USING HINT = 'Há loja ligada, pedido ou venda de loja; a reversão os perderia.';
  END IF;

  -- No mesmo bloco da guarda: rodado comando a comando, a recusa não deixa os DROP seguirem sozinhos.
  DROP FUNCTION dz23_private.marketplace_store_scope(uuid);
  DROP TABLE public.marketplace_sync_cursors;
  DROP TABLE public.marketplace_order_events;
  DROP TABLE public.marketplace_orders;
  DROP TABLE public.marketplace_item_mappings;
  DROP TABLE public.marketplace_stores;
  DROP FUNCTION dz23_private.marketplace_order_sale_fixed();
  ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_origin_check;
  ALTER TABLE public.sales_documents ADD CONSTRAINT sales_documents_origin_check
    CHECK (origin IN ('manual', 'pdv', 'contrato', 'funil', 'importacao', 'ordem_servico'));
END
$f7b4_down$;

SET LOCAL search_path TO DEFAULT;
