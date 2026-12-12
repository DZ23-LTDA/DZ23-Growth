-- Desfaz a 20261210001371_f4_recebida_a_pagar.sql (F4-F3). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/,
-- sem subpastas); rode à mão, numa transação, como dz23_migrator, ANTES do down da 20261210001370:
--   BEGIN; \i down/20261210001371_f4_recebida_a_pagar.sql  COMMIT;
-- Depois apague a linha 20261210001371_f4_recebida_a_pagar.sql de schema_migrations e volte o código
-- (backend/api/src/fiscal/received/payable-suggestion.*, plugins/fiscal-received-payables.ts e o fragmento f4-recebidas-a-pagar).
--
-- RECUSA (DZ23_F4_RECEBIDA_A_PAGAR_DOWN_HAS_ROWS) enquanto houver título de origem 'nota_recebida': sem o índice, a mesma nota
-- poderia virar duas contas a pagar.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);

DO $f4f3_down_role$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F4_RECEBIDA_A_PAGAR_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
END
$f4f3_down_role$;

DO $f4f3_down_data$
DECLARE
  v_rows bigint;
BEGIN
  SELECT pg_catalog.count(*) INTO v_rows FROM public.fin_documents WHERE origin = 'nota_recebida';
  IF v_rows > 0 THEN
    RAISE EXCEPTION 'DZ23_F4_RECEBIDA_A_PAGAR_DOWN_HAS_ROWS:%', v_rows
      USING HINT = 'Há conta a pagar lançada a partir de nota recebida; nada foi desfeito.';
  END IF;
END
$f4f3_down_data$;

DROP INDEX public.fin_documents_received_payable_key;

SET LOCAL search_path TO DEFAULT;
