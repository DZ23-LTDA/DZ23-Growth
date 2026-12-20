-- Desfaz a 20261213001600_f5_conta_da_nota_x_recebimento_manual.sql (FIX-O11A). NÃO é aplicado pelo motor (o motor só lê os
-- .sql da pasta scripts/, sem subpastas); rode à mão, numa transação, como dz23_migrator, ANTES dos down/ da 20261213001500 e
-- da 20261213000500:
--   BEGIN; \i down/20261213001600_f5_conta_da_nota_x_recebimento_manual.sql  COMMIT;
-- Depois apague a linha 20261213001600_f5_conta_da_nota_x_recebimento_manual.sql de schema_migrations e volte o código
-- (`openNotesFor` em backend/api/src/purchases/payables/open-manual-receipts.ts e quem o usa).
--
-- Tudo num único bloco DO. Recusa fora de transação explícita (DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION), antes
-- de mudar qualquer coisa. Não há dado próprio (a migração não cria tabela): apaga o gatilho de guarda e a função.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);
DO $o11a_down$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.f5_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_F5_CONTA_NOTA_X_RECEBIMENTO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261213001600_f5_conta_da_nota_x_recebimento_manual.sql  depois  COMMIT;';
  END IF;

  IF pg_catalog.to_regclass('public.purchase_receipts') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_purchase_receipts_a_open_note_payable ON public.purchase_receipts;
  END IF;
  DROP FUNCTION IF EXISTS dz23_private.purchase_receipt_open_note_payable_guard();
END
$o11a_down$;

SET LOCAL search_path TO DEFAULT;
