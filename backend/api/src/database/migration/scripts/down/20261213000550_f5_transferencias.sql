-- Reversão manual de 20261213000550_f5_transferencias.sql (F5-B4). Rode como dz23_migrator, numa transação explícita.
-- Transferência é documento do estoque (o razão aponta as linhas) e a chave do bloqueio é a prova da idempotência: com
-- qualquer transferência, linha ou bloqueio com chave gravados, a reversão RECUSA (DZ23_F5_TRANSFERENCIAS_DOWN_HAS_ROWS)
-- em vez de apagar. Sem dado: tira as duas tabelas, os gatilhos, as funções e, de inventory_blocks, o índice, o CHECK e as
-- duas colunas que a ida acrescentou (o resto da tabela é da F5-B1 e fica).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Padrão do FIX-F5-O2: marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA MESMA transação: o
-- psql sem BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o arquivo numa
-- transação explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5b4_down$
DECLARE
  v_count bigint;
BEGIN
  -- Fora de transação explícita uma falha no meio deixaria o banco pela metade: recusa ANTES de mudar qualquer coisa.
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000550_f5_transferencias.sql  depois  COMMIT;';
  END IF;
  -- Conta como dono, sem RLS (o FORCE vale para o dono): NO FORCE só nesta transação.
  IF pg_catalog.to_regclass('public.inventory_transfers') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.inventory_transfers NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'SELECT pg_catalog.count(*) FROM public.inventory_transfers' INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_DOWN_HAS_ROWS:inventory_transfers:%', v_count
        USING HINT = 'Há transferências gravadas; a reversão não apaga documento do estoque.';
    END IF;
  END IF;
  IF pg_catalog.to_regclass('public.inventory_transfer_items') IS NOT NULL THEN
    EXECUTE 'ALTER TABLE public.inventory_transfer_items NO FORCE ROW LEVEL SECURITY';
    EXECUTE 'SELECT pg_catalog.count(*) FROM public.inventory_transfer_items' INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_DOWN_HAS_ROWS:inventory_transfer_items:%', v_count
        USING HINT = 'Há linhas de transferência gravadas; a reversão não apaga documento do estoque.';
    END IF;
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'inventory_blocks' AND column_name = 'idempotency_key') THEN
    -- A política inventory_blocks_migrator (F5-B1) mostra todas as linhas ao migrador.
    EXECUTE 'SELECT pg_catalog.count(*) FROM public.inventory_blocks WHERE idempotency_key IS NOT NULL OR request_sha256 IS NOT NULL' INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_F5_TRANSFERENCIAS_DOWN_HAS_ROWS:inventory_blocks:%', v_count
        USING HINT = 'Há bloqueios gravados com chave de idempotência; a reversão não apaga a prova da idempotência.';
    END IF;
  END IF;

DROP TABLE IF EXISTS public.inventory_transfer_items;
DROP TABLE IF EXISTS public.inventory_transfers;
DROP FUNCTION IF EXISTS dz23_private.f5_inventory_transfers_guard();
DROP FUNCTION IF EXISTS dz23_private.f5_inventory_transfers_no_delete();
DROP FUNCTION IF EXISTS dz23_private.f5_inventory_transfer_items_reject();
DROP INDEX IF EXISTS public.inventory_blocks_idempotency_key;
ALTER TABLE public.inventory_blocks DROP CONSTRAINT IF EXISTS inventory_blocks_idempotency_check;
ALTER TABLE public.inventory_blocks DROP COLUMN IF EXISTS request_sha256;
ALTER TABLE public.inventory_blocks DROP COLUMN IF EXISTS idempotency_key;
END
$f5b4_down$;

SET LOCAL search_path TO DEFAULT;
