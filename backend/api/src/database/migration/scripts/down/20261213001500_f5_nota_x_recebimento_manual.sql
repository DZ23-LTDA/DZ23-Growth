-- Desfaz a 20261213001500_f5_nota_x_recebimento_manual.sql (FIX-O10B). NÃO é aplicado pelo motor (o motor só lê os .sql da
-- pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261213001500_f5_nota_x_recebimento_manual.sql  COMMIT;
-- Depois apague a linha 20261213001500_f5_nota_x_recebimento_manual.sql de schema_migrations e volte o código
-- (backend/api/src/purchases/payables/open-manual-receipts.ts e quem o usa).
--
-- Recusa fora de transação explícita (DZ23_F5_NOTA_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION), antes de mudar qualquer coisa.
-- Recusa se houver decisão "é outra compra" gravada (DZ23_F5_NOTA_X_RECEBIMENTO_DOWN_HAS_ROWS): ela se perderia sem aviso.
-- Sem dado: apaga os dois gatilhos de guarda, a tabela das decisões e as duas funções.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $o10b_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213001500_f5_nota_x_recebimento_manual.sql  depois  COMMIT;';
  END IF;

DECLARE
  v_rows bigint;
BEGIN
  IF pg_catalog.to_regclass('public.purchase_note_receipt_dismissals') IS NOT NULL THEN
    SELECT pg_catalog.count(*) INTO v_rows FROM public.purchase_note_receipt_dismissals;
    IF v_rows > 0 THEN
      RAISE EXCEPTION 'DZ23_F5_NOTA_X_RECEBIMENTO_DOWN_HAS_ROWS:%', v_rows
        USING HINT = 'Há decisão "é outra compra" gravada; o down apagaria a decisão e a trilha dela ficaria sem o registro. Exporte e trate antes.';
    END IF;
  END IF;
END;

DROP TRIGGER IF EXISTS trg_purchase_xml_entries_a_open_manual_receipt ON public.purchase_xml_entries;
DROP TRIGGER IF EXISTS trg_fiscal_received_documents_a_open_manual_receipt ON public.fiscal_received_documents;
DROP TABLE IF EXISTS public.purchase_note_receipt_dismissals;
DROP FUNCTION IF EXISTS dz23_private.purchase_note_open_manual_receipt_guard();
DROP FUNCTION IF EXISTS dz23_private.purchase_note_receipt_dismissal_append_only();
END
$o10b_down$;

SET LOCAL search_path TO DEFAULT;
