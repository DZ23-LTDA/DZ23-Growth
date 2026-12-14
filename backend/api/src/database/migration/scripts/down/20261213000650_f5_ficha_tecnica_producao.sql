-- Reversão manual de 20261213000650_f5_ficha_tecnica_producao.sql (F5-B6). Rode como dz23_migrator, numa transação explícita.
-- Ficha técnica e ordem de produção são documentos do estoque (o razão aponta a ordem e as linhas dela): com qualquer
-- versão de ficha, componente, ordem ou linha de ordem gravados, a reversão RECUSA (DZ23_F5_FICHA_TECNICA_PRODUCAO_DOWN_HAS_ROWS)
-- em vez de apagar. Sem dado: tira as quatro tabelas, os gatilhos e as funções que a ida criou (nenhuma tabela anterior muda).
-- Padrão do FIX-F5-O3 (M2): marca a transação (sem relógio); a guarda (papel, depois a transação) e TODAS as mudanças estão
-- no MESMO bloco DO. Se a guarda recusa, nada mais roda — em transação explícita, com `psql -f` sem ON_ERROR_STOP ou comando
-- a comando em autocommit.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5b6_down$
DECLARE
  v_table text;
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode a reversão como dz23_migrator.';
  END IF;
  -- Fora de transação explícita uma falha no meio deixaria o banco pela metade: recusa ANTES de mudar qualquer coisa.
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000650_f5_ficha_tecnica_producao.sql  depois  COMMIT;';
  END IF;
  -- A política *_migrator (USING true) mostra todas as linhas ao migrador.
  FOREACH v_table IN ARRAY ARRAY['production_order_items', 'production_orders', 'inventory_bom_items', 'inventory_bills_of_materials'] LOOP
    IF pg_catalog.to_regclass('public.' || v_table) IS NOT NULL THEN
      EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I', v_table) INTO v_count;
      IF v_count > 0 THEN
        RAISE EXCEPTION 'DZ23_F5_FICHA_TECNICA_PRODUCAO_DOWN_HAS_ROWS:%:%', v_table, v_count
          USING HINT = 'Há ficha técnica ou ordem de produção gravada; a reversão não apaga documento do estoque.';
      END IF;
    END IF;
  END LOOP;

DROP TABLE IF EXISTS public.production_order_items;
DROP TABLE IF EXISTS public.production_orders;
DROP TABLE IF EXISTS public.inventory_bom_items;
DROP TABLE IF EXISTS public.inventory_bills_of_materials;
DROP FUNCTION IF EXISTS dz23_private.f5_production_order_items_insert_check();
DROP FUNCTION IF EXISTS dz23_private.f5_production_orders_guard();
DROP FUNCTION IF EXISTS dz23_private.f5_inventory_bom_items_insert_check();
DROP FUNCTION IF EXISTS dz23_private.f5_inventory_production_lines_reject();
DROP FUNCTION IF EXISTS dz23_private.f5_inventory_production_no_delete();
DROP FUNCTION IF EXISTS dz23_private.f5_inventory_boms_guard();
END
$f5b6_down$;

SET LOCAL search_path TO DEFAULT;
