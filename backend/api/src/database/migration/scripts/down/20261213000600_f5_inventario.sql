-- Reversão manual de 20261213000600_f5_inventario.sql (F5-B5). Rode como dz23_migrator, numa transação explícita.
-- Inventário é documento do estoque (o razão aponta as linhas pelo origin_line_id dos count_adjustment): com qualquer
-- inventário ou linha gravados, a reversão RECUSA (DZ23_F5_INVENTARIO_DOWN_HAS_ROWS) em vez de apagar. Sem dado: tira as duas
-- tabelas, os gatilhos e as funções que a ida criou (nada de outra migração é tocado).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Padrão do FIX-F5-O2: marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA MESMA transação: o
-- psql sem BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o arquivo numa
-- transação explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- Padrão do FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO. Se a guarda recusa, nada mais roda — em
-- transação explícita, com `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da
-- transação (quem não é migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5b5_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_INVENTARIO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  -- Fora de transação explícita uma falha no meio deixaria o banco pela metade: recusa ANTES de mudar qualquer coisa.
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_INVENTARIO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000600_f5_inventario.sql  depois  COMMIT;';
  END IF;
  -- RLS forçado: a política *_migrator (USING true) deixa o migrador contar todas as empresas.
  IF pg_catalog.to_regclass('public.inventory_counts') IS NOT NULL THEN
    EXECUTE 'SELECT pg_catalog.count(*) FROM public.inventory_counts' INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_DOWN_HAS_ROWS:inventory_counts:%', v_count
        USING HINT = 'Há inventários gravados; a reversão não apaga documento do estoque.';
    END IF;
  END IF;
  IF pg_catalog.to_regclass('public.inventory_count_items') IS NOT NULL THEN
    EXECUTE 'SELECT pg_catalog.count(*) FROM public.inventory_count_items' INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_F5_INVENTARIO_DOWN_HAS_ROWS:inventory_count_items:%', v_count
        USING HINT = 'Há linhas de inventário gravadas; a reversão não apaga documento do estoque.';
    END IF;
  END IF;

DROP TABLE IF EXISTS public.inventory_count_items;
DROP TABLE IF EXISTS public.inventory_counts;
DROP FUNCTION IF EXISTS dz23_private.f5_inventory_counts_guard();
DROP FUNCTION IF EXISTS dz23_private.f5_inventory_counts_no_delete();
DROP FUNCTION IF EXISTS dz23_private.f5_inventory_count_items_guard();
END
$f5b5_down$;

SET LOCAL search_path TO DEFAULT;
