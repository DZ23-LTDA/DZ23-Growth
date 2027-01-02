-- Reversão de 20261228000360_r27_composicao_do_kit_na_venda.sql (R27, PEND-330): tira a composição do kit gravada na venda e o que ficou sem mexer.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver composição gravada (sem ela, a
-- margem de um mês passado mudaria junto com o cadastro do kit). Antes dela, volte o código da API para a versão anterior, que não usa as colunas.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27p330_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_KIT_NA_VENDA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_KIT_NA_VENDA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000360_r27_composicao_do_kit_na_venda.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.pos_sale_items, public.sales_document_events IN ACCESS EXCLUSIVE MODE;
  -- O dono da tabela também obedece ao isolamento por empresa e contaria zero: a contagem é feita sem ele, com a tabela presa, e ele volta em seguida.
  ALTER TABLE public.pos_sale_items NO FORCE ROW LEVEL SECURITY;
  SELECT (SELECT pg_catalog.count(*) FROM public.pos_sale_items WHERE kit_components IS NOT NULL)
       + (SELECT pg_catalog.count(*) FROM public.sales_document_events WHERE kept_lines IS NOT NULL) INTO v_count;
  ALTER TABLE public.pos_sale_items FORCE ROW LEVEL SECURITY;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_R27_KIT_NA_VENDA_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há venda com a composição do kit gravada. Nada foi desfeito: a versão anterior da API funciona com as colunas no lugar.';
  END IF;
END
$r27p330_down$;
ALTER TABLE public.sales_document_events DROP COLUMN kept_lines;
ALTER TABLE public.pos_sale_items DROP COLUMN kit_components;
SET LOCAL search_path TO DEFAULT;
