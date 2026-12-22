-- Reversão manual de 20261213000850_f5_os_pecas_mao_de_obra.sql (F5-E3). Roda como dz23_migrator, numa transação.
-- Recusa se houver dado que só existe aqui: ligação de peça com movimento do estoque, apontamento de mão de obra ou chave
-- de repetição das operações da execução (agendar, apontamento, devolução de peça). Sem nada disso, apaga as 2 tabelas
-- (políticas, gatilhos, exclusão e índices vão junto) e as 2 funções, volta o CHECK de operation da chave de repetição e
-- tira a chave única do item da OS.
--
-- A marca da transação (sem relógio) e a guarda no MESMO bloco DO de todas as mudanças (padrão FIX-F5-O3, M2): rodado
-- comando a comando em autocommit, ou com `psql -f` sem ON_ERROR_STOP, a guarda recusa e nada muda.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5e3_down$
DECLARE
  v_rows bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000850_f5_os_pecas_mao_de_obra.sql  depois  COMMIT;';
  END IF;
  SELECT (SELECT pg_catalog.count(*) FROM public.service_order_part_movements)
         + (SELECT pg_catalog.count(*) FROM public.service_order_labor_entries)
         + (SELECT pg_catalog.count(*) FROM public.service_order_requests AS r
             WHERE r.operation = ANY (ARRAY['schedule', 'labor_start', 'labor_stop', 'labor_manual', 'labor_cancel', 'part_return']))
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_OS_EXECUCAO_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há peças ligadas ao estoque, apontamentos de mão de obra ou chaves de repetição da execução gravados; a reversão não apaga dado que só existe aqui.';
  END IF;

DROP TABLE public.service_order_labor_entries;
DROP TABLE public.service_order_part_movements;

DROP FUNCTION dz23_private.f5_service_order_labor_guard();
DROP FUNCTION dz23_private.f5_service_order_execution_reject_mutation();

ALTER TABLE public.service_order_requests DROP CONSTRAINT service_order_requests_operation_check;
ALTER TABLE public.service_order_requests ADD CONSTRAINT service_order_requests_operation_check
  CHECK (operation = ANY (ARRAY['open'::text, 'transition'::text, 'cancel'::text, 'accept'::text, 'photo'::text, 'checklist'::text]));

ALTER TABLE public.service_order_items DROP CONSTRAINT service_order_items_order_id_key;
END
$f5e3_down$;

SET LOCAL search_path TO DEFAULT;
