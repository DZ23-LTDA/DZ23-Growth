-- Desfaz a 20261213000500_f5_recebimentos.sql (F5-C2). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261213000500_f5_recebimentos.sql  COMMIT;
-- Depois apague a linha 20261213000500_f5_recebimentos.sql de schema_migrations e volte o código
-- (backend/api/src/purchases/receipts, plugins/purchases-receipts.ts, o fragmento route-inventory/f5-recebimentos.ts e
-- as linhas do app.ts e do index.ts do inventário de rotas).
--
-- Recusa fora de transação explícita (DZ23_F5_RECEBIMENTOS_DOWN_NOT_IN_TRANSACTION), antes de mudar qualquer coisa.
-- Recusa se houver recebimento gravado (DZ23_F5_RECEBIMENTOS_DOWN_HAS_ROWS): o recebimento confirmado é a origem de
-- movimentos do razão (purchase_receipt) e da quantidade recebida dos pedidos; apagar a tabela deixaria esses dados sem
-- o documento. Sem dado, apaga as 3 tabelas e as 3 funções de guarda. Os movimentos do razão e os pedidos não são tocados.
-- Migrações seguintes que apontem para os recebimentos (C3, C4, C5) precisam ser desfeitas antes.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
-- Padrão do FIX-F5-O2 (junção da onda 3): marca a transação (sem relógio). A guarda do DO a seguir confere que continua NA
-- MESMA transação: o psql sem BEGIN (cada comando na sua transação) perde a marca e recusa antes de mudar qualquer coisa; o
-- arquivo numa transação explícita, ou inteiro numa mensagem só (com ou sem BEGIN/COMMIT nela), passa.
-- FIX-F5-O3 (M2): a guarda e TODAS as mudanças estão no MESMO bloco DO (as instruções seguem como estão, dentro do
-- PL/pgSQL; os DO de antes viraram blocos aninhados). Se a guarda recusa, nada mais roda — em transação explícita, com
-- `psql -f` sem ON_ERROR_STOP ou comando a comando em autocommit. A guarda confere o papel ANTES da transação (quem não é
-- migrador recebe a mensagem do papel).
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $f5c2_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000500_f5_recebimentos.sql  depois  COMMIT;';
  END IF;

-- O migrador tem as políticas <tabela>_migrator (USING true): a contagem vê todas as empresas.
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.purchase_receipts;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_RECEBIMENTOS_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há recebimentos de compra gravados; o down apagaria o documento de origem das entradas no estoque. Exporte e trate antes.';
  END IF;
END;

DROP TABLE IF EXISTS public.purchase_receipt_divergences;
DROP TABLE IF EXISTS public.purchase_receipt_lines;
DROP TABLE IF EXISTS public.purchase_receipts;
DROP FUNCTION IF EXISTS dz23_private.purchase_receipt_guard();
DROP FUNCTION IF EXISTS dz23_private.purchase_receipt_line_guard();
DROP FUNCTION IF EXISTS dz23_private.purchase_receipt_divergence_guard();
END
$f5c2_down$;

SET LOCAL search_path TO DEFAULT;
