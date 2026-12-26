-- Desfaz a 20261229000250_seg_apagamento_aguarda_processo.sql (SEG-13, R-SEG-19). NÃO é aplicado pelo motor (o motor só lê os .sql da pasta scripts/,
-- sem subpastas); rode à mão, numa transação, como dz23_migrator:
--   BEGIN; \i down/20261229000250_seg_apagamento_aguarda_processo.sql  COMMIT;
-- Depois apague a linha 20261229000250_seg_apagamento_aguarda_processo.sql de schema_migrations e volte o código de privacy/subject-requests/.
-- Recusa se houver linha gravada: ela diz qual pedido espera um processo e quem decidiu seguir.

SET LOCAL lock_timeout = '5s';
SET LOCAL client_min_messages = warning;
SELECT pg_catalog.set_config('search_path', '', true);
SELECT pg_catalog.set_config('dz23.seg_down_xid', pg_catalog.txid_current()::text, true);
DO $segdown$
BEGIN
  IF CURRENT_USER <> 'dz23_migrator'
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper) THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_MIGRATION_ROLE:%', CURRENT_USER USING HINT = 'Rode como dz23_migrator.';
  END IF;
  IF pg_catalog.txid_current_if_assigned() IS NULL
     OR pg_catalog.current_setting('dz23.seg_down_xid', true) IS DISTINCT FROM pg_catalog.txid_current_if_assigned()::text THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_DOWN_NOT_IN_TRANSACTION'
      USING HINT = 'Rode numa transação explícita: BEGIN;  depois  \i down/20261229000250_seg_apagamento_aguarda_processo.sql  depois  COMMIT;';
  END IF;
  IF EXISTS (SELECT 1 FROM public.privacy_erase_suspensions) THEN
    RAISE EXCEPTION 'DZ23_SEG_PROCESSO_DOWN_COM_DADOS' USING HINT = 'Há pedido de apagamento que esperou um processo. Exporte antes e decida com a dona do sistema.';
  END IF;
  DROP TABLE public.privacy_erase_suspensions;
  DROP FUNCTION dz23_private.privacy_erase_suspension_guard();
END
$segdown$;

SET LOCAL search_path TO DEFAULT;
