-- Reversão de 20261228000340_r27_venda_sem_nota_aqui.sql (R27, PEND-226): tira a tabela das marcações e o gatilho dela.
-- RECUSA antes de mudar qualquer coisa: se não for dz23_migrator; se rodar fora de transação explícita; e se houver marcação gravada.
SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.r27_down_xid', pg_catalog.txid_current()::text, true);
DO $r27p226_down$
DECLARE
  v_count bigint;
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_R27_VENDA_SEM_NOTA_MIGRATION_ROLE:%', CURRENT_USER
      USING HINT = 'Rode as migrações como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.r27_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_R27_VENDA_SEM_NOTA_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita, no psql cada comando na sua linha: BEGIN;  depois  \i down/20261228000340_r27_venda_sem_nota_aqui.sql  depois  COMMIT;';
  END IF;
  LOCK TABLE public.fiscal_sale_note_marks IN ACCESS EXCLUSIVE MODE;
  SELECT pg_catalog.count(*) INTO v_count FROM public.fiscal_sale_note_marks;
  IF v_count > 0 THEN
    RAISE EXCEPTION 'DZ23_R27_VENDA_SEM_NOTA_DOWN_COM_DADOS:%', v_count
      USING HINT = 'Há venda marcada; a reversão perderia quem marcou e o motivo.';
  END IF;
  DROP TABLE public.fiscal_sale_note_marks;
  DROP FUNCTION dz23_private.fiscal_sale_note_mark_guard();
END
$r27p226_down$;
SET LOCAL search_path TO DEFAULT;