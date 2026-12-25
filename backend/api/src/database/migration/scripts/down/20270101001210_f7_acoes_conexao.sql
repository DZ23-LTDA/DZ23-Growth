-- Reversão de 20270101001210_f7_acoes_conexao.sql (F7-K4): apaga a tabela de leituras, tira as colunas do pedido de conexão e devolve o
-- gatilho, a lista de estados e o DELETE que a tabela de operações tinha. RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se
-- rodar fora de transação explícita; e se já houver pedido de conexão ou leitura gravada (o pedido é a prova do que foi confirmado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Marca a transação: o DO a seguir confere que continua NA MESMA (o psql sem BEGIN perde a marca e recusa).
SELECT pg_catalog.set_config('dz23.f7_down_xid', pg_catalog.txid_current()::text, true);
DO $f7k4_down$
DECLARE
  v_operations bigint;
  v_reads bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_CONEXAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f7_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_CONEXAO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20270101001210_f7_acoes_conexao.sql  depois  COMMIT;';
  END IF;
  -- Ninguém pede nem confirma enquanto se conta. O RLS forçado esconderia as linhas do migrador: o FORCE sai e volta aqui dentro.
  LOCK TABLE public.agent_tool_operations, public.connection_reads IN ACCESS EXCLUSIVE MODE;
  ALTER TABLE public.agent_tool_operations NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.connection_reads NO FORCE ROW LEVEL SECURITY;
  PERFORM pg_catalog.set_config('row_security', 'off', true);
  SELECT pg_catalog.count(*) INTO v_operations FROM public.agent_tool_operations WHERE connection_id IS NOT NULL;
  SELECT pg_catalog.count(*) INTO v_reads FROM public.connection_reads;
  PERFORM pg_catalog.set_config('row_security', 'on', true);
  ALTER TABLE public.agent_tool_operations FORCE ROW LEVEL SECURITY;
  ALTER TABLE public.connection_reads FORCE ROW LEVEL SECURITY;
  IF v_operations + v_reads > 0 THEN
    RAISE EXCEPTION 'DZ23_F7_ACOES_CONEXAO_DOWN_COM_DADOS:pedidos=%,leituras=%', v_operations, v_reads
      USING HINT = 'Há pedido de conexão ou leitura gravada; sem eles, some a prova do que foi confirmado e o que a conexão já leu.';
  END IF;
END
$f7k4_down$;

DROP TABLE public.connection_reads;
DROP TRIGGER trg_agent_tool_connection_operation_guard ON public.agent_tool_operations;
DROP FUNCTION dz23_private.agent_tool_connection_operation_guard();
DROP TRIGGER trg_agent_tool_operation_scope ON public.agent_tool_operations;
DROP INDEX public.idx_agent_tool_operations_same_content;
ALTER TABLE public.agent_tool_operations
  DROP CONSTRAINT agent_tool_operations_connection_shape_check,
  DROP CONSTRAINT agent_tool_operations_touch_check,
  DROP CONSTRAINT agent_tool_operations_amount_check,
  DROP CONSTRAINT agent_tool_operations_fingerprint_check,
  DROP CONSTRAINT agent_tool_operations_connection_fkey,
  DROP CONSTRAINT agent_tool_operations_status_check;
ALTER TABLE public.agent_tool_operations
  ADD CONSTRAINT agent_tool_operations_status_check CHECK ((status = ANY (ARRAY['pending_approval'::text, 'approved'::text, 'running'::text, 'completed'::text, 'failed'::text, 'denied'::text, 'expired'::text, 'cancelled'::text])));
ALTER TABLE public.agent_tool_operations
  DROP COLUMN touch_reason,
  DROP COLUMN needs_screen,
  DROP COLUMN amount_cents,
  DROP COLUMN record_fingerprint,
  DROP COLUMN function_key,
  DROP COLUMN connection_id;
CREATE TRIGGER trg_agent_tool_operation_scope BEFORE INSERT OR UPDATE ON public.agent_tool_operations FOR EACH ROW EXECUTE FUNCTION public.enforce_agent_tool_agent_scope();
GRANT DELETE ON TABLE public.agent_tool_operations TO dz23_app;

SET LOCAL search_path TO DEFAULT;