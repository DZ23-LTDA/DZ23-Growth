-- Desfaz a 20261213000900_f5_devolucao_compra.sql (F5-C5). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261213000900_f5_devolucao_compra.sql  COMMIT;
-- Depois apague a linha 20261213000900_f5_devolucao_compra.sql de schema_migrations e volte o código
-- (backend/api/src/purchases/returns, plugins/purchases-returns.ts, o fragmento route-inventory/f5-devolucao-compra.ts e
-- as linhas do app.ts e do index.ts do inventário de rotas).
--
-- Recusa fora de transação explícita (DZ23_F5_DEVOLUCAO_COMPRA_DOWN_NOT_IN_TRANSACTION), antes de mudar qualquer coisa.
-- Recusa se houver devolução gravada (DZ23_F5_DEVOLUCAO_COMPRA_DOWN_HAS_ROWS): a devolução é a origem de movimentos do razão
-- (purchase_return), do abatimento no título e do crédito do fornecedor; apagar a tabela deixaria esses dados sem o
-- documento. Sem dado, apaga as 2 tabelas e as 2 funções de guarda. Os movimentos do razão e os títulos não são tocados.
--
-- A guarda e TODAS as mudanças estão no MESMO bloco DO (padrão FIX-F5-O3/M2): se a guarda recusa, nada mais roda — em
-- transação explícita, com `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da
-- transação (quem não é migrador recebe a mensagem do papel).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5c5_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000900_f5_devolucao_compra.sql  depois  COMMIT;';
  END IF;

-- O migrador tem as políticas <tabela>_migrator (USING true): a contagem vê todas as empresas.
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.purchase_returns;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_DEVOLUCAO_COMPRA_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há devoluções de compra gravadas; o down apagaria o documento de origem das saídas do estoque e do efeito no título. Exporte e trate antes.';
  END IF;
END;

DROP TABLE IF EXISTS public.purchase_return_lines;
DROP TABLE IF EXISTS public.purchase_returns;
DROP FUNCTION IF EXISTS dz23_private.purchase_return_guard();
DROP FUNCTION IF EXISTS dz23_private.purchase_return_line_guard();
END
$f5c5_down$;

SET LOCAL search_path TO DEFAULT;
