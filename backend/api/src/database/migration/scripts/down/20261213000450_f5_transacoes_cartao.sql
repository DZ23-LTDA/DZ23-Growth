-- Reversão manual de 20261213000450_f5_transacoes_cartao.sql (F5-D4). Rode como dz23_migrator, numa transação.
-- Cobrança no cartão é registro de dinheiro: com qualquer linha gravada, a reversão RECUSA (DZ23_F5_TEF_DOWN_HAS_ROWS)
-- em vez de apagar; trate (exporte) as cobranças antes. Sem linhas: tira a tabela, os gatilhos e as funções. A chave
-- composta de pos_sales (pos_sales_tenant_company_id_key) é da F2-FIX17 e fica.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- FIX-F5-O2: marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA MESMA transação: o psql sem
-- BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o arquivo numa transação
-- explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5d4_down$
DECLARE
  v_count bigint;
BEGIN
  -- Junção F5 onda 2 (mesma regra do FIX-F5-O1 nos downs das ondas 0 e 1): fora de transação explícita uma falha no meio
  -- deixaria o banco pela metade; recusa ANTES de mudar qualquer coisa.
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_TEF_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000450_f5_transacoes_cartao.sql  depois  COMMIT;';
  END IF;
  IF pg_catalog.to_regclass('public.pos_card_transactions') IS NOT NULL THEN
    -- Conta como dono, sem RLS (o FORCE vale para o dono): NO FORCE só nesta transação.
    EXECUTE 'ALTER TABLE public.pos_card_transactions NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'SELECT pg_catalog.count(*) FROM public.pos_card_transactions' INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_F5_TEF_DOWN_HAS_ROWS:%', v_count
        USING HINT = 'Há cobranças no cartão gravadas; a reversão não apaga registro de dinheiro.';
    END IF;
  END IF;

DROP TABLE IF EXISTS public.pos_card_transactions;
DROP FUNCTION IF EXISTS dz23_private.f5_pos_card_transactions_scope();
DROP FUNCTION IF EXISTS dz23_private.f5_pos_card_transactions_guard();
DROP FUNCTION IF EXISTS dz23_private.f5_pos_card_transactions_no_delete();
-- FIX-F5-O2: a função do CHECK do nsu (depois da tabela, que a usa).
DROP FUNCTION IF EXISTS dz23_private.f5_contains_card_number(text);
END
$f5d4_down$;

SET LOCAL search_path TO DEFAULT;
