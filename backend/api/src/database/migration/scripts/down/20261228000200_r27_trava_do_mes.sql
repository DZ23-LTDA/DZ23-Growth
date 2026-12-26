-- Reversão de 20261228000200_r27_trava_do_mes.sql (R27 DIN-1): tira os gatilhos, as funções e as três tabelas da trava do mês. Nada mais.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver fechamento no histórico
-- ou pendência gravada (o mês fechado perderia a proteção e o registro de quem fechou).

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27din1_down$
DECLARE
  v_name text;
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000200_r27_trava_do_mes.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.fin_period_locks, public.fin_period_lock_events, public.fin_late_facts IN ACCESS EXCLUSIVE MODE;
  FOREACH v_name IN ARRAY ARRAY['fin_period_lock_events', 'fin_late_facts'] LOOP
    EXECUTE pg_catalog.format('SELECT pg_catalog.count(*) FROM public.%I', v_name) INTO v_count;
    IF v_count > 0 THEN
      RAISE EXCEPTION 'DZ23_R27_TRAVA_DO_MES_DOWN_COM_DADOS:%:%', v_name, v_count
        USING HINT = 'Há mês fechado, histórico ou pendência gravada; a reversão perderia essa informação.';
    END IF;
  END LOOP;

  DROP TRIGGER trg_fin_ledger_entries_period ON public.fin_ledger_entries;
  DROP TRIGGER trg_fin_settlements_period ON public.fin_settlements;
  DROP TRIGGER trg_fin_transfers_period ON public.fin_transfers;
  DROP TRIGGER trg_fin_documents_period ON public.fin_documents;
  DROP TRIGGER trg_fin_allocations_period ON public.fin_allocations;
  DROP TRIGGER trg_fin_installments_period ON public.fin_installments;
  DROP TRIGGER trg_fin_bank_accounts_period ON public.fin_bank_accounts;
  DROP TRIGGER trg_pos_finance_ledger_entries_period ON public.pos_finance_ledger_entries;
  DROP TABLE public.fin_late_facts;
  DROP TABLE public.fin_period_lock_events;
  DROP TABLE public.fin_period_locks;
  FOREACH v_name IN ARRAY ARRAY['fin_late_fact_guard()', 'fin_period_lock_event_apply()', 'fin_period_pos_guard()', 'fin_period_bank_account_guard()',
    'fin_period_document_part_guard()', 'fin_period_document_guard()', 'fin_period_movement_guard()', 'fin_period_refuse(date, date)',
    'fin_period_lock_exclusive(text, text)', 'fin_period_closed_through(text, text)', 'fin_period_lock_key(text, text)'] LOOP
    EXECUTE 'DROP FUNCTION dz23_private.' || v_name;
  END LOOP;
END
$r27din1_down$;
SET LOCAL search_path TO DEFAULT;
