-- Reversão de 20261228000210_r27_devolucao_cancelada.sql (R27 DIN-1): a lista de tipos de fin_late_facts volta a ter só o fato atrasado.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver pendência dos tipos novos.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27din1b_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_DEVOLUCAO_CANCELADA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_DEVOLUCAO_CANCELADA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000210_r27_devolucao_cancelada.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.fin_late_facts IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_count FROM public.fin_late_facts WHERE kind <> 'fato_atrasado';
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_R27_DEVOLUCAO_CANCELADA_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há pendência de devolução com nota cancelada; a reversão perderia essa informação.';
  END IF;
  ALTER TABLE public.fin_late_facts DROP CONSTRAINT fin_late_facts_kind_check;
  ALTER TABLE public.fin_late_facts ADD CONSTRAINT fin_late_facts_kind_check CHECK (kind = ANY (ARRAY['fato_atrasado'::text]));
  COMMENT ON TABLE public.fin_late_facts IS 'R27 DIN-1: fato com data em mês fechado, à espera de conferência; posted_on nulo = ainda não lançado.';
END
$r27din1b_down$;
SET LOCAL search_path TO DEFAULT;
