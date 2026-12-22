-- Desfaz a 20261213000250_f5_compras.sql (F5-C1). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261213000250_f5_compras.sql  COMMIT;
-- Depois apague a linha 20261213000250_f5_compras.sql de schema_migrations e volte o código
-- (backend/api/src/purchases, plugins/purchases-quotations.ts e plugins/purchases-orders.ts, o fragmento
-- route-inventory/f5-compras.ts e as linhas do app.ts e do index.ts do inventário de rotas).
--
-- Recusa fora de transação explícita (DZ23_F5_COMPRAS_DOWN_NOT_IN_TRANSACTION), antes de mudar qualquer coisa.
-- Recusa se houver pedido, cotação ou alçada gravados (bloco DZ23_F5_COMPRAS_DOWN_HAS_ROWS abaixo). Sem dado, apaga as
-- tabelas, a numeração e o histórico de compras: só rode antes de qualquer recebimento (C2, 20261213000500, que referencia os pedidos e precisa ser desfeita
-- antes). O caminho antigo (pedido em JSON em workspace_records) não é tocado. As funções reaproveitadas
-- (dz23_private.document_sequences_guard da F2 e dz23_private.fin_reject_mutation da F3) ficam.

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
DO $f5c1_down$
BEGIN
  -- Fora de transação explícita (cada comando na sua própria transação) uma falha no meio deixaria o banco pela metade:
  -- recusa ANTES de mudar qualquer coisa (FIX-F5-O1; mesmo padrão do down da F4-L1).
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRAS_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRAS_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213000250_f5_compras.sql  depois  COMMIT;';
  END IF;

-- RECUSA (DZ23_F5_COMPRAS_DOWN_HAS_ROWS) enquanto houver pedido, cotação ou alçada gravados: esse dado se perderia e a
-- up não o refaz. O migrador tem as políticas <tabela>_migrator (USING true): a contagem vê todas as empresas.
DECLARE
  v_rows bigint;
BEGIN
  SELECT (SELECT pg_catalog.count(*) FROM public.purchase_orders)
       + (SELECT pg_catalog.count(*) FROM public.purchase_quotations)
       + (SELECT pg_catalog.count(*) FROM public.purchase_approval_rules)
    INTO v_rows;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F5_COMPRAS_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há pedidos, cotações ou alçadas de compra gravados; o down apagaria esse dado. Exporte e trate antes.';
  END IF;
END;

-- O histórico é só inserção (o gatilho recusa até o TRUNCATE); o DROP TABLE leva os gatilhos junto.
DROP TABLE public.purchase_order_events;
DROP TABLE public.purchase_order_lines;
DROP TABLE public.purchase_orders;
DROP TABLE public.purchase_quotation_proposals;
DROP TABLE public.purchase_quotation_suppliers;
DROP TABLE public.purchase_quotation_items;
DROP TABLE public.purchase_quotations;
DROP TABLE public.purchase_approval_rules;
DROP TABLE public.purchase_sequences;
DROP FUNCTION dz23_private.purchase_order_guard();
DROP FUNCTION dz23_private.purchase_order_line_guard();
DROP FUNCTION dz23_private.purchase_quotation_guard();
DROP FUNCTION dz23_private.purchase_approval_rule_guard();
END
$f5c1_down$;

SET LOCAL search_path TO DEFAULT;
