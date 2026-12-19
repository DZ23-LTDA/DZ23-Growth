-- Reversão manual de 20261213001050_f5_venda_origem_os.sql (F5-E4). Roda como dz23_migrator, numa transação.
-- Recusa se houver dado que só existe aqui: venda de origem ordem_servico (ou com service_order_id) ou chave de repetição
-- do faturar ('bill'). Sem nada disso, tira o índice, as restrições e a coluna service_order_id, volta o CHECK de origem da
-- F2 e o CHECK de operation da chave de repetição da OS (lista da E3).
--
-- A marca da transação (sem relógio) e a guarda no MESMO bloco DO de todas as mudanças (padrão FIX-F5-O3, M2): rodado
-- comando a comando em autocommit, ou com `psql -f` sem ON_ERROR_STOP, a guarda recusa e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5e4_down$
DECLARE
  v_rows bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213001050_f5_venda_origem_os.sql  depois  COMMIT;';
  END IF;
  SELECT (SELECT pg_catalog.count(*) FROM public.sales_documents AS d
           WHERE d.service_order_id IS NOT NULL OR d.origin = 'ordem_servico')
         + (SELECT pg_catalog.count(*) FROM public.service_order_requests AS r
             WHERE r.operation = 'bill')
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_VENDA_ORIGEM_OS_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há vendas de ordem de serviço ou chaves de repetição do faturamento gravadas; a reversão não apaga dado que só existe aqui.';
  END IF;

DROP INDEX public.uq_sales_documents_service_order;
ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_service_order_check;
ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_service_order_fkey;
ALTER TABLE public.sales_documents DROP COLUMN service_order_id;

ALTER TABLE public.sales_documents DROP CONSTRAINT sales_documents_origin_check;
ALTER TABLE public.sales_documents ADD CONSTRAINT sales_documents_origin_check
  CHECK (origin IN ('manual', 'pdv', 'contrato', 'funil', 'importacao'));

ALTER TABLE public.service_order_requests DROP CONSTRAINT service_order_requests_operation_check;
ALTER TABLE public.service_order_requests ADD CONSTRAINT service_order_requests_operation_check
  CHECK (operation = ANY (ARRAY['open'::text, 'transition'::text, 'cancel'::text, 'accept'::text, 'photo'::text, 'checklist'::text,
                                'schedule'::text, 'labor_start'::text, 'labor_stop'::text, 'labor_manual'::text, 'labor_cancel'::text,
                                'part_return'::text]));
END
$f5e4_down$;

SET LOCAL search_path TO DEFAULT;
