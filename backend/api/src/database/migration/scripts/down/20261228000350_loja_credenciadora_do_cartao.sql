-- Reversão de 20261228000350_loja_credenciadora_do_cartao.sql (FISCAL-LOJA, F1): tira a coluna do CNPJ da credenciadora e o gatilho dela.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver CNPJ gravado.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.loja_down_xid', pg_catalog.txid_current()::text, true);
DO $credenciadora_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_LOJA_CREDENCIADORA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.loja_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_LOJA_CREDENCIADORA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000350_loja_credenciadora_do_cartao.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.pos_card_transactions IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_count FROM public.pos_card_transactions WHERE acquirer_cnpj IS NOT NULL;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_LOJA_CREDENCIADORA_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há cobrança com o CNPJ da credenciadora; a reversão perderia o dado que a nota declarou.';
  END IF;
  DROP TRIGGER trg_pos_card_transactions_acquirer ON public.pos_card_transactions;
  DROP FUNCTION dz23_private.pos_card_transactions_acquirer_guard();
  ALTER TABLE public.pos_card_transactions DROP COLUMN acquirer_cnpj;
END
$credenciadora_down$;
SET LOCAL search_path TO DEFAULT;
