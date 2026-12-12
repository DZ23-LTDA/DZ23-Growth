-- Desfaz a 20261210001310_f4_devolucao_complementar.sql (F4-E4). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta
-- scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261210001310_f4_devolucao_complementar.sql  COMMIT;
-- Depois apague a linha 20261210001310_f4_devolucao_complementar.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/events/returns/*, plugins/fiscal-returns.ts e o fragmento route-inventory/f4-devolucao.ts).
--
-- RECUSA (DZ23_F4_DEVOLUCAO_DOWN_HAS_ROWS) enquanto houver pedido gravado: ele é a operação de origem das notas de
-- devolução e complementar (fiscal_documents.origin_id) e o único registro dos itens pedidos. Exporte e trate antes.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4e4_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4e4_down_role$;

-- O migrador tem a política *_migrator (USING true): a contagem vê todas as empresas.
DO $f4e4_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.fiscal_return_requests;
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_DEVOLUCAO_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há pedido de devolução/complementar gravado; o down apagaria a origem das notas. Exporte e trate antes.';
  END IF;
END
$f4e4_down_data$;

-- DROP TABLE leva junto gatilhos, políticas e índices (a função de recusa é da 20261210000400 e fica).
DROP TABLE public.fiscal_return_requests;

SET LOCAL search_path TO DEFAULT;
